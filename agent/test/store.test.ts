import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore, type PendingJob } from "../src/store.js";

const file = async () => path.join(await mkdtemp(path.join(tmpdir(), "store-")), "rooms.json");

test("push records history and trims oldest", async () => {
  const s = createStore(await file(), 3);
  for (let i = 0; i < 3; i++) s.push("a", { type: "x", at: i });
  assert.equal(s.room("a").history.length, 3);
  s.push("a", { type: "x", at: 3 });
  const h = s.room("a").history;
  assert.equal(h.length, 3);
  assert.equal(h[0]!.at, 1);
});

test("restart keeps history, applications, pending, client; drops presence", async () => {
  const f = await file();
  const s = createStore(f);
  const addr = "0x00000000000000000000000000000000000000aa" as const;
  const r = s.room("a");
  r.client = addr;
  r.evaluator = addr;
  r.paused = true;
  r.presence.push(addr);
  r.applications.push({ certName: "x.eth", wallet: addr, at: 1, status: "pending" });
  s.push("a", { type: "hello", at: 5 });
  r.pending = {
    roomNode: "0x01", room: "a", clientSig: "0x02", leadAddress: addr, createdAt: 9,
    req: { nonce: 7n, amount: 10n ** 18n } as unknown as PendingJob["req"],
    permit: { value: 5n, deadline: 99n, v: 27, r: "0x03", s: "0x04" },
  };
  await s.save();
  const s2 = createStore(f);
  await s2.load();
  const r2 = s2.room("a");
  assert.deepEqual(r2.history, r.history);
  assert.deepEqual(r2.applications, r.applications);
  assert.deepEqual(r2.pending, r.pending);
  assert.equal(r2.client, addr);
  assert.equal(r2.evaluator, addr);
  assert.equal(r2.paused, true);
  assert.deepEqual(r2.presence, []);
});

test("load on missing file is a no-op", async () => {
  const s = createStore(await file());
  await s.load();
  assert.equal(s.room("z").history.length, 0);
});

test("overlapping saves all resolve and the latest state is on disk", async () => {
  const f = await file();
  const s = createStore(f);
  const ps: Promise<void>[] = [];
  for (let i = 0; i < 8; i++) {
    s.push("a", { type: "x", at: i });
    ps.push(s.save());
  }
  await Promise.all(ps);
  const s2 = createStore(f);
  await s2.load();
  assert.equal(s2.room("a").history.length, 8);
});

test("load names the file on invalid JSON or bigint", async () => {
  const f = await file();
  await writeFile(f, "{nope");
  await assert.rejects(createStore(f).load(), (e: Error) => e.message.includes(f));
  await writeFile(f, JSON.stringify([{ name: "a", x: { $bigint: "zz" } }]));
  await assert.rejects(createStore(f).load(), (e: Error) => e.message.includes(f));
});

test("certs persist by address (case-insensitive) across a restart", async () => {
  const f = await file();
  const s = createStore(f);
  const addr = "0x00000000000000000000000000000000000000Aa" as const;
  s.setCert({ certName: "alice.certified.guildhall.eth", address: addr, at: 3 });
  assert.equal(s.certOf("0x00000000000000000000000000000000000000aa")?.certName, "alice.certified.guildhall.eth");
  await s.save();
  const s2 = createStore(f);
  await s2.load();
  assert.deepEqual(s2.certOf(addr), { certName: "alice.certified.guildhall.eth", address: addr, at: 3 });
  assert.equal(s2.certOf("0x00000000000000000000000000000000000000bb"), undefined);
});

test("load still reads the old rooms-only array format", async () => {
  const f = await file();
  await writeFile(f, JSON.stringify([{ name: "a", paused: true, history: [], applications: [] }]));
  const s = createStore(f);
  await s.load();
  assert.equal(s.room("a").paused, true);
});
