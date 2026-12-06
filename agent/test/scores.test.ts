import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeFunctionResult, namehash, parseAbi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { dnsEncode, resolverAbi } from "@guildhall/ens";
import { ensScores } from "../src/scores.js";

const CERT = "alice.certified.guildhall.eth";
const REGISTRY: Address = "0x00000000000000000000000000000000000000a1";
const RESOLVER: Address = "0x00000000000000000000000000000000000000a2";
const ZERO: Address = "0x0000000000000000000000000000000000000000";

/** A Sepolia stand-in: guild.score text records, the cert registry's resolver, and receipts. */
const textAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);

function stub(o: { score?: string | null; resolver?: Address; status?: "success" | "reverted" } = {}) {
  const scores = new Map<string, string | null>([[CERT, o.score === undefined ? "4" : o.score]]);
  const sent: { to: Address; data: Hex }[] = [];
  const reads: string[] = [];
  /** Values a lagging RPC backend serves instead of the latest, consumed one per read. */
  const stale: string[] = [];
  const pendingWrites = new Map<Hex, { name: string; value: string }>();
  const client = {
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args: unknown[] }) => {
      if (functionName === "findParentRegistry") return REGISTRY;
      if (functionName === "resolve") {
        // ENSIP-10 read on the very resolver the writer targets
        assert.equal(address, o.resolver ?? RESOLVER);
        assert.equal(args[0], dnsEncode(CERT));
        const inner = decodeFunctionData({ abi: textAbi, data: args[1] as Hex });
        assert.deepEqual(inner.args, [namehash(CERT), "guild.score"]);
        reads.push(CERT);
        const value = stale.length ? stale.shift()! : (scores.get(CERT) ?? "");
        return encodeFunctionResult({ abi: textAbi, functionName: "text", result: value });
      }
      if (functionName === "getResolver") {
        assert.equal(args[0], "alice");
        return o.resolver ?? RESOLVER;
      }
      throw new Error(`unexpected ${functionName}`);
    },
    getEnsText: async () => { throw new Error("scores must read from the resolver, not the Universal Resolver"); },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      await new Promise((r) => setTimeout(r, 5));
      const w = pendingWrites.get(hash)!;
      if ((o.status ?? "success") === "success") scores.set(w.name, w.value);
      return { status: o.status ?? "success", transactionHash: hash };
    },
  } as unknown as PublicClient;
  const wallet = {
    account: { address: "0x00000000000000000000000000000000000000d1", type: "local" },
    chain: undefined,
    sendTransaction: async ({ to, data }: { to: Address; data: Hex }) => {
      sent.push({ to, data });
      const { args } = decodeFunctionData({ abi: resolverAbi, data });
      const hash = `0x${String(sent.length).padStart(64, "0")}` as Hex;
      pendingWrites.set(hash, { name: CERT, value: String(args![2]) });
      return hash;
    },
  } as unknown as WalletClient;
  return { client, wallet, scores, sent, reads, stale };
}

test("add reads guild.score, writes score + points with setText on the cert's resolver, and returns the new score", async () => {
  const s = stub();
  const writer = ensScores({ client: s.client, wallet: s.wallet });
  assert.equal(await writer.add(CERT, 3), 7);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]!.to, RESOLVER);
  const { functionName, args } = decodeFunctionData({ abi: resolverAbi, data: s.sent[0]!.data });
  assert.equal(functionName, "setText");
  assert.deepEqual(args, [dnsEncode(CERT), "guild.score", "7"]);
});

test("a cert with no score yet starts from 0", async () => {
  const s = stub({ score: null });
  assert.equal(await ensScores({ client: s.client, wallet: s.wallet }).add(CERT, 2), 2);
});

test("concurrent adds are serialized: the second reads the first one's write", async () => {
  const s = stub();
  const writer = ensScores({ client: s.client, wallet: s.wallet });
  const [a, b] = await Promise.all([writer.add(CERT, 1), writer.add(CERT, 3)]);
  assert.deepEqual([a, b], [5, 8]);
  assert.equal(s.scores.get(CERT), "8");
});

test("a stale read from a lagging RPC backend does not lose earlier points", async () => {
  const s = stub();
  const writer = ensScores({ client: s.client, wallet: s.wallet });
  assert.equal(await writer.add(CERT, 3), 7);
  s.stale.push("4"); // the next read hits a backend that has not seen the write of 7
  assert.equal(await writer.add(CERT, 2), 9);
  assert.equal(s.scores.get(CERT), "9");
});

test("a reverted write, a missing resolver or a non-numeric score throws instead of reporting a score", async () => {
  const reverted = stub({ status: "reverted" });
  await assert.rejects(ensScores({ client: reverted.client, wallet: reverted.wallet }).add(CERT, 1), /reverted/);

  const noResolver = stub({ resolver: ZERO });
  await assert.rejects(ensScores({ client: noResolver.client, wallet: noResolver.wallet }).add(CERT, 1), /resolver/);
  assert.equal(noResolver.sent.length, 0);

  const junk = stub({ score: "lots" });
  await assert.rejects(ensScores({ client: junk.client, wallet: junk.wallet }).add(CERT, 1), /guild.score/);
  assert.equal(junk.sent.length, 0);
});

test("a failed add does not block the next one", async () => {
  const s = stub({ score: "lots" });
  const writer = ensScores({ client: s.client, wallet: s.wallet });
  await assert.rejects(writer.add(CERT, 1));
  s.scores.set(CERT, "1");
  assert.equal(await writer.add(CERT, 1), 2);
});

test("the last-written base can be kept outside the writer (persisted), so a restart still beats a lagging read", async () => {
  const s = stub();
  const kept = new Map<string, number>();
  const memory = { get: (n: string) => kept.get(n), set: (n: string, v: number) => void kept.set(n, v) };
  assert.equal(await ensScores({ client: s.client, wallet: s.wallet, memory }).add(CERT, 3), 7);
  assert.equal(kept.get(CERT), 7);
  // a new writer (a restarted server) with the same memory, and a lagging backend that still serves 4
  s.stale.push("4");
  assert.equal(await ensScores({ client: s.client, wallet: s.wallet, memory }).add(CERT, 2), 9);
});
