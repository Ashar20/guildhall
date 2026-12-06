import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { secp256k1, schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { evmAddressFromPubKey } from "@tachibtc/tachi-sdk-ts";
import { agentAddress, evenY, loadAgentKeys, newAgentKey, saveAgentKey } from "../src/agent-keys.js";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const isEven = (k: Hex) => secp256k1.getPublicKey(hexToBytes(k), true)[0] === 0x02;
const hex32 = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;

test("evenY returns the same x-only pubkey with an even-Y point", () => {
  let sawOdd = false;
  for (let i = 1; i <= 20; i++) {
    const k = hex32(BigInt(i) * 0x1234567890abcdefn);
    sawOdd ||= !isEven(k);
    const e = evenY(k);
    assert.ok(isEven(e));
    assert.equal(bytesToHex(schnorr.getPublicKey(hexToBytes(e))), bytesToHex(schnorr.getPublicKey(hexToBytes(k))));
    if (isEven(k)) assert.equal(e, k);
    else assert.equal(BigInt(e), N - BigInt(k));
  }
  assert.ok(sawOdd, "sample should include an odd-Y key");
});

test("newAgentKey is even-Y and its address equals the Tachi address", () => {
  for (let i = 0; i < 10; i++) {
    const k = newAgentKey();
    assert.match(k, /^0x[0-9a-f]{64}$/);
    assert.ok(isEven(k));
    const xonly = schnorr.getPublicKey(hexToBytes(k));
    assert.equal(agentAddress(k).toLowerCase(), String(evmAddressFromPubKey(xonly)).toLowerCase());
  }
});

test("saveAgentKey writes 0600, merges, and refuses a different key for an existing name", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "keys-")), "sub", "agent-keys.json");
  assert.deepEqual(await loadAgentKeys(file), {});
  const k1 = newAgentKey(), k2 = newAgentKey();
  await saveAgentKey("a.agent.eth", { key: k1, generation: 0 }, file);
  await saveAgentKey("b.agent.eth", { key: k2, parent: "a.agent.eth", generation: 1 }, file);
  await saveAgentKey("a.agent.eth", { key: k1, generation: 0 }, file);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const store = await loadAgentKeys(file);
  assert.deepEqual(Object.keys(store).sort(), ["a.agent.eth", "b.agent.eth"]);
  assert.equal(store["b.agent.eth"]!.parent, "a.agent.eth");
  await assert.rejects(
    saveAgentKey("a.agent.eth", { key: k2, generation: 0 }, file),
    (e: Error) => !e.message.includes(k1) && !e.message.includes(k2),
  );
  assert.equal((await loadAgentKeys(file))["a.agent.eth"]!.key, k1);
});

test("a corrupt store file makes load and save throw, and the file is left unchanged", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "keys-")), "agent-keys.json");
  await writeFile(file, '{"a.agent.eth": {"key": "0xdeadbeef');
  const before = await readFile(file, "utf8");
  await assert.rejects(loadAgentKeys(file), (e: Error) => e.message.includes(file) && !e.message.includes("deadbeef"));
  await assert.rejects(saveAgentKey("b.agent.eth", { key: newAgentKey(), generation: 0 }, file), /not valid JSON/);
  assert.equal(await readFile(file, "utf8"), before);
});

// --- encryption at rest ---
import { migrateAgentKeys, assertKeyStoreEncrypted } from "../src/agent-keys.js";

async function withPass<T>(pass: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.AGENT_KEYS_PASSPHRASE;
  if (pass === undefined) delete process.env.AGENT_KEYS_PASSPHRASE;
  else process.env.AGENT_KEYS_PASSPHRASE = pass;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AGENT_KEYS_PASSPHRASE;
    else process.env.AGENT_KEYS_PASSPHRASE = prev;
  }
}
const tmpFile = async () => path.join(await mkdtemp(path.join(tmpdir(), "keys-")), "agent-keys.json");

test("encrypted round trip: file is an envelope with no plaintext key, mode 0600", async () => {
  const file = await tmpFile();
  const k = newAgentKey();
  await withPass("correct horse", async () => {
    await saveAgentKey("a.agent.eth", { key: k, generation: 0 }, file);
    const raw = await readFile(file, "utf8");
    const env = JSON.parse(raw);
    assert.equal(env.v, 1);
    assert.equal(env.kdf, "scrypt");
    for (const f of ["salt", "n", "r", "p", "iv", "tag", "ct"]) assert.ok(f in env, f);
    assert.ok(!raw.includes(k.slice(2)) && !raw.includes("a.agent.eth"));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await loadAgentKeys(file))["a.agent.eth"]!.key, k);
  });
});

test("plaintext file + passphrase: load works, next save encrypts; migrateAgentKeys encrypts in place", async () => {
  const file = await tmpFile();
  const k1 = newAgentKey(), k2 = newAgentKey();
  await withPass(undefined, () => saveAgentKey("a.agent.eth", { key: k1, generation: 0 }, file));
  assert.ok(JSON.parse(await readFile(file, "utf8"))["a.agent.eth"]);
  await withPass("pw", async () => {
    assert.equal((await loadAgentKeys(file))["a.agent.eth"]!.key, k1);
    await assert.rejects(assertKeyStoreEncrypted(file), /npm run keys:encrypt/);
    await saveAgentKey("b.agent.eth", { key: k2, generation: 0 }, file);
    assert.equal(JSON.parse(await readFile(file, "utf8")).v, 1);
    await assertKeyStoreEncrypted(file);
    assert.deepEqual(Object.keys(await loadAgentKeys(file)).sort(), ["a.agent.eth", "b.agent.eth"]);
  });
  const f2 = await tmpFile();
  await withPass(undefined, () => saveAgentKey("c.agent.eth", { key: k1, generation: 0 }, f2));
  await withPass("pw", async () => {
    assert.equal(await migrateAgentKeys(f2), 1);
    assert.equal(JSON.parse(await readFile(f2, "utf8")).v, 1);
    assert.equal((await stat(f2)).mode & 0o777, 0o600);
  });
  await withPass(undefined, () => assert.rejects(migrateAgentKeys(f2), /AGENT_KEYS_PASSPHRASE/));
});

test("wrong passphrase and missing passphrase give clear errors without echoing contents", async () => {
  const file = await tmpFile();
  const k = newAgentKey();
  await withPass("right", () => saveAgentKey("a.agent.eth", { key: k, generation: 0 }, file));
  await withPass("wrong", () =>
    assert.rejects(loadAgentKeys(file), (e: Error) => /wrong AGENT_KEYS_PASSPHRASE/.test(e.message) && !e.message.includes(k)),
  );
  await withPass(undefined, async () => {
    await assert.rejects(loadAgentKeys(file), (e: Error) => /AGENT_KEYS_PASSPHRASE/.test(e.message) && /encrypted/.test(e.message));
    await assert.rejects(saveAgentKey("b.agent.eth", { key: k, generation: 0 }, file), /AGENT_KEYS_PASSPHRASE/);
  });
});

test("tampering with ct is detected", async () => {
  const file = await tmpFile();
  await withPass("pw", async () => {
    await saveAgentKey("a.agent.eth", { key: newAgentKey(), generation: 0 }, file);
    const env = JSON.parse(await readFile(file, "utf8"));
    const ct = Buffer.from(env.ct, "base64");
    ct[0] ^= 1;
    env.ct = ct.toString("base64");
    await writeFile(file, JSON.stringify(env));
    await assert.rejects(loadAgentKeys(file), /wrong AGENT_KEYS_PASSPHRASE or the file was tampered/);
  });
});

test("assertKeyStoreEncrypted needs a passphrase", async () => {
  const file = await tmpFile();
  await withPass(undefined, () => assert.rejects(assertKeyStoreEncrypted(file), /AGENT_KEYS_PASSPHRASE/));
  await withPass("pw", () => assertKeyStoreEncrypted(file)); // no file yet: fine
});
