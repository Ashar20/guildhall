import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type { Address, PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { STEER_DOMAIN, STEER_TYPES, buildSteer, signApply, signControl, type RoomControlMessage } from "@guildhall/steer";
import { createStore, type Store } from "../src/store.js";
import { createRoomServer, type AgentRunner } from "../src/room-server.js";

const CHAIN = 11155111;
const ROOM = "demo.rooms.guildhall.eth";
const CERT = "alice.certified.guildhall.eth";
const MEMBER = "alice.demo.rooms.guildhall.eth";
const TARGET = "src/demo/VulnerableVault.sol";

const alice = privateKeyToAccount(`0x${"0a".repeat(32)}`);
const client = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const rando = privateKeyToAccount(`0x${"0d".repeat(32)}`);

// bigints go over the wire as "123n" (the server revives them).
const wire = (o: unknown) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));

function fakeEns() {
  const addr = new Map<string, Address>([[CERT, alice.address]]);
  const text = new Map<string, string>([
    [`${ROOM}|guild.steer`, "certified:security"],
    [`${CERT}|guild.skills`, "security"],
    [`${CERT}|guild.score`, "5"],
  ]);
  const c = {
    getEnsAddress: async ({ name }: { name: string }) => addr.get(name) ?? null,
    getEnsText: async ({ name, key }: { name: string; key: string }) => text.get(`${name}|${key}`) ?? null,
    getEnsName: async () => null,
    getEnsAvatar: async () => null,
  } as unknown as PublicClient;
  return { c, addr, text };
}

type Ev = { type: string; [k: string]: unknown };

async function connect(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rooms/${ROOM}`);
  const events: Ev[] = [];
  const waiters: { pred: (e: Ev) => boolean; resolve: (e: Ev) => void }[] = [];
  ws.on("message", (raw) => {
    const e = JSON.parse(String(raw)) as Ev;
    events.push(e);
    for (const w of [...waiters]) if (w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
  });
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  let seen = 0; // next() only matches events after the previous match
  const next = (type: string, ms = 2000): Promise<Ev> => {
    const i = events.findIndex((e, k) => k >= seen && e.type === type);
    if (i >= 0) { seen = i + 1; return Promise.resolve(events[i]!); }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out waiting for ${type}; got ${events.map((e) => e.type).join(",")}`)), ms);
      waiters.push({ pred: (e) => e.type === type, resolve: (e) => { clearTimeout(t); seen = events.length; resolve(e); } });
    });
  };
  const send = (o: unknown) => ws.send(wire(o));
  return { ws, events, next, send };
}

let nonce = 100n;
async function steerMsg(who: PrivateKeyAccount, text: string) {
  const message = buildSteer(ROOM, 1n, text, ++nonce);
  const signature = await who.signTypedData({ domain: STEER_DOMAIN(CHAIN), types: STEER_TYPES, primaryType: "Steer", message });
  return { type: "steer", steer: { message, text, signature, certName: CERT } };
}
async function controlMsg(who: PrivateKeyAccount, action: "pause" | "resume") {
  const message: RoomControlMessage = { room: ROOM, action, nonce: ++nonce, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
  return { type: "control", control: { message, signature: await signControl(who, CHAIN, message) } };
}

let ens: ReturnType<typeof fakeEns>;
let store: Store;
let srv: ReturnType<typeof createRoomServer>;
let port: number;
let audits: { jobId: string; target: string; wait: unknown }[];

const agent: AgentRunner = {
  audit: async (jobId, target, _emit, waitIfPaused) => { audits.push({ jobId, target, wait: waitIfPaused }); return []; },
  checkSteer: async (_j, _t, text, _n, emit, waitIfPaused) => {
    await waitIfPaused(); // stands in for "before the PoC run"
    emit({ type: "agent.testing", title: "poc", fn: "withdraw" });
    return { verdict: "unverified", claim: text, explanation: "fake" };
  },
  addLesson: async () => { throw new Error("not used"); },
};

beforeEach(async () => {
  ens = fakeEns();
  store = createStore(path.join(await mkdtemp(path.join(tmpdir(), "srv-")), "rooms.json"));
  const r = store.room(ROOM);
  Object.assign(r, { jobId: "1", target: TARGET, client: client.address });
  audits = [];
  srv = createRoomServer({ ens: ens.c, store, agent, chainId: CHAIN });
  port = await srv.listen(0);
});
afterEach(async () => { await srv.close(); });

test("stale membership: a non-member is blocked, then passes right after member.added", async () => {
  const w = await connect(port);
  const am = { room: ROOM, certName: CERT, nonce: 1n, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
  w.send({ type: "apply", apply: { message: am, signature: await signApply(alice, CHAIN, am) } });
  const applied = await w.next("apply.received");
  assert.equal(applied.certName, CERT);
  assert.equal(store.room(ROOM).applications[0]?.status, "pending");

  w.send(await steerMsg(alice, "check withdraw() for reentrancy"));
  const blocked = await w.next("steer.blocked");
  assert.equal(blocked.reason, "not a member of this room");

  ens.addr.set(MEMBER, alice.address); // the client mints alice.<room>
  w.send({ type: "member.added", certName: CERT });
  const approved = await w.next("member.approved");
  assert.equal(approved.certName, CERT);
  assert.equal(store.room(ROOM).applications[0]?.status, "approved");

  w.send(await steerMsg(alice, "check withdraw() for reentrancy"));
  const got = await w.next("steer.received");
  assert.equal(got.by, CERT);
  await w.next("steer.unverified");
  w.ws.close();
});

test("an apply whose cert doesn't resolve to the signer is refused", async () => {
  const w = await connect(port);
  const message = { room: ROOM, certName: CERT, nonce: 2n, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
  w.send({ type: "apply", apply: { message, signature: await signApply(rando, CHAIN, message) } });
  await w.next("error");
  assert.equal(store.room(ROOM).applications.length, 0);
  w.ws.close();
});

test("pause: only client or evaluator; a paused room holds the next PoC until resume", async () => {
  ens.addr.set(MEMBER, alice.address);
  const w = await connect(port);

  w.send(await controlMsg(rando, "pause"));
  const rej = await w.next("control.rejected");
  assert.equal(rej.by, rando.address);
  assert.equal(store.room(ROOM).paused, false);

  w.send(await controlMsg(client, "pause"));
  await w.next("agent.paused");
  assert.equal(store.room(ROOM).paused, true);

  w.send(await steerMsg(alice, "look at withdraw"));
  await w.next("steer.received");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(w.events.some((e) => e.type === "agent.testing"), false, "PoC ran while paused");

  w.send(await controlMsg(client, "resume"));
  await w.next("agent.resumed");
  await w.next("agent.testing");
  assert.equal(store.room(ROOM).paused, false);
  w.ws.close();
});

test("evaluator can pause too", async () => {
  store.room(ROOM).evaluator = alice.address;
  const w = await connect(port);
  w.send(await controlMsg(alice, "pause"));
  await w.next("agent.paused");
  w.ws.close();
});

test("POST /jobs rejects non-demo targets and starts audit for demo targets", async () => {
  const post = (target: string) =>
    fetch(`http://127.0.0.1:${port}/jobs`, { method: "POST", body: JSON.stringify({ room: ROOM, jobId: 7, target }) });
  assert.equal((await post("src/GuildEscrow.sol")).status, 400);
  assert.equal((await post("src/demo/../GuildEscrow.sol")).status, 400);
  assert.equal(audits.length, 0);
  assert.equal((await post(TARGET)).status, 202);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.target, TARGET);
  assert.equal(typeof audits[0]!.wait, "function");
});

test("GET /targets lists demo contracts", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/targets`);
  const list = (await res.json()) as string[];
  assert.ok(list.includes(TARGET));
  assert.ok(list.every((p) => p.startsWith("src/demo/")));
});

test("GET /rooms/:name/state returns history (catch-up), presence addresses and bigints as \"<n>n\"", async () => {
  const w = await connect(port);
  w.send({ type: "hello", address: alice.address });
  let p = await w.next("presence"); // the first one is from connecting, before hello
  while (!(p.addresses as string[]).length) p = await w.next("presence");
  assert.deepEqual(p.addresses, [alice.address]);
  w.send(await steerMsg(alice, "x")); // not a member -> blocked, recorded in history
  await w.next("steer.blocked");
  store.room(ROOM).pending = { req: { nonce: 9n } } as never;

  const res = await fetch(`http://127.0.0.1:${port}/rooms/${encodeURIComponent(ROOM)}/state`);
  assert.equal(res.status, 200);
  const s = (await res.json()) as { name: string; history: Ev[]; presence: string[]; pending: { req: { nonce: string } } };
  assert.equal(s.name, ROOM);
  assert.ok(s.history.some((e) => e.type === "steer.blocked"));
  assert.deepEqual(s.presence, [alice.address]);
  assert.equal(s.pending.req.nonce, "9n");
  w.ws.close();
});

test("a malformed room URL closes with 1008 and the server keeps serving", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rooms/%E0%A4%A.eth`);
  const code = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("socket was not closed (server handler threw?)")), 2000);
    ws.once("close", (c) => { clearTimeout(t); resolve(c); });
    ws.once("error", (e) => { clearTimeout(t); reject(e); });
  });
  assert.equal(code, 1008);
  assert.equal((await fetch(`http://127.0.0.1:${port}/targets`)).status, 200);
});

test("unauthenticated steer rejections go to the sender only and leave history unchanged", async () => {
  const w = await connect(port);
  const before = store.room(ROOM).history.length;
  const bad = await steerMsg(alice, "x");
  bad.steer.signature = "0x1234";
  w.send(bad);
  assert.equal((await w.next("steer.blocked")).reason, "bad-signature");
  w.send({ type: "steer", steer: 42 });
  await w.next("steer.blocked");
  assert.equal(store.room(ROOM).history.length, before);
  assert.equal(w.events.some((e) => e.type === "agent.error"), false);
  w.ws.close();
});

test("member.added ignores certNames outside the cert parent", async () => {
  ens.addr.set("alice.evil.eth", alice.address);
  ens.addr.set(MEMBER, alice.address);
  const w = await connect(port);
  w.send({ type: "member.added", certName: "alice.evil.eth" });
  await w.next("error");
  assert.equal(store.room(ROOM).history.some((e) => e.type === "member.approved"), false);
  w.ws.close();
});

test("a WS request target of \"//\" closes with 1008 and the server keeps serving", async () => {
  const net = await import("node:net");
  // ws clients can't send a bare "//" path, so speak the upgrade by hand.
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  sock.write(
    "GET // HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  const data = await new Promise<Buffer>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => resolve(buf), 1000);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      // 101 headers, then a close frame (opcode 0x88) carrying 1008 (0x03f0)
      const i = buf.indexOf("\r\n\r\n");
      if (i >= 0 && buf.length >= i + 6) { clearTimeout(t); resolve(buf); }
    });
    sock.once("error", (e) => { clearTimeout(t); reject(e); });
  });
  sock.destroy();
  const i = data.indexOf("\r\n\r\n");
  assert.match(data.subarray(0, i).toString(), /^HTTP\/1\.1 101/);
  const frame = data.subarray(i + 4);
  assert.equal(frame[0], 0x88, "expected a close frame");
  assert.equal(frame.readUInt16BE(2), 1008);
  assert.equal((await fetch(`http://127.0.0.1:${port}/targets`)).status, 200);
});

// ---- certs ----

const post = (body: unknown) =>
  fetch(`http://127.0.0.1:${port}/certs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("POST /certs verifies the cert in ENS, stores it, and GET /certs/:address returns it", async () => {
  assert.equal((await fetch(`http://127.0.0.1:${port}/certs/${alice.address}`)).status, 404);
  const res = await post({ certName: CERT, address: alice.address });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { certName: string; skills: string[]; score: number };
  assert.equal(body.certName, CERT);
  assert.deepEqual(body.skills, ["security"]);
  assert.equal(store.certOf(alice.address)?.certName, CERT);
  const got = await fetch(`http://127.0.0.1:${port}/certs/${alice.address.toLowerCase()}`);
  assert.equal(got.status, 200);
  const cert = (await got.json()) as { certName: string; address: string };
  assert.equal(cert.certName, CERT);
  assert.equal(cert.address, alice.address);
});

test("POST /certs refuses a cert that does not resolve to the address", async () => {
  const res = await post({ certName: CERT, address: rando.address });
  assert.equal(res.status, 403);
  assert.equal(store.certOf(rando.address), undefined);
});

test("POST /certs refuses names outside CERT_PARENT and bad input", async () => {
  ens.addr.set("alice.evil.eth", alice.address);
  ens.addr.set("x.alice.certified.guildhall.eth", alice.address);
  assert.equal((await post({ certName: "alice.evil.eth", address: alice.address })).status, 400);
  assert.equal((await post({ certName: "x.alice.certified.guildhall.eth", address: alice.address })).status, 400);
  assert.equal((await post({ certName: CERT, address: "0x12" })).status, 400);
  assert.equal((await post({ address: alice.address })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${port}/certs/nope`)).status, 400);
  assert.equal(store.certOf(alice.address), undefined);
});

test("GET /agents lists the registry's agents; without a registry it is an empty list", async () => {
  const empty = await fetch(`http://127.0.0.1:${port}/agents`);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), []);

  await srv.close();
  const agentOwner = "0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5" as Address;
  const entry = { agentId: 1n, owner: agentOwner, node: `0x${"11".repeat(32)}`, ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "https://x.test" };
  let down = false;
  srv = createRoomServer({ ens: ens.c, store, agent, agents: { list: async () => { if (down) throw new Error("tachi down"); return [entry]; } } });
  port = await srv.listen(0);
  const res = await fetch(`http://127.0.0.1:${port}/agents`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), [{ ...entry, agentId: "1n" }]);
  down = true;
  assert.equal((await fetch(`http://127.0.0.1:${port}/agents`)).status, 502);
});
