import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Address, Hex } from "viem";
import type { AcceptLead, CreateJobReq, PermitSig } from "@guildhall/steer";

export type RoomEvent = { type: string; at: number; [k: string]: unknown };
/** declinedFor: the room's job id when it was declined ("" before any job); the steerer may apply again in a new job. */
export type Application = { certName: string; wallet: Address; at: number; status: "pending" | "approved" | "declined"; declinedFor?: string };
export type PendingJob = {
  roomNode: Hex; room: string; req: CreateJobReq; clientSig: Hex; permit: PermitSig; leadAddress: Address; createdAt: number;
};
/**
 * A proven finding in a room (persisted, so credits survive a restart). `via`/`steerer`: proven
 * through that member's steer (creditable); absent: the agent proved it on its own. `duplicateOf`:
 * a steer finding the agent had already proven in this job (see findings.ts), not creditable.
 * `credited`: the lead's credit for it was relayed; a finding is credited at most once.
 * `attested`: the points of the first credit the server co-signed (CreditAttest) for it. An attempt that
 * timed out may still land, so later attempts must carry the same points: whatever lands, the points match.
 */
export type ProvenFinding = {
  id: string; jobId: string; title: string; severity: string; fn: string; key: string; at: number;
  via?: string; steerer?: Address; duplicateOf?: string; credited?: { points: number; tx: string };
  attested?: { points: number };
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

/**
 * A live device session (room-server.ts): one per (room, certName), keyed "room|certName". Keys are lowercase
 * hex. Persisted so a restart neither ends live sessions nor forgets which session keys were retired.
 */
export type DeviceSession = {
  room: string;
  certName: string;
  device: string;
  /** The cert name's address (its holder) when the pass was accepted: the steers' signer. */
  steerer: Address;
  /** The device's passkey that signed the pass. */
  pubkey: Hex;
  sessionKey: Hex;
  jobId: string;
  /** unix seconds */
  expiry: bigint;
  synced: boolean;
  /** ms, when the device was last read from ENS */
  checkedAt: number;
};
/** A session key that was replaced, expired or revoked ("room|sessionKey"): its pass can't start it again until `expiry` (unix s). */
export type RetiredKey = { expiry: bigint; certName: string };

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

/** How long the score writer's last-written floor holds (store.scoreWritten). */
export const SCORE_FLOOR_MS = 3600_000;

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
/** A restored device session with every field the server reads. */
function isSession(v: unknown): v is DeviceSession {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return str(s.room) && str(s.certName) && str(s.device) && str(s.steerer) && str(s.pubkey) && str(s.sessionKey) &&
    typeof s.jobId === "string" && typeof s.expiry === "bigint" && typeof s.synced === "boolean" && typeof s.checkedAt === "number";
}

export const ROOM_STORE_FILE = path.resolve(process.env.ROOM_STORE_FILE ?? path.join(import.meta.dirname, "../rooms.json"));

export function createStore(file: string, historyLimit = 500) {
  let rooms = new Map<string, RoomState>();
  let certs = new Map<string, CertRecord>();
  /** Faucet: wallet (lowercase) -> when it was last minted to (ms). Persisted so a restart doesn't reset cooldowns. */
  let faucet = new Map<string, number>();
  // The containers below are handed out by reference (the room server keeps them); load() refills them in place.
  /** Faucet: attempt times (ms) of recent mints, for the hourly cap. */
  const mints: number[] = [];
  /**
   * Score writer: cert name -> the last guild.score this server wrote and when (a floor against lagging reads). The
   * floor lasts SCORE_FLOOR_MS (far longer than any RPC lag), so an operator's later correction of guild.score sticks.
   */
  const scores = new Map<string, { score: number; at: number }>();
  /** Replay guards: "<kind>:<signer>:<nonce>" -> the message's expiry (unix s); kept until then. */
  const nonces = new Map<string, number>();
  const sessions = new Map<string, DeviceSession>();
  const retired = new Map<string, RetiredKey>();
  /** cert name -> when (ms) its last device was removed: its wallet steers stay refused for the cooldown after it. */
  const removedAt = new Map<string, number>();
  /** device name -> when (ms) it was added (the DeviceAdded block time, else first seen by the server): its activation delay counts from it. */
  const addedAt = new Map<string, number>();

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
    const data = {
      rooms: [...rooms.values()].map(({ presence: _p, ...rest }) => rest), certs: [...certs.values()], faucet: Object.fromEntries(faucet),
      faucetMints: mints, scores: Object.fromEntries(scores), sessions: [...sessions], retiredKeys: [...retired], nonces: [...nonces],
      deviceRemovedAt: [...removedAt], deviceAddedAt: [...addedAt],
    };
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(data, replacer));
    await rename(tmp, file);
  };

  /** Reads the file. `nowMs` prunes what has expired: mints older than an hour, sessions and retired keys past their expiry. */
  const load = async (nowMs = Date.now()): Promise<void> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    type Saved = {
      rooms: Omit<RoomState, "presence">[]; certs: CertRecord[]; faucet?: Record<string, number>;
      faucetMints?: number[]; scores?: Record<string, { score: number; at: number }>; sessions?: [string, DeviceSession][];
      retiredKeys?: [string, RetiredKey][]; nonces?: [string, number][];
      deviceRemovedAt?: [string, number][]; deviceAddedAt?: [string, number][];
    };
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
    const nowS = BigInt(Math.floor(nowMs / 1000));
    mints.splice(0, mints.length, ...(data.faucetMints ?? []).filter((t) => typeof t === "number" && nowMs - t < 3600_000));
    scores.clear();
    for (const [k, v] of Object.entries(data.scores ?? {})) {
      if (Number.isSafeInteger(v?.score) && typeof v.at === "number" && nowMs - v.at < SCORE_FLOOR_MS) scores.set(k, v);
    }
    // Sessions and retired keys come back only well-formed and unexpired (a bad entry would break every pass).
    sessions.clear();
    for (const e of Array.isArray(data.sessions) ? data.sessions : []) {
      if (Array.isArray(e) && typeof e[0] === "string" && isSession(e[1]) && e[1].expiry > nowS) sessions.set(e[0], e[1]);
    }
    retired.clear();
    for (const e of Array.isArray(data.retiredKeys) ? data.retiredKeys : []) {
      const v = Array.isArray(e) ? e[1] : undefined;
      if (typeof e?.[0] === "string" && e[0].includes("|") && typeof v?.expiry === "bigint" && typeof v.certName === "string" && v.expiry > nowS) retired.set(e[0], v);
    }
    for (const [map, saved] of [[removedAt, data.deviceRemovedAt], [addedAt, data.deviceAddedAt]] as const) {
      map.clear();
      for (const e of Array.isArray(saved) ? saved : []) if (Array.isArray(e) && typeof e[0] === "string" && Number.isFinite(e[1])) map.set(e[0], e[1]);
    }
    nonces.clear();
    for (const e of Array.isArray(data.nonces) ? data.nonces : []) {
      if (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number" && e[1] >= Number(nowS)) nonces.set(e[0], e[1]);
    }
  };

  const has = (name: string): boolean => rooms.has(name);
  const list = (): RoomState[] => [...rooms.values()];

  const setCert = (c: CertRecord): void => void certs.set(c.address.toLowerCase(), c);
  const certOf = (address: string): CertRecord | undefined => certs.get(address.toLowerCase());
  const faucetAt = (address: string): number | undefined => faucet.get(address.toLowerCase());
  const setFaucetAt = (address: string, at: number): void => void faucet.set(address.toLowerCase(), at);

  const recentMints = (): number[] => mints;
  const scoreWritten = (certName: string, nowMs = Date.now()): number | undefined => {
    const v = scores.get(certName);
    return v && nowMs - v.at < SCORE_FLOOR_MS ? v.score : undefined;
  };
  const setScoreWritten = (certName: string, score: number, nowMs = Date.now()): void => void scores.set(certName, { score, at: nowMs });
  /**
   * Records (kind, signer, nonce) until `expiry` (unix s); true if it was already recorded (a replay). Expired
   * entries are dropped as new ones come in, so the map stays as small as the live messages.
   */
  let sinceSweep = 0;
  const seenNonce = (kind: string, signer: string, nonce: bigint, expiry: number, nowS: number): boolean => {
    if (++sinceSweep >= 256) {
      sinceSweep = 0;
      for (const [k, exp] of nonces) if (exp < nowS) nonces.delete(k);
    }
    const k = `${kind}:${signer.toLowerCase()}:${nonce}`;
    if (nonces.has(k)) return true;
    nonces.set(k, Math.max(expiry, nowS));
    return false;
  };
  const deviceSessions = (): Map<string, DeviceSession> => sessions;
  const retiredKeys = (): Map<string, RetiredKey> => retired;
  const deviceRemovedAt = (): Map<string, number> => removedAt;
  const deviceAddedAt = (): Map<string, number> => addedAt;

  return {
    room, has, list, push, save, load, setCert, certOf, faucetAt, setFaucetAt,
    recentMints, scoreWritten, setScoreWritten, deviceSessions, retiredKeys, deviceRemovedAt, deviceAddedAt, seenNonce,
  };
}

export type Store = ReturnType<typeof createStore>;
