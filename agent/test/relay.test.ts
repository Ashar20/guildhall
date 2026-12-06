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
  buildFeedback,
  buildSteer,
  escrowDomain,
  registryDomain,
  signFeedback,
  tokenDomain,
  signAcceptLead,
  signCreateJob,
  signCredit,
  findingIdHash,
  recoverCredit,
  recoverCreditAttest,
  signPermit,
  signRelease,
  signSetEvaluator,
  type CreateJobReq,
} from "@guildhall/steer";
import { createStore, type Store } from "../src/store.js";
import { createRoomServer, type AgentRunner } from "../src/room-server.js";
import { FAKE_ESCROW_TOKEN, fakeRelay, type FakeRelay } from "../src/relay.js";
import { TACHI_CHAIN_ID, type AgentProfile } from "@guildhall/ens";
import { fakeScores, type FakeScores } from "../src/scores.js";
import type { Lesson } from "../src/playbook.js";
import { fakeAgentRecords, type FakeAgentRecords } from "../src/agent-records.js";
import type { FleetAccountView } from "../src/fleet-account.js";
import type { AgentDirectory, AgentEntry } from "../src/agents.js";

const ROOM = "demo.rooms.guildhall.eth";
const NODE = namehash(ROOM);
const CERT = "alice.certified.guildhall.eth";
const MEMBER = "alice.demo.rooms.guildhall.eth";
const TARGET = "src/demo/VulnerableVault.sol";
const RELAY: Address = "0x00000000000000000000000000000000000beef1";
const TOKEN: Address = "0x00000000000000000000000000000000000beef2";
const ESCROW: Address = "0x00000000000000000000000000000000000beef3";
const D = escrowDomain(RELAY, TACHI_SALT);
const REGISTRY: Address = "0x00000000000000000000000000000000000beef4";
const RD = registryDomain(REGISTRY, TACHI_SALT);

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
      if (functionName === "predictProxyAddress") return "0x00000000000000000000000000000000000000f2";
      throw new Error(`fakeEns: unexpected ${functionName}`);
    },
    getCode: async () => undefined, // no room resolver deployed: a room opened before room resolvers
  } as unknown as PublicClient;
  return { c, text, owners, reg, addrs };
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
async function credit(who: PrivateKeyAccount, points: number, findingId = "J1-1", steerer: Address = alice.address, jobId = 1n, signedId = findingId) {
  const c = { jobId, steerer, points, findingId: findingIdHash(signedId), nonce: ++nonce, expiry: secs(300) };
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
let lessonAgents: (string | undefined)[];

const agent: AgentRunner = {
  audit: async (jobId, target, emit, _w, agentName) => {
    audits.push({ jobId, target });
    agentCalls.push({ jobId, agentName });
    for (const f of auditFindings) emit({ type: "finding.proven", ...f });
    return [];
  },
  checkSteer: async (_j, _t, text) => ({
    verdict: "confirmed", claim: text, explanation: "fake",
    finding: { ...steerFinding, hypothesis: text, pocTest: "" },
  }),
  addLesson: async (l, agentName) => { lessonAgents.push(agentName); return { ...l, id: ++lessons, status: "probation", hits: 0 } as Lesson; },
};

/** The registry's agents the server reads (GET /agents, feedback's agent check): #1 is the posted job's agent. */
let agentList: AgentEntry[];
const agentEntry = (agentId: bigint, owner: Address): AgentEntry => ({
  agentId, owner, node: `0x${"11".repeat(32)}`, ensName: `a${agentId}.agents.guildhall.eth`, capability: "security-review", endpoint: "",
});
const directory: AgentDirectory = { list: async () => agentList };

/** ENS profiles by agent name; a name mapped to an Error is an unreadable profile. Default: active, paid in the fake escrow token. */
let profileMap: Map<string, AgentProfile | Error>;
const profileFor = (name: string, over: Partial<AgentProfile> = {}): AgentProfile => ({
  name, resolver: "0x0000000000000000000000000000000000000001", parent: null, generation: 0, status: "active",
  capability: "security-review", jobs: 0, findings: 0, rating: null,
  payment: [{ chainId: BigInt(TACHI_CHAIN_ID), token: FAKE_ESCROW_TOKEN }], ...over,
});
/** Delay every profile read by this many ms (a cold ENS read). */
let profileDelayMs = 0;
const profiles = async (name: string) => {
  if (profileDelayMs) await new Promise((r) => setTimeout(r, profileDelayMs));
  const p = profileMap.get(name) ?? profileFor(name);
  if (p instanceof Error) throw p;
  return p;
};
/**
 * ENSIP-25 agent-registration records by "<name>|<agentId>". Default: a name carries the record for the agentId the
 * fixtures give it (a<id>.agents.guildhall.eth), so an impostor registering that name under another id has none.
 */
let registrationRecords: Map<string, string | Error>;
const registrationRecord = async (name: string, agentId: bigint) => {
  const v = registrationRecords.get(`${name}|${agentId}`) ?? (name === `a${agentId}.agents.guildhall.eth` ? "1" : "");
  if (v instanceof Error) throw v;
  return v;
};
let agentCalls: { jobId: string; agentName?: string | undefined }[];
let records: FakeAgentRecords;

async function start(deps: { relay?: FakeRelay | undefined; escrow?: boolean; registry?: boolean; faucet?: { cooldownMs?: number; perHour?: number }; now?: () => number; playbook?: () => Promise<Lesson[]>; agentRecords?: FakeAgentRecords | undefined; fleetAccount?: () => Promise<FleetAccountView> } = {}) {
  srv = createRoomServer({
    ens: ens.c, store, agent, scores, faucet: deps.faucet, now: deps.now, playbook: deps.playbook, steerIntervalMs: 0,
    relay: "relay" in deps ? deps.relay : relay,
    escrow: deps.escrow === false ? undefined : { relay: RELAY, salt: TACHI_SALT, chainId: 11155111 },
    registry: deps.registry === false ? undefined : { address: REGISTRY, salt: TACHI_SALT, chainId: 11155111 },
    agents: directory, profiles, registrationRecord, fleetAccount: deps.fleetAccount,
    agentRecords: "agentRecords" in deps ? deps.agentRecords : records,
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
  relay = fakeRelay({ domain: D });
  scores = fakeScores({ [CERT]: 4 });
  audits = [];
  auditFindings = [];
  steerFinding = { title: "Reentrancy in withdraw()", severity: "critical", fn: "withdraw()" };
  lessons = 0;
  lessonAgents = [];
  profileMap = new Map();
  profileDelayMs = 0;
  agentCalls = [];
  records = fakeAgentRecords(undefined, agentOwner);
  registrationRecords = new Map();
  agentList = [agentEntry(1n, agentOwner), agentEntry(2n, rando.address)];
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
  // the relay got the lead's Credit for keccak256(finding id) and co-signed it as the attestor
  const call = relay.calls.find((c) => c.action === "credit");
  assert.ok(call && call.action === "credit");
  assert.equal(call.c.findingId, findingIdHash(String(f.id)));
  assert.equal(await recoverCredit(D, call.c, call.sig), lead.address);
  assert.equal(await recoverCreditAttest(D, call.c, call.attestorSig), relay.attestor);
  w.ws.close();
});

test("credit is refused when the signed findingId is not keccak256 of the finding id it names", async () => {
  const w = await connect(port);
  await fund(w);
  const f = String((await proveSteer(w)).id);
  // the lead signs another finding's hash (or garbage) but names this proven finding
  w.send(await credit(lead, 2, f, alice.address, 1n, "J1-77"));
  assert.match(String((await w.next("error")).message), /signed findingId/);
  const raw = await credit(lead, 2, f);
  w.send({ ...raw, credit: { ...raw.credit, findingId: "0x1234" } });
  assert.match(String((await w.next("error")).message), /credit needs/);
  assert.equal(relay.calls.filter((c) => c.action === "credit").length, 0);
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

test("after a timed-out credit (it may still land), a retry must keep its points; the same points go through", async () => {
  const w = await connect(port);
  await fund(w);
  const id = String((await proveSteer(w)).id);
  relay.fail = "timeout";
  w.send(await credit(lead, 2, id));
  await w.next("relay.failed");
  assert.deepEqual(store.room(ROOM).findings?.find((x) => x.id === id)?.attested, { points: 2 }, "the attested points are persisted");
  relay.fail = undefined;
  w.send(await credit(lead, 3, id));
  assert.match(String((await w.next("error")).message), /earlier credit of 2 points .* may still land/);
  assert.equal(relay.calls.filter((c) => c.action === "credit").length, 1);
  w.send(await credit(lead, 2, id));
  const ok = await w.next("steer.credited");
  assert.equal(ok.points, 2);
  assert.deepEqual(scores.calls, [[CERT, 2]]);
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

test("faucet: the hourly cap window survives a restart; mints older than an hour are pruned on load", async () => {
  await srv.close();
  await start({ faucet: { perHour: 2, cooldownMs: 0 } });
  assert.equal((await faucet({ address: alice.address })).status, 200);
  assert.equal((await faucet({ address: rando.address })).status, 200);
  await srv.close(); // saves the store
  store = createStore(storeFile);
  await store.load();
  await start({ faucet: { perHour: 2, cooldownMs: 0 } });
  const third = await faucet({ address: carol.address });
  assert.equal(third.status, 429, "a restart must not reopen the hourly window");
  assert.match(((await third.json()) as { error: string }).error, /hourly limit/);
  await srv.close();
  store = createStore(storeFile);
  await store.load(Date.now() + 3600_000); // an hour later: the old mints are pruned
  assert.equal(store.recentMints().length, 0);
  await start({ faucet: { perHour: 2, cooldownMs: 0 } });
  assert.equal((await faucet({ address: carol.address })).status, 200);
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

// ---- Agent feedback (AgentRegistry.giveFeedbackBySig, relayed) ----

async function feedback(who: PrivateKeyAccount, score = 80, over: Partial<{ agentId: bigint; jobId: bigint; uri: string; expiry: bigint; sentUri: string }> = {}) {
  const uri = over.uri ?? "guildhall:solid report";
  const f = buildFeedback({ agentId: over.agentId ?? 1n, jobId: over.jobId ?? 1n, score, uri, nonce: ++nonce, expiry: over.expiry ?? secs(300) });
  return { type: "feedback", feedback: f, uri: over.sentUri ?? uri, sig: await signFeedback(who, RD, f) };
}
const feedbacks = () => relay.calls.filter((c) => c.action === "feedback");

test("feedback: after the payout the client and the lead each rate the agent → agent.feedback, persisted; a second rating is refused", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await feedback(client, 90));
  assert.match(String((await w.next("error")).message), /finished/, "no rating while the job runs");
  w.send(await release(lead, true));
  await w.next("job.approved");

  w.send(await feedback(client, 90, { uri: "guildhall:clean, well proven" }));
  const a = await w.next("agent.feedback");
  assert.deepEqual(
    { agentId: a.agentId, jobId: a.jobId, from: a.from, score: a.score, uri: a.uri },
    { agentId: "1", jobId: "1", from: client.address, score: 90, uri: "guildhall:clean, well proven" },
  );
  assert.equal(typeof a.tx, "string");
  w.send(await feedback(lead, -30, { uri: "" }));
  const b = await w.next("agent.feedback");
  assert.equal(b.from, lead.address);
  assert.equal(b.score, -30);

  w.send(await feedback(client, 10));
  assert.match(String((await w.next("error")).message), /already rated/);
  assert.equal(feedbacks().length, 2);
  const c0 = feedbacks()[0]!;
  assert.ok(c0.action === "feedback" && c0.c.uri === "guildhall:clean, well proven" && c0.c.feedback.score === 90);
  assert.deepEqual(store.room(ROOM).feedback?.map((f) => [f.from, f.score]), [[client.address, 90], [lead.address, -30]]);
  w.ws.close();

  // persisted: still refused after a restart
  await srv.close();
  store = createStore(storeFile);
  await store.load();
  assert.equal(store.room(ROOM).feedback?.length, 2);
  await start();
  const w2 = await connect(port);
  w2.send(await feedback(lead, 50));
  assert.match(String((await w2.next("error")).message), /already rated/);
  assert.equal(feedbacks().length, 2);
  w2.ws.close();
});

test("feedback is refused for a stranger, another agent, another job, a uri that doesn't match its hash, and an expired message", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, false)); // a rejected job can be rated too
  await w.next("job.rejected");
  const refused = async (m: unknown, re: RegExp) => {
    w.send(m);
    assert.match(String((await w.next("error")).message), re);
  };
  await refused(await feedback(rando, 50), /only the client or the lead/);
  await refused(await feedback(alice, 50), /only the client or the lead/);
  await refused(await feedback(client, 50, { agentId: 2n }), /not the agent that did this job/);
  await refused(await feedback(client, 50, { agentId: 7n }), /not the agent that did this job/);
  await refused(await feedback(client, 50, { jobId: 2n }), /wrong job/);
  await refused(await feedback(client, 50, { sentUri: "tampered" }), /uri/);
  await refused(await feedback(client, 50, { expiry: secs(-5) }), /expired/);
  await refused({ type: "feedback", feedback: { agentId: 1n, jobId: 1n, score: 101, uriHash: `0x${"00".repeat(32)}`, nonce: 1n, expiry: secs(60) }, uri: "", sig: `0x${"ab".repeat(65)}` }, /feedback needs/);
  assert.equal(feedbacks().length, 0);
  w.send(await feedback(client, -100));
  assert.equal((await w.next("agent.feedback")).score, -100);
  w.ws.close();
});

test("feedback after a lead change: the lead at release time may rate, the replaced lead may not", async () => {
  certify(carol, "carol");
  const w = await connect(port);
  await fund(w);
  const set = { jobId: 1n, evaluator: carol.address, nonce: ++nonce, expiry: secs(300) };
  const acc = { roomNode: NODE, client: client.address, leadBps: 500, nonce: ++nonce, expiry: secs(300) };
  w.send({ type: "lead.change", setEvaluator: set, sig: await signSetEvaluator(client, D, set), accept: acc, leadSig: await signAcceptLead(carol, D, acc) });
  await w.next("lead.changed");
  const r = { jobId: 1n, approve: true, nonce: ++nonce, expiry: secs(300) };
  w.send({ type: "release", release: r, sig: await signRelease(carol, D, r) });
  await w.next("job.approved");
  w.send(await feedback(lead, 40));
  assert.match(String((await w.next("error")).message), /only the client or the lead/);
  w.send(await feedback(carol, 40));
  assert.equal((await w.next("agent.feedback")).from, carol.address);
  w.ws.close();
});

test("feedback relay failure → relay.failed { action: feedback }, nothing recorded; the same message can be retried", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  const m = await feedback(client, 70);
  relay.fail = "timeout";
  w.send(m);
  const f = await w.next("relay.failed");
  assert.equal(f.action, "feedback");
  assert.equal(f.reason, "timeout");
  assert.equal(store.room(ROOM).feedback?.length ?? 0, 0);
  relay.fail = undefined;
  w.send(m);
  assert.equal((await w.next("agent.feedback")).score, 70);
  w.ws.close();
});

test("feedback without a registry configured replies relay.failed { unavailable } to the sender only", async () => {
  await srv.close();
  await start({ registry: false });
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  w.send(await feedback(client, 70));
  const f = await w.next("relay.failed");
  assert.deepEqual([f.action, f.reason], ["feedback", "unavailable"]);
  assert.ok(!store.room(ROOM).history.some((e) => e.type === "relay.failed"));
  w.ws.close();
});

test("GET /agents carries each agent's jobs and scoreSum from the registry, cached for 30 s", async () => {
  await srv.close();
  let t = 1_000_000;
  await start({ now: () => t });
  relay.reputations.set(1n, { jobs: 2, scoreSum: -15n });
  let reads = 0;
  const realRep = relay.reputation.bind(relay);
  relay.reputation = async (id) => { reads++; return realRep(id); };
  const get = async () => (await (await fetch(`http://127.0.0.1:${port}/agents`)).json()) as { agentId: string; jobs?: number; scoreSum?: number }[];
  const first = await get();
  assert.deepEqual(first.map((a) => [a.agentId, a.jobs, a.scoreSum]), [["1n", 2, -15], ["2n", 0, 0]]);
  assert.equal(reads, 2);
  relay.reputations.set(1n, { jobs: 3, scoreSum: 85n });
  await get();
  assert.equal(reads, 2, "cached");
  t += 30_001;
  assert.deepEqual((await get())[0]!.scoreSum, 85);
  assert.equal(reads, 4);
});

test("GET /agents omits jobs/scoreSum when the registry read fails, and answers within ~1 s when it stalls", async () => {
  relay.reputation = async () => { throw new Error("tachi down"); };
  const res = await fetch(`http://127.0.0.1:${port}/agents`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>[];
  assert.equal(body.length, 2);
  assert.ok(body.every((a) => !("jobs" in a) && !("scoreSum" in a)));

  relay.reputation = () => new Promise(() => {}); // never answers
  const t0 = Date.now();
  const slow = (await (await fetch(`http://127.0.0.1:${port}/agents`)).json()) as Record<string, unknown>[];
  assert.ok(Date.now() - t0 < 2000, "never blocks the list for long");
  assert.equal(slow.length, 2);
  assert.ok(slow.every((a) => !("jobs" in a)));
});

// ---- review fixes ----

test("a new draft for another agent does not change whose rating the finished job takes", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  assert.equal(store.room(ROOM).finished?.agentOwner, agentOwner);
  // the client posts job B for agent #2 (owned by rando): r.agentOwner is now rando
  assert.equal((await post(await draft({ agentOwner: rando.address }))).status, 202);
  await w.next("lead.invited");
  assert.equal(store.room(ROOM).agentOwner, rando.address);
  w.send(await feedback(client, 60, { agentId: 2n }));
  assert.match(String((await w.next("error")).message), /not the agent that did this job/);
  w.send(await feedback(client, 60, { agentId: 1n }));
  assert.equal((await w.next("agent.feedback")).agentId, "1");
  w.ws.close();
});

test("a feedback the relay reports as failed but the registry already records is shown as rated (catches up with the chain)", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  relay.fail = "reverted";
  relay.given.add(`1|${client.address.toLowerCase()}`); // e.g. rated from another tab, first copy landed
  w.send(await feedback(client, 40));
  const a = await w.next("agent.feedback");
  assert.deepEqual([a.from, a.tx, a.alreadyRated], [client.address, "", true]);
  assert.ok(!w.events.some((e) => e.type === "relay.failed"));
  assert.equal(store.room(ROOM).feedback?.length, 1);
  // not recorded on chain: a plain relay.failed naming the sender
  w.send(await feedback(lead, 40));
  const f = await w.next("relay.failed");
  assert.deepEqual([f.action, f.from], ["feedback", lead.address]);
  w.ws.close();
});

test("feedback error replies carry action: feedback so the form can show them", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await feedback(client, 10));
  const e = await w.next("error");
  assert.equal(e.action, "feedback");
});

test("GET /agents: a reputation read that started before a feedback is not cached over the new totals", async () => {
  await srv.close();
  await start();
  let release1: (() => void) | undefined;
  const realRep = relay.reputation.bind(relay);
  let calls = 0;
  relay.reputation = async (id) => {
    calls++;
    if (calls === 1) {
      const stale = await realRep(id); // read before the feedback lands
      await new Promise<void>((r) => { release1 = r; });
      return stale;
    }
    return realRep(id);
  };
  const get = async () => (await (await fetch(`http://127.0.0.1:${port}/agents`)).json()) as { agentId: string; jobs?: number }[];
  await get(); // read #1 still hanging after 1 s: no fields
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  w.send(await feedback(client, 80));
  await w.next("agent.feedback");
  release1!(); // the old read finally answers with 0 ratings
  await new Promise((r) => setTimeout(r, 20));
  const after = await get();
  assert.equal(after.find((a) => a.agentId === "1n")?.jobs, 1);
  w.ws.close();
});

// ---- agent-aware drafts, retired filtering, escrow terms, per-agent playbooks ----

const A1 = "a1.agents.guildhall.eth";
const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`);

test("GET /agents hides retired agents and keeps agents whose profile read fails", async () => {
  agentList = [agentEntry(1n, agentOwner), agentEntry(2n, rando.address), agentEntry(3n, carol.address)];
  profileMap.set("a1.agents.guildhall.eth", profileFor("a1.agents.guildhall.eth", { status: "retired" }));
  profileMap.set("a2.agents.guildhall.eth", new Error("sepolia down"));
  const list = (await (await get("/agents")).json()) as { agentId: string }[];
  assert.deepEqual(list.map((a) => a.agentId), ["2n", "3n"]);
  const byCap = (await (await get("/agents?capability=security-review")).json()) as unknown[];
  assert.equal(byCap.length, 2);
});

test("GET /fleet joins registry, ENS profile, reputation and teachers", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-"));
  const prev = process.env.PLAYBOOK_DIR;
  process.env.PLAYBOOK_DIR = dir;
  const child = "a2.agents.guildhall.eth";
  const parent = "a1.agents.guildhall.eth";
  try {
    const { addLesson } = await import("../src/playbook.js");
    await addLesson({ rule: "r1", learnedFrom: CERT, jobId: "1", pocFile: "p" }, parent);
    await addLesson({ rule: "r2", learnedFrom: CERT, jobId: "2", pocFile: "p" }, child);
    await addLesson({ rule: "r1", learnedFrom: "bob.certified.guildhall.eth", jobId: "1", pocFile: "p", inheritedFrom: parent }, child);
    // listed out of order: the child first
    agentList = [agentEntry(2n, rando.address), agentEntry(1n, agentOwner)];
    profileMap.set(parent, profileFor(parent, { generation: 1, jobs: 3, findings: 5, rating: 82 }));
    profileMap.set(child, profileFor(child, { parent, generation: 2, status: "retired", payment: null }));
    relay.reputations.set(1n, { jobs: 2, scoreSum: 150n });
    const list = (await (await get("/fleet")).json()) as Record<string, unknown>[];
    assert.deepEqual(list.map((a) => a.agentId), ["1n", "2n"]);
    const [p, c] = list as any[];
    assert.equal(p.ensName, parent);
    assert.equal(p.generation, 1);
    assert.equal(p.parent, null);
    assert.equal(p.status, "active");
    assert.deepEqual(p.selfReported, { jobs: 3, findings: 5, rating: 82 });
    assert.deepEqual(p.payment, [{ chainId: `${TACHI_CHAIN_ID}n`, token: FAKE_ESCROW_TOKEN }]);
    assert.equal(p.resolver, "0x0000000000000000000000000000000000000001");
    assert.deepEqual(p.teachers, [{ certName: CERT, lessons: 1, inherited: 0 }]);
    assert.equal(p.jobs, 2);
    assert.equal(p.scoreSum, 150);
    assert.equal(c.parent, parent);
    assert.equal(c.generation, 2);
    assert.equal(c.status, "retired");
    assert.equal(c.payment, null);
    assert.equal(c.owner, rando.address);
    assert.equal(c.capability, "security-review");
    assert.deepEqual(c.teachers, [
      { certName: "bob.certified.guildhall.eth", lessons: 1, inherited: 1 },
      { certName: CERT, lessons: 1, inherited: 0 },
    ].sort((x, y) => x.certName.localeCompare(y.certName)));
  } finally {
    if (prev === undefined) delete process.env.PLAYBOOK_DIR; else process.env.PLAYBOOK_DIR = prev;
  }
});

test("GET /fleet lists an agent whose profile read fails as status unknown", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-"));
  const prev = process.env.PLAYBOOK_DIR;
  process.env.PLAYBOOK_DIR = dir;
  try {
    profileMap.set("a1.agents.guildhall.eth", new Error("sepolia down"));
    const list = (await (await get("/fleet")).json()) as any[];
    assert.equal(list.length, 2);
    const u = list.find((a) => a.agentId === "1n");
    assert.equal(u.status, "unknown");
    assert.deepEqual(u.selfReported, { jobs: null, findings: null, rating: null });
    assert.equal(u.payment, null);
    assert.equal(u.resolver, null);
    assert.equal(u.parent, null);
    assert.deepEqual(u.teachers, []);
    assert.equal(u.ensName, "a1.agents.guildhall.eth");
    // unknown sorts as generation 1: before a generation-2 agent, even with a higher id
    profileMap.set("a2.agents.guildhall.eth", profileFor("a2.agents.guildhall.eth", { generation: 2 }));
    const again = (await (await get("/fleet")).json()) as any[];
    assert.deepEqual(again.map((a) => a.agentId), ["1n", "2n"]);
  } finally {
    if (prev === undefined) delete process.env.PLAYBOOK_DIR; else process.env.PLAYBOOK_DIR = prev;
  }
});

test("GET /fleet waits for a cold ENS profile read of 1.5 s instead of showing status unknown", async () => {
  profileDelayMs = 1500;
  const list = (await (await get("/fleet")).json()) as any[];
  assert.ok(list.every((a) => a.status === "active"), "profiles read, not timed out");
});

test("GET /fleet answers 502 when the registry read fails", async () => {
  directory.list = async () => { throw new Error("tachi down"); };
  try {
    assert.equal((await get("/fleet")).status, 502);
  } finally {
    directory.list = async () => agentList;
  }
});

test("GET /escrow/terms returns the relay's token and bps; 503 without a relay", async () => {
  const res = await get("/escrow/terms");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { token: FAKE_ESCROW_TOKEN, platformBps: 1000, steererBps: 3000 });
  await srv.close();
  await start({ relay: undefined });
  assert.equal((await get("/escrow/terms")).status, 503);
});

test("draft refused when the agent's payment preference lacks the escrow token", async () => {
  profileMap.set(A1, profileFor(A1, { payment: [{ chainId: BigInt(TACHI_CHAIN_ID), token: "0x00000000000000000000000000000000000000aa" }] }));
  const res = await post(await draft());
  assert.equal(res.status, 400);
  assert.match(String(((await res.json()) as { error: string }).error), /a1\.agents\.guildhall\.eth does not list tUSD on Tachi/);
  profileMap.set(A1, profileFor(A1, { payment: null }));
  assert.equal((await post(await draft())).status, 400);
  assert.equal(store.room(ROOM).pending, undefined);
});

test("draft refused when the payment preference is unreadable (502) or the agent is retired (400)", async () => {
  profileMap.set(A1, new Error("sepolia down"));
  const bad = await post(await draft());
  assert.equal(bad.status, 502);
  assert.match(String(((await bad.json()) as { error: string }).error), /could not read the agent's ENS payment preferences/);
  profileMap.set(A1, profileFor(A1, { status: "retired" }));
  const gone = await post(await draft());
  assert.equal(gone.status, 400);
  assert.match(String(((await gone.json()) as { error: string }).error), /a1\.agents\.guildhall\.eth is retired and takes no new jobs/);
  const unknown = await post(await draft({ agentOwner: carol.address }));
  assert.equal(unknown.status, 400);
  assert.match(String(((await unknown.json()) as { error: string }).error), /not a registered agent/);
});

test("draft accepted when tUSD on Tachi is listed; room records agentName", async () => {
  assert.equal((await post(await draft())).status, 202);
  assert.equal(store.room(ROOM).agentName, A1);
});

test("a funded job runs with its agent's playbook and its proven steer lands in that playbook", async () => {
  const w = await connect(port);
  await fund(w);
  await w.next("job.started");
  assert.deepEqual(agentCalls, [{ jobId: "1", agentName: A1 }]);
  await proveSteer(w);
  await w.next("playbook.lesson");
  assert.deepEqual(lessonAgents, [A1]);
  w.ws.close();
});

test("GET /playbook?agent= returns that agent's lessons; a path-like name is refused", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pb-"));
  const prev = process.env.PLAYBOOK_DIR;
  process.env.PLAYBOOK_DIR = dir;
  try {
    const { addLesson } = await import("../src/playbook.js");
    await addLesson({ rule: "check reentrancy", learnedFrom: CERT, jobId: "1", pocFile: "p" }, A1);
    const own = (await (await get(`/playbook?agent=${A1}`)).json()) as { rule: string; taughtBy: string }[];
    assert.deepEqual(own.map((l) => [l.rule, l.taughtBy]), [["check reentrancy", CERT]]);
    assert.deepEqual(await (await get("/playbook?agent=other.agents.guildhall.eth")).json(), []);
    assert.equal((await get("/playbook?agent=..%2Fsecret")).status, 400);
  } finally {
    if (prev === undefined) delete process.env.PLAYBOOK_DIR; else process.env.PLAYBOOK_DIR = prev;
  }
});

test("GET /agents keeps an agent whose profile read never resolves, within about the 1 s wait", async () => {
  await srv.close();
  profileMap.set(A1, new Error("unused"));
  srv = createRoomServer({
    ens: ens.c, store, agent, scores, steerIntervalMs: 0, relay,
    escrow: { relay: RELAY, salt: TACHI_SALT, chainId: 11155111 },
    registry: { address: REGISTRY, salt: TACHI_SALT, chainId: 11155111 },
    agents: directory, profiles: (name) => (name === A1 ? new Promise<AgentProfile>(() => {}) : profiles(name)),
  });
  port = await srv.listen(0);
  const t0 = Date.now();
  const list = (await (await get("/agents")).json()) as unknown[];
  assert.equal(list.length, 2);
  assert.ok(Date.now() - t0 < 2500, "waited about 1 s, not forever");
});

test("a draft gets 502 when the agent registry can't be read", async () => {
  directory.list = async () => { throw new Error("tachi down"); };
  try {
    assert.equal((await post(await draft())).status, 502);
  } finally {
    directory.list = async () => agentList;
  }
});

test("FinishedJob.agentName is recorded at release", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  assert.equal(store.room(ROOM).finished?.agentName, A1);
  w.ws.close();
});

// ---- Agents write their own ENS records ----
test("after release the agent writes guild.jobs +1 and guild.findings + proven (non-duplicate) findings", async () => {
  records.values.set(`${A1}|guild.jobs`, "2");
  records.values.set(`${A1}|guild.findings`, "5");
  auditFindings = [{ title: "Own bug", severity: "high", fn: "a()" }, { title: "Own bug 2", severity: "low", fn: "b()" }];
  const w = await connect(port);
  await fund(w);
  await w.next("job.started");
  await w.next("finding.proven");
  await w.next("finding.proven");
  store.room(ROOM).findings!.push({ id: "J1-9", jobId: "1", title: "dup", severity: "high", fn: "a()", key: "k", at: 0, via: CERT, duplicateOf: "J1-1" });
  w.send(await release(lead, true));
  await w.next("job.approved");
  const ev = await w.next("agent.records");
  assert.equal(ev.agent, A1);
  assert.deepEqual(ev.records, { "guild.jobs": "3", "guild.findings": "7" });
  assert.equal((ev.txs as string[]).length, 2);
  assert.deepEqual(records.writes, [[A1, [["guild.jobs", "3"], ["guild.findings", "7"]]]]);
  w.ws.close();
});

test("after feedback the agent writes guild.rating from a fresh reputation read", async () => {
  relay.reputations.set(1n, { jobs: 1, scoreSum: 51n }); // an earlier rating elsewhere
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  await w.next("agent.records");
  w.send(await feedback(client, 90));
  await w.next("agent.feedback");
  const ev = await w.next("agent.records");
  assert.deepEqual(ev.records, { "guild.rating": "71" }); // (51 + 90) / 2 = 70.5 -> 71
  w.ws.close();
});

test("two ratings in a row: writes ordered, last guild.rating reflects both", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  await w.next("agent.records");
  w.send(await feedback(client, 100));
  w.send(await feedback(lead, 50));
  await w.next("agent.feedback");
  await w.next("agent.feedback");
  await w.next("agent.records");
  await w.next("agent.records");
  const ratings = records.writes.filter(([, r]) => r[0]![0] === "guild.rating").map(([, r]) => r[0]![1]);
  assert.equal(ratings.length, 2);
  assert.equal(ratings[1], "75", "the second write saw both ratings");
  w.ws.close();
});

test("no key: agent.records.failed names the agent, release still succeeds", async () => {
  await srv.close();
  await start({ agentRecords: fakeAgentRecords([], agentOwner) });
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  const f = await w.next("agent.records.failed");
  assert.deepEqual([f.agent, f.reason], [A1, `no key for ${A1}`]);
  w.ws.close();
});

test("no agentRecords writer: agent.records.failed { unavailable } for a room with an agent; a write error is reported, release unaffected", async () => {
  await srv.close();
  await start({ agentRecords: undefined });
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  assert.equal((await w.next("agent.records.failed")).reason, "unavailable");
  w.ws.close();

  await srv.close();
  records.fail = "rpc exploded";
  await start();
  store.room(ROOM).findings = [];
  const w2 = await connect(port);
  assert.equal((await post(await draft())).status, 202);
  w2.send(await accept(lead));
  await w2.next("job.funded");
  const r = { jobId: 2n, approve: true, nonce: ++nonce, expiry: secs(300) };
  w2.send({ type: "release", release: r, sig: await signRelease(lead, D, r) });
  await w2.next("job.approved");
  assert.equal((await w2.next("agent.records.failed")).reason, "rpc exploded");
  w2.ws.close();
});

test("a non-numeric guild.jobs is reported, nothing is written, release still succeeds", async () => {
  records.values.set(`${A1}|guild.jobs`, "lots");
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  assert.equal((await w.next("agent.records.failed")).reason, "guild.jobs is not a number: lots");
  assert.equal(records.writes.length, 0);
  w.ws.close();
});

// ---- a registry name must be backed by its ENS records ----
test("a draft for an impostor that registered a fleet name under its own address is refused; no playbook is used", async () => {
  // rando registers a1.agents.guildhall.eth as agent #9: a1's ENS records carry no agent-registration for #9
  agentList = [agentEntry(1n, agentOwner), { ...agentEntry(9n, rando.address), ensName: A1 }];
  const res = await post(await draft({ agentOwner: rando.address }));
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: string }).error, `${A1} is not verified by its ENS records`);
  const r = store.room(ROOM);
  assert.equal(r.pending, undefined);
  assert.equal(r.agentName, undefined);
  assert.equal(audits.length, 0);
});

test("a draft whose agent's agent-registration record is empty is refused; an unreadable one is 502", async () => {
  registrationRecords.set(`${A1}|1`, "");
  const res = await post(await draft());
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /is not verified by its ENS records/);
  registrationRecords.set(`${A1}|1`, new Error("sepolia down"));
  assert.equal((await post(await draft())).status, 502);
  registrationRecords.delete(`${A1}|1`);
  assert.equal((await post(await draft())).status, 202);
  assert.equal(store.room(ROOM).agentName, A1);
});

test("a key that does not own the job writes nothing after release or after feedback", async () => {
  records.owner = rando.address; // the key store's key for a1 is not the job's agentOwner
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  const f = await w.next("agent.records.failed");
  assert.deepEqual([f.agent, f.reason], [A1, `key for ${A1} does not own this job`]);
  w.send(await feedback(client, 90));
  await w.next("agent.feedback");
  const g = await w.next("agent.records.failed");
  assert.deepEqual([g.agent, g.reason], [A1, `key for ${A1} does not own this job`]);
  assert.equal(records.writes.length, 0);
  w.ws.close();
});

test("feedback on a job finished before agentName was recorded writes no record (never borrows a newer draft's agent)", async () => {
  const w = await connect(port);
  await fund(w);
  w.send(await release(lead, true));
  await w.next("job.approved");
  await w.next("agent.records");
  const r = store.room(ROOM);
  delete r.finished!.agentName; // as stored by a server from before FinishedJob.agentName
  r.agentName = A1; // a newer draft's agent
  w.send(await feedback(client, 90));
  await w.next("agent.feedback");
  const f = await w.next("agent.records.failed");
  assert.equal(f.reason, "the finished job has no recorded agent name");
  assert.equal(records.writes.filter(([, recs]) => recs[0]![0] === "guild.rating").length, 0);
  w.ws.close();
});

const ACCOUNT_VIEW: FleetAccountView = {
  address: "0x20E5e5a149cB6cae7AC714a313ed16E1D70E264f", owner: agentOwner, broadcasters: [rando.address],
  bot: lead.address, timeLockSec: 86_400, balance: 5_000_000_000_000_000n, whitelisted: 2,
  held: [{ txId: 7n, to: rando.address, value: 2_000_000_000_000_000n, releaseTime: 1_800_000_000n }],
  pending: [], ownerRelay: false,
};

test("GET /fleet/account answers the view with bigints as 123n and caches it for 30 s", async () => {
  await srv.close();
  let reads = 0;
  await start({ fleetAccount: async () => { reads++; return ACCOUNT_VIEW; } });
  const r = await get("/fleet/account");
  assert.equal(r.status, 200);
  const body = (await r.json()) as any;
  assert.equal(body.address, ACCOUNT_VIEW.address);
  assert.equal(body.timeLockSec, 86_400);
  assert.equal(body.balance, "5000000000000000n");
  assert.equal(body.whitelisted, 2);
  assert.deepEqual(body.held, [{ txId: "7n", to: rando.address, value: "2000000000000000n", releaseTime: "1800000000n" }]);
  assert.equal((await get("/fleet/account")).status, 200);
  assert.equal(reads, 1, "second request served from the 30 s cache");
});

test("GET /fleet/account answers 404 without a fleet account, and /fleet is unaffected", async () => {
  const r = await get("/fleet/account");
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: "no fleet account configured" });
  assert.equal((await get("/fleet")).status, 200);
});

test("POST /fleet/account/meta-tx[/prepare] answer 503 (use the CLI) when no owner relay is configured", async () => {
  for (const path of ["/fleet/account/meta-tx", "/fleet/account/meta-tx/prepare"]) {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "{}" });
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as { error: string }).error, /npm run fleet -- --approve/);
  }
});

test("GET /fleet/account answers 502 when the read fails, and /fleet is unaffected", async () => {
  await srv.close();
  await start({ fleetAccount: async () => { throw new Error("rpc down"); } });
  const r = await get("/fleet/account");
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: "could not read the fleet account" });
  assert.equal((await get("/fleet")).status, 200);
});
