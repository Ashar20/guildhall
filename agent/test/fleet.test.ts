import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { FLEET, childName, planFleet, type FleetMember } from "../src/fleet.js";

const owner = "0x1111111111111111111111111111111111111111" as Address;

function member(over: Partial<FleetMember> & Pick<FleetMember, "agentId" | "ensName">): FleetMember {
  return { owner, capability: "audit", generation: 1, parent: null, status: "active", jobs: 2, scoreSum: 0, recorded: true, ...over };
}

test("fleet thresholds are the spec values", () => {
  assert.deepEqual(FLEET, { minRatings: 2, spawnAvg: 50, retireBelow: 0 });
});

test("spawns at exactly +50 with 2 ratings; not with 1 rating", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 100 });
  assert.deepEqual(planFleet([parent], []), [
    { kind: "spawn", parent, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: false },
  ]);
  const rookie = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 1, scoreSum: 100 });
  assert.deepEqual(planFleet([rookie], []), []);
});

test("average just under +50 does not spawn", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 99 });
  assert.deepEqual(planFleet([parent], []), []);
});

test("retires below 0; average exactly 0 stays", () => {
  const bad = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: -2 });
  assert.deepEqual(planFleet([bad], []), [{ kind: "retire", agent: bad }]);
  const zero = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 0 });
  assert.deepEqual(planFleet([zero], []), []);
  const oneBad = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 1, scoreSum: -5 });
  assert.deepEqual(planFleet([oneBad], []), []);
});

test("one child per parent, ever: a retired child blocks a second spawn", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 100 });
  const retiredChild = member({
    agentId: 2n,
    ensName: "audit-g2.agents.guildhall.eth",
    generation: 2,
    parent: parent.ensName,
    status: "retired",
    jobs: 2,
    scoreSum: -10,
  });
  assert.deepEqual(planFleet([parent, retiredChild], []), []);
});

test("a pending child blocks a second spawn for its parent", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 100 });
  const pending = [{ ensName: "audit-g2.agents.guildhall.eth", parent: parent.ensName, generation: 2 }];
  assert.deepEqual(planFleet([parent], pending), [
    { kind: "spawn", parent, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true },
  ]);
});

test("retired members get no action", () => {
  const retiredHigh = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", status: "retired", jobs: 2, scoreSum: 100 });
  const retiredLow = member({ agentId: 2n, ensName: "lint.agents.guildhall.eth", status: "retired", jobs: 2, scoreSum: -10 });
  assert.deepEqual(planFleet([retiredHigh, retiredLow], []), []);
});

test("a pending child resumes under its stored name", () => {
  const gen1Low = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 1, scoreSum: -10 });
  assert.deepEqual(
    planFleet([gen1Low], [{ ensName: "audit-g2.agents.guildhall.eth", parent: gen1Low.ensName, generation: 2 }]),
    [{ kind: "spawn", parent: gen1Low, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true }],
  );
});

test("a pending child resumes even when its retired parent is a member", () => {
  const retiredParent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", status: "retired", jobs: 2, scoreSum: -10 });
  assert.deepEqual(
    planFleet([retiredParent], [{ ensName: "audit-g2.agents.guildhall.eth", parent: retiredParent.ensName, generation: 2 }]),
    [{ kind: "spawn", parent: retiredParent, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true }],
  );
});

test("a pending child whose parent is not a member is skipped without throwing", () => {
  const other = member({ agentId: 1n, ensName: "lint.agents.guildhall.eth", jobs: 0 });
  assert.deepEqual(
    planFleet([other], [{ ensName: "audit-g2.agents.guildhall.eth", parent: "gone.agents.guildhall.eth", generation: 2 }]),
    [],
  );
});

test("resumes come first, then per-member actions in agentId order", () => {
  const high = member({ agentId: 7n, ensName: "high.agents.guildhall.eth", jobs: 2, scoreSum: 100 });
  const low = member({ agentId: 3n, ensName: "low.agents.guildhall.eth", jobs: 2, scoreSum: -4 });
  const mid = member({ agentId: 5n, ensName: "mid.agents.guildhall.eth", jobs: 3, scoreSum: 150 });
  const resumeParent = member({ agentId: 9n, ensName: "resume.agents.guildhall.eth", jobs: 0 });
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
  const gen2 = member({ agentId: 1n, ensName: "audit-g2.agents.guildhall.eth", generation: 2, jobs: 2, scoreSum: 100 });
  assert.deepEqual(planFleet([gen2], []), [
    { kind: "spawn", parent: gen2, child: "audit-g3.agents.guildhall.eth", generation: 3, resume: false },
  ]);
});

test("a spawned child name avoids names already taken by members", () => {
  const parent = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 100 });
  const squatter = member({ agentId: 2n, ensName: "audit-g2.agents.guildhall.eth", jobs: 0 });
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
  const unverified = member({ agentId: 1n, ensName: "audit.agents.guildhall.eth", jobs: 2, scoreSum: 200, recorded: false });
  assert.deepEqual(planFleet([unverified], []), []);
  const bad = member({ agentId: 2n, ensName: "b.agents.guildhall.eth", jobs: 2, scoreSum: -200, recorded: false });
  assert.deepEqual(planFleet([bad], []), []);
});
