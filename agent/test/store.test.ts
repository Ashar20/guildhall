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

test("faucet mints, score bases, device sessions and retired session keys survive a restart; expired ones are pruned on load", async () => {
  const f = await file();
  const s = createStore(f);
  const now = 1_800_000_000_000;
  const nowS = BigInt(now / 1000);
  const addr = "0x00000000000000000000000000000000000000aa" as const;
  s.recentMints().push(now - 3_700_000, now - 60_000); // one older than an hour
  s.setScoreWritten("alice.certified.guildhall.eth", 9, now);
  const session = (expiry: bigint, sessionKey: `0x${string}`) => ({
    room: "a", certName: "alice.certified.guildhall.eth", device: "laptop.alice.certified.guildhall.eth", steerer: addr,
    pubkey: "0x01" as const, sessionKey, jobId: "1", expiry, synced: true, checkedAt: now - 1000,
  });
  s.deviceSessions().set("a|alice.certified.guildhall.eth", session(nowS + 600n, "0xb1"));
  s.deviceSessions().set("a|bob.certified.guildhall.eth", session(nowS - 1n, "0xb3"));
  s.retiredKeys().set("a|0xb2", { expiry: nowS + 600n, certName: "alice.certified.guildhall.eth" });
  s.retiredKeys().set("a|0xb4", { expiry: nowS - 1n, certName: "alice.certified.guildhall.eth" });
  await s.save();

  const s2 = createStore(f);
  const sessions = s2.deviceSessions(); // the server holds these maps: load fills them in place
  await s2.load(now);
  assert.deepEqual(s2.recentMints(), [now - 60_000]);
  assert.equal(s2.scoreWritten("alice.certified.guildhall.eth"), 9); // written just now: within the hour
  assert.equal(s2.scoreWritten("bob.certified.guildhall.eth"), undefined);
  assert.equal(sessions, s2.deviceSessions());
  assert.deepEqual([...sessions.keys()], ["a|alice.certified.guildhall.eth"]);
  assert.deepEqual(sessions.get("a|alice.certified.guildhall.eth"), session(nowS + 600n, "0xb1"));
  assert.deepEqual([...s2.retiredKeys().keys()], ["a|0xb2"]);
});

test("malformed restored sessions and retired keys are dropped on load; nonces persist until expiry; the score floor lasts an hour", async () => {
  const f = await file();
  const now = 1_800_000_000_000;
  const nowS = now / 1000;
  const good = {
    room: "a", certName: "alice.certified.guildhall.eth", device: "laptop.alice.certified.guildhall.eth",
    steerer: "0x00000000000000000000000000000000000000aa", pubkey: "0x01", sessionKey: "0xb1", jobId: "1",
    expiry: { $bigint: String(nowS + 600) }, synced: false, checkedAt: 1,
  };
  const { sessionKey: _k, ...noKey } = good;
  await writeFile(f, JSON.stringify({
    rooms: [], certs: [],
    sessions: [["a|alice.certified.guildhall.eth", good], ["a|bob.certified.guildhall.eth", noKey], ["junk"], null],
    retiredKeys: [["a|0xb2", { expiry: { $bigint: String(nowS + 600) } }], ["a|0xb3", { expiry: { $bigint: String(nowS + 600) }, certName: "x" }]],
    nonces: [["apply:0xaa:1", nowS + 60], ["apply:0xaa:2", nowS - 1]],
    scores: { "a.certified.guildhall.eth": { score: 5, at: now - 60_000 }, "b.certified.guildhall.eth": { score: 9, at: now - 3_700_000 } },
  }));
  const s = createStore(f);
  await s.load(now);
  assert.deepEqual([...s.deviceSessions().keys()], ["a|alice.certified.guildhall.eth"]);
  assert.deepEqual([...s.retiredKeys().keys()], ["a|0xb3"]);
  assert.equal(s.seenNonce("apply", "0xAA", 1n, nowS + 60, nowS), true, "a nonce from before the restart is still a replay");
  assert.equal(s.seenNonce("apply", "0xaa", 2n, nowS + 60, nowS), false, "an expired one was pruned");
  assert.equal(s.scoreWritten("a.certified.guildhall.eth", now), 5);
  assert.equal(s.scoreWritten("b.certified.guildhall.eth", now), undefined, "a floor older than an hour no longer holds");
  assert.equal(s.scoreWritten("a.certified.guildhall.eth", now + 3_600_000), undefined);
});
