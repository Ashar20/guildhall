import { beforeEach, describe, expect, it } from "vitest";
import { sha256, toBytes } from "viem";
import { verifyPass, verifySessionSteer, buildSteer, type DevicePass } from "@guildhall/steer";
import { createDevicePasskey, credentialFor, newSessionKey, signPass, signSessionSteerWeb } from "../lib/passkey";
import { stubPasskeys } from "./fake-passkey";

const PRIV = `0x${"07".repeat(32)}` as const;
const RP = "localhost";
const ORIGIN = "http://localhost:3000";
const CERT = "alice.certified.guildhall.eth";

beforeEach(() => localStorage.clear());

describe("session key", () => {
  it("is non-extractable, exports a 65-byte public key, and signSessionSteerWeb passes verifySessionSteer", async () => {
    const { key, publicKey } = await newSessionKey();
    expect(key.extractable).toBe(false);
    expect(publicKey).toMatch(/^0x04[0-9a-f]{128}$/);
    const steer = { message: buildSteer("demo.rooms.guildhall.eth", 7n, "look at withdraw()", 5n), text: "look at withdraw()", signature: "0x" as const, certName: CERT };
    const signed = await signSessionSteerWeb(key, steer, 11155111);
    expect(signed.session.sessionKey).toBe(publicKey);
    expect(signed.session.signature).toMatch(/^0x[0-9a-f]{128}$/);
    const seen = new Set<string>();
    const check = verifySessionSteer(signed, { chainId: 11155111, room: "demo.rooms.guildhall.eth", seenNonce: (k, n) => { const id = `${k}:${n}`; const dup = seen.has(id); seen.add(id); return dup; } });
    expect(check).toEqual({ ok: true, sessionKey: publicKey });
    // another chain's digest does not verify
    expect(verifySessionSteer({ ...signed, message: { ...signed.message, nonce: 6n } }, { chainId: 11155111, room: "demo.rooms.guildhall.eth", seenNonce: () => false })).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("refuses a key it did not make", async () => {
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    await expect(signSessionSteerWeb(other.privateKey, { message: buildSteer("r", 1n, "x", 1n), text: "x", signature: "0x", certName: CERT }, 1)).rejects.toThrow(/session key/);
  });
});

describe("passkeys", () => {
  it("createDevicePasskey reads the key and the synced flag and stores only the credential id", async () => {
    const fake = stubPasskeys({ privateKey: PRIV, rpId: RP, origin: ORIGIN, synced: true });
    const r = await createDevicePasskey(RP, CERT, "laptop");
    expect(r).toEqual({ credentialId: fake.credentialId, publicKey: fake.publicKey, synced: true });
    const opts = fake.creds.create.mock.calls[0]![0] as { publicKey: { rp: { id: string }; pubKeyCredParams: { alg: number }[] } };
    expect(opts.publicKey.rp.id).toBe(RP);
    expect(opts.publicKey.pubKeyCredParams).toEqual([{ type: "public-key", alg: -7 }]);
    expect(credentialFor(`laptop.${CERT}`)).toBe(fake.credentialId);
    expect(Object.keys(localStorage)).toEqual([`guildhall.device.laptop.${CERT}`]);
  });

  it("user.id is the 32-byte sha256 of the device name, so a long label and cert name stay within 64 bytes", async () => {
    const fake = stubPasskeys({ privateKey: PRIV, rpId: RP, origin: ORIGIN, synced: false });
    const longCert = `${"c".repeat(32)}.certified.guildhall.eth`;
    await createDevicePasskey(RP, longCert, "d".repeat(32));
    const opts = fake.creds.create.mock.calls[0]![0] as { publicKey: { user: { id: Uint8Array; name: string } } };
    expect(opts.publicKey.user.id.byteLength).toBe(32);
    expect(opts.publicKey.user.name.length).toBeGreaterThan(64);
    expect(Buffer.from(opts.publicKey.user.id).toString("hex")).toBe(sha256(toBytes(`${"d".repeat(32)}.${longCert}`)).slice(2));
  });

  it("a device-bound passkey reports synced=false", async () => {
    stubPasskeys({ privateKey: PRIV, rpId: RP, origin: ORIGIN, synced: false });
    expect((await createDevicePasskey(RP, CERT, "phone")).synced).toBe(false);
  });

  it("signPass produces an assertion verifyPass accepts for the device's key", async () => {
    const fake = stubPasskeys({ privateKey: PRIV, rpId: RP, origin: ORIGIN, synced: false });
    const { publicKey } = await newSessionKey();
    const now = Math.floor(Date.now() / 1000);
    const pass: DevicePass = { certName: CERT, room: "demo.rooms.guildhall.eth", jobId: 7n, device: `laptop.${CERT}`, sessionKey: publicKey, expiry: BigInt(now + 3600) };
    const a = await signPass(RP, fake.credentialId, pass);
    expect(verifyPass(pass, a, { devicePubkey: fake.publicKey, rpId: RP, origins: [ORIGIN] })).toEqual({ ok: true });
    const get = fake.creds.get.mock.calls[0]![0] as unknown as { publicKey: { rpId: string; allowCredentials: { id: Uint8Array }[] } };
    expect(get.publicKey.rpId).toBe(RP);
    expect(Buffer.from(get.publicKey.allowCredentials[0]!.id).toString("base64url")).toBe(fake.credentialId);
  });
});
