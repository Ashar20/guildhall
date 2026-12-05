import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PublicClient, WalletClient } from "viem";
import { ensAgentRecords, fakeAgentRecords } from "../src/agent-records.js";
import { agentAddress } from "../src/agent-keys.js";

const NAME = "a1.agents.guildhall.eth";
const KEY = `0x${"11".repeat(32)}` as const;
// any client call means something would have been sent or read: the checks must run first
const client = new Proxy({}, { get() { throw new Error("client must not be touched"); } }) as unknown as PublicClient;

test("write refuses a key outside guild.jobs/findings/rating without sending", async () => {
  const w = ensAgentRecords({ client, keys: { [NAME]: { key: KEY, generation: 0 } } });
  await assert.rejects(w.write(NAME, [["guild.jobs", "1"], ["guild.status", "retired"]]), /not a record an agent may write/);
  await assert.rejects(fakeAgentRecords().write(NAME, [["description", "x"]]), /not a record/);
});

test("write refuses an agent with no key", async () => {
  const w = ensAgentRecords({ client, keys: {} });
  assert.equal(await w.keyAddress(NAME), undefined);
  await assert.rejects(w.write(NAME, [["guild.jobs", "1"]]), /no key for a1\.agents\.guildhall\.eth/);
});

test("write sends one setText per record from the agent's wallet; a reverted receipt throws", async () => {
  const sent: { to: string; data: string }[] = [];
  const statuses = ["success", "reverted"];
  const stub = {
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "findParentRegistry" ? "0x00000000000000000000000000000000000000a1" : "0x00000000000000000000000000000000000000b2",
    waitForTransactionReceipt: async () => ({ status: statuses.shift() }),
  } as unknown as PublicClient;
  const wallet = {
    account: { address: "0x0000000000000000000000000000000000000001" },
    sendTransaction: async (tx: { to: string; data: string }) => { sent.push(tx); return `0xhash${sent.length}`; },
  } as unknown as WalletClient;
  const w = ensAgentRecords({ client: stub, keys: { [NAME]: { key: KEY, generation: 0 } }, wallet: () => wallet });
  assert.deepEqual(await w.write(NAME, [["guild.jobs", "1"]]), ["0xhash1"]);
  assert.equal(sent[0]!.to, "0x00000000000000000000000000000000000000b2");
  await assert.rejects(w.write(NAME, [["guild.jobs", "2"]]), /reverted/);
});

test("keyAddress is the address of the stored key", async () => {
  const w = ensAgentRecords({ client, keys: { [NAME]: { key: KEY, generation: 1 } } });
  assert.equal(await w.keyAddress(NAME), agentAddress(KEY));
});

async function keyFile(store: unknown) {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "agent-keys-")), "agent-keys.json");
  if (store !== undefined) await writeFile(file, typeof store === "string" ? store : JSON.stringify(store));
  return file;
}

test("a key added to the key store file after construction is found on the next lookup (after the throttle)", async () => {
  const file = await keyFile({});
  let t = 0;
  const w = ensAgentRecords({ client, keys: {}, keysFile: file, now: () => t });
  t = 5_000;
  assert.equal(await w.keyAddress(NAME), undefined);
  await writeFile(file, JSON.stringify({ [NAME]: { key: KEY, parent: "audit.agents.guildhall.eth", generation: 2 } }));
  t = 10_000;
  assert.equal(await w.keyAddress(NAME), agentAddress(KEY));
});

test("with no keys given, the first lookup reads the key store file; a missing file means no keys", async () => {
  const file = await keyFile({ [NAME]: { key: KEY, generation: 1 } });
  const w = ensAgentRecords({ client, keysFile: file, now: () => 0 });
  assert.equal(await w.keyAddress(NAME), agentAddress(KEY));
  const none = ensAgentRecords({ client, keysFile: path.join(path.dirname(file), "missing.json"), now: () => 0 });
  assert.equal(await none.keyAddress(NAME), undefined);
});

test("a miss repeated within the throttle window does not re-read the file", async () => {
  const file = await keyFile({});
  let t = 0;
  let reads = 0;
  const w = ensAgentRecords({
    client, keys: {}, keysFile: file, now: () => t,
    load: async (f) => { reads++; const { loadAgentKeys } = await import("../src/agent-keys.js"); return loadAgentKeys(f); },
  });
  t = 6_000;
  assert.equal(await w.keyAddress(NAME), undefined);
  assert.equal(reads, 1);
  await writeFile(file, JSON.stringify({ [NAME]: { key: KEY, generation: 1 } }));
  t = 9_000; // 3 s after the last read
  assert.equal(await w.keyAddress(NAME), undefined);
  assert.equal(await w.keyAddress("other.agents.guildhall.eth"), undefined);
  assert.equal(reads, 1);
  t = 11_000;
  assert.equal(await w.keyAddress(NAME), agentAddress(KEY));
  assert.equal(reads, 2);
});

test("a corrupt key store file keeps the old keys and warns without its contents", async () => {
  const file = await keyFile({});
  let t = 0;
  const other = "a2.agents.guildhall.eth";
  const w = ensAgentRecords({ client, keys: { [NAME]: { key: KEY, generation: 1 } }, keysFile: file, now: () => t });
  await writeFile(file, `{"secret-looking-${"ab".repeat(8)}": `);
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
  try {
    t = 10_000;
    assert.equal(await w.keyAddress(other), undefined);
  } finally {
    console.warn = orig;
  }
  assert.equal(await w.keyAddress(NAME), agentAddress(KEY));
  assert.equal(warned.length, 1);
  assert.doesNotMatch(warned[0]!, /secret-looking|abab/);
});
