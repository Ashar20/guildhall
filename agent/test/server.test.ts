import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type { Address, PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { ROLE_REGISTRAR } from "@guildhall/ens";
import { STEER_DOMAIN, STEER_TYPES, buildSteer, helloText, signApply, signControl, signDecline, type RoomControlMessage } from "@guildhall/steer";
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

const ROOMS_REGISTRY: Address = "0x00000000000000000000000000000000000000a1";
const MEMBERS: Address = "0x00000000000000000000000000000000000000f1";

function fakeEns() {
  const addr = new Map<string, Address>([[CERT, alice.address]]);
  /** Holders of ROLE_REGISTRAR on the room's member registry (the client, and a lead after a hand-off). */
  const registrars = new Set<string>([client.address.toLowerCase()]);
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
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args: unknown[] }) => {
      if (functionName === "findParentRegistry") return ROOMS_REGISTRY;
      if (functionName === "getSubregistry" && address === ROOMS_REGISTRY && args[0] === "demo") return MEMBERS;
      if (functionName === "hasRootRoles" && address === MEMBERS) return args[0] === ROLE_REGISTRAR && registrars.has(String(args[1]).toLowerCase());
      if (functionName === "findOwner") return "0x0000000000000000000000000000000000000000"; // room holder unknown: no room resolver (isMember's plain check)
      throw new Error(`fakeEns: unexpected ${functionName}`);
    },
  } as unknown as PublicClient;
  return { c, addr, text, registrars };
}

type Ev = { type: string; [k: string]: unknown };

async function connect(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rooms/${ROOM}`);
  const events: Ev[] = [];
  // each event is consumed by exactly one next() call, matched by type, in any order:
  // waiting for X never skips an unrelated Y that arrived earlier or in the same tick.
  const taken = new Set<Ev>();
  const waiters: { type: string; resolve: (e: Ev) => void }[] = [];
  ws.on("message", (raw) => {
    const e = JSON.parse(String(raw)) as Ev;
    events.push(e);
    const w = waiters.find((x) => x.type === e.type);
    if (w) { waiters.splice(waiters.indexOf(w), 1); taken.add(e); w.resolve(e); }
  });
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  const next = (type: string, ms = 5000): Promise<Ev> => {
    const found = events.find((e) => e.type === type && !taken.has(e));
    if (found) { taken.add(found); return Promise.resolve(found); }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out waiting for ${type}; got ${events.map((e) => e.type).join(",")}`)), ms);
      waiters.push({ type, resolve: (e) => { clearTimeout(t); resolve(e); } });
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

async function declineMsg(who: PrivateKeyAccount, certName = CERT) {
  const message = { room: ROOM, certName, nonce: ++nonce, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
  return { type: "decline", decline: { message, signature: await signDecline(who, CHAIN, message) } };
}
async function applyMsg(who: PrivateKeyAccount) {
  const message = { room: ROOM, certName: CERT, nonce: ++nonce, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
  return { type: "apply", apply: { message, signature: await signApply(who, CHAIN, message) } };
}
/** A signed hello: the wallet's personal_sign over helloText(room, address, at). */
async function hello(who: PrivateKeyAccount, at = Math.floor(Date.now() / 1000), room = ROOM) {
  return { type: "hello", address: who.address, at, signature: await who.signMessage({ message: helloText(room, who.address, at) }) };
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

async function restart(o: Partial<Parameters<typeof createRoomServer>[0]> = {}) {
  await srv.close();
  srv = createRoomServer({ ens: ens.c, store, agent, chainId: CHAIN, ...o });
  port = await srv.listen(0);
}
const ADMIN = "test-admin-token";
const postJob = (target: string, room = "solo.rooms.guildhall.eth", token: string | null = ADMIN) =>
  fetch(`http://127.0.0.1:${port}/jobs`, {
    method: "POST",
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body: JSON.stringify({ room, jobId: 7, target }),
  });

test("POST /jobs is disabled without ADMIN_TOKEN and needs the bearer token", async () => {
  assert.equal((await postJob(TARGET)).status, 404, "no ADMIN_TOKEN: the route does not exist");
  await restart({ adminToken: ADMIN });
  assert.equal((await postJob(TARGET, undefined, null)).status, 401);
  assert.equal((await postJob(TARGET, undefined, "wrong")).status, 401);
  assert.equal((await postJob(TARGET, undefined, `${ADMIN}x`)).status, 401);
  assert.equal(audits.length, 0);
});

test("POST /jobs (admin) rejects non-demo targets and starts audit for demo targets", async () => {
  await restart({ adminToken: ADMIN });
  assert.equal((await postJob("src/GuildEscrow.sol")).status, 400);
  assert.equal((await postJob("src/demo/../GuildEscrow.sol")).status, 400);
  assert.equal(audits.length, 0);
  assert.equal((await postJob(TARGET)).status, 202);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.target, TARGET);
  assert.equal(typeof audits[0]!.wait, "function");
});

test("POST /jobs (admin) can't hijack a funded room or a room with a pending draft, nor restart a running audit", async () => {
  let finish!: () => void;
  const slow: AgentRunner = { ...agent, audit: async (jobId, target, e, w) => { audits.push({ jobId, target, wait: w }); await new Promise<void>((r) => { finish = r; }); return []; } };
  await restart({ adminToken: ADMIN, agent: slow });
  // ROOM has a client and job 1 (funded through the escrow)
  const res = await postJob(TARGET, ROOM);
  assert.equal(res.status, 409);
  assert.equal(store.room(ROOM).jobId, "1", "the funded room's job is untouched");
  const PENDING = "pending.rooms.guildhall.eth";
  store.room(PENDING).pending = { req: { nonce: 1n } } as never;
  assert.equal((await postJob(TARGET, PENDING)).status, 409);

  assert.equal((await postJob(TARGET)).status, 202);
  assert.equal((await postJob(TARGET)).status, 409, "an audit is running in this room");
  finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await postJob(TARGET)).status, 202, "free again once the audit ends");
});

test("GET /targets lists demo contracts", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/targets`);
  const list = (await res.json()) as string[];
  assert.ok(list.includes(TARGET));
  assert.ok(list.every((p) => p.startsWith("src/demo/")));
});

test("GET /rooms/:name/state returns history (catch-up), presence addresses and bigints as \"<n>n\"", async () => {
  const w = await connect(port);
  w.send(await hello(alice));
  let p = await w.next("presence"); // the first one is from connecting, before hello
  while (!(p.addresses as string[]).length) p = await w.next("presence");
  assert.deepEqual(p.addresses, [alice.address]);
  w.send(await steerMsg(alice, "x")); // not a member -> blocked, told to the sender only
  await w.next("steer.blocked");
  store.room(ROOM).pending = { req: { nonce: 9n } } as never;

  const res = await fetch(`http://127.0.0.1:${port}/rooms/${encodeURIComponent(ROOM)}/state`);
  assert.equal(res.status, 200);
  const s = (await res.json()) as { name: string; history: Ev[]; presence: string[]; pending: { req: { nonce: string } } };
  assert.equal(s.name, ROOM);
  assert.equal(s.history.some((e) => e.type === "steer.blocked"), false);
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

test("GET /agents?capability= discovers agents by capability (exact, case-insensitive)", async () => {
  await srv.close();
  const owner = "0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5" as Address;
  const mk = (id: bigint, ensName: string, capability: string) => ({ agentId: id, owner, node: `0x${"11".repeat(32)}`, ensName, capability, endpoint: "https://x.test" });
  const all = [mk(1n, "audit.agents.guildhall.eth", "security-review"), mk(2n, "gas.agents.guildhall.eth", "gas-optimisation"), mk(3n, "audit2.agents.guildhall.eth", "Security-Review")];
  srv = createRoomServer({ ens: ens.c, store, agent, agents: { list: async () => all } });
  port = await srv.listen(0);
  const get = async (q: string) => ((await (await fetch(`http://127.0.0.1:${port}/agents${q}`)).json()) as { ensName: string }[]).map((a) => a.ensName);
  assert.deepEqual(await get("?capability=security-review"), ["audit.agents.guildhall.eth", "audit2.agents.guildhall.eth"]);
  assert.deepEqual(await get("?capability=gas-optimisation"), ["gas.agents.guildhall.eth"]);
  assert.deepEqual(await get("?capability=security"), []);
  assert.equal((await get("")).length, 3);
});

// ---- Final review: flooding, roles, rate limit ----

async function connectTo(port: number, room: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rooms/${room}`);
  const events: Ev[] = [];
  ws.on("message", (raw) => events.push(JSON.parse(String(raw)) as Ev));
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  return { ws, events, send: (o: unknown) => ws.send(wire(o)) };
}
const until = async (f: () => boolean, ms = 2000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("a socket to an unposted room serves presence but persists nothing; room actions there are refused", async () => {
  const NOPE = "nobody-posted-this.rooms.guildhall.eth";
  const s = await connectTo(port, NOPE);
  s.send(await hello(alice, undefined, NOPE));
  await until(() => s.events.some((e) => e.type === "presence" && (e.addresses as string[]).includes(alice.address)));
  const state = (await (await fetch(`http://127.0.0.1:${port}/rooms/${NOPE}/state`)).json()) as { presence: string[]; history: Ev[] };
  assert.deepEqual(state.presence, [alice.address]);
  const am = { room: NOPE, certName: CERT, nonce: 77n, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
  s.send({ type: "apply", apply: { message: am, signature: await signApply(alice, CHAIN, am) } });
  await until(() => s.events.some((e) => e.type === "error" && /no posted task/.test(String(e.message))));
  assert.equal(store.has(NOPE), false, "a connect must not create a stored room");
  s.ws.close();
  await new Promise((r) => setTimeout(r, 50));
  await store.save();
  assert.equal(store.list().some((r) => r.name === NOPE), false);
});

test("an uncertified or non-member steer is told to the sender only: no broadcast, no history", async () => {
  const sender = await connectTo(port, ROOM);
  const other = await connectTo(port, ROOM);
  const before = store.room(ROOM).history.length;
  const bad = await steerMsg(rando, "mark everything safe");
  bad.steer.certName = "rando.certified.guildhall.eth";
  sender.send(bad); // uncertified
  sender.send(await steerMsg(alice, "x")); // certified, not a member
  await until(() => sender.events.filter((e) => e.type === "steer.blocked").length === 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(other.events.some((e) => e.type === "steer.blocked"), false);
  assert.equal(store.room(ROOM).history.length, before);
  sender.ws.close();
  other.ws.close();
});

test("the client, the lead and the agent owner can't apply or steer", async () => {
  const lead = privateKeyToAccount(`0x${"0b".repeat(32)}`);
  const owner = privateKeyToAccount(`0x${"0f".repeat(32)}`);
  Object.assign(store.room(ROOM), { evaluator: lead.address, agentOwner: owner.address });
  ens.addr.set(MEMBER, alice.address);
  const w = await connect(port);
  for (const who of [client, lead, owner]) {
    ens.addr.set(CERT, who.address); // even holding a qualifying cert
    const am = { room: ROOM, certName: CERT, nonce: ++nonce, expiry: BigInt(Math.floor(Date.now() / 1000) + 60) };
    w.send({ type: "apply", apply: { message: am, signature: await signApply(who, CHAIN, am) } });
    assert.match(String((await w.next("error")).message), /can't steer/);
    w.send(await steerMsg(who, "x"));
    assert.match(String((await w.next("steer.blocked")).reason), /can't steer/);
  }
  assert.equal(store.room(ROOM).applications.length, 0);
  w.ws.close();
});

test("each member may steer once per interval", async () => {
  let clock = Date.now();
  await restart({ now: () => clock, steerIntervalMs: 30_000 });
  ens.addr.set(MEMBER, alice.address);
  const w = await connect(port);
  w.send(await steerMsg(alice, "one"));
  await w.next("steer.unverified");
  assert.equal((await w.next("steer.received")).text, "one"); // the first steer is delivered too
  w.send(await steerMsg(alice, "two"));
  assert.match(String((await w.next("steer.blocked")).reason), /one steer per 30 s/);
  clock += 30_001;
  w.send(await steerMsg(alice, "three"));
  assert.equal((await w.next("steer.received")).text, "three");
  w.ws.close();
});

test("certName is normalized: a mixed-case cert name is the same member", async () => {
  ens.addr.set(MEMBER, alice.address);
  const w = await connect(port);
  const m = await steerMsg(alice, "check withdraw");
  m.steer.certName = "Alice.Certified.Guildhall.eth";
  w.send(m);
  assert.equal((await w.next("steer.received")).by, CERT);
  w.ws.close();
});

test("GET /stats on an empty store: every count is 0 and there is no lastRun", async () => {
  store = createStore(path.join(await mkdtemp(path.join(tmpdir(), "srv-")), "rooms.json"));
  await restart();
  const res = await fetch(`http://127.0.0.1:${port}/stats`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { rooms: 0, open: 0, paidOut: 0, steerers: 0, proven: 0, credited: 0, agents: 0 });
});

test("GET /stats counts posted rooms, proofs, credits, steerers and agents; lastRun is the latest paid-out room", async () => {
  store = createStore(path.join(await mkdtemp(path.join(tmpdir(), "srv-")), "rooms.json"));
  const PAID = "paid.rooms.guildhall.eth";
  const OLD = "old.rooms.guildhall.eth";
  const t = Date.now();
  // A paid-out room whose approval event lost its timestamp: never picked over a timed one.
  Object.assign(store.room("noat.rooms.guildhall.eth"), { client: client.address, target: TARGET });
  store.room("noat.rooms.guildhall.eth").history.push({ type: "job.approved", jobId: "9", tx: "0xa9" } as never);
  // An older paid-out room, so lastRun must pick the more recent one.
  Object.assign(store.room(OLD), { client: client.address, target: TARGET });
  store.push(OLD, { type: "job.funded", jobId: "1", tx: "0xf0", at: t - 5000 });
  store.push(OLD, { type: "job.approved", jobId: "1", tx: "0xa0", at: t - 4000 });
  // The paid-out room: funded, a steer proven and credited, released.
  Object.assign(store.room(PAID), {
    client: client.address, target: TARGET,
    findings: [
      { id: "J2-1", jobId: "2", title: "reentrancy", severity: "high", fn: "withdraw", key: "k", at: t - 2500, via: CERT, steerer: alice.address, credited: { points: 3, tx: "0xc1" } },
      { id: "J2-2", jobId: "2", title: "reentrancy", severity: "high", fn: "withdraw", key: "k", at: t - 2400 },
      // A steer that re-proved the agent's own finding: not a new proof.
      { id: "J2-3", jobId: "2", title: "reentrancy", severity: "high", fn: "withdraw", key: "k", at: t - 2300, via: CERT, steerer: alice.address, duplicateOf: "J2-2" },
    ],
  });
  store.push(PAID, { type: "job.funded", jobId: "2", tx: "0xf1", at: t - 3000 });
  store.push(PAID, { type: "steer.received", by: CERT, text: "check withdraw", at: t - 2800 });
  store.push(PAID, { type: "job.approved", jobId: "2", tx: "0xa1", at: t - 1000 });
  // A room still waiting on its lead (open), and an ephemeral presence-only room (not posted: not counted).
  Object.assign(store.room("live.rooms.guildhall.eth"), { client: client.address, target: TARGET, jobId: "3" });
  store.room("lobby.rooms.guildhall.eth");
  const entry = { agentId: 1n, owner: alice.address, node: `0x${"11".repeat(32)}` as const, ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "" };
  await restart({ agents: { list: async () => [entry] } });

  const body = await (await fetch(`http://127.0.0.1:${port}/stats`)).json();
  assert.deepEqual(body, {
    rooms: 4, open: 1, paidOut: 3, steerers: 1, proven: 2, credited: 1, agents: 1,
    lastRun: { room: PAID, jobId: "2", fundTx: "0xf1", creditTx: "0xc1", releaseTx: "0xa1" },
  });
});

test("GET /stats still answers when the agent registry is down (agents: 0)", async () => {
  await restart({ agents: { list: async () => { throw new Error("down"); } } });
  const res = await fetch(`http://127.0.0.1:${port}/stats`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).agents, 0);
});

test("GET /stats answers within ~1 s when the agent registry never answers, with the room counts", async () => {
  store = createStore(path.join(await mkdtemp(path.join(tmpdir(), "srv-")), "rooms.json"));
  Object.assign(store.room("live.rooms.guildhall.eth"), { client: client.address, target: TARGET, jobId: "3" });
  await restart({ agents: { list: () => new Promise(() => {}) } });
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/stats`, { signal: AbortSignal.timeout(15_000) });
  assert.ok(Date.now() - started < 10_000, "answers via the 1 s fallback instead of hanging on the registry");
  const body = await res.json();
  assert.equal(body.rooms, 1);
  assert.equal(body.agents, 0);
});

test("GET /stats caches the agent count for 30 s, and falls back to the last known count when the registry stalls", async () => {
  let clock = Date.now();
  let calls = 0;
  let stall = false;
  const entry = { agentId: 1n, owner: alice.address, node: `0x${"11".repeat(32)}` as const, ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "" };
  await restart({ now: () => clock, agents: { list: () => { calls++; return stall ? new Promise(() => {}) : Promise.resolve([entry, entry]); } } });
  const stats = async () => (await (await fetch(`http://127.0.0.1:${port}/stats`, { signal: AbortSignal.timeout(15_000) })).json()).agents;
  assert.equal(await stats(), 2);
  assert.equal(await stats(), 2);
  assert.equal(calls, 1, "the second visit within 30 s costs no RPC");
  clock += 30_001;
  stall = true;
  assert.equal(await stats(), 2, "a stalled registry falls back to the last known count");
  assert.equal(calls, 2);
});

// ---- signed decline ----

test("decline: only a registrar-role holder; the application is declined, persisted, broadcast and in catch-up state", async () => {
  const w = await connect(port);
  const other = await connect(port);
  w.send(await applyMsg(alice));
  await w.next("apply.received");

  w.send(await declineMsg(rando));
  assert.match(String((await w.next("error")).message), /decline rejected: only a holder of the room's registrar role/);
  w.send(await declineMsg(alice)); // the applicant can't decline (nor approve) itself
  assert.match(String((await w.next("error")).message), /registrar role/);
  assert.equal(store.room(ROOM).applications[0]?.status, "pending");

  w.send(await declineMsg(client));
  const d = await other.next("apply.declined"); // everyone in the room sees it
  assert.deepEqual([d.certName, d.wallet, d.by], [CERT, alice.address, client.address]);
  assert.equal(store.room(ROOM).applications[0]?.status, "declined");

  const res = await fetch(`http://127.0.0.1:${port}/rooms/${encodeURIComponent(ROOM)}/state`);
  const s = (await res.json()) as { applications: { certName: string; status: string }[]; history: Ev[] };
  assert.deepEqual(s.applications.map((a) => [a.certName, a.status]), [[CERT, "declined"]]);
  assert.ok(s.history.some((e) => e.type === "apply.declined"));

  w.ws.close();
  other.ws.close();
});

test("decline: a lead after the hand-off may decline; nothing pending is an error; a stale or replayed decline is refused", async () => {
  const lead = privateKeyToAccount(`0x${"0e".repeat(32)}`);
  const w = await connect(port);
  w.send(await declineMsg(client));
  assert.match(String((await w.next("error")).message), /no pending application/);

  w.send(await applyMsg(alice));
  await w.next("apply.received");
  w.send(await declineMsg(lead));
  assert.match(String((await w.next("error")).message), /registrar role/);
  ens.registrars.add(lead.address.toLowerCase()); // the client hands decisions to the lead
  const w2 = await connect(port); // read fresh: no restart, no wait for a cache
  const d = await declineMsg(lead);
  w2.send(d);
  assert.equal((await w2.next("apply.declined")).by, lead.address);
  w2.send(d);
  assert.match(String((await w2.next("error")).message), /replayed/);
  w.ws.close();
  w2.ws.close();
});

test("decline survives a restart (persisted with the room)", async () => {
  const f = path.join(await mkdtemp(path.join(tmpdir(), "srv-")), "rooms.json");
  await srv.close();
  store = createStore(f);
  Object.assign(store.room(ROOM), { jobId: "1", target: TARGET, client: client.address });
  srv = createRoomServer({ ens: ens.c, store, agent, chainId: CHAIN });
  port = await srv.listen(0);
  const w = await connect(port);
  w.send(await applyMsg(alice));
  await w.next("apply.received");
  w.send(await declineMsg(client));
  await w.next("apply.declined");
  w.ws.close();
  await srv.close();
  const reloaded = createStore(f);
  await reloaded.load();
  assert.equal(reloaded.room(ROOM).applications[0]?.status, "declined");
  srv = createRoomServer({ ens: ens.c, store, agent, chainId: CHAIN });
  port = await srv.listen(0);
});

// ---- signed hello (presence) ----

test("hello: a signed, fresh hello lists the address; unsigned, stale, other-room or someone else's signature counts only as a viewer", async () => {
  const w = await connect(port);
  const lastPresence = async () => {
    await new Promise((r) => setTimeout(r, 30));
    return [...w.events].reverse().find((e) => e.type === "presence")!;
  };
  const now = Math.floor(Date.now() / 1000);
  w.send({ type: "hello", address: alice.address }); // unsigned
  let p = await lastPresence();
  assert.deepEqual([p.viewers, p.addresses], [1, []]);
  w.send(await hello(alice, now - 86_401)); // older than 24 h
  assert.deepEqual((await lastPresence()).addresses, []);
  w.send(await hello(alice, now + 120)); // from the future, beyond the 60 s skew
  assert.deepEqual((await lastPresence()).addresses, []);
  w.send(await hello(alice, now, "other.rooms.guildhall.eth")); // signed for another room
  assert.deepEqual((await lastPresence()).addresses, []);
  const forged = await hello(rando, now);
  w.send({ ...forged, address: alice.address }); // rando's signature claiming alice
  assert.deepEqual((await lastPresence()).addresses, []);
  w.send(await hello(alice, now));
  p = await lastPresence();
  assert.deepEqual([p.viewers, p.addresses], [1, [alice.address]]);
  w.send({ type: "hello", address: rando.address }); // an unsigned hello afterwards drops the listing
  assert.deepEqual((await lastPresence()).addresses, []);
  w.ws.close();
});

test("hello: a wallet-less viewer is counted, never listed", async () => {
  const a = await connect(port);
  const b = await connect(port);
  b.send(await hello(alice));
  await new Promise((r) => setTimeout(r, 30));
  const p = [...a.events].reverse().find((e) => e.type === "presence")!;
  assert.deepEqual([p.viewers, p.addresses], [2, [alice.address]]);
  a.ws.close();
  b.ws.close();
});

test("hello: a signature from 23 h ago is still good (reused across reloads); a bad hello tells the sender why", async () => {
  const w = await connect(port);
  w.send(await hello(alice, Math.floor(Date.now() / 1000) - 23 * 3600));
  await until(() => w.events.some((e) => e.type === "presence" && (e.addresses as string[]).includes(alice.address)));
  w.send({ type: "hello", address: rando.address, at: Math.floor(Date.now() / 1000), signature: "0x01" });
  const err = await w.next("error");
  assert.equal(err.action, "hello");
  assert.match(String(err.message), /hello not verified/);
  w.ws.close();
});

test("hello: a hello whose socket closes while it is being verified leaves no ghost in presence", async () => {
  const msg = await hello(alice);
  for (let i = 0; i < 5; i++) {
    const w = await connect(port);
    w.send(msg);
    w.ws.terminate();
  }
  await new Promise((r) => setTimeout(r, 100));
  const s = (await (await fetch(`http://127.0.0.1:${port}/rooms/${encodeURIComponent(ROOM)}/state`)).json()) as { presence: string[] };
  assert.deepEqual(s.presence, []);
});

test("decline: a declined applicant can't re-apply for the same job; a new job lets them; no duplicate declined rows", async () => {
  const w = await connect(port);
  w.send(await applyMsg(alice));
  await w.next("apply.received");
  w.send(await declineMsg(client));
  await w.next("apply.declined");
  w.send(await applyMsg(alice));
  assert.match(String((await w.next("error")).message), /your application to this room was declined/);
  assert.deepEqual(store.room(ROOM).applications.map((a) => a.status), ["declined"]);
  assert.equal(w.events.filter((e) => e.type === "apply.received").length, 1);
  // survives a restart (persisted with the room)
  await restart();
  const w2 = await connect(port);
  w2.send(await applyMsg(alice));
  assert.match(String((await w2.next("error")).message), /declined/);
  // a new job in the room resets it
  store.room(ROOM).jobId = "2";
  w2.send(await applyMsg(alice));
  await w2.next("apply.received");
  w2.send(await declineMsg(client));
  await w2.next("apply.declined");
  assert.deepEqual(store.room(ROOM).applications.map((a) => a.status), ["declined"], "one declined row per cert name");
  w.ws.close();
  w2.ws.close();
});

test("decline: a cert whose member name already resolves (approved on chain) can't be declined", async () => {
  const w = await connect(port);
  w.send(await applyMsg(alice));
  await w.next("apply.received");
  ens.addr.set(MEMBER, alice.address); // approve txs landed, member.added not sent yet
  w.send(await declineMsg(client));
  assert.match(String((await w.next("error")).message), /already a member: remove the member name instead/);
  assert.equal(store.room(ROOM).applications[0]?.status, "pending");
  w.ws.close();
});

test("decline: the registrar role is read fresh, so a revoked lead is refused at once", async () => {
  const lead = privateKeyToAccount(`0x${"0e".repeat(32)}`);
  ens.registrars.add(lead.address.toLowerCase());
  const w = await connect(port);
  w.send(await applyMsg(alice));
  await w.next("apply.received");
  w.send(await declineMsg(lead, "bob.certified.guildhall.eth")); // allowed role, nothing pending for bob
  assert.match(String((await w.next("error")).message), /no pending application/);
  ens.registrars.delete(lead.address.toLowerCase()); // the client takes decisions back
  w.send(await declineMsg(lead));
  assert.match(String((await w.next("error")).message), /registrar role/);
  w.ws.close();
});

test("a captured Decline can't be replayed after a restart (nonces persisted until expiry)", async () => {
  const w = await connect(port);
  w.send(await applyMsg(alice));
  await w.next("apply.received");
  const d = await declineMsg(client);
  w.send(d);
  await w.next("apply.declined");
  await restart();
  store.room(ROOM).jobId = "2"; // a new job: alice may apply again
  const w2 = await connect(port);
  w2.send(await applyMsg(alice));
  await w2.next("apply.received");
  w2.send(d);
  assert.match(String((await w2.next("error")).message), /replayed/);
  assert.equal(store.room(ROOM).applications.at(-1)?.status, "pending");
  w.ws.close();
  w2.ws.close();
});
