"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address, Hex, WalletClient } from "viem";
import { HELLO_MAX_AGE_SECONDS, helloText, type AcceptLead, type ClientMsg, type CreateJobReq, type ServerEvent } from "@guildhall/steer";
import { serverUrl } from "./config";

const BIG = /^-?\d+n$/;

/** Wire format: bigints travel as strings like "123n". */
export function reviveBigInts<T = unknown>(v: unknown): T {
  if (typeof v === "string") return (BIG.test(v) ? BigInt(v.slice(0, -1)) : v) as T;
  if (Array.isArray(v)) return v.map((x) => reviveBigInts(x)) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reviveBigInts(x)])) as T;
  }
  return v as T;
}

export const serializeBigInts = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));

/** The server's RoomState, with bigints revived. Its exact shape is the server's; callers narrow it. */
export type RoomState = Record<string, unknown>;

export type Application = { certName: string; wallet: Address; at: number; status: "pending" | "approved" | "declined" };
export type LeadOffer = { lead: Address; accept: AcceptLead; leadSig: Hex; at: number };
/** agent/src/store.ts AgentFeedback: a rating relayed to AgentRegistry (agent.feedback). */
export type AgentFeedback = { agentId: string; jobId: string; from: Address; score: number; uri: string; tx: string; at: number };
/**
 * agent/src/store.ts FinishedJob: the latest approved/rejected job, its lead at release (who may rate the agent)
 * and its agent owner (whose agent is rated; absent for jobs finished before the server recorded it).
 */
export type FinishedJob = { jobId: string; lead: Address; outcome: "approved" | "rejected"; agentOwner?: Address };
/** GET /rooms/<name>/state (agent/src/store.ts RoomState), the fields the room page reads. */
export type RoomSnapshot = {
  name: string;
  jobId?: string;
  target?: string;
  paused: boolean;
  client?: Address;
  evaluator?: Address;
  reward?: bigint;
  leadBps?: number;
  history: ServerEvent[];
  applications: Application[];
  pending?: { roomNode: Hex; req: CreateJobReq; permit: { deadline: bigint }; leadAddress: Address };
  presence: Address[];
  leadOffers?: LeadOffer[];
  /** The posted job's agent owner (the registry agent it hired is the one this address owns). */
  agentOwner?: Address;
  /** The hired agent's ENS name (verified by its ENS records); its playbook is the room's. Absent: the legacy playbook. */
  agentName?: string;
  finished?: FinishedJob;
  feedback?: AgentFeedback[];
};

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The snapshot with the live events applied, so the page reacts without re-fetching: applications,
 * membership, pause, job and lead changes. Presence comes from the latest presence event.
 */
export function liveRoom(s: RoomSnapshot, events: ServerEvent[]): RoomSnapshot {
  const r: RoomSnapshot = {
    ...s, applications: [...(s.applications ?? [])], leadOffers: [...(s.leadOffers ?? [])], presence: [...(s.presence ?? [])], feedback: [...(s.feedback ?? [])],
  };
  for (const e of events) {
    switch (e.type) {
      case "presence": r.presence = e.addresses; break;
      case "apply.received":
        r.applications = [...r.applications.filter((a) => !(a.certName === e.certName && a.status === "pending")), { certName: e.certName, wallet: e.wallet, at: e.at, status: "pending" }];
        break;
      case "apply.declined": {
        const i = r.applications.findLastIndex((a) => a.certName === e.certName && a.status === "pending");
        if (i >= 0) r.applications[i] = { ...r.applications[i]!, status: "declined" };
        break;
      }
      case "member.approved": {
        const i = r.applications.findLastIndex((a) => a.certName === e.certName);
        if (i >= 0) r.applications[i] = { ...r.applications[i]!, status: "approved" };
        else r.applications.push({ certName: e.certName, wallet: e.wallet, at: e.at, status: "approved" });
        break;
      }
      case "agent.paused": r.paused = true; break;
      case "agent.resumed": r.paused = false; break;
      case "lead.invited": r.client = e.client; r.evaluator = e.lead; break;
      case "job.funded": r.pending = undefined; break;
      case "job.started": r.jobId = e.jobId; r.target = e.target; break;
      case "job.approved": case "job.rejected":
        r.jobId = undefined; r.leadOffers = [];
        if (r.evaluator) {
          r.finished = { jobId: e.jobId, lead: r.evaluator, outcome: e.type === "job.approved" ? "approved" : "rejected", ...(r.agentOwner ? { agentOwner: r.agentOwner } : {}) };
        }
        break;
      case "job.refunded": r.jobId = undefined; r.leadOffers = []; break;
      case "agent.feedback":
        r.feedback = [...(r.feedback ?? []), { agentId: e.agentId, jobId: e.jobId, from: e.from, score: e.score, uri: e.uri, tx: e.tx, at: e.at }];
        break;
      case "lead.changed": r.evaluator = e.lead; r.leadOffers = []; break;
      case "lead.offered":
        r.leadOffers = [...(r.leadOffers ?? []).filter((o) => !same(o.lead, e.lead)), { lead: e.lead, accept: e.accept, leadSig: e.leadSig, at: e.at }];
        break;
    }
  }
  return r;
}

/** A signed hello is reused for this long (localStorage, per server, room and address), inside the server's 24 h window. */
export const HELLO_REUSE_S = HELLO_MAX_AGE_SECONDS - 600;

type HelloMsg = Extract<ClientMsg, { type: "hello" }>;

const helloKey = (room: string, address: Address) => `guildhall.hello|${serverUrl("")}|${room}|${address.toLowerCase()}`;

/** The saved signed hello for this room and address, if it is still fresh; never prompts. */
export function cachedHello(room: string, address: Address, nowS = Math.floor(Date.now() / 1000)): HelloMsg | null {
  try {
    const saved = JSON.parse(localStorage.getItem(helloKey(room, address)) ?? "null") as { at?: unknown; signature?: unknown } | null;
    if (saved && typeof saved.at === "number" && typeof saved.signature === "string" && nowS - saved.at >= 0 && nowS - saved.at < HELLO_REUSE_S) {
      return { type: "hello", address, at: saved.at, signature: saved.signature as Hex };
    }
  } catch { /* no storage */ }
  return null;
}

/** One open prompt per room and address: a second call while the wallet is asking gets the same promise. */
const signing = new Map<string, Promise<HelloMsg>>();

/**
 * Presence is listed only for a hello the wallet signed (EIP-191 personal_sign over helloText; the server accepts it
 * for 24 h). Call this only from a user action (Presence's button): it reuses a fresh saved signature, otherwise asks
 * the wallet once and saves the result. Rejects if the wallet refuses.
 */
export function signHello(wallet: WalletClient, room: string, address: Address, nowS = Math.floor(Date.now() / 1000)): Promise<HelloMsg> {
  const saved = cachedHello(room, address, nowS);
  if (saved) return Promise.resolve(saved);
  const key = helloKey(room, address);
  const open = signing.get(key);
  if (open) return open;
  const run = (async (): Promise<HelloMsg> => {
    if (!wallet.account) throw new Error("wallet client has no account");
    const signature = await wallet.signMessage({ account: wallet.account, message: helloText(room, address, nowS) });
    try { localStorage.setItem(key, JSON.stringify({ at: nowS, signature })); } catch { /* fine */ }
    return { type: "hello", address, at: nowS, signature };
  })().finally(() => signing.delete(key));
  signing.set(key, run);
  return run;
}

export function useRoom(name: string) {
  const [state, setState] = useState<RoomState | null>(null);
  const [events, setEvents] = useState<ServerEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const ws = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    const ctl = new AbortController();
    const path = `/rooms/${name}`;
    setState(null);
    setEvents([]);
    setError(null);
    setConnected(false);

    (async () => {
      try {
        const res = await fetch(serverUrl(`${path}/state`), { signal: ctl.signal });
        if (!res.ok) throw new Error(`state ${res.status}`);
        const s = reviveBigInts<RoomState>(await res.json());
        if (closed) return;
        setState(s);
        const sock = new WebSocket(serverUrl(path).replace(/^http/, "ws"));
        ws.current = sock;
        sock.onmessage = (e: MessageEvent) => {
          try {
            const ev = reviveBigInts<ServerEvent>(JSON.parse(String(e.data)));
            setEvents((prev) => [...prev, ev]);
          } catch {
            /* ignore malformed frames */
          }
        };
        sock.onopen = () => { if (!closed) setConnected(true); };
        sock.onclose = () => { if (!closed) { setConnected(false); setError("disconnected"); } };
      } catch (e) {
        if (!closed && (e as Error).name !== "AbortError") setError((e as Error).message);
      }
    })();

    return () => {
      closed = true;
      ctl.abort();
      ws.current?.close();
      ws.current = null;
    };
  }, [name]);

  const send = useCallback((msg: ClientMsg) => {
    const sock = ws.current;
    if (!sock || sock.readyState !== 1) throw new Error("room socket not open");
    // Presence needs the wallet's signature, and a signature needs the user's click (Presence's button). A bare
    // hello (sent on connect) goes out with the saved signature for this room, or not at all: anonymous viewer.
    if (msg.type === "hello" && msg.signature === undefined) {
      const saved = cachedHello(name, msg.address);
      if (saved) sock.send(serializeBigInts(saved));
      return;
    }
    sock.send(serializeBigInts(msg));
  }, [name]);

  return { state, events, error, send, connected };
}
