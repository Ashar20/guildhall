import { bytesToHex, hashTypedData, hexToBytes, sha256, toBytes, type Hex } from "viem";
import {
  STEER_DOMAIN, STEER_TYPES, flagsOf, passChallenge, publicKeyFromSpki,
  type DevicePass, type PasskeyAssertion, type SessionSteer, type SignedSteer,
} from "@guildhall/steer";

/**
 * Browser side of steer devices: WebAuthn passkeys for passes, a WebCrypto session key for steers.
 * The only thing persisted is a credential id per device name (localStorage); the session key lives in memory.
 */

const STORE = (device: string) => `guildhall.device.${device}`;

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** The credential id this browser holds for a device name, or null. */
export function credentialFor(device: string): string | null {
  try {
    return localStorage.getItem(STORE(device));
  } catch {
    return null;
  }
}
export function forgetCredential(device: string): void {
  try {
    localStorage.removeItem(STORE(device));
  } catch { /* storage unavailable */ }
}

/** Creates an ES256 passkey for `<deviceLabel>.<certName>` and remembers its credential id for this browser. */
export async function createDevicePasskey(
  rpId: string,
  certName: string,
  deviceLabel: string,
): Promise<{ credentialId: string; publicKey: Hex; synced: boolean }> {
  const device = `${deviceLabel}.${certName}`;
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { id: rpId, name: "Guildhall" },
      // WebAuthn user.id is at most 64 bytes: a device name can be 32 + 1 + a cert name, so use its sha256 (32 bytes).
      user: { id: new Uint8Array(hexToBytes(sha256(toBytes(device)))), name: device, displayName: deviceLabel },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No passkey was created");
  const response = cred.response as AuthenticatorAttestationResponse;
  const spki = response.getPublicKey();
  if (!spki) throw new Error("This authenticator did not return a public key");
  const publicKey = publicKeyFromSpki(new Uint8Array(spki));
  const synced = flagsOf(bytesToHex(new Uint8Array(response.getAuthenticatorData()))).backedUp;
  const credentialId = b64url(new Uint8Array(cred.rawId));
  try {
    localStorage.setItem(STORE(device), credentialId);
  } catch { /* storage unavailable: the page still registers it, this browser just won't remember it */ }
  return { credentialId, publicKey, synced };
}

/** The passkey's assertion over a pass (challenge = passChallenge(pass)). */
export async function signPass(rpId: string, credentialId: string, pass: DevicePass): Promise<PasskeyAssertion> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      rpId,
      challenge: passChallenge(pass) as BufferSource,
      allowCredentials: [{ type: "public-key", id: fromB64url(credentialId) }],
      userVerification: "preferred",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No passkey assertion");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    authenticatorData: bytesToHex(new Uint8Array(r.authenticatorData)),
    clientDataJSON: new TextDecoder().decode(r.clientDataJSON),
    signature: bytesToHex(new Uint8Array(r.signature)),
  };
}

/** Public halves of session keys made here: a non-extractable private CryptoKey can't say its own. */
const publicOf = new WeakMap<CryptoKey, Hex>();

/** A fresh non-extractable ECDSA P-256 session key; `publicKey` is 65 bytes, 0x04‖x‖y. */
export async function newSessionKey(): Promise<{ key: CryptoKey; publicKey: Hex }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  publicOf.set(pair.privateKey, publicKey);
  return { key: pair.privateKey, publicKey };
}

/**
 * Signs the steer's EIP-712 digest with the session key. WebCrypto applies SHA-256 itself, so the digest
 * bytes go in as the message and the output is r‖s (P1363, 64 bytes): what verifySessionSteer checks.
 */
export async function signSessionSteerWeb(key: CryptoKey, steer: SignedSteer, chainId: number): Promise<SessionSteer> {
  const sessionKey = publicOf.get(key);
  if (!sessionKey) throw new Error("not a session key from newSessionKey");
  const digest = hashTypedData({ domain: STEER_DOMAIN(chainId), types: STEER_TYPES, primaryType: "Steer", message: steer.message });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, hexToBytes(digest) as BufferSource));
  return { ...steer, session: { sessionKey, signature: bytesToHex(sig) } };
}
