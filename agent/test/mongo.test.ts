// MongoDB persistence. Runs only with MONGODB_TEST_URI set (a throwaway server, e.g.
// `docker run -d -p 27018:27017 mongo:7` and MONGODB_TEST_URI=mongodb://localhost:27018); each run uses a fresh database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const uri = process.env.MONGODB_TEST_URI;
const skip = uri ? false : "MONGODB_TEST_URI not set";
const dbName = `guildhall_test_${process.pid}_${Date.now()}`;
if (uri) {
  process.env.MONGODB_URI = uri;
  process.env.MONGODB_DB = dbName;
}
const { createStore, mongoBackend, defaultStoreBackend } = await import("../src/store.js");
const { mongoDb, closeMongo } = await import("../src/mongo.js");
const playbook = await import("../src/playbook.js");

after(async () => {
  if (!uri) return;
  await (await mongoDb()).dropDatabase();
  await closeMongo();
});

const addr = "0x00000000000000000000000000000000000000aa" as const;

test("a restart from MongoDB keeps rooms (bigints included), certs and device sessions; presence is dropped", { skip }, async () => {
  const s = createStore(mongoBackend());
  const r = s.room("vault-1.rooms.guildhall.eth");
  r.client = addr; r.paused = true; r.reward = 100n * 10n ** 18n; r.deadline = 1796647392n;
  r.presence.push(addr);
  r.pending = {
    roomNode: "0x01", room: r.name, clientSig: "0x02", leadAddress: addr, createdAt: 9,
    req: { nonce: 7n, amount: 10n ** 18n } as unknown as import("../src/store.js").PendingJob["req"],
    permit: { value: 5n, deadline: 99n, v: 27, r: "0x03", s: "0x04" },
  };
  s.push(r.name, { type: "steer.received", at: 5, "odd.key": { $weird: 1 } });
  s.setCert({ certName: "alice.certified.guildhall.eth", address: addr, at: 3 });
  s.setScoreWritten("alice.certified.guildhall.eth", 48);
  s.deviceSessions().set(`${r.name}|alice`, {
    room: r.name, certName: "alice", device: "e2e1", steerer: addr, pubkey: "0x04", sessionKey: "0x05",
    jobId: "9", expiry: BigInt(Math.floor(Date.now() / 1000) + 3600), synced: true, checkedAt: 1,
  });
  await s.save();

  const s2 = createStore(mongoBackend());
  await s2.load();
  const r2 = s2.room(r.name);
  assert.equal(r2.reward, 100n * 10n ** 18n);
  assert.equal(r2.deadline, 1796647392n);
  assert.deepEqual(r2.pending, r.pending);
  assert.deepEqual(r2.history, r.history);
  assert.equal(r2.paused, true);
  assert.deepEqual(r2.presence, []);
  assert.equal(s2.certOf(addr)?.certName, "alice.certified.guildhall.eth");
  assert.equal(s2.scoreWritten("alice.certified.guildhall.eth"), 48);
  assert.equal(s2.deviceSessions().get(`${r.name}|alice`)?.device, "e2e1");
});

test("a save rewrites only the rooms that changed", { skip }, async () => {
  const s = createStore(mongoBackend());
  await s.load();
  s.push("still.rooms.guildhall.eth", { type: "x", at: 1 });
  s.push("busy.rooms.guildhall.eth", { type: "x", at: 1 });
  await s.save();
  const col = (await mongoDb()).collection<{ _id: string; updatedAt: Date }>("rooms");
  const before = (await col.findOne({ _id: "still.rooms.guildhall.eth" }))!.updatedAt;
  await new Promise((r) => setTimeout(r, 20));
  s.push("busy.rooms.guildhall.eth", { type: "y", at: 2 });
  await s.save();
  assert.deepEqual((await col.findOne({ _id: "still.rooms.guildhall.eth" }))!.updatedAt, before);
  assert.ok((await col.findOne({ _id: "busy.rooms.guildhall.eth" }))!.updatedAt > before);
});

test("an empty database imports an existing rooms.json on first load; it is written to MongoDB at once", { skip }, async () => {
  await (await mongoDb()).dropDatabase();
  const dir = await mkdtemp(path.join(tmpdir(), "mongo-import-"));
  const file = path.join(dir, "rooms.json");
  const fileStore = createStore(file);
  fileStore.room("old.rooms.guildhall.eth").reward = 7n;
  fileStore.push("old.rooms.guildhall.eth", { type: "hello", at: 1 });
  await fileStore.save();

  const s = createStore(mongoBackend({ importFile: file }));
  await s.load(); // saves the import to MongoDB at once, with no other change
  assert.equal(s.room("old.rooms.guildhall.eth").reward, 7n);
  await writeFile(file, "not json any more");
  const s2 = createStore(mongoBackend({ importFile: file }));
  await s2.load(); // reads MongoDB now, never the (broken) file
  assert.equal(s2.room("old.rooms.guildhall.eth").history.length, 1);
});

test("with MONGODB_URI set, the server's default backend is MongoDB", { skip }, () => {
  assert.match(defaultStoreBackend().describe, /^MongoDB /);
});

test("playbooks live in MongoDB: lessons, hits, copies to a child, and a seeded file read through once", { skip }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mongo-books-"));
  process.env.PLAYBOOK_DIR = dir;
  const parent = "audit.agents.guildhall.eth";
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${parent}.json`), JSON.stringify([
    { id: 1, rule: "seeded", learnedFrom: "alice.certified.guildhall.eth", jobId: "1", pocFile: "p", status: "active", hits: 2 },
  ]));
  assert.equal((await playbook.loadPlaybook(parent)).length, 1); // read from the file, copied into MongoDB
  await writeFile(path.join(dir, `${parent}.json`), "[]");
  const l = await playbook.addLesson({ rule: "check reentrancy", learnedFrom: "alice.certified.guildhall.eth", jobId: "9", pocFile: "J9" }, parent);
  assert.equal(l.id, 2);
  await playbook.recordHit(2, parent);
  await playbook.recordHit(2, parent);
  const book = await playbook.loadPlaybook(parent);
  assert.deepEqual(book.map((x) => [x.rule, x.status]), [["seeded", "active"], ["check reentrancy", "active"]]);
  assert.equal(await playbook.copyPlaybook(parent, "child.agents.guildhall.eth"), 2);
  assert.equal(await playbook.copyPlaybook(parent, "child.agents.guildhall.eth"), 0); // never overwrites
  const doc = await (await mongoDb()).collection<{ _id: string; lessons: unknown[] }>("playbooks").findOne({ _id: "child.agents.guildhall.eth" });
  assert.equal(doc?.lessons.length, 2);
});
