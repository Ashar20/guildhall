import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { FLEET, SEEDED_AGENT, childName, founderName, founderTaken, ineligibleReason, namesToMigrate, planFleet, splitUnmigrated, staleRegistrationKeys, standing, type FleetMember, type JobRating } from "../src/fleet.js";

const owner = "0x1111111111111111111111111111111111111111" as Address;
const A = "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa" as Address;
const B = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" as Address;
const C = "0xcCcCCCcCcCCcCcCCCcCcCcCcCCCcCcCcCCCcCCCC" as Address;

/** One finished job: its client and the scores given for it (the client's, and the lead's when it rated too). */
const job = (jobId: number, client: Address, ...scores: number[]): JobRating => ({ jobId: BigInt(jobId), client, scores });

function member(over: Partial<FleetMember> & Pick<FleetMember, "agentId" | "ensName">): FleetMember {
  return { owner, capability: "audit", generation: 1, parent: null, status: "active", ratings: [], recorded: true, ...over };
}

/** Two jobs from two clients, both scoring `score`. */
const twoClients = (score: number): JobRating[] => [job(1, A, score), job(2, B, score)];

test("fleet thresholds are the spec values", () => {
  assert.deepEqual(FLEET, { minJobs: 2, minClients: 2, spawnAvg: 50, retireBelow: 0 });
});

test("standing: each job counts once (mean of its ratings); the average is over jobs; clients are distinct, case-insensitive", () => {
  assert.deepEqual(standing([]), { jobs: 0, clients: 0, avg: 0 });
  // job 1: client +100 and lead +50 -> 75; job 2: -25. avg (75 + -25) / 2 = 25, not (100+50-25)/3
  assert.deepEqual(standing([job(1, A, 100, 50), job(2, B, -25)]), { jobs: 2, clients: 2, avg: 25 });
  assert.deepEqual(standing([job(1, A, 100), job(2, A.toLowerCase() as Address, 100)]), { jobs: 2, clients: 1, avg: 100 });
  assert.equal(standing([job(1, A, 100), job(2, B, 50), job(3, B, 0)]).avg, 50);
});

test("spawns at exactly +50 over 2 jobs from 2 clients; 2 jobs from the same client is not eligible", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, 100), job(2, B, 0)] });
  assert.deepEqual(planFleet([parent], []), [
    { kind: "spawn", parent, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: false },
  ]);
  const sameClient = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, 100), job(2, A, 100)] });
  assert.deepEqual(planFleet([sameClient], []), []);
  assert.equal(ineligibleReason(sameClient), "needs ratings from 2 clients (has 1)");
  const rookie = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, 100)] });
  assert.deepEqual(planFleet([rookie], []), []);
  assert.equal(ineligibleReason(rookie), "needs ratings from 2 jobs (has 1)");
  assert.equal(ineligibleReason(member({ agentId: 1n, ensName: "x.agents.guildhall.eth" })), "no ratings yet");
  assert.equal(ineligibleReason(parent), undefined);
});

test("2 jobs, 2 clients, avg +75 spawns", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, 100), job(2, B, 50)] });
  assert.equal(standing(parent.ratings).avg, 75);
  assert.equal(planFleet([parent], []).length, 1);
});

test("a client and a lead rating the same single job (avg -100) is not eligible to retire", () => {
  const bad = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, -100, -100)] });
  assert.deepEqual(planFleet([bad], []), []);
});

test("2 jobs from the same client with avg -100 is not eligible to retire", () => {
  const bad = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, -100), job(2, A, -100)] });
  assert.deepEqual(planFleet([bad], []), []);
});

test("2 jobs, 2 clients, avg -100 retires", () => {
  const bad = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: twoClients(-100) });
  assert.deepEqual(planFleet([bad], []), [{ kind: "retire", agent: bad }]);
});

test("per-job averaging decides: a lead's extra rating cannot outweigh another job", () => {
  // by raw ratings (100+100+100-100)/4 = +50 would spawn; by job (100 and 0) = +50 also; use a case that differs:
  // job 1 rated 100 by client and lead (100), job 2 rated -10 by client: per job avg +45, per rating avg +63
  const m = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, 100, 100), job(2, B, -10)] });
  assert.equal(standing(m.ratings).avg, 45);
  assert.deepEqual(planFleet([m], []), []);
});

test("average just under +50 does not spawn", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, 99), job(2, B, 0)] });
  assert.deepEqual(planFleet([parent], []), []);
});

test("retires below 0; average exactly 0 stays", () => {
  const bad = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, -2), job(2, B, 0)] });
  assert.deepEqual(planFleet([bad], []), [{ kind: "retire", agent: bad }]);
  const zero = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, -5), job(2, B, 5)] });
  assert.deepEqual(planFleet([zero], []), []);
});

test("one child per parent, ever: a retired child blocks a second spawn", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: twoClients(100) });
  const retiredChild = member({
    agentId: 2n,
    ensName: "audit-g2.agents.guildhall.eth",
    generation: 2,
    parent: parent.ensName,
    status: "retired",
    ratings: twoClients(-10),
  });
  assert.deepEqual(planFleet([parent, retiredChild], []), []);
});

test("a pending child blocks a second spawn for its parent", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: twoClients(100) });
  const pending = [{ ensName: "audit-g2.agents.guildhall.eth", parent: parent.ensName, generation: 2 }];
  assert.deepEqual(planFleet([parent], pending), [
    { kind: "spawn", parent, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true },
  ]);
});

test("retired members get no action", () => {
  const retiredHigh = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", status: "retired", ratings: twoClients(100) });
  const retiredLow = member({ agentId: 2n, ensName: "lint.agents.guildhall.eth", status: "retired", ratings: twoClients(-10) });
  assert.deepEqual(planFleet([retiredHigh, retiredLow], []), []);
});

test("a pending child resumes under its stored name", () => {
  const gen1Low = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: [job(1, A, -10)] });
  assert.deepEqual(
    planFleet([gen1Low], [{ ensName: "audit-g2.agents.guildhall.eth", parent: gen1Low.ensName, generation: 2 }]),
    [{ kind: "spawn", parent: gen1Low, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true }],
  );
});

test("a pending child resumes even when its retired parent is a member", () => {
  const retiredParent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", status: "retired", ratings: twoClients(-10) });
  assert.deepEqual(
    planFleet([retiredParent], [{ ensName: "audit-g2.agents.guildhall.eth", parent: retiredParent.ensName, generation: 2 }]),
    [{ kind: "spawn", parent: retiredParent, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true }],
  );
});

test("a pending child whose parent is not a member is skipped without throwing", () => {
  const other = member({ agentId: 1n, ensName: "lint.agents.guildhall.eth" });
  assert.deepEqual(
    planFleet([other], [{ ensName: "audit-g2.agents.guildhall.eth", parent: "gone.agents.guildhall.eth", generation: 2 }]),
    [],
  );
});

test("resumes come first, then per-member actions in agentId order", () => {
  const high = member({ agentId: 7n, ensName: "high.agents.guildhall.eth", ratings: twoClients(100) });
  const low = member({ agentId: 3n, ensName: "low.agents.guildhall.eth", ratings: twoClients(-4) });
  const mid = member({ agentId: 5n, ensName: "mid.agents.guildhall.eth", ratings: [job(1, A, 100), job(2, B, 100), job(3, C, 100)] });
  const resumeParent = member({ agentId: 9n, ensName: "resume.agents.guildhall.eth" });
  const actions = planFleet(
    [high, low, mid, resumeParent],
    [{ ensName: "resume-g2.agents.guildhall.eth", parent: resumeParent.ensName, generation: 2 }],
  );
  assert.deepEqual(actions, [
    { kind: "spawn", parent: resumeParent, child: "resume-g2.agents.guildhall.eth", generation: 2, resume: true },
    { kind: "retire", agent: low },
    { kind: "spawn", parent: mid, child: "mid-g2.agents.guildhall.eth", generation: 2, resume: false },
    { kind: "spawn", parent: high, child: "high-g2.agents.guildhall.eth", generation: 2, resume: false },
  ]);
});

test("child generation is the parent's plus one", () => {
  const gen2 = member({ agentId: 1n, ensName: "audit-g2.agents.guildhall.eth", generation: 2, ratings: twoClients(100) });
  assert.deepEqual(planFleet([gen2], []), [
    { kind: "spawn", parent: gen2, child: "audit-g3.agents.guildhall.eth", generation: 3, resume: false },
  ]);
});

test("a spawned child name avoids names already taken by members", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: twoClients(100) });
  const squatter = member({ agentId: 2n, ensName: "audit-g2.agents.guildhall.eth" });
  assert.deepEqual(planFleet([parent, squatter], []), [
    { kind: "spawn", parent, child: "audit-g2-2.agents.guildhall.eth", generation: 2, resume: false },
  ]);
});

test("childName strips -gN and avoids taken names", () => {
  assert.equal(childName("audit.agents.guildhall.eth", 2, new Set()), "audit-g2.agents.guildhall.eth");
  assert.equal(childName("audit-g2.agents.guildhall.eth", 3, new Set()), "audit-g3.agents.guildhall.eth");
  assert.equal(
    childName("audit.agents.guildhall.eth", 2, new Set(["audit-g2.agents.guildhall.eth"])),
    "audit-g2-2.agents.guildhall.eth",
  );
  assert.equal(
    childName("audit.agents.guildhall.eth", 2, new Set(["audit-g2.agents.guildhall.eth", "audit-g2-2.agents.guildhall.eth"])),
    "audit-g2-3.agents.guildhall.eth",
  );
});

test("a member without a readable ENSIP-25 record is never a spawn parent and is never retired", () => {
  const unverified = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", ratings: twoClients(100), recorded: false });
  assert.deepEqual(planFleet([unverified], []), []);
  const bad = member({ agentId: 2n, ensName: "b.agents.guildhall.eth", ratings: twoClients(-100), recorded: false });
  assert.deepEqual(planFleet([bad], []), []);
});

test("founderName: a new generation-1 label under agents.guildhall.eth, never one that reads as a child", () => {
  assert.equal(founderName("sentinel", new Set()), "sentinel.agents.guildhall.eth");
  assert.equal(founderName("bug-hunter", new Set()), "bug-hunter.agents.guildhall.eth");
  for (const bad of ["", "Sentinel", "a.b", "-x", "x-", "a--b", "audit-g2", "x-g10", "with space"]) {
    assert.throws(() => founderName(bad, new Set()), /label/, bad);
  }
  assert.throws(() => founderName("audit", new Set(["audit.agents.guildhall.eth"])), /already/);
});

test("founderTaken: only a half-made founder (parent-less gen 1 in the key store, not yet a recorded member) is free to resume", () => {
  const k = { key: "0x01" as const };
  const store = {
    [SEEDED_AGENT]: { ...k, generation: 1 }, // the seeded agent has the founder shape but is never resumable
    "half.agents.guildhall.eth": { ...k, generation: 1 }, // founded, crashed before its ENSIP-25 record
    "done.agents.guildhall.eth": { ...k, generation: 1 }, // founded and recorded
    "x-g2.agents.guildhall.eth": { ...k, generation: 2, parent: "x.agents.guildhall.eth" }, // pending child, not a member
  };
  const members = [
    { ensName: "half.agents.guildhall.eth", recorded: false },
    { ensName: "done.agents.guildhall.eth", recorded: true },
    { ensName: "other.agents.guildhall.eth", recorded: true },
  ];
  const taken = founderTaken(members, store);
  assert.ok(taken.has(SEEDED_AGENT), "seeded agent, even with 0 jobs and not a member");
  assert.ok(!taken.has("half.agents.guildhall.eth"));
  assert.ok(taken.has("done.agents.guildhall.eth"));
  assert.ok(taken.has("x-g2.agents.guildhall.eth"), "a pending child in the key store");
  assert.ok(taken.has("other.agents.guildhall.eth"));
  assert.throws(() => founderName("audit", taken), /already/);
});

const P = (n: string) => `${n}.agents.guildhall.eth`;
const probe = (n: string, generation: number, hasFleetRecords: boolean, registeredNow: boolean) => ({ ensName: P(n), generation, hasFleetRecords, registeredNow });

test("namesToMigrate: fleet records on ENS and not registered now; retired included; oldest generation first", () => {
  const store = [P("sentinel-g3"), P("audit"), P("audit-g2"), P("sentinel"), P("sentinel-g2"), P("nofleet"), "other.example.eth"];
  const probes = [
    probe("audit", 1, true, true), // seed already registered it
    probe("audit-g2", 2, true, false),
    probe("sentinel", 1, true, false),
    probe("sentinel-g2", 2, true, false),
    probe("sentinel-g3", 3, true, false),
    probe("nofleet", 1, false, false), // key store only, nothing on ENS
  ];
  assert.deepEqual(namesToMigrate(store, probes), [P("sentinel"), P("audit-g2"), P("sentinel-g2"), P("sentinel-g3")]);
  // idempotent: once all are registered nothing is left
  assert.deepEqual(namesToMigrate(store, probes.map((p) => ({ ...p, registeredNow: true }))), []);
  // a name in the store without a probe is not planned
  assert.deepEqual(namesToMigrate([P("ghost")], probes), []);
});

test("staleRegistrationKeys: dedupes, drops empties and the new key", () => {
  const n = "agent-registration[0xnew][3]";
  assert.deepEqual(staleRegistrationKeys(n, ["agent-registration[0xold][1]", n, "", "agent-registration[0xold][1]", "agent-registration[0xold][4]"]), [
    "agent-registration[0xold][1]",
    "agent-registration[0xold][4]",
  ]);
  assert.deepEqual(staleRegistrationKeys(n, []), []);
});

test("splitUnmigrated: unregistered key-store children with ENS fleet records are not resumed; half-made ones still are", () => {
  const pend = [
    { ensName: P("a-g2"), parent: P("a"), generation: 2 }, // old registry, has records
    { ensName: P("b-g2"), parent: P("b"), generation: 2 }, // crashed before anything on ENS
    { ensName: P("c-g2"), parent: P("c"), generation: 2 }, // a member (registered), name incomplete
  ];
  const r = splitUnmigrated(pend, new Set([P("c-g2")]), new Set([P("a-g2"), P("c-g2")]));
  assert.deepEqual(r.unmigrated.map((p) => p.ensName), [P("a-g2")]);
  assert.deepEqual(r.resume.map((p) => p.ensName), [P("b-g2"), P("c-g2")]);
});
