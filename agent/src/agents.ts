/**
 * Agent discovery (Tachi's "discover & hire" step): the AgentRegistry on Tachi emits
 * AgentRegistered(agentId, owner, node, ensName, capability, endpoint); its strings live only in
 * events. SDK 0.3.0 has no log query, but the daemon serves
 * `GET /tachi_evmLogs?address&topic0&from_height&to_height` (at most 2000 blocks per call; it reports
 * `scanned_to` = to_height even past the tip, so ranges are clamped to the tip from /tachi_status).
 *
 * `agentDirectory` scans from the registry's deploy height once, then only new blocks on each call.
 */
import { decodeEventLog, encodeEventTopics, parseAbi, type Address, type Hex } from "viem";

export const agentRegistryAbi = parseAbi([
  "event AgentRegistered(uint256 indexed agentId, address indexed owner, bytes32 indexed node, string ensName, string capability, string endpoint)",
]);
const REGISTERED = encodeEventTopics({ abi: agentRegistryAbi, eventName: "AgentRegistered" })[0] as Hex;

/** The daemon's widest log query. */
export const MAX_LOG_RANGE = 2000;

export type EvmLog = { address: string; topics: string[]; data: string; height: number; tx_hash: string; log_index: number; tx_index?: number };
export type LogQuery = { address: Address; topic0: Hex; fromHeight: number; toHeight: number };

export interface LogSource {
  latestHeight(): Promise<number>;
  /** Logs in [fromHeight, toHeight]; when `truncated`, everything up to `scannedTo` was returned. */
  logs(q: LogQuery): Promise<{ logs: EvmLog[]; scannedTo: number; truncated: boolean }>;
}

export type AgentEntry = { agentId: bigint; owner: Address; node: Hex; ensName: string; capability: string; endpoint: string };
export type AgentDirectory = { list(): Promise<AgentEntry[]> };

/** Raw HTTP against the Tachi daemon (no keys involved). */
export function tachiLogSource(baseUrl: string, fetchImpl: typeof fetch = fetch): LogSource {
  const base = baseUrl.replace(/\/+$/, "");
  async function get<T>(path: string): Promise<T> {
    const res = await fetchImpl(`${base}${path}`);
    if (!res.ok) throw new Error(`Tachi ${path.split("?")[0]} ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return (await res.json()) as T;
  }
  return {
    async latestHeight() {
      const s = await get<{ result: { sync_info: { latest_block_height: string } } }>("/tachi_status");
      return Number(s.result.sync_info.latest_block_height);
    },
    async logs(q) {
      const qs = `address=${q.address}&topic0=${q.topic0}&from_height=${q.fromHeight}&to_height=${q.toHeight}`;
      const r = await get<{ logs: EvmLog[] | null; scanned_to: number; truncated: boolean }>(`/tachi_evmLogs?${qs}`);
      return { logs: r.logs ?? [], scannedTo: r.scanned_to, truncated: r.truncated };
    },
  };
}

export function agentDirectory(o: { source: LogSource; registry: Address; fromHeight: number }): AgentDirectory {
  const agents = new Map<bigint, AgentEntry>();
  let next = Math.max(1, o.fromHeight);
  let running: Promise<AgentEntry[]> | undefined;

  function add(log: EvmLog) {
    const { args } = decodeEventLog({ abi: agentRegistryAbi, eventName: "AgentRegistered", topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex });
    agents.set(args.agentId, { ...args });
  }

  async function scan(): Promise<AgentEntry[]> {
    const tip = await o.source.latestHeight();
    while (next <= tip) {
      const toHeight = Math.min(tip, next + MAX_LOG_RANGE - 1);
      const r = await o.source.logs({ address: o.registry, topic0: REGISTERED, fromHeight: next, toHeight });
      for (const log of r.logs) add(log);
      if (r.scannedTo < next) throw new Error(`tachi_evmLogs made no progress at height ${next}`);
      next = Math.min(r.scannedTo, toHeight) + 1;
    }
    return [...agents.values()].sort((a, b) => (a.agentId < b.agentId ? -1 : 1));
  }

  return {
    // One scan at a time; concurrent callers share it.
    list() {
      running ??= scan().finally(() => { running = undefined; });
      return running;
    },
  };
}
