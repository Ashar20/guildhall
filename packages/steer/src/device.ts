/**
 * Device passes and session-key steers.
 *
 * A device (a passkey registered under the steerer's cert name in ENS) signs a pass with
 * WebAuthn: certName, room, jobId, the device's ENS name, a fresh session public key and an
 * expiry of at most 4 hours. Steers in that room are then signed by the session key (a
 * WebCrypto ECDSA P-256 key) over the same EIP-712 Steer digest a wallet would sign.
 *
 * Signature formats are what the platform APIs produce:
 * - WebAuthn assertions carry a DER signature over sha256(authenticatorData ‖ sha256(clientDataJSON)).
 * - WebCrypto `sign({name:"ECDSA",hash:"SHA-256"}, key, digestBytes)` gives IEEE P1363 r‖s (64 bytes)
 *   over sha256(digestBytes).
 * Neither guarantees low-s, so verification accepts both halves (lowS: false), as WebAuthn
 * relying parties do. ECDSA malleability does not matter here: replay is stopped by the
 * challenge (passes) and by the nonce (steers), not by signature uniqueness.
 */
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concat, hashTypedData, hexToBytes, toBytes, type Hex } from "viem";
import { STEER_DOMAIN, STEER_TYPES, hashSteerText, MAX_EXPIRY_SECONDS, type SignedSteer } from "./index.js";

export type DevicePass = {
  certName: string;
  room: string;
  jobId: bigint;
  /** The device's ENS name, e.g. "laptop.alice.certified.guildhall.eth" */
  device: string;
  /** 65-byte uncompressed P-256 session public key (0x04‖x‖y) */
  sessionKey: Hex;
  /** unix seconds */
  expiry: bigint;
};

/** A pass may not live longer than this. */
export const MAX_PASS_SECONDS = 14_400n;

/** Canonical bytes of a pass: UTF-8 JSON with keys in this fixed order, bigints as decimal strings. */
export function passBytes(p: DevicePass): Uint8Array {
  const canonical = {
    certName: p.certName,
    room: p.room,
    jobId: p.jobId.toString(),
    device: p.device,
    sessionKey: p.sessionKey,
    expiry: p.expiry.toString(),
  };
  return toBytes(JSON.stringify(canonical));
}

/** The WebAuthn challenge for a pass. */
export const passChallenge = (p: DevicePass): Uint8Array => sha256(passBytes(p));

export type PasskeyAssertion = {
  authenticatorData: Hex;
  clientDataJSON: string;
  /** DER, as WebAuthn returns it */
  signature: Hex;
};

export type PassCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "bad-client-data"
        | "wrong-challenge"
        | "wrong-origin"
        | "wrong-rp"
        | "no-user-presence"
        | "bad-signature"
        | "expired"
        | "expiry too far"
        | "bad-session-key";
    };

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;

/** Verifies a WebAuthn assertion over a pass, and the pass's own limits. */
export function verifyPass(
  p: DevicePass,
  a: PasskeyAssertion,
  opts: { devicePubkey: Hex; rpId: string; origins: string[]; now?: number },
): PassCheck {
  const now = BigInt(Math.floor(opts.now ?? Date.now() / 1000));

  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientData = JSON.parse(a.clientDataJSON);
  } catch {
    return { ok: false, reason: "bad-client-data" };
  }
  if (clientData === null || typeof clientData !== "object" || clientData.type !== "webauthn.get") {
    return { ok: false, reason: "bad-client-data" };
  }
  if (clientData.challenge !== toBase64url(passChallenge(p))) {
    return { ok: false, reason: "wrong-challenge" };
  }
  // An assertion made inside a cross-origin iframe is never a Guildhall page's own.
  if (clientData.crossOrigin === true) return { ok: false, reason: "wrong-origin" };
  if (typeof clientData.origin !== "string" || !opts.origins.includes(clientData.origin)) {
    return { ok: false, reason: "wrong-origin" };
  }

  let authData: Uint8Array;
  try {
    authData = hexToBytes(a.authenticatorData);
  } catch {
    return { ok: false, reason: "wrong-rp" };
  }
  if (authData.length < 37 || !bytesEqual(authData.subarray(0, 32), sha256(toBytes(opts.rpId)))) {
    return { ok: false, reason: "wrong-rp" };
  }
  if (!(authData[32] & FLAG_UP)) return { ok: false, reason: "no-user-presence" };

  const signed = concat([authData, sha256(toBytes(a.clientDataJSON))]);
  if (!verifyP256(a.signature, sha256(signed), opts.devicePubkey, "der")) return { ok: false, reason: "bad-signature" };

  if (p.expiry <= now) return { ok: false, reason: "expired" };
  if (p.expiry > now + MAX_PASS_SECONDS) return { ok: false, reason: "expiry too far" };
  if (!isUncompressedP256(p.sessionKey)) return { ok: false, reason: "bad-session-key" };
  return { ok: true };
}

export type SessionSteer = SignedSteer & {
  /** The wallet `signature` of SignedSteer is not used for session steers. */
  session: { sessionKey: Hex; /** r‖s, 64 bytes */ signature: Hex };
};

export type SessionSteerCheck =
  | { ok: true; sessionKey: Hex }
  | { ok: false; reason: "bad-text-hash" | "expired" | "expiry too far" | "replayed" | "wrong-room" | "bad-signature" };

const steerDigest = (s: SignedSteer, chainId: number): Uint8Array =>
  hexToBytes(hashTypedData({ domain: STEER_DOMAIN(chainId), types: STEER_TYPES, primaryType: "Steer", message: s.message }));

/**
 * Same checks as verifySteer, but the signature is a session key's P-256 r‖s over the EIP-712 digest.
 * `seenNonce` is keyed by the lowercase session key.
 */
export function verifySessionSteer(
  s: SessionSteer,
  opts: { chainId: number; room: string; seenNonce: (keyId: string, nonce: bigint) => boolean; now?: number },
): SessionSteerCheck {
  const now = BigInt(Math.floor(opts.now ?? Date.now() / 1000));
  if (s.message.room !== opts.room) return { ok: false, reason: "wrong-room" };
  if (hashSteerText(s.text) !== s.message.textHash) return { ok: false, reason: "bad-text-hash" };
  if (s.message.expiry < now) return { ok: false, reason: "expired" };
  if (s.message.expiry > now + MAX_EXPIRY_SECONDS) return { ok: false, reason: "expiry too far" };

  const sessionKey = s.session.sessionKey.toLowerCase() as Hex;
  if (!isUncompressedP256(sessionKey)) return { ok: false, reason: "bad-signature" };
  let digest: Uint8Array;
  try {
    digest = steerDigest(s, opts.chainId);
  } catch {
    return { ok: false, reason: "bad-signature" };
  }
  if (!verifyP256(s.session.signature, sha256(digest), sessionKey, "compact")) return { ok: false, reason: "bad-signature" };
  if (opts.seenNonce(sessionKey, s.message.nonce)) return { ok: false, reason: "replayed" };
  return { ok: true, sessionKey };
}

/** Reads the UP, UV, BE and BS flags (bits 0, 2, 3, 4) of WebAuthn authenticator data. */
export function flagsOf(authData: Hex): { up: boolean; uv: boolean; backupEligible: boolean; backedUp: boolean } {
  const bytes = hexToBytes(authData);
  if (bytes.length < 33) throw new Error("authenticator data too short");
  const f = bytes[32];
  return { up: !!(f & FLAG_UP), uv: !!(f & FLAG_UV), backupEligible: !!(f & FLAG_BE), backedUp: !!(f & FLAG_BS) };
}

/** DER header of a P-256 SubjectPublicKeyInfo with an uncompressed point (ecPublicKey, prime256v1). */
const P256_SPKI_PREFIX = hexToBytes("0x3059301306072a8648ce3d020106082a8648ce3d030107034200");

/** The 65-byte uncompressed P-256 key inside the SPKI that WebAuthn's `getPublicKey()` returns. */
export function publicKeyFromSpki(spki: Uint8Array): Hex {
  if (spki.length !== P256_SPKI_PREFIX.length + 65 || !bytesEqual(spki.subarray(0, P256_SPKI_PREFIX.length), P256_SPKI_PREFIX)) {
    throw new Error("not a P-256 SPKI public key");
  }
  const key = bytesToHex(spki.subarray(P256_SPKI_PREFIX.length));
  if (!isUncompressedP256(key)) throw new Error("not a valid P-256 point");
  return key;
}

/**
 * A software passkey for tests and the e2e (never used by the web app). It produces what a browser
 * authenticator does: authenticatorData = sha256(rpId) ‖ flags ‖ signCount (big-endian u32), with
 * UP and UV set (and BE/BS when synced), clientDataJSON of type "webauthn.get", and a DER signature.
 */
export function scriptedAuthenticator(privateKey: Hex, opts: { rpId: string; origin: string; synced?: boolean }) {
  const priv = hexToBytes(privateKey);
  const publicKey = bytesToHex(p256.getPublicKey(priv, false));
  let signCount = 0;
  return {
    publicKey,
    assert(challenge: Uint8Array): PasskeyAssertion {
      // synced passkeys report a zero counter, device-bound ones count up
      const count = opts.synced ? 0 : ++signCount;
      const flags = FLAG_UP | FLAG_UV | (opts.synced ? FLAG_BE | FLAG_BS : 0);
      const counter = new Uint8Array(4);
      new DataView(counter.buffer).setUint32(0, count);
      const authData = concat([sha256(toBytes(opts.rpId)), Uint8Array.of(flags), counter]);
      const clientDataJSON = JSON.stringify({
        type: "webauthn.get",
        challenge: toBase64url(challenge),
        origin: opts.origin,
        crossOrigin: false,
      });
      const sig = p256.sign(sha256(concat([authData, sha256(toBytes(clientDataJSON))])), priv);
      return { authenticatorData: bytesToHex(authData), clientDataJSON, signature: bytesToHex(sig.toDERRawBytes()) };
    },
  };
}

/** Signs a steer with a session key the way WebCrypto would (P1363 r‖s). For node tests and the e2e. */
export function signSessionSteer(sessionPrivateKey: Hex, steer: SignedSteer, chainId: number): SessionSteer {
  const priv = hexToBytes(sessionPrivateKey);
  const sig = p256.sign(sha256(steerDigest(steer, chainId)), priv);
  return {
    ...steer,
    session: { sessionKey: bytesToHex(p256.getPublicKey(priv, false)), signature: bytesToHex(sig.toCompactRawBytes()) },
  };
}

function verifyP256(signature: Hex, msgHash: Uint8Array, publicKey: Hex, format: "der" | "compact"): boolean {
  try {
    const sig = hexToBytes(signature);
    if (format === "compact" && sig.length !== 64) return false;
    return p256.verify(sig, msgHash, hexToBytes(publicKey), { format, lowS: false, prehash: false });
  } catch {
    return false;
  }
}

function isUncompressedP256(key: Hex): boolean {
  try {
    const bytes = hexToBytes(key);
    if (bytes.length !== 65 || bytes[0] !== 0x04) return false;
    p256.ProjectivePoint.fromHex(bytes).assertValidity();
    return true;
  } catch {
    return false;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function toBase64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
