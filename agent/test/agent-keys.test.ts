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
