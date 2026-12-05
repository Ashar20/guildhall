import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type { Address, Hex, PublicClient } from "viem";
import { namehash } from "viem/ens";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  TACHI_SALT,
  escrowDomain,
  tokenDomain,
  signAcceptLead,
  signCreateJob,
  signCredit,
  signPermit,
  signRelease,
  signSetEvaluator,
  type CreateJobReq,
} from "@guildhall/steer";
import { createStore, type Store } from "../src/store.js";
import { createRoomServer, type AgentRunner } from "../src/room-server.js";
import { fakeRelay, type FakeRelay } from "../src/relay.js";
import { fakeScores, type FakeScores } from "../src/scores.js";

const ROOM = "demo.rooms.guildhall.eth";
const NODE = namehash(ROOM);
const CERT = "alice.certified.guildhall.eth";
const TARGET = "src/demo/VulnerableVault.sol";
const RELAY: Address = "0x00000000000000000000000000000000000beef1";
const TOKEN: Address = "0x00000000000000000000000000000000000beef2";
const ESCROW: Address = "0x00000000000000000000000000000000000beef3";
const D = escrowDomain(RELAY, TACHI_SALT);

const client = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const lead = privateKeyToAccount(`0x${"0b".repeat(32)}`);
const carol = privateKeyToAccount(`0x${"0e".repeat(32)}`); // replacement lead
const alice = privateKeyToAccount(`0x${"0a".repeat(32)}`); // steerer
const rando = privateKeyToAccount(`0x${"0d".repeat(32)}`);
const agentOwner = privateKeyToAccount(`0x${"0f".repeat(32)}`).address;

const wire = (o: unknown) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
const secs = (ttl: number) => BigInt(Math.floor(Date.now() / 1000) + ttl);

function fakeEns() {
  const text = new Map<string, string>([
    [`${ROOM}|guild.steer`, "certified:security"],
    [`${ROOM}|guild.target`, TARGET],
  ]);
  // ENSv2 ownership: the rooms registry holds <slug>.rooms.guildhall.eth; findOwner(label) is its holder.
  const owners = new Map<string, Address>([["demo", client.address]]);
  const reg = { down: false };
  const c = {
    getEnsAddress: async () => null,
    getEnsText: async ({ name, key }: { name: string; key: string }) => text.get(`${name}|${key}`) ?? null,
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (reg.down) throw new Error("sepolia rpc down");
      if (functionName === "findParentRegistry") return "0x00000000000000000000000000000000000000a1";
      if (functionName === "findOwner") return owners.get(args[0] as string) ?? "0x0000000000000000000000000000000000000000";
      throw new Error(`fakeEns: unexpected ${functionName}`);
    },
  } as unknown as PublicClient;
  return { c, text, owners, reg };
}

type Ev = { type: string; [k: string]: unknown };

async function connect(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rooms/${ROOM}`);
  const events: Ev[] = [];
  const waiters: { type: string; resolve: (e: Ev) => void }[] = [];
  ws.on("message", (raw) => {
    const e = JSON.parse(String(raw)) as Ev;
    events.push(e);
    for (const w of [...waiters]) if (w.type === e.type) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
  });
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  let seen = 0;
  const next = (type: string, ms = 2000): Promise<Ev> => {
    const i = events.findIndex((e, k) => k >= seen && e.type === type);
    if (i >= 0) { seen = i + 1; return Promise.resolve(events[i]!); }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out waiting for ${type}; got ${events.map((e) => e.type).join(",")}`)), ms);
      waiters.push({ type, resolve: (e) => { clearTimeout(t); seen = events.length; resolve(e); } });
    });
  };
  const send = (o: unknown) => ws.send(wire(o));
  return { ws, events, next, send };
}

let nonce = 1000n;
async function draft(over: Partial<CreateJobReq> = {}, signer: PrivateKeyAccount = client) {
  const req: CreateJobReq = {
    agentOwner, evaluator: lead.address, amount: 100n * 10n ** 18n, deadline: secs(86_400),
    roomNode: NODE, leadBps: 500, nonce: ++nonce, expiry: secs(3600), ...over,
  };
  const clientSig = await signCreateJob(signer, D, req);
  const permit = await signPermit(signer, tokenDomain(TOKEN, TACHI_SALT), {
    owner: signer.address, spender: ESCROW, value: req.amount, nonce: 0n, deadline: secs(3600),
  });
  return { room: ROOM, req, clientSig, permit };
}
const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/jobs/draft`, { method: "POST", body: wire(body) });

async function accept(who: PrivateKeyAccount, leadNonce = ++nonce) {
  const leadExpiry = secs(300);
  const leadSig = await signAcceptLead(who, D, { roomNode: NODE, client: client.address, leadBps: 500, nonce: leadNonce, expiry: leadExpiry });
  return { type: "lead.accept", leadSig, leadNonce, leadExpiry };
}
async function credit(who: PrivateKeyAccount, points: number, steerer: Address = alice.address, jobId = 1n) {
  const c = { jobId, steerer, points, nonce: ++nonce, expiry: secs(300) };
  return { type: "credit", credit: c, sig: await signCredit(who, D, c) };
}
async function release(who: PrivateKeyAccount, approve: boolean) {
  const r = { jobId: 1n, approve, nonce: ++nonce, expiry: secs(300) };
  return { type: "release", release: r, sig: await signRelease(who, D, r) };
}

let ens: ReturnType<typeof fakeEns>;
let store: Store;
let storeFile: string;
let relay: FakeRelay;
let scores: FakeScores;
let srv: ReturnType<typeof createRoomServer>;
let port: number;
let audits: { jobId: string; target: string }[];

const agent: AgentRunner = {
  audit: async (jobId, target) => { audits.push({ jobId, target }); return []; },
  checkSteer: async () => { throw new Error("not used"); },
  addLesson: async () => { throw new Error("not used"); },
};

async function start(deps: { relay?: FakeRelay | undefined; escrow?: boolean } = {}) {
  srv = createRoomServer({
    ens: ens.c, store, agent, scores,
    relay: "relay" in deps ? deps.relay : relay,
    escrow: deps.escrow === false ? undefined : { relay: RELAY, salt: TACHI_SALT, chainId: 11155111 },
  });
  port = await srv.listen(0);
}

beforeEach(async () => {
  ens = fakeEns();
  storeFile = path.join(await mkdtemp(path.join(tmpdir(), "relay-")), "rooms.json");
  store = createStore(storeFile);
  store.room(ROOM).applications.push({ certName: CERT, wallet: alice.address, at: 0, status: "approved" });
  relay = fakeRelay();
  scores = fakeScores({ [CERT]: 4 });
  audits = [];
  await start();
});
afterEach(async () => { await srv.close(); });

/** draft → lead.invited → lead accepts → job.funded (jobId 1). */
async function fund(w: Awaited<ReturnType<typeof connect>>) {
  assert.equal((await post(await draft())).status, 202);
  await w.next("lead.invited");
  w.send(await accept(lead));
  return w.next("job.funded");
}

test("a draft with a bad client signature is refused with 400", async () => {
  const d = await draft();
  assert.equal((await post({ ...d, clientSig: "0x1234" })).status, 400);
  // well-formed but signed by someone other than the named client
  const other = await draft({}, rando);
  assert.equal((await post({ ...other, client: client.address })).status, 400);
  assert.equal(store.room(ROOM).pending, undefined);
  assert.equal(store.room(ROOM).history.some((e) => e.type === "lead.invited"), false);
});

test("a draft is accepted only from the wallet that owns the room name in ENS", async () => {
  // rando signs a valid draft for a room the client owns: refused, the room stays unclaimed
  const res = await post(await draft({}, rando));
  assert.equal(res.status, 403);
  assert.match(String(((await res.json()) as { error: string }).error), /own/);
  assert.equal(store.room(ROOM).pending, undefined);
  assert.equal(store.room(ROOM).client, undefined);

  ens.owners.delete("demo"); // unregistered room name
  assert.equal((await post(await draft())).status, 403);

  ens.reg.down = true; // ownership unknown: refuse, don't guess
  assert.equal((await post(await draft())).status, 502);
  ens.reg.down = false;

  ens.owners.set("demo", client.address);
  const ok = await post(await draft());
  assert.equal(ok.status, 202);
  assert.equal(store.room(ROOM).client, client.address);
});

test("a draft for another room's node, or for a room without a demo target, is refused", async () => {
  assert.equal((await post(await draft({ roomNode: namehash("other.rooms.guildhall.eth") }))).status, 400);
  ens.text.set(`${ROOM}|guild.target`, "src/GuildEscrow.sol");
  assert.equal((await post(await draft())).status, 400);
  ens.text.delete(`${ROOM}|guild.target`);
  assert.equal((await post(await draft())).status, 400);
  assert.equal(store.room(ROOM).pending, undefined);
});

test("draft → lead.invited; a non-lead accept is rejected; the lead's accept funds the job and starts the audit", async () => {
  const w = await connect(port);
  const d = await draft();
  const res = await post(d);
  assert.equal(res.status, 202);
  const invited = await w.next("lead.invited");
  assert.equal(invited.lead, lead.address);
  const r = store.room(ROOM);
  assert.equal(r.client, client.address);
  assert.equal(r.evaluator, lead.address);
  assert.equal(r.target, TARGET);
  assert.equal(r.pending?.leadAddress, lead.address);
  assert.equal(r.pending?.req.nonce, d.req.nonce);

  w.send(await accept(rando));
  const err = await w.next("error");
  assert.match(String(err.message), /lead/);
  assert.equal(relay.calls.length, 0);

  const a = await accept(lead);
  w.send(a);
  const funded = await w.next("job.funded");
  assert.equal(funded.jobId, "1");
  assert.equal(typeof funded.tx, "string");
  assert.equal(r.pending, undefined);
  assert.equal(r.jobId, "1");
  await w.next("job.started");
  assert.deepEqual(audits, [{ jobId: "1", target: TARGET }]);
  const call = relay.calls[0]!;
  assert.equal(call.action, "createJob");
  assert.ok(call.action === "createJob" && call.leadSig === a.leadSig && call.leadNonce === a.leadNonce && call.p.clientSig === d.clientSig);
  w.ws.close();
});

test("relay failure (reverted): relay.failed, pending kept, and a retry after the fault clears funds the job", async () => {
  const w = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  relay.fail = "reverted";
  const a = await accept(lead);
  w.send(a);
  const failed = await w.next("relay.failed");
  assert.equal(failed.action, "createJob");
  assert.equal(failed.reason, "reverted");
  assert.ok(store.room(ROOM).pending, "pending must stay");
  assert.equal(store.room(ROOM).jobId, undefined);
  assert.equal(w.events.some((e) => e.type === "job.funded"), false);
  assert.equal(audits.length, 0);

  relay.fail = undefined;
  w.send(a); // a reverted tx burned no nonce: the same signature works
  assert.equal((await w.next("job.funded")).jobId, "1");
  assert.equal(store.room(ROOM).pending, undefined);
  w.ws.close();
});

test("relay failure (RPC down): relay.failed { reason: rpc }, pending kept", async () => {
  const w = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  relay.fail = "rpc";
  w.send(await accept(lead));
  const failed = await w.next("relay.failed");
  assert.equal(failed.reason, "rpc");
  assert.ok(store.room(ROOM).pending);
  w.ws.close();
});

test("front-run: our createJob reverts but the job exists for the room → funded anyway", async () => {
  const w = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  relay.frontRun(store.room(ROOM).pending!); // someone copied the signed call and sent it first
  relay.fail = "reverted";
  w.send(await accept(lead));
  const funded = await w.next("job.funded");
  assert.equal(funded.jobId, "1");
  assert.equal(store.room(ROOM).pending, undefined);
  assert.equal(w.events.some((e) => e.type === "relay.failed"), false);
  await w.next("job.started");
  w.ws.close();
});

test("a reverted createJob is not reconciled onto another request's job for the same room", async () => {
  const w = await connect(port);
  const other = await draft(); // someone else's signed request naming this room
  assert.equal((await post(await draft())).status, 202);
  relay.frontRun({ ...store.room(ROOM).pending!, req: other.req, clientSig: other.clientSig });
  relay.fail = "reverted";
  w.send(await accept(lead));
  const f = await w.next("relay.failed");
  assert.equal(f.reason, "reverted");
  assert.ok(store.room(ROOM).pending);
  assert.equal(w.events.some((e) => e.type === "job.funded"), false);
  w.ws.close();
});

test("credit 3 from the lead → relay → scores.add(cert, 3) → steer.credited and score.updated", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await credit(lead, 3));
  const credited = await w.next("steer.credited");
  assert.equal(credited.certName, CERT);
  assert.equal(credited.points, 3);
  const updated = await w.next("score.updated");
  assert.equal(updated.certName, CERT);
  assert.equal(updated.score, 7);
  assert.deepEqual(scores.calls, [[CERT, 3]]);
  w.ws.close();
});

test("credit is refused for bad points, a non-lead signer, a non-member steerer, or the wrong job", async () => {
  const w = await connect(port);
  await fund(w);
  const before = relay.calls.length;
  for (const m of [
    await credit(lead, 4),
    await credit(lead, 0),
    await credit(rando, 2),
    await credit(lead, 2, rando.address),
    await credit(lead, 2, alice.address, 9n),
  ]) {
    w.send(m);
    await w.next("error");
  }
  assert.equal(relay.calls.length, before);
  assert.equal(scores.calls.length, 0);
  w.ws.close();
});

test("a failed score write keeps the on-chain credit: steer.credited then score.failed", async () => {
  const w = await connect(port);
  await fund(w);
  scores.fail = "sepolia down";
  w.send(await credit(lead, 2));
  await w.next("steer.credited");
  const f = await w.next("score.failed");
  assert.equal(f.certName, CERT);
  assert.equal(w.events.some((e) => e.type === "score.updated"), false);
  w.ws.close();
});

test("a failed credit relay shows relay.failed and no credit", async () => {
  const w = await connect(port);
  await fund(w);
  relay.fail = "timeout";
  w.send(await credit(lead, 1));
  const f = await w.next("relay.failed");
  assert.equal(f.action, "credit");
  assert.equal(f.reason, "timeout");
  assert.equal(w.events.some((e) => e.type === "steer.credited"), false);
  assert.equal(scores.calls.length, 0);
  w.ws.close();
});

test("release: only the lead; approve → job.approved, reject → job.rejected", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(client, true));
  await w.next("error");
  w.send(await release(lead, true));
  const ok = await w.next("job.approved");
  assert.equal(typeof ok.tx, "string");
  assert.equal(store.room(ROOM).jobId, undefined, "a released job is no longer active");
  w.ws.close();

  // a second room job, rejected this time
  const w2 = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  w2.send(await accept(lead));
  assert.equal((await w2.next("job.funded")).jobId, "2");
  const r = { jobId: 2n, approve: false, nonce: ++nonce, expiry: secs(300) };
  w2.send({ type: "release", release: r, sig: await signRelease(lead, D, r) });
  await w2.next("job.rejected");
  w2.ws.close();
});

test("lead.change: client's SetEvaluator + new lead's AcceptLead → lead.changed; the old lead can no longer credit", async () => {
  const w = await connect(port);
  await fund(w);
  const setEvaluator = { jobId: 1n, evaluator: carol.address, nonce: ++nonce, expiry: secs(300) };
  const accept2 = { roomNode: NODE, client: client.address, leadBps: 500, nonce: ++nonce, expiry: secs(300) };

  // signed by the wrong people
  w.send({ type: "lead.change", setEvaluator, sig: await signSetEvaluator(rando, D, setEvaluator), accept: accept2, leadSig: await signAcceptLead(carol, D, accept2) });
  await w.next("error");
  w.send({ type: "lead.change", setEvaluator, sig: await signSetEvaluator(client, D, setEvaluator), accept: accept2, leadSig: await signAcceptLead(rando, D, accept2) });
  await w.next("error");
  assert.equal(relay.calls.filter((c) => c.action === "setEvaluator").length, 0);

  w.send({ type: "lead.change", setEvaluator, sig: await signSetEvaluator(client, D, setEvaluator), accept: accept2, leadSig: await signAcceptLead(carol, D, accept2) });
  const changed = await w.next("lead.changed");
  assert.equal(changed.lead, carol.address);
  assert.equal(store.room(ROOM).evaluator, carol.address);
  const call = relay.calls.find((c) => c.action === "setEvaluator");
  assert.ok(call?.action === "setEvaluator" && call.c.evaluator === carol.address && call.c.leadNonce === accept2.nonce);

  w.send(await credit(lead, 1));
  await w.next("error");
  w.send(await credit(carol, 1));
  await w.next("steer.credited");
  w.ws.close();
});

test("without a relay, accept replies relay.failed { reason: unavailable } and pending stays", async () => {
  await srv.close();
  await start({ relay: undefined });
  const w = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  w.send(await accept(lead));
  const f = await w.next("relay.failed");
  assert.equal(f.action, "createJob");
  assert.equal(f.reason, "unavailable");
  assert.ok(store.room(ROOM).pending);
  w.ws.close();
});

test("without escrow config, drafts are refused with 503", async () => {
  await srv.close();
  await start({ escrow: false });
  assert.equal((await post(await draft())).status, 503);
});

test("state persists pending, client and evaluator across a store reload", async () => {
  assert.equal((await post(await draft())).status, 202);
  await new Promise((r) => setTimeout(r, 50)); // let the coalesced save run
  const reloaded = createStore(storeFile);
  await reloaded.load();
  const r = reloaded.room(ROOM);
  assert.equal(r.client, client.address);
  assert.equal(r.evaluator, lead.address);
  assert.equal(r.pending?.req.amount, 100n * 10n ** 18n);
  assert.equal(r.target, TARGET);
});
