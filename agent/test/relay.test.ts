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
  STEER_DOMAIN,
  STEER_TYPES,
  TACHI_SALT,
  buildSteer,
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
import type { Lesson } from "../src/playbook.js";

const ROOM = "demo.rooms.guildhall.eth";
const NODE = namehash(ROOM);
const CERT = "alice.certified.guildhall.eth";
const MEMBER = "alice.demo.rooms.guildhall.eth";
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
const agentOwnerKey = privateKeyToAccount(`0x${"0f".repeat(32)}`);
const agentOwner = agentOwnerKey.address;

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
  const addrs = new Map<string, Address>();
  const c = {
    getEnsAddress: async ({ name }: { name: string }) => addrs.get(name) ?? null,
    getEnsText: async ({ name, key }: { name: string; key: string }) => text.get(`${name}|${key}`) ?? null,
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (reg.down) throw new Error("sepolia rpc down");
      if (functionName === "findParentRegistry") return "0x00000000000000000000000000000000000000a1";
      if (functionName === "findOwner") return owners.get(args[0] as string) ?? "0x0000000000000000000000000000000000000000";
      throw new Error(`fakeEns: unexpected ${functionName}`);
    },
  } as unknown as PublicClient;
  return { c, text, owners, reg, addrs };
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
async function credit(who: PrivateKeyAccount, points: number, findingId = "J1-1", steerer: Address = alice.address, jobId = 1n) {
  const c = { jobId, steerer, points, nonce: ++nonce, expiry: secs(300) };
  return { type: "credit", credit: c, sig: await signCredit(who, D, c), findingId };
}
async function steer(who: PrivateKeyAccount, text: string, certName = CERT, jobId = 1n) {
  const message = buildSteer(ROOM, jobId, text, ++nonce);
  const signature = await who.signTypedData({ domain: STEER_DOMAIN(11155111), types: STEER_TYPES, primaryType: "Steer", message });
  return { type: "steer", steer: { message, text, signature, certName } };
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
/** Findings the fake audit proves on its own (emitted as finding.proven right when the job starts). */
let auditFindings: { title: string; severity: string; fn: string }[];
/** The fake agent's verdict for every steer: confirmed with this finding. */
let steerFinding: { title: string; severity: string; fn: string };
let lessons: number;

const agent: AgentRunner = {
  audit: async (jobId, target, emit) => {
    audits.push({ jobId, target });
    for (const f of auditFindings) emit({ type: "finding.proven", ...f });
    return [];
  },
  checkSteer: async (_j, _t, text) => ({
    verdict: "confirmed", claim: text, explanation: "fake",
    finding: { ...steerFinding, hypothesis: text, pocTest: "" },
  }),
  addLesson: async (l) => ({ ...l, id: ++lessons, status: "probation", hits: 0 }) as Lesson,
};

async function start(deps: { relay?: FakeRelay | undefined; escrow?: boolean; faucet?: { cooldownMs?: number; perHour?: number }; now?: () => number; playbook?: () => Promise<Lesson[]> } = {}) {
  srv = createRoomServer({
    ens: ens.c, store, agent, scores, faucet: deps.faucet, now: deps.now, playbook: deps.playbook, steerIntervalMs: 0,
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
  certify(lead, "bob"); // a draft's lead must hold a certification meeting the room's rule
  certify(alice, "alice");
  ens.addrs.set(MEMBER, alice.address);
  relay = fakeRelay();
  scores = fakeScores({ [CERT]: 4 });
  audits = [];
  auditFindings = [];
  steerFinding = { title: "Reentrancy in withdraw()", severity: "critical", fn: "withdraw()" };
  lessons = 0;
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

/** alice steers, the fake agent confirms: the finding.proven event (id, via alice). */
async function proveSteer(w: Awaited<ReturnType<typeof connect>>) {
  w.send(await steer(alice, "check withdraw() for reentrancy"));
  const f = await w.next("finding.proven");
  assert.equal(f.via, CERT);
  assert.equal(typeof f.id, "string");
  return f;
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

test("credit 3 from the lead for a proven steer → relay → scores.add(cert, 3) → steer.credited and score.updated", async () => {
  const w = await connect(port);
  await fund(w);
  const f = await proveSteer(w);
  w.send(await credit(lead, 3, String(f.id)));
  const credited = await w.next("steer.credited");
  assert.equal(credited.certName, CERT);
  assert.equal(credited.points, 3);
  assert.equal(credited.findingId, f.id);
  const updated = await w.next("score.updated");
  assert.equal(updated.certName, CERT);
  assert.equal(updated.score, 7);
  assert.deepEqual(scores.calls, [[CERT, 3]]);
  w.ws.close();
});

test("credit is refused for bad points, a non-lead signer, a non-member steerer, the wrong job, or no finding id", async () => {
  const w = await connect(port);
  await fund(w);
  const f = String((await proveSteer(w)).id);
  const before = relay.calls.length;
  const noId = { ...(await credit(lead, 2, f)), findingId: undefined };
  for (const m of [
    await credit(lead, 4, f),
    await credit(lead, 0, f),
    await credit(rando, 2, f),
    await credit(lead, 2, f, rando.address),
    await credit(lead, 2, f, alice.address, 9n),
    noId,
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
  w.send(await credit(lead, 2, String((await proveSteer(w)).id)));
  await w.next("steer.credited");
  const f = await w.next("score.failed");
  assert.equal(f.certName, CERT);
  assert.equal(w.events.some((e) => e.type === "score.updated"), false);
  w.ws.close();
});

test("a failed credit relay shows relay.failed and no credit", async () => {
  const w = await connect(port);
  await fund(w);
  const id = String((await proveSteer(w)).id);
  relay.fail = "timeout";
  w.send(await credit(lead, 1, id));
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

  const f = String((await proveSteer(w)).id);
  w.send(await credit(lead, 1, f));
  await w.next("error");
  w.send(await credit(carol, 1, f));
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

// ---- Task 11: home list, faucet, permit context ----

test("GET /rooms lists posted rooms with target, client, lead, reward and status", async () => {
  const empty = await fetch(`http://127.0.0.1:${port}/rooms`);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), []); // the store's room without a client is not a posted room

  const w = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  await w.next("lead.invited");
  type Card = { name: string; target: string; client: string; lead: string; reward: string; status: string; jobId?: string };
  const list = async () => (await (await fetch(`http://127.0.0.1:${port}/rooms`)).json()) as Card[];
  assert.deepEqual(await list(), [
    { name: ROOM, target: TARGET, client: client.address, lead: lead.address, reward: `${100n * 10n ** 18n}n`, status: "awaiting-lead" },
  ]);

  w.send(await accept(lead));
  await w.next("job.funded");
  const [funded] = await list();
  assert.equal(funded!.status, "in-progress");
  assert.equal(funded!.jobId, "1");
  assert.equal(funded!.reward, `${100n * 10n ** 18n}n`, "the reward outlives the pending draft");

  w.send(await release(lead, true));
  await w.next("job.approved");
  assert.equal((await list())[0]!.status, "approved");
  w.ws.close();
});

const faucet = (body: unknown) => fetch(`http://127.0.0.1:${port}/faucet`, { method: "POST", body: JSON.stringify(body) });

test("POST /faucet mints FAUCET_CAP (1,000 tUSD) to the address through the relay", async () => {
  const res = await faucet({ address: alice.address.toLowerCase() });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { tx: string; amount: string };
  assert.match(body.tx, /^0x[0-9a-f]{64}$/);
  assert.equal(body.amount, "1000000000n");
  assert.deepEqual(relay.calls.at(-1), { action: "mint", to: alice.address, amount: 1_000_000_000n });
});

test("POST /faucet: bad address 400, relay failure 502, no relay 503", async () => {
  assert.equal((await faucet({ address: "0x1234" })).status, 400);
  assert.equal((await faucet({})).status, 400);
  relay.fail = "reverted";
  const failed = await faucet({ address: alice.address });
  assert.equal(failed.status, 502);
  assert.match(((await failed.json()) as { error: string }).error, /reverted/);
  relay.fail = undefined;
  await srv.close();
  await start({ relay: undefined });
  assert.equal((await faucet({ address: alice.address })).status, 503);
});

test("GET /permit/:address gives the token, the spender (GuildEscrow) and the owner's permit nonce", async () => {
  relay.permitNonces.set(client.address.toLowerCase(), 3n);
  const res = await fetch(`http://127.0.0.1:${port}/permit/${client.address}`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { token: relay.token, spender: relay.escrow, nonce: "3n", pending: null });
  assert.equal((await fetch(`http://127.0.0.1:${port}/permit/nope`)).status, 400);
  await srv.close();
  await start({ escrow: false });
  assert.equal((await fetch(`http://127.0.0.1:${port}/permit/${client.address}`)).status, 503);
});

// ---- Task 11 fix round: faucet guards, one unfunded draft per client ----

const mints = () => relay.calls.filter((c) => c.action === "mint").length;

test("faucet: an address is refused for the cooldown, and the cooldown survives a restart", async () => {
  assert.equal((await faucet({ address: alice.address })).status, 200);
  const again = await faucet({ address: alice.address.toLowerCase() });
  assert.equal(again.status, 429);
  assert.match(((await again.json()) as { error: string }).error, /funded recently/);
  await srv.close(); // saves the store
  store = createStore(storeFile);
  await store.load();
  await start();
  assert.equal((await faucet({ address: alice.address })).status, 429);
  assert.equal(mints(), 1);
});

test("faucet: one mint in flight at a time (escrow txs never queue behind more than one mint)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const orig = relay.mint.bind(relay);
  relay.mint = async (to, amount) => { await gate; return orig(to, amount); };
  const first = faucet({ address: alice.address });
  await new Promise((r) => setTimeout(r, 50));
  const second = await faucet({ address: rando.address });
  assert.equal(second.status, 429);
  assert.match(((await second.json()) as { error: string }).error, /busy/);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await faucet({ address: rando.address })).status, 200, "free again once the first mint is done");
});

test("faucet: at most perHour mints overall", async () => {
  await srv.close();
  await start({ faucet: { perHour: 2, cooldownMs: 0 } });
  assert.equal((await faucet({ address: alice.address })).status, 200);
  assert.equal((await faucet({ address: rando.address })).status, 200);
  const third = await faucet({ address: carol.address });
  assert.equal(third.status, 429);
  assert.match(((await third.json()) as { error: string }).error, /hourly limit/);
  assert.equal(mints(), 2);
});

test("faucet: no mint to a wallet that already holds FAUCET_CAP; a failed balance read mints nothing", async () => {
  relay.balances.set(alice.address.toLowerCase(), 1_000_000_000n);
  const res = await faucet({ address: alice.address });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /already holds/);
  relay.fail = "rpc";
  assert.equal((await faucet({ address: rando.address })).status, 502);
  relay.fail = undefined;
  assert.equal(mints(), 0);
  assert.equal((await faucet({ address: rando.address })).status, 200, "a refused or failed request starts no cooldown");
});

test("a client with an unfunded draft can't draft another room (409), and GET /permit says where it waits", async () => {
  const OTHER = "other.rooms.guildhall.eth";
  ens.owners.set("other", client.address);
  ens.text.set(`${OTHER}|guild.target`, TARGET);
  ens.text.set(`${OTHER}|guild.steer`, "certified:security");
  assert.equal((await post(await draft())).status, 202);

  const second = await post({ ...(await draft({ roomNode: namehash(OTHER) })), room: OTHER });
  assert.equal(second.status, 409);
  assert.match(((await second.json()) as { error: string }).error, /already have a task waiting/);
  assert.equal(store.room(OTHER).pending, undefined);

  const permit = (await (await fetch(`http://127.0.0.1:${port}/permit/${client.address}`)).json()) as { pending: string | null };
  assert.equal(permit.pending, ROOM);
  assert.equal((await post(await draft())).status, 202, "re-drafting the same room replaces the draft");

  // once funded, the client may post elsewhere
  const w = await connect(port);
  w.send(await accept(lead));
  await w.next("job.funded");
  assert.equal((await post({ ...(await draft({ roomNode: namehash(OTHER) })), room: OTHER })).status, 202);
  w.ws.close();
});

// ---- Task 11 fix round 2: expired drafts don't block; concurrent drafts ----

const OTHER = "other.rooms.guildhall.eth";
function otherRoom() {
  ens.owners.set("other", client.address);
  ens.text.set(`${OTHER}|guild.target`, TARGET);
  ens.text.set(`${OTHER}|guild.steer`, "certified:security");
}
const permitPending = async () => ((await (await fetch(`http://127.0.0.1:${port}/permit/${client.address}`)).json()) as { pending: string | null }).pending;

test("a draft past its expiry no longer blocks a draft in another room, nor shows as pending", async () => {
  otherRoom();
  let clock = Date.now();
  await srv.close();
  await start({ now: () => clock });
  assert.equal((await post(await draft({ expiry: secs(5) }))).status, 202);
  assert.equal(await permitPending(), ROOM);
  assert.equal((await post({ ...(await draft({ roomNode: namehash(OTHER) })), room: OTHER })).status, 409);

  clock += 10_000; // the first draft's request has expired: it can never be funded
  assert.equal(await permitPending(), null);
  assert.equal((await post({ ...(await draft({ roomNode: namehash(OTHER) })), room: OTHER })).status, 202);
  assert.equal(await permitPending(), OTHER);
});

test("two concurrent drafts from one client for different rooms: exactly one is stored", async () => {
  otherRoom();
  const [a, b] = await Promise.all([post(await draft()), post({ ...(await draft({ roomNode: namehash(OTHER) })), room: OTHER })]);
  assert.deepEqual([a.status, b.status].sort(), [202, 409]);
  assert.equal([store.room(ROOM).pending, store.room(OTHER).pending].filter(Boolean).length, 1);
});

// ---- Task 12: room page support ----

test("GET /rooms shows a draft past its expiry as expired, not waiting for the lead", async () => {
  let clock = Date.now();
  await srv.close();
  await start({ now: () => clock });
  assert.equal((await post(await draft({ expiry: secs(5) }))).status, 202);
  const status = async () => ((await (await fetch(`http://127.0.0.1:${port}/rooms`)).json()) as { status: string }[])[0]!.status;
  assert.equal(await status(), "awaiting-lead");
  clock += 10_000;
  assert.equal(await status(), "expired");
});

test("lead.accept on an expired draft is refused before anything is relayed", async () => {
  let clock = Date.now();
  await srv.close();
  await start({ now: () => clock });
  const w = await connect(port);
  assert.equal((await post(await draft({ expiry: secs(5) }))).status, 202);
  clock += 10_000;
  w.send(await accept(lead));
  const err = await w.next("error");
  assert.match(String(err.message), /expired before the lead accepted/);
  assert.equal(relay.calls.length, 0);
  w.ws.close();
});

test("GET /playbook lists lessons with who taught each one", async () => {
  await srv.close();
  const lessons: Lesson[] = [{ id: 1, rule: "check reentrancy", learnedFrom: CERT, jobId: "1", pocFile: "J1_s1", status: "probation", hits: 0 }];
  await start({ playbook: async () => lessons });
  const res = await fetch(`http://127.0.0.1:${port}/playbook`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), [{ id: 1, rule: "check reentrancy", taughtBy: CERT, jobId: "1", status: "probation", hits: 0 }]);
});

test("GET /rooms/<room>/state carries the job's leadBps after funding", async () => {
  const w = await connect(port);
  await fund(w);
  const s = (await (await fetch(`http://127.0.0.1:${port}/rooms/${ROOM}/state`)).json()) as { leadBps?: number };
  assert.equal(s.leadBps, 500);
  w.ws.close();
});

/** Give `who` an active security certification (ENS) recorded by the server (POST /certs). */
function certify(who: PrivateKeyAccount, label: string, skills = "security") {
  const certName = `${label}.certified.guildhall.eth`;
  ens.addrs.set(certName, who.address);
  ens.text.set(`${certName}|guild.skills`, skills);
  ens.text.set(`${certName}|guild.score`, "0");
  store.setCert({ certName, address: who.address, at: 0 });
}

async function offer(who: PrivateKeyAccount, over: Partial<{ roomNode: Hex; client: Address; leadBps: number }> = {}) {
  const a = { roomNode: NODE, client: client.address, leadBps: 500, nonce: ++nonce, expiry: secs(3600), ...over };
  return { type: "lead.offer", accept: a, leadSig: await signAcceptLead(who, D, a) };
}

test("lead.offer: a candidate's signed AcceptLead is kept for the client; bad offers are refused; lead.changed clears them", async () => {
  certify(carol, "carol");
  certify(client, "client");
  certify(lead, "bob");
  const w = await connect(port);
  await fund(w);
  w.send(await offer(carol, { leadBps: 900 }));
  assert.match(String((await w.next("error")).message), /lead fee/);
  w.send(await offer(carol, { roomNode: namehash("other.rooms.guildhall.eth") }));
  await w.next("error");
  w.send(await offer(client));
  assert.match(String((await w.next("error")).message), /client/);
  w.send(await offer(lead));
  await w.next("error");
  assert.deepEqual(store.room(ROOM).leadOffers ?? [], []);

  const o = await offer(carol);
  w.send(o);
  const offered = await w.next("lead.offered");
  assert.equal(offered.lead, carol.address);
  assert.equal(offered.leadSig, o.leadSig);
  assert.equal(store.room(ROOM).leadOffers?.length, 1);
  assert.equal(store.room(ROOM).history.some((e) => e.type === "lead.offered"), false, "offers are state, not history");

  // the client completes the change with the stored offer
  const setEvaluator = { jobId: 1n, evaluator: carol.address, nonce: ++nonce, expiry: secs(300) };
  w.send({ type: "lead.change", setEvaluator, sig: await signSetEvaluator(client, D, setEvaluator), accept: o.accept, leadSig: o.leadSig });
  await w.next("lead.changed");
  assert.deepEqual(store.room(ROOM).leadOffers, []);
  w.ws.close();
});

test("lead.offer: an uncertified signer, a certification in the wrong skill, and the agent owner are refused", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await offer(rando)); // no certification recorded
  assert.match(String((await w.next("error")).message), /certification/);
  certify(rando, "rando", "gas");
  w.send(await offer(rando)); // certified, but not in the room's skill
  assert.match(String((await w.next("error")).message), /certification/);
  certify(agentOwnerKey, "owner");
  w.send(await offer(agentOwnerKey));
  assert.match(String((await w.next("error")).message), /agent owner/);
  assert.deepEqual(store.room(ROOM).leadOffers ?? [], []);
  w.ws.close();
});

test("lead.offer: a full list refuses a newcomer without evicting anyone; a signer replaces its own offer", async () => {
  certify(carol, "carol");
  certify(rando, "rando");
  const w = await connect(port);
  await fund(w);
  const first = await offer(carol);
  w.send(first);
  await w.next("lead.offered");
  const again = await offer(carol);
  w.send(again);
  await w.next("lead.offered");
  const r = store.room(ROOM);
  assert.equal(r.leadOffers?.length, 1, "latest offer per signer");
  assert.equal(r.leadOffers![0]!.leadSig, again.leadSig);

  // fill the list with 14 other unexpired offers (15 in all)
  const filler = (i: number) => ({ lead: `0x${(i + 1).toString(16).padStart(40, "0")}` as Address, accept: again.accept, leadSig: again.leadSig, at: 0 });
  r.leadOffers!.push(...Array.from({ length: 14 }, (_, i) => filler(i)));
  w.send(await offer(rando));
  assert.match(String((await w.next("error")).message), /full/);
  assert.equal(r.leadOffers!.length, 15);
  assert.ok(r.leadOffers!.some((o) => o.lead === carol.address), "the real candidate is not evicted");

  // the same signer can still replace its own offer when the list is full
  const third = await offer(carol);
  w.send(third);
  await w.next("lead.offered");
  assert.equal(r.leadOffers!.length, 15);
  assert.equal(r.leadOffers!.find((o) => o.lead === carol.address)!.leadSig, third.leadSig);
  w.ws.close();
});

test("lead.offer: rate-limited per socket", async () => {
  certify(carol, "carol");
  const w = await connect(port);
  await fund(w);
  for (let i = 0; i < 10; i++) {
    w.send(await offer(carol));
    await w.next("lead.offered");
  }
  w.send(await offer(carol));
  assert.match(String((await w.next("error")).message), /too many/);
  w.ws.close();
});

test("lead.offer clears when the job is approved", async () => {
  certify(carol, "carol");
  const w = await connect(port);
  await fund(w);
  w.send(await offer(carol));
  await w.next("lead.offered");
  w.send(await release(lead, true));
  await w.next("job.approved");
  assert.deepEqual(store.room(ROOM).leadOffers, []);
  w.ws.close();
});

// ---- Final review: credits bound to proven steers ----

test("a second credit for the same finding is refused (also concurrently, and after a restart)", async () => {
  const w = await connect(port);
  await fund(w);
  const f = String((await proveSteer(w)).id);
  // two credits for one finding sent back to back: one relays, the other is refused
  w.send(await credit(lead, 3, f));
  w.send(await credit(lead, 3, f));
  assert.match(String((await w.next("error")).message), /already (credited|being relayed)/);
  await w.next("steer.credited");
  w.send(await credit(lead, 1, f));
  assert.match(String((await w.next("error")).message), /already credited/);
  assert.equal(relay.calls.filter((c) => c.action === "credit").length, 1);
  assert.deepEqual(scores.calls, [[CERT, 3]]);
  w.ws.close();

  // the credited set is persisted with the room
  await srv.close();
  store = createStore(storeFile);
  await store.load();
  assert.deepEqual(store.room(ROOM).findings?.find((x) => x.id === f)?.credited?.points, 3);
  await start();
  const w2 = await connect(port);
  w2.send(await credit(lead, 2, f));
  assert.match(String((await w2.next("error")).message), /already credited/);
  assert.equal(relay.calls.filter((c) => c.action === "credit").length, 1);
  w2.ws.close();
});

test("a credit without a proven steer finding is refused: unknown id, the agent's own finding, another steerer, a closed job", async () => {
  auditFindings = [{ title: "Unchecked owner in setFee", severity: "medium", fn: "setFee(uint256)" }];
  const w = await connect(port);
  await fund(w);
  const own = await w.next("finding.proven");
  assert.equal(own.via, undefined);
  w.send(await credit(lead, 2, "J1-99"));
  assert.match(String((await w.next("error")).message), /no such proven finding/);
  w.send(await credit(lead, 2, String(own.id)));
  assert.match(String((await w.next("error")).message), /on its own/);
  const f = String((await proveSteer(w)).id);
  w.send(await credit(lead, 2, f, rando.address)); // the lead names someone else for alice's finding
  assert.match(String((await w.next("error")).message), /proven by/);
  assert.equal(relay.calls.filter((c) => c.action === "credit").length, 0);
  w.ws.close();
});

test("a steer that re-proves a finding the agent already proved on its own is shown as already found and is not creditable", async () => {
  auditFindings = [{ title: "Reentrancy in withdraw()", severity: "critical", fn: "withdraw()" }];
  steerFinding = { title: "withdraw re-entrancy drains the vault", severity: "high", fn: "VulnerableVault.withdraw" };
  const w = await connect(port);
  await fund(w);
  const own = await w.next("finding.proven");
  w.send(await steer(alice, "check withdraw() for reentrancy"));
  const dup = await w.next("finding.proven");
  assert.equal(dup.via, CERT);
  assert.equal(dup.duplicateOf, own.id);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.events.some((e) => e.type === "playbook.lesson"), false, "no lesson for what the agent already knew");
  w.send(await credit(lead, 3, String(dup.id)));
  assert.match(String((await w.next("error")).message), /already found by the agent/);
  assert.equal(relay.calls.filter((c) => c.action === "credit").length, 0);

  // a different bug in the same function is a new finding: creditable
  steerFinding = { title: "Missing access control on withdraw", severity: "high", fn: "withdraw" };
  w.send(await steer(alice, "anyone can call withdraw for others"));
  const fresh = await w.next("finding.proven");
  assert.equal(fresh.duplicateOf, undefined);
  w.send(await credit(lead, 2, String(fresh.id)));
  await w.next("steer.credited");
  w.ws.close();
});

// ---- Final review: the draft's lead, roles and deadline ----

test("a draft whose lead has no qualifying certification is refused (403); a lead revoked before accepting can't accept", async () => {
  const w = await connect(port);
  const res = await post(await draft({ evaluator: carol.address })); // carol has no cert recorded
  assert.equal(res.status, 403);
  assert.match(((await res.json()) as { error: string }).error, /certification/);
  certify(carol, "carol", "gas"); // certified, wrong skill
  assert.equal((await post(await draft({ evaluator: carol.address }))).status, 403);
  assert.equal(store.room(ROOM).pending, undefined);

  assert.equal((await post(await draft())).status, 202); // bob qualifies
  await w.next("lead.invited");
  ens.text.set("bob.certified.guildhall.eth|guild.status", "revoked");
  w.send(await accept(lead));
  assert.match(String((await w.next("error")).message), /lead.accept rejected: the lead needs/);
  assert.equal(relay.calls.length, 0);
  assert.ok(store.room(ROOM).pending);
  w.ws.close();
});

test("a draft naming the client or the lead as agent owner is refused (400)", async () => {
  assert.equal((await post(await draft({ agentOwner: client.address }))).status, 400);
  assert.equal((await post(await draft({ agentOwner: lead.address }))).status, 400);
  assert.equal(store.room(ROOM).pending, undefined);
});

test("a draft's escrow deadline must be in the future and at most 7 days ahead", async () => {
  assert.equal((await post(await draft({ deadline: secs(-10) }))).status, 400);
  const far = await post(await draft({ deadline: secs(8 * 86_400) }));
  assert.equal(far.status, 400);
  assert.match(((await far.json()) as { error: string }).error, /7 days/);
  assert.equal((await post(await draft({ deadline: secs(7 * 86_400 - 60) }))).status, 202);
  assert.equal(store.room(ROOM).deadline !== undefined, true);
});

// ---- Final review: refunds after the deadline ----

test("POST /jobs/<room>/refund: refused before the deadline, relays refundExpired after it → job.refunded, status refunded", async () => {
  let clock = Date.now();
  await srv.close();
  await start({ now: () => clock });
  const refund = () => fetch(`http://127.0.0.1:${port}/jobs/${ROOM}/refund`, { method: "POST" });
  assert.equal((await refund()).status, 404, "no funded job yet");
  const w = await connect(port);
  assert.equal((await post(await draft({ deadline: secs(3600) }))).status, 202);
  await w.next("lead.invited");
  w.send(await accept(lead));
  await w.next("job.funded");
  const early = await refund();
  assert.equal(early.status, 409);
  assert.match(((await early.json()) as { error: string }).error, /deadline has not passed/);
  assert.equal(relay.calls.some((c) => c.action === "refund"), false);

  clock += 3601_000;
  relay.fail = "reverted";
  assert.equal((await refund()).status, 502);
  assert.equal(store.room(ROOM).jobId, "1", "a failed refund closes nothing");
  relay.fail = undefined;
  const ok = await refund();
  assert.equal(ok.status, 200);
  const ev = await w.next("job.refunded");
  assert.equal(ev.jobId, "1");
  assert.deepEqual(relay.calls.filter((c) => c.action === "refund").map((c) => c.action === "refund" && c.jobId), [1n, 1n]);
  assert.equal(store.room(ROOM).jobId, undefined);
  const list = (await (await fetch(`http://127.0.0.1:${port}/rooms`)).json()) as { status: string }[];
  assert.equal(list[0]!.status, "refunded");
  assert.equal((await refund()).status, 404, "a refunded job is closed");
  w.ws.close();
});
