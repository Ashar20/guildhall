"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import type { AcceptLead, ClientMsg, CreateJobReq, ServerEvent } from "@guildhall/steer";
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
    sock.send(serializeBigInts(msg));
  }, []);

  return { state, events, error, send, connected };
}
