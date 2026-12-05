import { explorers } from "./config";

/** GET /stats on the room server (agent/src/room-server.ts). */
export type Stats = {
  rooms: number;
  open: number;
  paidOut: number;
  steerers: number;
  proven: number;
  credited: number;
  agents: number;
  /** The latest paid-out job, with whichever tx hashes the server recorded. */
  lastRun?: { room: string; jobId: string; fundTx?: string; creditTx?: string; releaseTx?: string };
};

const COUNTS = ["rooms", "open", "paidOut", "steerers", "proven", "credited", "agents"] as const;
const TIMEOUT_MS = 3000;

/** The room server's numbers, or null when it is unconfigured, down, slow (> 3 s) or answers non-200. */
export async function fetchStats(base?: string): Promise<Stats | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    // Only the room server is needed here: getConfig() would demand all nine variables. Literal access, so Next inlines it.
    const server = base ?? process.env.NEXT_PUBLIC_ROOM_SERVER;
    if (!server) return null;
    const root = server.replace(/\/+$/, "");
    const res = await fetch(`${root}/stats`, { signal: ctl.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as Stats;
    if (!body || COUNTS.some((k) => typeof body[k] !== "number")) return null;
    return body;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const hex = (h: string) => (h.startsWith("0x") ? h : `0x${h}`);

/** A Sepolia tx (ENS writes: rooms, certs, member names, guild.score). */
export const sepoliaTxUrl = (tx: string) => `${explorers().sepolia}/tx/${hex(tx)}`;
/**
 * The GuildEscrowRelay's page on the Tachi Signet explorer. Escrow funding, credit (creditBySig) and
 * release are all sent to the relay, and the explorer has no per-tx page for EVM txs (/tx/<hash> and
 * /evm/tx/<hash> are "not found"); its address page lists every tx by hash. Null when
 * NEXT_PUBLIC_ESCROW_RELAY is unset: read on its own (not through getConfig, which needs every
 * variable) so the landing can link proofs with only this one set.
 */
export function tachiRelayUrl(): string | null {
  const relay = process.env.NEXT_PUBLIC_ESCROW_RELAY;
  return relay ? `${explorers().tachi}/evm/address/${relay}` : null;
}

/**
 * The AgentRegistry's page on the Tachi Signet explorer (agent feedback, giveFeedbackBySig, is sent there;
 * the page lists its txs by hash, as for the relay). Null when NEXT_PUBLIC_AGENT_REGISTRY is unset.
 */
export function tachiRegistryUrl(): string | null {
  const registry = process.env.NEXT_PUBLIC_AGENT_REGISTRY;
  return registry ? `${explorers().tachi}/evm/address/${registry}` : null;
}
