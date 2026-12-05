import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Address, Hex } from "viem";
import type { AcceptLead, CreateJobReq, PermitSig } from "@guildhall/steer";

export type RoomEvent = { type: string; at: number; [k: string]: unknown };
export type Application = { certName: string; wallet: Address; at: number; status: "pending" | "approved" | "declined" };
export type PendingJob = {
  roomNode: Hex; room: string; req: CreateJobReq; clientSig: Hex; permit: PermitSig; leadAddress: Address; createdAt: number;
};
/**
 * A proven finding in a room (persisted, so credits survive a restart). `via`/`steerer`: proven
 * through that member's steer (creditable); absent: the agent proved it on its own. `duplicateOf`:
 * a steer finding the agent had already proven in this job (see findings.ts), not creditable.
 * `credited`: the lead's credit for it was relayed; a finding is credited at most once.
 */
export type ProvenFinding = {
  id: string; jobId: string; title: string; severity: string; fn: string; key: string; at: number;
  via?: string; steerer?: Address; duplicateOf?: string; credited?: { points: number; tx: string };
};
/** An agent feedback the server relayed to AgentRegistry (giveFeedbackBySig); one per (job, party). */
export type AgentFeedback = { agentId: string; jobId: string; from: Address; score: number; uri: string; tx: string; at: number };
/**
 * The room's latest finished job (approved or rejected), its lead at release (who may rate, with the client)
 * and its agent owner (whose agent is rated; a later draft overwrites RoomState.agentOwner). agentOwner is
 * absent for jobs finished before it was recorded.
 */
export type FinishedJob = { jobId: string; lead: Address; outcome: "approved" | "rejected"; agentOwner?: Address; agentName?: string };

/** A candidate lead's signed AcceptLead, waiting for the client's SetEvaluator (lead.change). */
export type LeadOffer = { lead: Address; accept: AcceptLead; leadSig: Hex; at: number };
export type RoomState = {
  name: string; jobId?: string; target?: string; paused: boolean;
  client?: Address; evaluator?: Address;
  /** The posted job's amount (TestUSD units), kept after the draft is funded for the home list. */
  reward?: bigint;
  /** The posted job's lead fee (bps), kept after funding: a replacement lead's AcceptLead must match it. */
  leadBps?: number;
  /** The posted job's agent owner: never a lead (the escrow would revert with RoleConflict). */
  agentOwner?: Address;
  /** ENS name of the registry agent that owns `agentOwner`, set at draft when the server reads the registry. */
  agentName?: string;
  /** Signed offers from candidate leads (latest per lead); cleared when the lead changes. */
  leadOffers?: LeadOffer[];
  /** The posted job's escrow deadline (unix s): after it anyone may trigger refundExpired. */
  deadline?: bigint;
  /** Proven findings of every job run in this room. */
  findings?: ProvenFinding[];
  /** Set by the release: the job its client and lead may now rate. */
  finished?: FinishedJob;
  /** Agent feedback relayed for this room's jobs. */
  feedback?: AgentFeedback[];
  history: RoomEvent[]; applications: Application[]; pending?: PendingJob; presence: Address[];
};

/** A certification the room server has verified in ENS (POST /certs), keyed by wallet. */
export type CertRecord = { certName: string; address: Address; at: number };

// bigint is not JSON-native (CreateJobReq / PermitSig carry bigints): tag them.
const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? { $bigint: v.toString() } : v);
const reviver = (_k: string, v: unknown) => {
  if (v && typeof v === "object" && "$bigint" in v && typeof (v as { $bigint: unknown }).$bigint === "string") {
    return BigInt((v as { $bigint: string }).$bigint);
  }
  return v;
};

let tmpSeq = 0;

export const ROOM_STORE_FILE = path.resolve(process.env.ROOM_STORE_FILE ?? path.join(import.meta.dirname, "../rooms.json"));

export function createStore(file: string, historyLimit = 500) {
  let rooms = new Map<string, RoomState>();
  let certs = new Map<string, CertRecord>();
  /** Faucet: wallet (lowercase) -> when it was last minted to (ms). Persisted so a restart doesn't reset cooldowns. */
  let faucet = new Map<string, number>();

  const room = (name: string): RoomState => {
    let r = rooms.get(name);
    if (!r) {
      r = { name, paused: false, history: [], applications: [], presence: [] };
      rooms.set(name, r);
    }
    return r;
  };

  const push = (name: string, e: RoomEvent): RoomEvent => {
    const r = room(name);
    r.history.push(e);
    if (r.history.length > historyLimit) r.history.splice(0, r.history.length - historyLimit);
    return e;
  };

  // Saves run one at a time; each snapshots state when it runs, so the last one wins.
  let chain: Promise<void> = Promise.resolve();
  const save = (): Promise<void> => {
    const run = chain.then(doSave);
    chain = run.catch(() => {});
    return run;
  };

  const doSave = async (): Promise<void> => {
    const data = { rooms: [...rooms.values()].map(({ presence: _p, ...rest }) => rest), certs: [...certs.values()], faucet: Object.fromEntries(faucet) };
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(data, replacer));
    await rename(tmp, file);
  };

  const load = async (): Promise<void> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    type Saved = { rooms: Omit<RoomState, "presence">[]; certs: CertRecord[]; faucet?: Record<string, number> };
    let data: Saved;
    try {
      const raw = JSON.parse(text, reviver) as unknown;
      // Files from before certs were stored are a bare array of rooms.
      data = Array.isArray(raw) ? { rooms: raw, certs: [] } : (raw as Saved);
      if (!Array.isArray(data?.rooms) || !Array.isArray(data.certs)) throw new Error("expected { rooms: [], certs: [] }");
    } catch (e) {
      throw new Error(`room store ${file} is corrupt: ${(e as Error).message}`);
    }
    rooms = new Map(data.rooms.map((r) => [r.name, { ...r, presence: [] }]));
    certs = new Map(data.certs.map((c) => [c.address.toLowerCase(), c]));
    faucet = new Map(Object.entries(data.faucet ?? {}));
  };

  const has = (name: string): boolean => rooms.has(name);
  const list = (): RoomState[] => [...rooms.values()];

  const setCert = (c: CertRecord): void => void certs.set(c.address.toLowerCase(), c);
  const certOf = (address: string): CertRecord | undefined => certs.get(address.toLowerCase());
  const faucetAt = (address: string): number | undefined => faucet.get(address.toLowerCase());
  const setFaucetAt = (address: string, at: number): void => void faucet.set(address.toLowerCase(), at);

  return { room, has, list, push, save, load, setCert, certOf, faucetAt, setFaucetAt };
}

export type Store = ReturnType<typeof createStore>;
