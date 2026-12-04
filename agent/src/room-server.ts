/**
 * Guildhall room server (factory; `server.ts` is the entrypoint that wires real deps).
 *
 *   GET  /targets                 audit targets (contracts/src/demo/*.sol)
 *   GET  /rooms/<ens-name>/state  RoomState for catch-up: history, applications, pending, paused, presence
 *   POST /jobs { room, jobId, target }   start an audit (target must be in GET /targets)
 *   WS   /rooms/<ens-name>        live feed; ClientMsg in, ServerEvent out (see @guildhall/steer room.ts)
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
import { getAddress, isAddress, type Address, type PublicClient } from "viem";
import { normalize } from "viem/ens";
import { CERT_PARENT, cached, isMember, meets, memberName, readCertification, readRoom, roleIn, type RoomRules } from "@guildhall/ens";
import {
  memoryNonceStore,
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
import type { RoomEvent, RoomState, Store } from "./store.js";

/** The server always passes waitIfPaused, so a runner can rely on it. */
export type AgentRunner = {
  audit: (jobId: string, target: string, emit: Emit, waitIfPaused: WaitIfPaused) => Promise<Finding[]>;
  checkSteer: (jobId: string, target: string, text: string, n: number, emit: Emit, waitIfPaused: WaitIfPaused) => Promise<SteerVerdict>;
  addLesson: typeof addLesson;
};

export type RoomServerDeps = {
  ens: PublicClient;
  store: Store;
  /** Task 8: EscrowRelay. Unused until then. */
  relay?: unknown;
  /** Task 8: ScoreWriter. Unused until then. */
  scores?: unknown;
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

    const r = store.room(room);
    Object.assign(r, { jobId: String(jobId), target });
    steerCount.set(room, 0);
    broadcast(room, { type: "job.started", jobId: String(jobId), target });
    agent
      .audit(String(jobId), target, emitTo(room), waitIfPaused(room))
      .catch((e) => broadcast(room, { type: "agent.error", message: String(e) }));
    return json(res, 202, { ok: true });
  }

  const http = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") return void res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST" }).end();
      if (req.method === "POST" && url.pathname === "/jobs") return await postJob(req, res);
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
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    let room: string;
    try {
      room = decodeURIComponent(path.replace(/^\/rooms\//, ""));
    } catch {
      return ws.close(1008, "bad room name"); // a throw here would escape the upgrade handler and kill the process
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
