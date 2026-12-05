import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from "viem";
import { namehash } from "viem/ens";
import { agentDirectory, agentRegistryAbi, tachiLogSource, type EvmLog, type LogSource } from "../src/agents.js";

const REGISTRY: Address = "0x00000000000000000000000000000000000a6e01";
const OWNER: Address = "0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5";
const TOPIC0 = encodeEventTopics({ abi: agentRegistryAbi, eventName: "AgentRegistered" })[0] as Hex;

function registered(agentId: bigint, height: number, ensName = "audit.agents.guildhall.eth"): EvmLog {
  const topics = encodeEventTopics({ abi: agentRegistryAbi, eventName: "AgentRegistered", args: { agentId, owner: OWNER, node: namehash(ensName) } }) as Hex[];
  const data = encodeAbiParameters([{ type: "string" }, { type: "string" }, { type: "string" }], [ensName, "security-review", "https://agent.test/a2a"]);
  return { address: REGISTRY, topics, data, height, tx_hash: "ab".repeat(32), log_index: 0, tx_index: 0 };
}

/** Logs at fixed heights; `cap` truncates a response after that many logs (like the daemon's own cap). */
function stubSource(logs: EvmLog[], latest: number, cap = Infinity) {
  const queries: { fromHeight: number; toHeight: number }[] = [];
  const src: LogSource & { latest: number } = {
    latest,
    async latestHeight() { return src.latest; },
    async logs(q) {
      assert.equal(q.address, REGISTRY);
      assert.equal(q.topic0, TOPIC0);
      assert.ok(q.toHeight - q.fromHeight + 1 <= 2000, "range is at most 2000 blocks");
      assert.ok(q.toHeight <= src.latest, "never asks past the tip (the daemon reports scanned_to = to_height)");
      queries.push({ fromHeight: q.fromHeight, toHeight: q.toHeight });
      const hits = logs.filter((l) => l.height >= q.fromHeight && l.height <= q.toHeight);
      if (hits.length > cap) return { logs: hits.slice(0, cap), scannedTo: hits[cap - 1]!.height, truncated: true };
      return { logs: hits, scannedTo: q.toHeight, truncated: false };
    },
  };
  return { src, queries };
}

test("agentDirectory decodes AgentRegistered logs from the deploy height to the tip, in 2000-block ranges", async () => {
  const { src, queries } = stubSource([registered(1n, 1_100), registered(2n, 4_500, "b.agents.guildhall.eth")], 5_000);
  const dir = agentDirectory({ source: src, registry: REGISTRY, fromHeight: 1_000 });
  const agents = await dir.list();
  assert.deepEqual(queries, [
    { fromHeight: 1_000, toHeight: 2_999 },
    { fromHeight: 3_000, toHeight: 4_999 },
    { fromHeight: 5_000, toHeight: 5_000 },
  ]);
  assert.deepEqual(agents, [
    { agentId: 1n, owner: OWNER, node: namehash("audit.agents.guildhall.eth"), ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "https://agent.test/a2a" },
    { agentId: 2n, owner: OWNER, node: namehash("b.agents.guildhall.eth"), ensName: "b.agents.guildhall.eth", capability: "security-review", endpoint: "https://agent.test/a2a" },
  ]);
});

test("agentDirectory scans only new blocks on the next call, and follows truncated responses", async () => {
  const logs = [registered(1n, 10), registered(2n, 11)];
  const { src, queries } = stubSource(logs, 20, 1);
  const dir = agentDirectory({ source: src, registry: REGISTRY, fromHeight: 5 });
  assert.equal((await dir.list()).length, 2);
  assert.deepEqual(queries, [
    { fromHeight: 5, toHeight: 20 }, // truncated after the log at 10
    { fromHeight: 11, toHeight: 20 },
  ]);
  queries.length = 0;
  logs.push(registered(3n, 25));
  src.latest = 30;
  assert.deepEqual((await dir.list()).map((a) => a.agentId), [1n, 2n, 3n]);
  assert.deepEqual(queries, [{ fromHeight: 21, toHeight: 30 }]);
});

test("tachiLogSource calls GET /tachi_evmLogs with address, topic0 and the height range; the tip from /tachi_status", async () => {
  const urls: string[] = [];
  const fetchStub = (async (url: string) => {
    urls.push(url);
    if (url.includes("/tachi_status")) return new Response(JSON.stringify({ result: { sync_info: { latest_block_height: "2086285" } } }));
    return new Response(JSON.stringify({ logs: [registered(1n, 7)], scanned_to: 9, truncated: false }));
  }) as typeof fetch;
  const src = tachiLogSource("https://rpc.test/", fetchStub);
  assert.equal(await src.latestHeight(), 2086285);
  const out = await src.logs({ address: REGISTRY, topic0: TOPIC0, fromHeight: 1, toHeight: 9 });
  assert.equal(urls[0], "https://rpc.test/tachi_status");
  assert.equal(urls[1], `https://rpc.test/tachi_evmLogs?address=${REGISTRY}&topic0=${TOPIC0}&from_height=1&to_height=9`);
  assert.equal(out.scannedTo, 9);
  assert.equal(out.truncated, false);
  assert.equal(out.logs.length, 1);
});

test("tachiLogSource surfaces the daemon's error text", async () => {
  const src = tachiLogSource("https://rpc.test", (async () => new Response("range is at most 2000 blocks", { status: 400 })) as typeof fetch);
  await assert.rejects(src.logs({ address: REGISTRY, topic0: TOPIC0, fromHeight: 1, toHeight: 5000 }), /range is at most 2000 blocks/);
});
