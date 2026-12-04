/**
 * Guildhall room server.
 *   POST /jobs                 { room, jobId, target }      start an audit job in a room
 *   WS   /rooms/<ens-name>                                   live feed; send {type:"steer", steer: SignedSteer}
 *
 * Every steer is checked for: valid EIP-712 signature, matching text hash, unexpired, unused nonce,
 * correct room, AND a live ENS role check (certification resolves to the signer, has the skill and score,
 * not revoked). Only then does the agent test it.
 */
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { Address } from "viem";
import { ensClient, readRoom, roleIn, cached, type RoomRules } from "@guildhall/ens";
import { verifySteer, memoryNonceStore, type SignedSteer } from "@guildhall/steer";
import { audit, checkSteer } from "./audit.js";
import { addLesson } from "./playbook.js";

const PORT = Number(process.env.PORT ?? 8787);
const CHAIN_ID = Number(process.env.STEER_CHAIN_ID ?? 11155111); // Sepolia: where identities live
const ens = ensClient();
const seenNonce = memoryNonceStore();
const rules = cached<RoomRules>(30_000, (name) => readRoom(ens, name));

type Room = { name: string; sockets: Set<WebSocket>; jobId?: string; target?: string; steers: number };
const rooms = new Map<string, Room>();
const room = (name: string) => rooms.get(name) ?? rooms.set(name, { name, sockets: new Set(), steers: 0 }).get(name)!;

function broadcast(r: Room, event: Record<string, unknown>) {
  const msg = JSON.stringify({ ...event, at: Date.now() });
  for (const s of r.sockets) if (s.readyState === WebSocket.OPEN) s.send(msg);
}

async function onSteer(r: Room, signed: SignedSteer) {
  const check = await verifySteer(signed, { chainId: CHAIN_ID, room: r.name, seenNonce });
  if (!check.ok) return broadcast(r, { type: "steer.blocked", reason: check.reason });

  const rr = await rules(r.name);
  const { role, missing } = await roleIn(ens, rr, check.signer as Address, signed.certName);
  if (role !== "steerer" && role !== "evaluator") {
    return broadcast(r, { type: "steer.blocked", by: check.signer, reason: missing ?? "not allowed to steer" });
  }
  if (!r.jobId || !r.target) return broadcast(r, { type: "steer.blocked", reason: "no active job" });

  broadcast(r, { type: "steer.received", by: signed.certName, text: signed.text });
  const n = ++r.steers;
  const v = await checkSteer(r.jobId, r.target, signed.text, n, (e) => broadcast(r, e));
  broadcast(r, { type: `steer.${v.verdict}`, by: signed.certName, claim: v.claim, explanation: v.explanation });

  if (v.verdict === "confirmed" && v.finding) {
    broadcast(r, { type: "finding.proven", title: v.finding.title, severity: v.finding.severity, via: signed.certName });
    const lesson = await addLesson({
      rule: v.finding.hypothesis,
      learnedFrom: signed.certName,
      jobId: r.jobId,
      pocFile: `J${r.jobId}_s${n}`,
    });
    broadcast(r, { type: "playbook.lesson", id: lesson.id, rule: lesson.rule, from: signed.certName });
    // Next: evaluator calls GuildEscrow.creditSteer(jobId, signer, points) on Tachi.
  }
}

const http = createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/jobs") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { room: name, jobId, target } = JSON.parse(body || "{}");
    const r = room(name);
    Object.assign(r, { jobId: String(jobId), target, steers: 0 });
    broadcast(r, { type: "job.started", jobId, target });
    audit(String(jobId), target, (e) => broadcast(r, e)).catch((e) => broadcast(r, { type: "agent.error", message: String(e) }));
    res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ server: http });
wss.on("connection", (ws, req) => {
  const name = decodeURIComponent((req.url ?? "").replace(/^\/rooms\//, ""));
  if (!name.endsWith(".eth")) return ws.close(1008, "room must be an ENS name");
  const r = room(name);
  r.sockets.add(ws);
  broadcast(r, { type: "presence", viewers: r.sockets.size });
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw), (_k, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));
      if (msg.type === "steer") onSteer(r, msg.steer).catch((e) => broadcast(r, { type: "agent.error", message: String(e) }));
    } catch {
      ws.send(JSON.stringify({ type: "error", message: "bad message" }));
    }
  });
  ws.on("close", () => {
    r.sockets.delete(ws);
    broadcast(r, { type: "presence", viewers: r.sockets.size });
  });
});

http.listen(PORT, () => console.log(`Guildhall room server on :${PORT}`));
