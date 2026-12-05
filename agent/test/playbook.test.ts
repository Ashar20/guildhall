import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(tmpdir(), "playbook-"));
process.env.PLAYBOOK_DIR = path.join(dir, "playbooks");
process.env.PLAYBOOK_FILE = path.join(dir, "legacy.json");
const pb = await import("../src/playbook.js");

const lesson = (rule: string, learnedFrom: string) => ({ rule, learnedFrom, jobId: "1", pocFile: "p.t.sol" });

test("named playbooks are separate files; no name uses the legacy file", async () => {
  await pb.addLesson(lesson("a", "alice.certified.guildhall.eth"), "x.agent.eth");
  await pb.addLesson(lesson("b", "bob.certified.guildhall.eth"));
  assert.deepEqual((await pb.loadPlaybook("x.agent.eth")).map((l) => l.rule), ["a"]);
  assert.deepEqual((await pb.loadPlaybook()).map((l) => l.rule), ["b"]);
  assert.deepEqual(await pb.loadPlaybook("y.agent.eth"), []);
  await pb.recordHit(1, "x.agent.eth");
  assert.equal((await pb.loadPlaybook("x.agent.eth"))[0]!.hits, 1);
  assert.equal((await pb.loadPlaybook())[0]!.hits, 0);
  assert.notEqual(await pb.playbookHash("x.agent.eth"), await pb.playbookHash());
});

test("copyPlaybook marks inherited lessons and never overwrites", async () => {
  await pb.addLesson(lesson("r1", "alice.certified.guildhall.eth"), "p.agent.eth");
  await pb.addLesson(lesson("r2", "alice.certified.guildhall.eth"), "p.agent.eth");
  await pb.recordHit(1, "p.agent.eth");
  await pb.recordHit(1, "p.agent.eth");
  assert.equal(await pb.copyPlaybook("p.agent.eth", "c.agent.eth"), 2);
  const child = await pb.loadPlaybook("c.agent.eth");
  assert.equal(child.length, 2);
  assert.equal(child[0]!.status, "active");
  assert.equal(child[0]!.hits, 2);
  assert.equal(child[1]!.status, "probation");
  assert.ok(child.every((l) => l.inheritedFrom === "p.agent.eth"));
  const parent = await pb.loadPlaybook("p.agent.eth");
  assert.deepEqual(child.map(({ inheritedFrom, ...l }) => l), parent);
  await pb.addLesson(lesson("own", "bob.certified.guildhall.eth"), "c.agent.eth");
  assert.equal(await pb.copyPlaybook("p.agent.eth", "c.agent.eth"), 0);
  assert.equal((await pb.loadPlaybook("c.agent.eth")).length, 3);
});

test("teachersOf groups by steerer and counts inherited", () => {
  const base = { jobId: "1", pocFile: "p", status: "probation" as const, hits: 0 };
  const book = [
    { id: 1, rule: "a", learnedFrom: "bob.certified.guildhall.eth", ...base },
    { id: 2, rule: "b", learnedFrom: "alice.certified.guildhall.eth", inheritedFrom: "p.agent.eth", ...base },
    { id: 3, rule: "c", learnedFrom: "alice.certified.guildhall.eth", ...base },
  ];
  assert.deepEqual(pb.teachersOf(book), [
    { certName: "alice.certified.guildhall.eth", lessons: 2, inherited: 1 },
    { certName: "bob.certified.guildhall.eth", lessons: 1, inherited: 0 },
  ]);
});
