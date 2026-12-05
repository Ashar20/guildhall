/**
 * Guildhall room server (factory; `server.ts` is the entrypoint that wires real deps).
 *
 *   GET  /targets                 audit targets (contracts/src/demo/*.sol)
 *   GET  /rooms/<ens-name>/state  RoomState for catch-up: history, applications, pending, paused, presence
 *   POST /jobs { room, jobId, target }   start an audit (target must be in GET /targets)
 *   POST /jobs/draft { room, req, clientSig, permit, client? }   a client's signed CreateJob + permit;
 *                                 stored as `pending` until the named lead accepts (event lead.invited).
 *                                 The signer must own the room name in ENS (ENSv2 registry holder).
 *   WS   /rooms/<ens-name>        live feed; ClientMsg in, ServerEvent out (see @guildhall/steer room.ts)
 *
 * Escrow decisions (lead.accept, credit, release, lead.change) are signed by users and relayed to
 * GuildEscrowRelay. The server checks each signer's role first (so junk never reaches the chain),
 * but the contract re-checks everything: the server delivers, it never decides. A relay failure is
 * broadcast as relay.failed and changes no state, so the same signed message can be retried.
 *
 * A steer must pass: EIP-712 signature, text hash, expiry, nonce, room, live ENS role (certification
 * resolves to the signer and meets the room's skill/score), AND membership (alice.<room> resolves to the
 * signer). Role and membership reads are cached ≤ 30 s; `member.added` drops the cache for that member
 * so an approval counts on the very next steer.
 *
 * Bigints travel as "123n" strings, both ways.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { getAddress, isAddress, isHex, type Address, type Hex, type PublicClient } from "viem";
import { namehash, normalize } from "viem/ens";
import { CERT_PARENT, cached, isMember, meets, memberName, nameOwner, readCertification, readRoom, roleIn, type RoomRules } from "@guildhall/ens";
import {
  escrowDomain,
  memoryNonceStore,
  recoverAcceptLead,
  recoverCreateJob,
  recoverCredit,
  recoverRelease,
  recoverSetEvaluator,
  type AcceptLead,
  type CreateJobReq,
  type Credit,
  type PermitSig,
  type Release,
  type SetEvaluator,
  verifyApply,
  verifyControl,
  verifySteer,
  type SignedApply,
  type SignedControl,
  type SignedSteer,
} from "@guildhall/steer";
import { audit, checkSteer, type Emit, type Finding, type SteerVerdict, type WaitIfPaused } from "./audit.js";
import { addLesson } from "./playbook.js";
import { isTarget, listTargets } from "./targets.js";
import type { PendingJob, RoomEvent, RoomState, Store } from "./store.js";
import { RelayError, type EscrowRelay } from "./relay.js";
import { isPoints, type ScoreWriter } from "./scores.js";

/** The server always passes waitIfPaused, so a runner can rely on it. */
export type AgentRunner = {
  audit: (jobId: string, target: string, emit: Emit, waitIfPaused: WaitIfPaused) => Promise<Finding[]>;
  checkSteer: (jobId: string, target: string, text: string, n: number, emit: Emit, waitIfPaused: WaitIfPaused) => Promise<SteerVerdict>;
  addLesson: typeof addLesson;
};

export type RoomServerDeps = {
  ens: PublicClient;
  store: Store;
  /** Relays signed escrow decisions. Absent: those flows reply relay.failed { reason: "unavailable" }. */
  relay?: EscrowRelay;
  /** Writes guild.score after a credit. Absent: credits still relay, then score.failed. */
  scores?: ScoreWriter;
  /** GuildEscrowRelay deployment, for the EIP-712 domain the escrow signatures use. Absent: drafts get 503. */
  escrow?: { relay: Address; salt: Hex; chainId: number };
  /** Milliseconds, like Date.now. */
  now?: () => number;
  chainId?: number;
  /** The audit agent; tests inject a fake so no LLM or forge runs. */
  agent?: AgentRunner;
};

const CACHE_MS = 30_000;
const MAX_BODY = 1 << 20;

export const toWire = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
export const fromWire = (s: string) =>
  JSON.parse(s, (_k, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// ---- Wire-shape checks (bigints arrive revived from "123n") ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const isAddr = (v: unknown): v is Address => typeof v === "string" && isAddress(v);
const isBig = (v: unknown): v is bigint => typeof v === "bigint" && v >= 0n;
const isSig = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 132;
const isBytes32 = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;
const isUint = (v: unknown, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

function asCreateJobReq(v: unknown): CreateJobReq | null {
  if (!isObj(v)) return null;
  const { agentOwner, evaluator, amount, deadline, roomNode, leadBps, nonce, expiry } = v;
  if (!isAddr(agentOwner) || !isAddr(evaluator) || !isBig(amount) || !isBig(deadline) || !isBytes32(roomNode)) return null;
  if (!isUint(leadBps, 10_000) || !isBig(nonce) || !isBig(expiry)) return null;
  if (BigInt(evaluator) === 0n || amount === 0n) return null;
  return { agentOwner, evaluator, amount, deadline, roomNode, leadBps, nonce, expiry };
}
function asPermit(v: unknown): PermitSig | null {
  if (!isObj(v)) return null;
  const { value, deadline, v: pv, r, s } = v;
  if (!isBig(value) || !isBig(deadline) || !isUint(pv, 255) || !isBytes32(r) || !isBytes32(s)) return null;
  return { value, deadline, v: pv, r, s };
}
function asCredit(v: unknown): Credit | null {
  if (!isObj(v)) return null;
  const { jobId, steerer, points, nonce, expiry } = v;
  if (!isBig(jobId) || !isAddr(steerer) || typeof points !== "number" || !isBig(nonce) || !isBig(expiry)) return null;
  return { jobId, steerer, points, nonce, expiry };
}
function asRelease(v: unknown): Release | null {
  if (!isObj(v)) return null;
  const { jobId, approve, nonce, expiry } = v;
  if (!isBig(jobId) || typeof approve !== "boolean" || !isBig(nonce) || !isBig(expiry)) return null;
  return { jobId, approve, nonce, expiry };
}
function asSetEvaluator(v: unknown): SetEvaluator | null {
  if (!isObj(v)) return null;
  const { jobId, evaluator, nonce, expiry } = v;
  if (!isBig(jobId) || !isAddr(evaluator) || BigInt(evaluator) === 0n || !isBig(nonce) || !isBig(expiry)) return null;
  return { jobId, evaluator, nonce, expiry };
}
function asAcceptLead(v: unknown): AcceptLead | null {
  if (!isObj(v)) return null;
  const { roomNode, client, leadBps, nonce, expiry } = v;
  if (!isBytes32(roomNode) || !isAddr(client) || !isUint(leadBps, 10_000) || !isBig(nonce) || !isBig(expiry)) return null;
  return { roomNode, client, leadBps, nonce, expiry };
}

export function createRoomServer(deps: RoomServerDeps) {
  const { ens, store } = deps;
  const now = deps.now ?? Date.now;
  const chainId = deps.chainId ?? 11155111;
  const agent = deps.agent ?? { audit, checkSteer, addLesson };

  const seenSteer = memoryNonceStore();
  const seenApply = memoryNonceStore();
  const seenControl = memoryNonceStore();

  // Caches. Role and membership share one key per (room, certName, wallet) so member.added can drop both.
  const rules = cached<RoomRules>(CACHE_MS, (room) => readRoom(ens, room));
  const memberKey = (room: string, certName: string, wallet: string) => [room, certName, wallet.toLowerCase()].join("\n");
  const roles = cached(CACHE_MS, async (key) => {
    const [room, certName, wallet] = key.split("\n") as [string, string, Address];
    return roleIn(ens, await rules(room), wallet, certName);
  });
  const members = cached(CACHE_MS, (key) => {
    const [room, certName, wallet] = key.split("\n") as [string, string, Address];
    return isMember(ens, room, certName, wallet);
  });

  const sockets = new Map<string, Set<WebSocket>>();
  const socketsOf = (room: string) => sockets.get(room) ?? sockets.set(room, new Set()).get(room)!;
  const addressOf = new WeakMap<WebSocket, Address>();
  const resumeWaiters = new Map<string, (() => void)[]>();
  const steerCount = new Map<string, number>();

  // Coalesce bursts of events into one save; store.save() is serialised and snapshots on run.
  let saveQueued = false;
  const persist = () => {
    if (saveQueued) return;
    saveQueued = true;
    setImmediate(() => {
      saveQueued = false;
      store.save().catch((e) => console.error("room store save failed:", e));
    });
  };

  /** Sends to everyone in the room. Everything except presence is also kept in history for catch-up. */
  function broadcast(room: string, event: { type: string; [k: string]: unknown }): RoomEvent {
    const e = { ...event, at: now() } as RoomEvent;
    if (e.type !== "presence") {
      store.push(room, e);
      persist();
    }
    const msg = toWire(e);
    for (const s of socketsOf(room)) if (s.readyState === WebSocket.OPEN) s.send(msg);
    return e;
  }

  /** Sends to one socket only; not stored (rejections and errors meant for the sender). */
  const reply = (ws: WebSocket, event: { type: string; [k: string]: unknown }) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(toWire({ ...event, at: now() }));
  };

  const emitTo = (room: string): Emit => (e) => void broadcast(room, e);

  const waitIfPaused = (room: string) => async () => {
    while (store.room(room).paused) {
      await new Promise<void>((resolve) => {
        const list = resumeWaiters.get(room) ?? [];
        list.push(resolve);
        resumeWaiters.set(room, list);
      });
    }
  };

  const presence = (room: string) =>
    broadcast(room, { type: "presence", viewers: socketsOf(room).size, addresses: [...store.room(room).presence] });

  const nextSteer = (room: string) => {
    const n = (steerCount.get(room) ?? store.room(room).history.filter((e) => e.type === "steer.received").length) + 1;
    steerCount.set(room, n);
    return n;
  };

  async function onSteer(room: string, ws: WebSocket, signed: SignedSteer) {
    // Until the signer is authenticated, rejections go to the sender only: anyone could otherwise
    // flood the room's history with junk and evict real catch-up events.
    let check: Awaited<ReturnType<typeof verifySteer>>;
    try {
      check = await verifySteer(signed, { chainId, room, seenNonce: seenSteer, now: now() / 1000 });
    } catch {
      return reply(ws, { type: "steer.blocked", reason: "malformed steer" });
    }
    if (!check.ok) return reply(ws, { type: "steer.blocked", reason: check.reason });
    if (typeof signed.certName !== "string") return reply(ws, { type: "steer.blocked", reason: "malformed steer" });

    const key = memberKey(room, signed.certName, check.signer);
    const { role, missing } = await roles(key);
    if (role !== "steerer" && role !== "evaluator") {
      return broadcast(room, { type: "steer.blocked", by: check.signer, reason: missing ?? "not allowed to steer" });
    }
    if (!(await members(key))) {
      return broadcast(room, { type: "steer.blocked", by: check.signer, reason: "not a member of this room" });
    }
    const r = store.room(room);
    if (!r.jobId || !r.target) return broadcast(room, { type: "steer.blocked", reason: "no active job" });
    if (String(signed.message.jobId) !== r.jobId) return broadcast(room, { type: "steer.blocked", reason: "wrong job" });
    const { jobId, target } = r;

    broadcast(room, { type: "steer.received", by: signed.certName, text: signed.text });
    const n = nextSteer(room);
    const v = await agent.checkSteer(jobId, target, signed.text, n, emitTo(room), waitIfPaused(room));
    broadcast(room, { type: `steer.${v.verdict}`, by: signed.certName, claim: v.claim, explanation: v.explanation });

    if (v.verdict === "confirmed" && v.finding) {
      broadcast(room, { type: "finding.proven", title: v.finding.title, severity: v.finding.severity, via: signed.certName });
      const lesson = await agent.addLesson({ rule: v.finding.hypothesis, learnedFrom: signed.certName, jobId, pocFile: `J${jobId}_s${n}` });
      broadcast(room, { type: "playbook.lesson", id: lesson.id, rule: lesson.rule, from: signed.certName });
      // Task 8: the lead credits the steer (signed Credit -> relay -> scores).
    }
  }

  async function onApply(room: string, ws: WebSocket, a: SignedApply) {
    const check = await verifyApply(a, { chainId, room, seenNonce: seenApply, now: now() / 1000 });
    if (!check.ok) return reply(ws, { type: "error", message: `apply rejected: ${check.reason}` });
    const { certName } = a.message;
    const cert = await readCertification(ens, certName, check.signer);
    if (!cert || !cert.active) {
      return reply(ws, { type: "error", message: `apply rejected: ${certName} is not an active certification for ${check.signer}` });
    }
    const rr = await rules(room);
    if (rr.steer && !meets(cert, rr.steer)) {
      return reply(ws, { type: "error", message: `apply rejected: needs a ${rr.steer.skill} certification (score ≥ ${rr.steer.minScore})` });
    }
    const r = store.room(room);
    if (r.applications.some((x) => x.certName === certName && same(x.wallet, check.signer) && x.status === "approved")) {
      return reply(ws, { type: "error", message: "already a member" });
    }
    r.applications = r.applications.filter((x) => !(x.certName === certName && x.status === "pending"));
    r.applications.push({ certName, wallet: check.signer, at: now(), status: "pending" });
    broadcast(room, { type: "apply.received", certName, wallet: check.signer });
  }

  async function onMemberAdded(room: string, ws: WebSocket, certName: unknown) {
    if (typeof certName !== "string" || !certName) return reply(ws, { type: "error", message: "member.added needs certName" });
    // Same rule as readCertification: only names under the cert parent count.
    let normalized: string;
    try {
      normalized = normalize(certName);
    } catch {
      return reply(ws, { type: "error", message: "member.added: bad certName" });
    }
    if (!normalized.endsWith(`.${CERT_PARENT}`)) {
      return reply(ws, { type: "error", message: `member.added: ${certName} is not under ${CERT_PARENT}` });
    }
    const r = store.room(room);
    const app = [...r.applications].reverse().find((x) => x.certName === certName);
    const wallet = app?.wallet ?? (await ens.getEnsAddress({ name: normalize(certName) }).catch(() => null));
    if (!wallet) return reply(ws, { type: "error", message: `no applicant or wallet for ${certName}` });

    const key = memberKey(room, certName, wallet);
    members.invalidate(key);
    roles.invalidate(key);
    const member = memberName(room, certName);
    if (!(await members(key))) return reply(ws, { type: "error", message: `${member} does not resolve to ${wallet} yet` });

    if (app && app.status !== "approved") app.status = "approved";
    broadcast(room, { type: "member.approved", certName, wallet, member });
  }

  async function onControl(room: string, ws: WebSocket, c: SignedControl) {
    const check = await verifyControl(c, { chainId, room, seenNonce: seenControl, now: now() / 1000 });
    if (!check.ok) return reply(ws, { type: "control.rejected", reason: check.reason });
    const r = store.room(room);
    if (!same(check.signer, r.client) && !same(check.signer, r.evaluator)) {
      return reply(ws, { type: "control.rejected", by: check.signer, reason: "only the client or the lead can pause or resume" });
    }
    const pause = c.message.action === "pause";
    r.paused = pause;
    if (!pause) {
      const waiters = resumeWaiters.get(room) ?? [];
      resumeWaiters.delete(room);
      for (const w of waiters) w();
    }
    broadcast(room, { type: pause ? "agent.paused" : "agent.resumed", by: check.signer });
  }

  function onHello(room: string, ws: WebSocket, address: unknown) {
    if (typeof address !== "string" || !isAddress(address)) return reply(ws, { type: "error", message: "hello needs an address" });
    const addr = getAddress(address);
    const prev = addressOf.get(ws);
    addressOf.set(ws, addr);
    const r = store.room(room);
    if (prev && prev !== addr) dropPresence(room, r, prev);
    if (!r.presence.includes(addr)) r.presence.push(addr);
    presence(room);
  }

  function dropPresence(room: string, r: RoomState, addr: Address) {
    const stillHere = [...socketsOf(room)].some((s) => addressOf.get(s) === addr);
    if (!stillHere) r.presence = r.presence.filter((a) => a !== addr);
  }

  // ---- Escrow decisions (relayed) ----

  const domain = () => escrowDomain(deps.escrow!.relay, deps.escrow!.salt, deps.escrow!.chainId);
  /** One relay per (room, action) at a time: a double click must not burn a second tx on NonceUsed. */
  const busy = new Set<string>();

  /** Relay unreachable or not configured: tell the sender only (nothing has been authenticated yet). */
  function unavailable(ws: WebSocket, action: string): boolean {
    if (deps.relay && deps.escrow) return false;
    reply(ws, { type: "relay.failed", action, reason: "unavailable" });
    return true;
  }

  /** Runs a relay call under the busy lock; on failure broadcasts relay.failed and returns undefined. */
  async function relayed<T>(room: string, ws: WebSocket, action: string, key: string, run: () => Promise<T>, recover?: (e: RelayError) => Promise<T | undefined>): Promise<T | undefined> {
    const lock = `${room}|${key}`;
    if (busy.has(lock)) {
      reply(ws, { type: "error", message: `${action} is already being relayed` });
      return undefined;
    }
    busy.add(lock);
    try {
      try {
        return await run();
      } catch (e) {
        const err = e instanceof RelayError ? e : new RelayError("rpc", undefined, String(e));
        const found = recover ? await recover(err).catch(() => undefined) : undefined;
        if (found !== undefined) return found;
        broadcast(room, { type: "relay.failed", action, reason: err.reason, ...(err.tx ? { tx: err.tx } : {}) });
        return undefined;
      }
    } finally {
      busy.delete(lock);
    }
  }

  async function recovered(f: () => Promise<Address>): Promise<Address | null> {
    try {
      return await f();
    } catch {
      return null;
    }
  }

  /** A job this room already ran: never "reconcile" a failed createJob onto it. */
  const knownJob = (r: RoomState, jobId: string) =>
    r.jobId === jobId || r.history.some((e) => (e.type === "job.started" || e.type === "job.funded") && e.jobId === jobId);

  const expired = (expiry: bigint) => expiry <= BigInt(Math.floor(now() / 1000));

  function startJob(room: string, jobId: string, target: string) {
    const r = store.room(room);
    Object.assign(r, { jobId, target });
    steerCount.set(room, 0);
    broadcast(room, { type: "job.started", jobId, target });
    agent.audit(jobId, target, emitTo(room), waitIfPaused(room)).catch((e) => broadcast(room, { type: "agent.error", message: String(e) }));
  }

  async function onLeadAccept(room: string, ws: WebSocket, m: Obj) {
    if (unavailable(ws, "createJob")) return;
    const r = store.room(room);
    const p = r.pending;
    const target = r.target;
    if (!p || !r.client || !target) return reply(ws, { type: "error", message: "lead.accept: no job waiting for a lead" });
    const { leadSig, leadNonce, leadExpiry } = m;
    if (!isSig(leadSig) || typeof leadNonce !== "bigint" || typeof leadExpiry !== "bigint") {
      return reply(ws, { type: "error", message: "lead.accept needs { leadSig, leadNonce, leadExpiry }" });
    }
    if (expired(leadExpiry)) return reply(ws, { type: "error", message: "lead.accept: expired" });
    const accept: AcceptLead = { roomNode: p.roomNode, client: r.client, leadBps: p.req.leadBps, nonce: leadNonce, expiry: leadExpiry };
    const signer = await recovered(() => recoverAcceptLead(domain(), accept, leadSig));
    if (!same(signer ?? undefined, p.leadAddress)) {
      return reply(ws, { type: "error", message: "lead.accept rejected: only the invited lead can accept" });
    }

    const out = await relayed(room, ws, "createJob", "createJob", () => deps.relay!.createJob(p, leadSig, leadNonce, leadExpiry), async (e) => {
      // Someone may have submitted the same signed call first: our tx then reverts, but the job exists.
      if (e.reason === "rpc") return undefined;
      const jobId = await deps.relay!.findJob(p);
      if (jobId === null || knownJob(r, String(jobId))) return undefined;
      return { jobId, tx: e.tx ?? "", reconciled: true };
    });
    if (!out) return;
    delete r.pending; // drafts are refused while this relay runs, so this is still p
    broadcast(room, { type: "job.funded", jobId: String(out.jobId), tx: out.tx, ...("reconciled" in out ? { reconciled: true } : {}) });
    startJob(room, String(out.jobId), target);
  }

  async function onCredit(room: string, ws: WebSocket, c: unknown, sig: unknown) {
    if (unavailable(ws, "credit")) return;
    const credit = asCredit(c);
    if (!credit || !isSig(sig)) return reply(ws, { type: "error", message: "credit needs { credit: { jobId, steerer, points, nonce, expiry }, sig }" });
    if (!isPoints(credit.points)) return reply(ws, { type: "error", message: "credit: points must be 1, 2 or 3" });
    const r = store.room(room);
    if (!r.jobId || String(credit.jobId) !== r.jobId) return reply(ws, { type: "error", message: "credit: wrong job" });
    if (expired(credit.expiry)) return reply(ws, { type: "error", message: "credit: expired" });
    const signer = await recovered(() => recoverCredit(domain(), credit, sig));
    if (!signer || !same(signer, r.evaluator)) return reply(ws, { type: "error", message: "credit rejected: only the lead can credit" });
    const app = [...r.applications].reverse().find((a) => a.status === "approved" && same(a.wallet, credit.steerer));
    if (!app) return reply(ws, { type: "error", message: "credit: the steerer is not an approved member of this room" });

    const out = await relayed(room, ws, "credit", `credit|${credit.nonce}`, () => deps.relay!.credit(credit, sig));
    if (!out) return;
    const { certName } = app;
    broadcast(room, { type: "steer.credited", certName, steerer: credit.steerer, points: credit.points, tx: out.tx });
    // The on-chain credit stands whatever happens to the score write.
    if (!deps.scores) return broadcast(room, { type: "score.failed", certName, points: credit.points, reason: "unavailable" });
    try {
      const score = await deps.scores.add(certName, credit.points);
      broadcast(room, { type: "score.updated", certName, score });
    } catch (e) {
      broadcast(room, { type: "score.failed", certName, points: credit.points, reason: String(e) });
    }
  }

  async function onRelease(room: string, ws: WebSocket, rel: unknown, sig: unknown) {
    if (unavailable(ws, "release")) return;
    const release = asRelease(rel);
    if (!release || !isSig(sig)) return reply(ws, { type: "error", message: "release needs { release: { jobId, approve, nonce, expiry }, sig }" });
    const r = store.room(room);
    if (!r.jobId || String(release.jobId) !== r.jobId) return reply(ws, { type: "error", message: "release: wrong job" });
    if (expired(release.expiry)) return reply(ws, { type: "error", message: "release: expired" });
    const signer = await recovered(() => recoverRelease(domain(), release, sig));
    if (!signer || !same(signer, r.evaluator)) return reply(ws, { type: "error", message: "release rejected: only the lead can approve or reject" });

    const out = await relayed(room, ws, "release", "release", () => deps.relay!.release(release, sig));
    if (!out) return;
    const jobId = r.jobId;
    delete r.jobId; // the escrow has paid out or refunded: the job is closed
    broadcast(room, { type: release.approve ? "job.approved" : "job.rejected", jobId, tx: out.tx });
  }

  async function onLeadChange(room: string, ws: WebSocket, m: Obj) {
    if (unavailable(ws, "setEvaluator")) return;
    const set = asSetEvaluator(m.setEvaluator);
    const accept = asAcceptLead(m.accept);
    const { sig, leadSig } = m;
    if (!set || !accept || !isSig(sig) || !isSig(leadSig)) {
      return reply(ws, { type: "error", message: "lead.change needs { setEvaluator, sig, accept, leadSig }" });
    }
    const r = store.room(room);
    if (!r.jobId || String(set.jobId) !== r.jobId) return reply(ws, { type: "error", message: "lead.change: wrong job" });
    if (expired(set.expiry) || expired(accept.expiry)) return reply(ws, { type: "error", message: "lead.change: expired" });
    if (accept.roomNode.toLowerCase() !== namehash(normalize(room)) || !same(accept.client, r.client)) {
      return reply(ws, { type: "error", message: "lead.change: the accept is for another room or client" });
    }
    const client = await recovered(() => recoverSetEvaluator(domain(), set, sig));
    if (!client || !same(client, r.client)) return reply(ws, { type: "error", message: "lead.change rejected: only the client can change the lead" });
    const newLead = await recovered(() => recoverAcceptLead(domain(), accept, leadSig));
    if (!newLead || !same(newLead, set.evaluator)) return reply(ws, { type: "error", message: "lead.change rejected: the new lead must sign the accept" });

    const out = await relayed(room, ws, "setEvaluator", "setEvaluator", () =>
      deps.relay!.setEvaluator({
        jobId: set.jobId, evaluator: set.evaluator, nonce: set.nonce, expiry: set.expiry, clientSig: sig,
        leadNonce: accept.nonce, leadExpiry: accept.expiry, leadSig,
      }),
    );
    if (!out) return;
    r.evaluator = getAddress(set.evaluator);
    broadcast(room, { type: "lead.changed", lead: r.evaluator, tx: out.tx });
  }

  // ---- HTTP ----

  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json", ...cors }).end(toWire(body));

  async function readBody(req: IncomingMessage): Promise<string> {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) throw new Error("body too large");
    }
    return body;
  }

  async function postJob(req: IncomingMessage, res: ServerResponse) {
    let body: { room?: unknown; jobId?: unknown; target?: unknown };
    try {
      body = fromWire((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    const { room, jobId, target } = body;
    if (typeof room !== "string" || !room.endsWith(".eth")) return json(res, 400, { error: "room must be an ENS name" });
    if (jobId === undefined || jobId === null) return json(res, 400, { error: "jobId required" });
    if (typeof target !== "string" || !(await isTarget(target))) return json(res, 400, { error: "target must be one of GET /targets" });

    startJob(room, String(jobId), target);
    return json(res, 202, { ok: true });
  }

  async function postDraft(req: IncomingMessage, res: ServerResponse) {
    if (!deps.escrow) return json(res, 503, { error: "escrow relay unavailable" });
    let body: { room?: unknown; req?: unknown; clientSig?: unknown; permit?: unknown; client?: unknown };
    try {
      body = fromWire((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    const { room, clientSig } = body;
    if (typeof room !== "string" || !room.endsWith(".eth")) return json(res, 400, { error: "room must be an ENS name" });
    const job = asCreateJobReq(body.req);
    if (!job) return json(res, 400, { error: "req must be a CreateJob request" });
    const permit = asPermit(body.permit);
    if (!permit) return json(res, 400, { error: "permit must be { value, deadline, v, r, s }" });
    if (!isSig(clientSig)) return json(res, 400, { error: "bad client signature" });
    if (body.client !== undefined && (typeof body.client !== "string" || !isAddress(body.client))) {
      return json(res, 400, { error: "client must be an address" });
    }
    let node: Hex;
    try {
      node = namehash(normalize(room));
    } catch {
      return json(res, 400, { error: "bad room name" });
    }
    if (job.roomNode.toLowerCase() !== node) return json(res, 400, { error: "req.roomNode is not this room's namehash" });
    const nowS = BigInt(Math.floor(now() / 1000));
    if (job.expiry <= nowS || permit.deadline <= nowS) return json(res, 400, { error: "request or permit expired" });
    if (permit.value < job.amount) return json(res, 400, { error: "permit value below the job amount" });

    let client: Address;
    try {
      client = await recoverCreateJob(domain(), job, clientSig);
    } catch {
      return json(res, 400, { error: "bad client signature" });
    }
    if (body.client !== undefined && !same(client, body.client as string)) return json(res, 400, { error: "bad client signature" });
    if (same(client, job.evaluator)) return json(res, 400, { error: "the client cannot be the lead" });

    // Only the room's ENS owner may post its job; otherwise anyone could claim an unclaimed room.
    // Read fresh (the client may have just minted the room), and refuse when ownership is unknown.
    let owner: Address | null;
    try {
      owner = await nameOwner(room, ens);
    } catch (e) {
      console.error(`owner lookup for ${room} failed:`, e);
      return json(res, 502, { error: "could not read the room's ENS owner" });
    }
    if (!owner || !same(owner, client)) return json(res, 403, { error: "the client does not own this room name" });

    rules.invalidate(room); // the client may have just set guild.target
    const target = (await rules(room)).target;
    if (!target || !(await isTarget(target))) return json(res, 400, { error: "the room's guild.target must be one of GET /targets" });

    const r = store.room(room);
    if (r.jobId) return json(res, 409, { error: `room already has job ${r.jobId}` });
    if (r.client && !same(r.client, client)) return json(res, 409, { error: "room belongs to another client" });
    if (busy.has(`${room}|createJob`)) return json(res, 409, { error: "the lead's accept is being relayed" });

    const pending: PendingJob = { roomNode: job.roomNode, room, req: job, clientSig, permit, leadAddress: job.evaluator, createdAt: now() };
    Object.assign(r, { pending, client, evaluator: job.evaluator, target });
    broadcast(room, { type: "lead.invited", lead: job.evaluator, client });
    return json(res, 202, { ok: true, client });
  }

  const http = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") return void res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST" }).end();
      if (req.method === "POST" && url.pathname === "/jobs") return await postJob(req, res);
      if (req.method === "POST" && url.pathname === "/jobs/draft") return await postDraft(req, res);
      if (req.method === "GET" && url.pathname === "/targets") return json(res, 200, await listTargets());
      const m = /^\/rooms\/([^/]+)\/state$/.exec(url.pathname);
      if (req.method === "GET" && m) {
        let name: string;
        try {
          name = decodeURIComponent(m[1]!);
        } catch {
          return json(res, 400, { error: "bad room name" });
        }
        if (!name.endsWith(".eth")) return json(res, 404, { error: "room must be an ENS name" });
        const empty: RoomState = { name, paused: false, history: [], applications: [], presence: [] };
        return json(res, 200, store.has(name) ? store.room(name) : empty);
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });

  // ---- WebSocket ----

  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws, req) => {
    // A throw here would escape the upgrade handler and kill the process: "//" breaks new URL,
    // "%E0%A4%A" breaks decodeURIComponent.
    let path: string;
    let room: string;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
      room = decodeURIComponent(path.replace(/^\/rooms\//, ""));
    } catch {
      return ws.close(1008, "bad room name");
    }
    if (!path.startsWith("/rooms/") || !room.endsWith(".eth")) return ws.close(1008, "room must be an ENS name");
    socketsOf(room).add(ws);
    presence(room);

    ws.on("message", (raw) => {
      let msg: { type?: unknown; [k: string]: unknown };
      try {
        msg = fromWire(String(raw));
      } catch {
        return reply(ws, { type: "error", message: "bad message" });
      }
      const toSender = (e: unknown) => reply(ws, { type: "error", message: String(e) });
      switch (msg?.type) {
        case "hello":
          return onHello(room, ws, msg.address);
        case "steer":
          return void onSteer(room, ws, msg.steer as SignedSteer).catch((e) => broadcast(room, { type: "agent.error", message: String(e) }));
        case "apply":
          return void onApply(room, ws, msg.apply as SignedApply).catch(toSender);
        case "member.added":
          return void onMemberAdded(room, ws, msg.certName).catch(toSender);
        case "control":
          return void onControl(room, ws, msg.control as SignedControl).catch(toSender);
        case "lead.accept":
          return void onLeadAccept(room, ws, msg).catch(toSender);
        case "credit":
          return void onCredit(room, ws, msg.credit, msg.sig).catch(toSender);
        case "release":
          return void onRelease(room, ws, msg.release, msg.sig).catch(toSender);
        case "lead.change":
          return void onLeadChange(room, ws, msg).catch(toSender);
        default:
          return reply(ws, { type: "error", message: `unknown message type ${String(msg?.type)}` });
      }
    });
    ws.on("close", () => {
      socketsOf(room).delete(ws);
      const addr = addressOf.get(ws);
      if (addr) dropPresence(room, store.room(room), addr);
      presence(room);
    });
  });

  return {
    http,
    wss,
    /** Starts listening; resolves with the bound port (pass 0 for a random one). */
    listen: (port: number) =>
      new Promise<number>((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, () => resolve((http.address() as AddressInfo).port));
      }),
    close: async () => {
      for (const s of wss.clients) s.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await store.save().catch((e) => console.error("room store save failed:", e));
    },
  };
}
