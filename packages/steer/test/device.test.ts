import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concat, hashTypedData, hexToBytes, toBytes, type Hex } from "viem";
import {
  MAX_PASS_SECONDS,
  STEER_DOMAIN,
  STEER_TYPES,
  flagsOf,
  memoryNonceStore,
  passBytes,
  passChallenge,
  publicKeyFromSpki,
  scriptedAuthenticator,
  signSessionSteer,
  verifyPass,
  verifySessionSteer,
  buildSteer,
  type DevicePass,
  type PasskeyAssertion,
  type SessionSteer,
  type SignedSteer,
} from "../src/index.js";

const subtle = webcrypto.subtle;
const NOW = 1_900_000_000;
const CHAIN = 11155111;
const ROOM = "demo.rooms.guildhall.eth";
const RP = "localhost";
const ORIGIN = "http://localhost:3000";
const DEVICE_KEY: Hex = `0x${"11".repeat(32)}`;
const SESSION_KEY: Hex = `0x${"22".repeat(32)}`;
const OTHER_KEY: Hex = `0x${"33".repeat(32)}`;
const sessionPub = bytesToHex(p256.getPublicKey(hexToBytes(SESSION_KEY), false));

const pass = (over: Partial<DevicePass> = {}): DevicePass => ({
  certName: "alice.certified.guildhall.eth",
  room: ROOM,
  jobId: 7n,
  device: "laptop.alice.certified.guildhall.eth",
  sessionKey: sessionPub,
  expiry: BigInt(NOW + 3600),
  ...over,
});

const auth = scriptedAuthenticator(DEVICE_KEY, { rpId: RP, origin: ORIGIN });
const passOpts = (devicePubkey: Hex = auth.publicKey) => ({ devicePubkey, rpId: RP, origins: [ORIGIN], now: NOW });

const unsignedSteer = (text = "go left", nonce = 1n, room = ROOM): SignedSteer => {
  const message = buildSteer(room, 7n, text, nonce);
  message.expiry = BigInt(NOW + 60);
  return { message, text, signature: "0x", certName: "alice.certified.guildhall.eth" };
};
const steerOpts = (seenNonce = memoryNonceStore()) => ({ chainId: CHAIN, room: ROOM, seenNonce, now: NOW });

/** IEEE P1363 r‖s → DER, written independently of the code under test. */
function p1363ToDer(rs: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.slice(i);
    if (v[0] & 0x80) v = Uint8Array.from([0, ...v]);
    return Uint8Array.from([0x02, v.length, ...v]);
  };
  const body = Uint8Array.from([...int(rs.slice(0, 32)), ...int(rs.slice(32))]);
  return Uint8Array.from([0x30, body.length, ...body]);
}

const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");

test("passBytes is canonical JSON in field order and the challenge is its sha256", () => {
  const p = pass();
  const json = `{"certName":"alice.certified.guildhall.eth","room":"${ROOM}","jobId":"7","device":"laptop.alice.certified.guildhall.eth","sessionKey":"${sessionPub}","expiry":"${NOW + 3600}"}`;
  assert.equal(new TextDecoder().decode(passBytes(p)), json);
  // key order in the input object does not matter
  const shuffled = { expiry: p.expiry, sessionKey: p.sessionKey, device: p.device, jobId: p.jobId, room: p.room, certName: p.certName };
  assert.deepEqual(passBytes(shuffled), passBytes(p));
  assert.deepEqual(passChallenge(p), sha256(toBytes(json)));
  assert.equal(MAX_PASS_SECONDS, 14_400n);
});

test("the scripted authenticator produces browser-shaped assertions", () => {
  const p = pass();
  const a = auth.assert(passChallenge(p));
  const authData = hexToBytes(a.authenticatorData);
  assert.equal(authData.length, 37);
  assert.deepEqual(authData.slice(0, 32), sha256(toBytes(RP)));
  assert.equal(authData[32] & 0x01, 1);
  const cd = JSON.parse(a.clientDataJSON);
  assert.equal(cd.type, "webauthn.get");
  assert.equal(cd.origin, ORIGIN);
  assert.equal(cd.challenge, b64url(passChallenge(p)));
  assert.ok(!/[=+/]/.test(cd.challenge));
  assert.equal(hexToBytes(a.signature)[0], 0x30, "DER sequence");
  assert.deepEqual(flagsOf(a.authenticatorData), { up: true, uv: true, backupEligible: false, backedUp: false });
});

test("a valid pass verifies, and a session steer signed by its session key verifies", () => {
  const p = pass();
  assert.deepEqual(verifyPass(p, auth.assert(passChallenge(p)), passOpts()), { ok: true });
  const s = signSessionSteer(SESSION_KEY, unsignedSteer(), CHAIN);
  assert.equal(s.session.sessionKey, sessionPub);
  assert.equal(hexToBytes(s.session.signature).length, 64);
  assert.deepEqual(verifySessionSteer(s, steerOpts()), { ok: true, sessionKey: sessionPub.toLowerCase() });
});

test("verifyPass refuses wrong origin, wrong rp, no UP, altered pass, expired and too-long passes", () => {
  const p = pass();
  const evil = scriptedAuthenticator(DEVICE_KEY, { rpId: RP, origin: "http://evil.test" });
  assert.deepEqual(verifyPass(p, evil.assert(passChallenge(p)), passOpts()), { ok: false, reason: "wrong-origin" });

  const otherRp = scriptedAuthenticator(DEVICE_KEY, { rpId: "other.test", origin: ORIGIN });
  assert.deepEqual(verifyPass(p, otherRp.assert(passChallenge(p)), passOpts()), { ok: false, reason: "wrong-rp" });

  // UP cleared and re-signed properly, so only the flag is wrong
  const a = auth.assert(passChallenge(p));
  const authData = hexToBytes(a.authenticatorData);
  authData[32] &= ~0x01;
  const signed = concat([authData, sha256(toBytes(a.clientDataJSON))]);
  const noUp: PasskeyAssertion = {
    authenticatorData: bytesToHex(authData),
    clientDataJSON: a.clientDataJSON,
    signature: p256.sign(sha256(signed), hexToBytes(DEVICE_KEY)).toDERHex() as Hex,
  };
  assert.deepEqual(verifyPass(p, noUp, passOpts()), { ok: false, reason: "no-user-presence" });

  // signed for one room/job, replayed for another
  const good = auth.assert(passChallenge(p));
  assert.deepEqual(verifyPass(pass({ room: "other.rooms.guildhall.eth" }), good, passOpts()), { ok: false, reason: "wrong-challenge" });
  assert.deepEqual(verifyPass(pass({ jobId: 8n }), good, passOpts()), { ok: false, reason: "wrong-challenge" });

  const expired = pass({ expiry: BigInt(NOW) });
  assert.deepEqual(verifyPass(expired, auth.assert(passChallenge(expired)), passOpts()), { ok: false, reason: "expired" });

  const edge = pass({ expiry: BigInt(NOW) + MAX_PASS_SECONDS });
  assert.deepEqual(verifyPass(edge, auth.assert(passChallenge(edge)), passOpts()), { ok: true });
  const far = pass({ expiry: BigInt(NOW) + MAX_PASS_SECONDS + 1n });
  assert.deepEqual(verifyPass(far, auth.assert(passChallenge(far)), passOpts()), { ok: false, reason: "expiry too far" });
});

test("verifyPass refuses an assertion made cross-origin (crossOrigin: true), even at an allowed origin", () => {
  const p = pass();
  const a = auth.assert(passChallenge(p));
  const cd = a.clientDataJSON.replace('"crossOrigin":false', '"crossOrigin":true');
  assert.notEqual(cd, a.clientDataJSON);
  assert.deepEqual(verifyPass(p, { ...a, clientDataJSON: cd }, passOpts()), { ok: false, reason: "wrong-origin" });
});

test("verifyPass refuses a different device key, bad client data and a bad session key", () => {
  const p = pass();
  const other = scriptedAuthenticator(OTHER_KEY, { rpId: RP, origin: ORIGIN });
  assert.deepEqual(verifyPass(p, other.assert(passChallenge(p)), passOpts()), { ok: false, reason: "bad-signature" });

  const a = auth.assert(passChallenge(p));
  const create = { ...a, clientDataJSON: a.clientDataJSON.replace("webauthn.get", "webauthn.create") };
  assert.deepEqual(verifyPass(p, create, passOpts()), { ok: false, reason: "bad-client-data" });
  assert.deepEqual(verifyPass(p, { ...a, clientDataJSON: "not json" }, passOpts()), { ok: false, reason: "bad-client-data" });

  const short = pass({ sessionKey: `0x04${"ab".repeat(32)}` });
  assert.deepEqual(verifyPass(short, auth.assert(passChallenge(short)), passOpts()), { ok: false, reason: "bad-session-key" });
  const compressed = pass({ sessionKey: bytesToHex(p256.getPublicKey(hexToBytes(SESSION_KEY), true)) });
  assert.deepEqual(verifyPass(compressed, auth.assert(passChallenge(compressed)), passOpts()), { ok: false, reason: "bad-session-key" });
});

test("verifySessionSteer refuses another key, a replayed nonce, a wrong room and tampered text", () => {
  const seen = memoryNonceStore();
  const s = signSessionSteer(SESSION_KEY, unsignedSteer(), CHAIN);
  const forged: SessionSteer = { ...s, session: { ...signSessionSteer(OTHER_KEY, unsignedSteer(), CHAIN).session, sessionKey: s.session.sessionKey } };
  assert.deepEqual(verifySessionSteer(forged, steerOpts(seen)), { ok: false, reason: "bad-signature" });

  assert.deepEqual(verifySessionSteer(s, steerOpts(seen)), { ok: true, sessionKey: sessionPub.toLowerCase() });
  assert.deepEqual(verifySessionSteer(s, steerOpts(seen)), { ok: false, reason: "replayed" });

  const elsewhere = signSessionSteer(SESSION_KEY, unsignedSteer("go left", 2n, "other.rooms.guildhall.eth"), CHAIN);
  assert.deepEqual(verifySessionSteer(elsewhere, steerOpts(seen)), { ok: false, reason: "wrong-room" });

  const t = signSessionSteer(SESSION_KEY, unsignedSteer("go left", 3n), CHAIN);
  assert.deepEqual(verifySessionSteer({ ...t, text: "go right" }, steerOpts(seen)), { ok: false, reason: "bad-text-hash" });

  // a signature over a different chain's digest does not verify
  const wrongChain = signSessionSteer(SESSION_KEY, unsignedSteer("go left", 4n), 1);
  assert.deepEqual(verifySessionSteer(wrongChain, steerOpts(seen)), { ok: false, reason: "bad-signature" });
});

test("flagsOf reads the backup bits a synced authenticator sets", () => {
  const synced = scriptedAuthenticator(DEVICE_KEY, { rpId: RP, origin: ORIGIN, synced: true });
  const a = synced.assert(passChallenge(pass()));
  assert.deepEqual(flagsOf(a.authenticatorData), { up: true, uv: true, backupEligible: true, backedUp: true });
  assert.deepEqual(verifyPass(pass(), a, passOpts(synced.publicKey)), { ok: true });
});

test("publicKeyFromSpki round-trips a WebCrypto-exported SPKI", async () => {
  const kp = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await subtle.exportKey("spki", kp.publicKey));
  const raw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  assert.equal(publicKeyFromSpki(spki), bytesToHex(raw));
  assert.throws(() => publicKeyFromSpki(spki.slice(1)));
});

test("interop: WebCrypto session signatures (P1363) verify as session steers, high-s included", async () => {
  const kp = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const sessionKey = bytesToHex(new Uint8Array(await subtle.exportKey("raw", kp.publicKey)));
  const seen = memoryNonceStore();
  let highS = 0;
  for (let i = 1n; i <= 24n; i++) {
    const steer = unsignedSteer("go left", i);
    const digest = hashTypedData({ domain: STEER_DOMAIN(CHAIN), types: STEER_TYPES, primaryType: "Steer", message: steer.message });
    const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, hexToBytes(digest)));
    assert.equal(sig.length, 64);
    if (p256.Signature.fromCompact(sig).hasHighS()) highS++;
    const s: SessionSteer = { ...steer, session: { sessionKey, signature: bytesToHex(sig) } };
    assert.deepEqual(verifySessionSteer(s, steerOpts(seen)), { ok: true, sessionKey: sessionKey.toLowerCase() });
  }
  assert.ok(highS > 0, "at least one high-s signature was exercised");
});

test("interop: an assertion signed by WebCrypto and converted to DER verifies as a pass", async () => {
  const kp = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const devicePubkey = publicKeyFromSpki(new Uint8Array(await subtle.exportKey("spki", kp.publicKey)));
  let highS = 0;
  for (let i = 0; i < 24; i++) {
    const p = pass({ expiry: BigInt(NOW + 60 + i) });
    const authData = concat([sha256(toBytes(RP)), Uint8Array.from([0x05, 0, 0, 0, 0])]);
    const clientDataJSON = JSON.stringify({ type: "webauthn.get", challenge: b64url(passChallenge(p)), origin: ORIGIN, crossOrigin: false });
    const rs = new Uint8Array(
      await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, concat([authData, sha256(toBytes(clientDataJSON))])),
    );
    if (p256.Signature.fromCompact(rs).hasHighS()) highS++;
    const a: PasskeyAssertion = { authenticatorData: bytesToHex(authData), clientDataJSON, signature: bytesToHex(p1363ToDer(rs)) };
    assert.deepEqual(verifyPass(p, a, passOpts(devicePubkey)), { ok: true });
  }
  assert.ok(highS > 0, "at least one high-s signature was exercised");
});

/** A DER signature by DEVICE_KEY over the given authData and clientDataJSON, as an authenticator would make. */
const signAssertion = (authData: Uint8Array, clientDataJSON: string): PasskeyAssertion => ({
  authenticatorData: bytesToHex(authData),
  clientDataJSON,
  signature: p256.sign(sha256(concat([authData, sha256(toBytes(clientDataJSON))])), hexToBytes(DEVICE_KEY)).toDERHex() as Hex,
});

test("verifyPass returns wrong-challenge, never throws, for malformed or padded challenges", () => {
  const p = pass();
  const authData = hexToBytes(auth.assert(passChallenge(p)).authenticatorData);
  const padded = Buffer.from(passChallenge(p)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  assert.ok(padded.endsWith("="), "a 32-byte challenge pads to 44 chars");
  for (const challenge of ["A", "A==", "AAAAA", padded, 42, null]) {
    const cd = JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false });
    assert.deepEqual(verifyPass(p, signAssertion(authData, cd), passOpts()), { ok: false, reason: "wrong-challenge" }, String(challenge));
  }
});

test("verifyPass refuses an off-curve session key and short authenticator data without throwing", () => {
  const offCurve = pass({ sessionKey: `0x04${"00".repeat(31)}01${"00".repeat(31)}01` });
  assert.deepEqual(verifyPass(offCurve, auth.assert(passChallenge(offCurve)), passOpts()), { ok: false, reason: "bad-session-key" });

  const p = pass();
  const a = auth.assert(passChallenge(p));
  for (const len of [0, 32, 33, 36]) {
    const short = hexToBytes(a.authenticatorData).slice(0, len);
    assert.deepEqual(verifyPass(p, signAssertion(short, a.clientDataJSON), passOpts()), { ok: false, reason: "wrong-rp" }, `len ${len}`);
  }
});
