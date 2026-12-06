import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  STEER_DOMAIN,
  STEER_TYPES,
  hashSteerText,
  passChallenge,
  scriptedAuthenticator,
  signSessionSteer,
  type DevicePass,
  type SteerMessage,
} from "@guildhall/steer";
import { splitDeviceName, type DeviceRecord } from "@guildhall/ens";
import { createStore, type Store } from "../src/store.js";
import { createRoomServer, deviceDeps, deviceKeeperWatcher, deviceLogProcessor, type AgentRunner, type DeviceKeeperEvent, type DeviceKeeperLog } from "../src/room-server.js";
import type { Lesson } from "../src/playbook.js";

const CHAIN = 11155111;
const ROOM = "demo.rooms.guildhall.eth";
const CERT = "alice.certified.guildhall.eth";
const BOB_CERT = "bob.certified.guildhall.eth";
const DEVICE = `laptop.${CERT}`;
const PHONE = `phone.${CERT}`;
const TARGET = "src/demo/VulnerableVault.sol";
const RP_ID = "localhost";
const ORIGIN = "http://localhost:3000";

const alice = privateKeyToAccount(`0x${"0a".repeat(32)}`); // holds alice.certified…
const bob = privateKeyToAccount(`0x${"0b".repeat(32)}`); // a wallet-only steerer
const client = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const rando = privateKeyToAccount(`0x${"0d".repeat(32)}`);

const PASSKEY: Hex = `0x${"a1".repeat(32)}`;
const PHONE_PASSKEY: Hex = `0x${"a2".repeat(32)}`;
const SESSION: Hex = `0x${"b1".repeat(32)}`;
const SESSION2: Hex = `0x${"b2".repeat(32)}`;

const wire = (o: unknown) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));

/** The fake clock (ms) the server and every signed message use. */
let clock: number;
const secs = (ttl: number) => BigInt(Math.floor(clock / 1000) + ttl);

function fakeEns() {
  const text = new Map<string, string>([
    [`${ROOM}|guild.steer`, "certified:security"],
    [`${ROOM}|guild.target`, TARGET],
  ]);
  const addrs = new Map<string, Address>();
  const c = {
    getEnsAddress: async ({ name }: { name: string }) => addrs.get(name) ?? null,
    getEnsText: async ({ name, key }: { name: string; key: string }) => text.get(`${name}|${key}`) ?? null,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "findParentRegistry") return "0x0000000000000000000000000000000000000000"; // no registry holds the room: no room resolver (isMember's plain check)
      throw new Error(`fakeEns: unexpected ${functionName}`);
    },
  } as unknown as PublicClient;
  return { c, text, addrs };
}

function certify(who: PrivateKeyAccount, certName: string) {
  ens.addrs.set(certName, who.address);
  ens.text.set(`${certName}|guild.skills`, "security");
  ens.text.set(`${certName}|guild.score`, "0");
  ens.addrs.set(`${certName.split(".")[0]}.${ROOM}`, who.address); // member name
}

const MISSING: DeviceRecord = { exists: false, owner: null, certOwner: null, pubkey: null, rpId: "", synced: false };
/** Device records by full device name, as readDevice would return them. */
let records: Map<string, DeviceRecord>;
let reads: number;
const record = (pubkey: Hex, over: Partial<DeviceRecord> = {}): DeviceRecord => ({
  exists: true, owner: alice.address, certOwner: alice.address, pubkey, rpId: RP_ID, synced: false, ...over,
});
const devices = {
  list: async (certName: string) => [...records].filter(([d, r]) => r.exists && splitDeviceName(d, certName)).map(([d]) => d),
  read: async (device: string, _certName: string) => {
    reads++;
    return records.get(device) ?? MISSING;
  },
  rpId: RP_ID,
  origins: [ORIGIN],
};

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
const steerMessage = (text: string, jobId = 1n): SteerMessage =>
  ({ room: ROOM, jobId, textHash: hashSteerText(text), nonce: ++nonce, expiry: secs(120) });

/** A steer signed by a session key (the wallet signature is junk: it is never used). */
function sessionSteer(sessionPriv: Hex, text: string, certName = CERT, jobId = 1n) {
  const steer = signSessionSteer(sessionPriv, { message: steerMessage(text, jobId), text, signature: "0x", certName }, CHAIN);
  return { type: "steer", steer };
}
async function walletSteer(who: PrivateKeyAccount, text: string, certName: string) {
  const message = steerMessage(text);
  const signature = await who.signTypedData({ domain: STEER_DOMAIN(CHAIN), types: STEER_TYPES, primaryType: "Steer", message });
  return { type: "steer", steer: { message, text, signature, certName } };
}
const sessionPub = (priv: Hex): Hex =>
  signSessionSteer(priv, { message: steerMessage("x"), text: "x", signature: "0x", certName: CERT }, CHAIN).session.sessionKey;

/** A device pass for `sessionPriv`, asserted by `passkey` (by default alice's laptop passkey at the right origin). */
function devicePass(
  sessionPriv: Hex,
  over: Partial<DevicePass> = {},
  auth: { key?: Hex; origin?: string; rpId?: string; synced?: boolean } = {},
) {
  const pass: DevicePass = {
    certName: CERT, room: ROOM, jobId: 1n, device: DEVICE, sessionKey: sessionPub(sessionPriv), expiry: secs(3600), ...over,
  };
  const a = scriptedAuthenticator(auth.key ?? PASSKEY, { rpId: auth.rpId ?? RP_ID, origin: auth.origin ?? ORIGIN, synced: auth.synced });
  return { type: "device.pass", pass, assertion: a.assert(passChallenge(pass)) };
}

let ens: ReturnType<typeof fakeEns>;
let store: Store;
let storeFile: string;
let srv: ReturnType<typeof createRoomServer>;
let port: number;
let lessons: number;

const agent: AgentRunner = {
  audit: async () => [],
  checkSteer: async (_j, _t, text) => ({
    verdict: "confirmed", claim: text, explanation: "fake",
    finding: { title: `finding: ${text}`, severity: "high", fn: "withdraw()", hypothesis: text, pocTest: "" },
  }),
  addLesson: async (l) => ({ ...l, id: ++lessons, status: "probation", hits: 0 }) as Lesson,
};

/** A stand-in for the DeviceKeeper event watcher: tests fire events by hand. */
function fakeDeviceEvents() {
  const ev = {
    listener: undefined as ((e: DeviceKeeperEvent) => void) | undefined,
    unsubscribed: false,
    source: (on: (e: DeviceKeeperEvent) => void) => {
      ev.listener = on;
      return () => { ev.unsubscribed = true; };
    },
    fire: (e: DeviceKeeperEvent) => ev.listener!(e),
  };
  return ev;
}
let deviceEvents: ReturnType<typeof fakeDeviceEvents> | undefined;

/** Delays are off by default so the older tests pass at once; the delay tests turn them on. */
async function start(withDevices: boolean | typeof devices = true, delays: { activation?: number; cooldown?: number } = {}) {
  const dep = withDevices === true ? devices : withDevices || undefined;
  srv = createRoomServer({
    ens: ens.c, store, agent, now: () => clock, steerIntervalMs: 0, ...(dep ? { devices: dep } : {}),
    deviceActivationDelayS: delays.activation ?? 0, deviceRemovalCooldownS: delays.cooldown ?? 0,
    ...(deviceEvents ? { deviceEvents: deviceEvents.source } : {}),
  });
  port = await srv.listen(0);
}

beforeEach(async () => {
  clock = 1_800_000_000_000;
  ens = fakeEns();
  storeFile = path.join(await mkdtemp(path.join(tmpdir(), "devices-")), "rooms.json");
  store = createStore(storeFile);
  Object.assign(store.room(ROOM), { jobId: "1", target: TARGET, client: client.address });
  certify(alice, CERT);
  certify(bob, BOB_CERT);
  records = new Map([[DEVICE, record(scriptedAuthenticator(PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey, { synced: true })]]);
  reads = 0;
  lessons = 0;
  deviceEvents = undefined;
  await start();
});
afterEach(async () => { await srv.close(); });

test("a pass, then a session steer: device.active, and steer.received names the device and whether it is synced", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION, {}, { synced: true }));
  const active = await w.next("device.active");
  assert.deepEqual([active.by, active.device, active.synced], [CERT, DEVICE, true]);
  w.send(sessionSteer(SESSION, "check withdraw() for reentrancy"));
  const got = await w.next("steer.received");
  assert.deepEqual([got.by, got.text, got.device, got.synced], [CERT, "check withdraw() for reentrancy", DEVICE, true]);
  await w.next("finding.proven");
  // credited as the cert name's address
  const f = store.room(ROOM).findings!.at(-1)!;
  assert.equal(f.via, CERT);
  assert.equal(f.steerer, alice.address);
  w.ws.close();
});

test("a wallet steer from a certName that has a device is blocked: it steers from a device", async () => {
  const w = await connect(port);
  w.send(await walletSteer(alice, "wallet steer", CERT));
  const b = await w.next("steer.blocked");
  assert.match(String(b.reason), /steers from a device: start steering on a device/);
  assert.equal(w.events.some((e) => e.type === "steer.received"), false);
  w.ws.close();
});

test("a certName without devices still steers with its wallet", async () => {
  const w = await connect(port);
  w.send(await walletSteer(bob, "bob's wallet steer", BOB_CERT));
  const got = await w.next("steer.received");
  assert.equal(got.by, BOB_CERT);
  assert.equal(got.device, undefined);
  w.ws.close();
});

test("without a devices dep, wallet steers work as today and passes are refused", async () => {
  await srv.close();
  await start(false);
  const w = await connect(port);
  w.send(await walletSteer(alice, "wallet steer", CERT));
  assert.equal((await w.next("steer.received")).by, CERT);
  w.send(devicePass(SESSION));
  assert.match(String((await w.next("device.blocked")).reason), /not enabled/);
  w.send(sessionSteer(SESSION, "session steer"));
  assert.match(String((await w.next("steer.blocked")).reason), /not enabled/);
  w.ws.close();
});

test("a session steer without a pass is blocked: start steering on this device", async () => {
  const w = await connect(port);
  w.send(sessionSteer(SESSION, "no pass yet"));
  assert.match(String((await w.next("steer.blocked")).reason), /start steering on this device/);
  w.ws.close();
});

test("a second pass replaces the first: the first key's steers are blocked as replaced", async () => {
  records.set(PHONE, record(scriptedAuthenticator(PHONE_PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  const w = await connect(port);
  const first = devicePass(SESSION);
  w.send(first);
  await w.next("device.active");
  w.send(devicePass(SESSION2, { device: PHONE }, { key: PHONE_PASSKEY }));
  const active = await w.next("device.active");
  assert.deepEqual([active.device, active.synced], [PHONE, false]);
  assert.equal(store.room(ROOM).history.filter((e) => e.type === "device.active").length, 2); // a replacing key is announced
  w.send(sessionSteer(SESSION, "from the old session"));
  assert.match(String((await w.next("steer.blocked")).reason), /this session was replaced/);
  w.send(sessionSteer(SESSION2, "from the phone"));
  assert.equal((await w.next("steer.received")).device, PHONE);
  // replaying the first pass can't bring the old session back
  w.send(first);
  assert.match(String((await w.next("device.blocked")).reason), /this session was replaced/);
  w.send(sessionSteer(SESSION2, "still the phone"));
  assert.equal((await w.next("steer.received")).device, PHONE);
  w.ws.close();
});

test("a deleted device keeps steering until the 60 s re-check, then is blocked as revoked", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  records.set(DEVICE, MISSING);
  clock += 30_000;
  w.send(sessionSteer(SESSION, "still within 60 s"));
  await w.next("steer.received");
  clock += 31_000;
  w.send(sessionSteer(SESSION, "after the re-check"));
  assert.match(String((await w.next("steer.blocked")).reason), /device revoked/);
  w.send(sessionSteer(SESSION, "again"));
  assert.match(String((await w.next("steer.blocked")).reason), /start steering on this device/);
  w.ws.close();
});

test("a live device is re-read at most every 60 s", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  const afterPass = reads;
  clock += 10_000;
  w.send(sessionSteer(SESSION, "one"));
  await w.next("steer.received");
  assert.equal(reads, afterPass);
  clock += 55_000;
  w.send(sessionSteer(SESSION, "two"));
  await w.next("steer.received");
  assert.equal(reads, afterPass + 1);
  w.ws.close();
});

test("passes are refused for another cert's device, a wrong room, a wrong job, a wrong origin, a wrong rpId and a device the cert's owner doesn't hold", async () => {
  const w = await connect(port);
  const refused = async (msg: unknown, reason: RegExp) => {
    w.send(msg);
    assert.match(String((await w.next("device.blocked")).reason), reason);
  };
  await refused(devicePass(SESSION, { device: `laptop.${BOB_CERT}` }), /not a device of/);
  await refused(devicePass(SESSION, { room: "other.rooms.guildhall.eth" }), /wrong room/);
  await refused(devicePass(SESSION, { jobId: 2n }), /wrong job/);
  await refused(devicePass(SESSION, {}, { origin: "https://evil.example" }), /wrong-origin/);
  await refused(devicePass(SESSION, {}, { rpId: "evil.example" }), /wrong-rp/);
  await refused(devicePass(SESSION, { device: PHONE }), /no such device/);
  records.set(DEVICE, { ...records.get(DEVICE)!, owner: rando.address });
  await refused(devicePass(SESSION), /isn't held by the cert name's owner/);
  records.set(DEVICE, { ...records.get(DEVICE)!, owner: alice.address, rpId: "evil.example" });
  await refused(devicePass(SESSION), /another site/);
  records.set(DEVICE, { ...records.get(DEVICE)!, rpId: RP_ID });
  await refused(devicePass(SESSION, { expiry: secs(5 * 3600) }), /expiry too far/);
  await refused(devicePass(SESSION, { certName: "alice.evil.eth", device: "laptop.alice.evil.eth" }), /not a certification name/);
  // a tampered pass: the assertion was made for another session key
  const p = devicePass(SESSION);
  await refused({ ...p, pass: { ...p.pass, sessionKey: sessionPub(SESSION2) } }, /wrong-challenge/);
  assert.equal(w.events.some((e) => e.type === "device.active"), false);
  w.ws.close();
});

test("the conflict rule holds for the cert's address: the room's client can't start a device session", async () => {
  Object.assign(store.room(ROOM), { client: alice.address });
  const w = await connect(port);
  w.send(devicePass(SESSION));
  assert.match(String((await w.next("device.blocked")).reason), /the client can't steer/);
  w.ws.close();
});

test("a pass for a steerer who isn't a member of the room is refused", async () => {
  ens.addrs.delete(`alice.${ROOM}`);
  const w = await connect(port);
  w.send(devicePass(SESSION));
  assert.match(String((await w.next("device.blocked")).reason), /not a member/);
  w.ws.close();
});

test("a session steer with a replayed nonce is blocked", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  const s = sessionSteer(SESSION, "once");
  w.send(s);
  await w.next("steer.received");
  w.send(s);
  assert.match(String((await w.next("steer.blocked")).reason), /replayed/);
  w.ws.close();
});

test("a session steer naming another certName than its session is blocked, and a pass for the old job can't steer the next one", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  w.send(sessionSteer(SESSION, "as bob", BOB_CERT));
  assert.match(String((await w.next("steer.blocked")).reason), /start steering on this device/);
  Object.assign(store.room(ROOM), { jobId: "2" });
  w.send(sessionSteer(SESSION, "next job", CERT, 2n));
  assert.match(String((await w.next("steer.blocked")).reason), /another job/);
  w.ws.close();
});

test("an expired pass can't steer", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION, { expiry: secs(120) }));
  await w.next("device.active");
  clock += 121_000;
  w.send(sessionSteer(SESSION, "too late"));
  assert.match(String((await w.next("steer.blocked")).reason), /expired/);
  w.ws.close();
});

test("wired as server.ts wires it (deviceDeps), a deleted device is refused a pass at once and its session within 60 s", async () => {
  await srv.close();
  await start(deviceDeps({ list: devices.list, read: devices.read }, RP_ID, [ORIGIN]));
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  const live = records.get(DEVICE)!;
  records.set(DEVICE, MISSING); // deleted right after the pass
  w.send(devicePass(SESSION2));
  assert.match(String((await w.next("device.blocked")).reason), /no such device/); // no cached read
  clock += 59_000;
  w.send(sessionSteer(SESSION, "within 60 s"));
  await w.next("steer.received");
  clock += 1_000;
  w.send(sessionSteer(SESSION, "at 60 s"));
  assert.match(String((await w.next("steer.blocked")).reason), /device revoked/);
  records.set(DEVICE, live);
  w.ws.close();
});

test("sending the live session's own pass again doesn't announce the device a second time", async () => {
  const w = await connect(port);
  const p = devicePass(SESSION);
  w.send(p);
  await w.next("device.active");
  w.send(p);
  w.send(sessionSteer(SESSION, "after the resend"));
  assert.equal((await w.next("steer.received")).device, DEVICE);
  assert.equal(store.room(ROOM).history.filter((e) => e.type === "device.active").length, 1);
  w.ws.close();
});

test("an unexpected failure while checking a pass tells the sender only to try again", async () => {
  // a record that blows up when read: stands in for any unexpected throw inside the pass check
  const broken = { ...records.get(DEVICE)!, get rpId(): string { throw new Error("rpc secret detail"); } };
  await srv.close();
  await start({ ...devices, read: async () => broken });
  const logged: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a);
  try {
    const w = await connect(port);
    w.send(devicePass(SESSION));
    assert.equal((await w.next("device.blocked")).reason, "couldn't check this pass; try again");
    assert.match(String(logged.flat().join(" ")), /rpc secret detail/);
    w.ws.close();
  } finally {
    console.error = orig;
  }
});

test("a session is capped at the job's deadline: a steer after it is refused although the pass is still valid", async () => {
  Object.assign(store.room(ROOM), { deadline: secs(600) });
  const w = await connect(port);
  w.send(devicePass(SESSION, { expiry: secs(3600) })); // the pass is accepted, not refused
  await w.next("device.active");
  clock += 500_000;
  w.send(sessionSteer(SESSION, "before the deadline"));
  await w.next("steer.received");
  clock += 101_000; // past the deadline, well inside the pass's hour
  w.send(sessionSteer(SESSION, "after the deadline"));
  assert.match(String((await w.next("steer.blocked")).reason), /expired/);
  w.ws.close();
});

test("a job without a deadline (admin) keeps the pass's own expiry", async () => {
  const w = await connect(port);
  w.send(devicePass(SESSION, { expiry: secs(3600) }));
  await w.next("device.active");
  clock += 3_000_000;
  w.send(sessionSteer(SESSION, "still inside the pass"));
  await w.next("steer.received");
  w.ws.close();
});

test("a session key can't be used under another cert name, live or retired", async () => {
  records.set(`laptop.${BOB_CERT}`, record(scriptedAuthenticator(PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey, { owner: bob.address, certOwner: bob.address }));
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  const bobPass = (k: Hex) => devicePass(k, { certName: BOB_CERT, device: `laptop.${BOB_CERT}` });
  w.send(bobPass(SESSION)); // live under alice
  assert.match(String((await w.next("device.blocked")).reason), /already in use by another steerer/);
  records.set(PHONE, record(scriptedAuthenticator(PHONE_PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  w.send(devicePass(SESSION2, { device: PHONE }, { key: PHONE_PASSKEY })); // retires SESSION
  await w.next("device.active");
  w.send(bobPass(SESSION)); // retired under alice
  assert.match(String((await w.next("device.blocked")).reason), /already in use by another steerer/);
  assert.equal(w.events.filter((e) => e.type === "device.active").length, 2);
  w.ws.close();
});

test("an accepted pass drops the cached device list: a wallet steer right after it is refused", async () => {
  records.delete(DEVICE); // no devices yet
  await srv.close();
  await start(deviceDeps({ list: devices.list, read: devices.read }, RP_ID, [ORIGIN]));
  const w = await connect(port);
  w.send(await walletSteer(alice, "before any device", CERT)); // caches the list as empty
  await w.next("steer.received");
  records.set(DEVICE, record(scriptedAuthenticator(PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey)); // device added
  w.send(devicePass(SESSION));
  await w.next("device.active");
  w.send(await walletSteer(alice, "wallet after the pass", CERT));
  assert.match(String((await w.next("steer.blocked")).reason), /steers from a device/);
  w.ws.close();
});

test("a restart keeps live device sessions and the retired keys of replaced passes", async () => {
  records.set(PHONE, record(scriptedAuthenticator(PHONE_PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  const file = path.join(await mkdtemp(path.join(tmpdir(), "devices-")), "rooms.json");
  await srv.close();
  store = createStore(file);
  Object.assign(store.room(ROOM), { jobId: "1", target: TARGET, client: client.address });
  await start();
  let w = await connect(port);
  const first = devicePass(SESSION);
  w.send(first);
  await w.next("device.active");
  w.send(devicePass(SESSION2, { device: PHONE }, { key: PHONE_PASSKEY })); // retires SESSION
  await w.next("device.active");
  w.ws.close();
  await srv.close(); // saves the store

  store = createStore(file);
  await store.load(clock);
  await start();
  w = await connect(port);
  w.send(sessionSteer(SESSION2, "after the restart"));
  assert.equal((await w.next("steer.received")).device, PHONE, "the live session survived the restart");
  w.send(first);
  assert.match(String((await w.next("device.blocked")).reason), /this session was replaced/, "the replaced pass stays retired");
  w.ws.close();
});

// ---- DeviceKeeper events (watchContractEvent): device changes apply at once, not after the 60 s re-check ----

const removed = (deviceLabel = "laptop", owner: Address = alice.address): DeviceKeeperEvent => ({ kind: "removed", certLabel: "alice", deviceLabel, owner });
const added = (deviceLabel = "laptop", owner: Address = alice.address): DeviceKeeperEvent => ({ kind: "added", certLabel: "alice", deviceLabel, owner });

test("DeviceRemoved ends the device's live session at once: device.revoked, and its next steer is blocked as revoked", async () => {
  deviceEvents = fakeDeviceEvents();
  await srv.close();
  await start(deviceDeps({ list: devices.list, read: devices.read }, RP_ID, [ORIGIN]));
  const w = await connect(port);
  const other = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  records.set(DEVICE, MISSING);
  deviceEvents.fire(removed()); // well inside the 60 s re-check
  const rev = await other.next("device.revoked");
  assert.deepEqual([rev.by, rev.device], [CERT, DEVICE]);
  assert.match(String(rev.reason), /device revoked: laptop\.alice\.certified\.guildhall\.eth is no longer a device of alice\.certified\.guildhall\.eth/);
  w.send(sessionSteer(SESSION, "right after the removal"));
  assert.match(String((await w.next("steer.blocked")).reason), /^device revoked: /);
  w.send(sessionSteer(SESSION, "again"));
  assert.match(String((await w.next("steer.blocked")).reason), /start steering on this device/);
  assert.equal(w.events.some((e) => e.type === "steer.received"), false);
  // the session key is retired: its pass can't start it again
  records.set(DEVICE, record(scriptedAuthenticator(PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  w.send(devicePass(SESSION));
  assert.match(String((await w.next("device.blocked")).reason), /this session was replaced/);
  // the cert's cached device list was dropped too: with no device left, its wallet steers again at once
  records.set(DEVICE, MISSING);
  w.send(await walletSteer(alice, "wallet, no device left", CERT));
  assert.equal((await w.next("steer.received")).device, undefined);
  w.ws.close();
  other.ws.close();
});

test("DeviceRemoved for another device, another cert or a previous owner leaves the session alone", async () => {
  deviceEvents = fakeDeviceEvents();
  await srv.close();
  await start();
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  deviceEvents.fire(removed("phone"));
  deviceEvents.fire({ kind: "removed", certLabel: "bob", deviceLabel: "laptop", owner: bob.address });
  deviceEvents.fire(removed("laptop", rando.address)); // removed from someone else's registry for this label
  w.send(sessionSteer(SESSION, "still steering"));
  assert.equal((await w.next("steer.received")).device, DEVICE);
  assert.equal(w.events.some((e) => e.type === "device.revoked"), false);
  w.ws.close();
});

test("DeviceAdded drops the cert's cached device list: its wallet steer right after is refused", async () => {
  deviceEvents = fakeDeviceEvents();
  records.delete(DEVICE); // no devices yet
  await srv.close();
  await start(deviceDeps({ list: devices.list, read: devices.read }, RP_ID, [ORIGIN]));
  const w = await connect(port);
  w.send(await walletSteer(alice, "before any device", CERT)); // caches the list as empty
  await w.next("steer.received");
  records.set(DEVICE, record(scriptedAuthenticator(PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  deviceEvents.fire(added());
  w.send(await walletSteer(alice, "wallet after the device was added", CERT));
  assert.match(String((await w.next("steer.blocked")).reason), /steers from a device/);
  w.ws.close();
});

test("the watcher is unsubscribed when the server closes; without devices it is never subscribed", async () => {
  deviceEvents = fakeDeviceEvents();
  await srv.close();
  await start();
  assert.ok(deviceEvents.listener);
  await srv.close();
  assert.equal(deviceEvents.unsubscribed, true);
  deviceEvents = fakeDeviceEvents();
  await start(false);
  assert.equal(deviceEvents.listener, undefined);
});

test("deviceKeeperWatcher polls DeviceKeeper's events every 4 s and maps DeviceAdded/DeviceRemoved logs", async () => {
  const KEEPER: Address = "0x00000000000000000000000000000000000000d7";
  let opts: { address: Address; poll: boolean; pollingInterval: number; onLogs: (logs: unknown[]) => void } | undefined;
  let stopped = false;
  const client = { watchContractEvent: (o: typeof opts) => { opts = o; return () => { stopped = true; }; } } as unknown as PublicClient;
  const got: DeviceKeeperEvent[] = [];
  const stop = deviceKeeperWatcher(client, KEEPER)((e) => got.push(e));
  assert.deepEqual([opts!.address, opts!.poll, opts!.pollingInterval], [KEEPER, true, 4000]);
  opts!.onLogs([
    { eventName: "DeviceAdded", args: { certLabel: "alice", deviceLabel: "laptop", owner: alice.address } },
    { eventName: "DeviceRemoved", args: { certLabel: "alice", deviceLabel: "phone", owner: alice.address } },
    { eventName: "Other", args: {} },
  ]);
  await new Promise((r) => setTimeout(r, 0)); // batches run through a queue
  assert.deepEqual(got, [
    { kind: "added", certLabel: "alice", deviceLabel: "laptop", owner: alice.address },
    { kind: "removed", certLabel: "alice", deviceLabel: "phone", owner: alice.address },
  ]);
  stop();
  assert.equal(stopped, true);
});

test("a restored session is re-read from ENS on its first steer: a device removed while the server was down is refused at once", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "devices-")), "rooms.json");
  await srv.close();
  store = createStore(file);
  Object.assign(store.room(ROOM), { jobId: "1", target: TARGET, client: client.address });
  await start();
  let w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  w.ws.close();
  await srv.close();
  records.set(DEVICE, MISSING); // removed during the downtime: no event will come
  store = createStore(file);
  await store.load(clock);
  await start();
  w = await connect(port);
  w.send(sessionSteer(SESSION, "first steer after the restart")); // no clock advance
  assert.match(String((await w.next("steer.blocked")).reason), /^device revoked: /);
  w.ws.close();
});

test("at startup a restored session whose job changed while the server was down is dropped and its key retired", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "devices-")), "rooms.json");
  await srv.close();
  store = createStore(file);
  Object.assign(store.room(ROOM), { jobId: "1", target: TARGET, client: client.address });
  await start();
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  w.ws.close();
  await srv.close();
  store = createStore(file);
  await store.load(clock);
  store.room(ROOM).jobId = "2";
  await start();
  assert.equal(store.deviceSessions().size, 0);
  assert.ok(store.retiredKeys().has(`${ROOM}|${sessionPub(SESSION)}`));
});

test("the 60 s re-check path broadcasts device.revoked too", async () => {
  const w = await connect(port);
  const other = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  records.set(DEVICE, MISSING);
  clock += 61_000;
  w.send(sessionSteer(SESSION, "after the re-check"));
  assert.match(String((await w.next("steer.blocked")).reason), /device revoked/);
  const rev = await other.next("device.revoked");
  assert.deepEqual([rev.by, rev.device], [CERT, DEVICE]);
  w.ws.close();
  other.ws.close();
});

test("a junk steer naming a revoked session key doesn't use up the revocation message", async () => {
  deviceEvents = fakeDeviceEvents();
  await srv.close();
  await start();
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  records.set(DEVICE, MISSING);
  deviceEvents.fire(removed());
  await w.next("device.revoked");
  const real = sessionSteer(SESSION, "the real device");
  const junk = { ...real, steer: { ...real.steer, session: { ...real.steer.session, signature: `0x${"11".repeat(64)}1b` } } };
  w.send(junk);
  assert.doesNotMatch(String((await w.next("steer.blocked")).reason), /device revoked/);
  w.send(real);
  assert.match(String((await w.next("steer.blocked")).reason), /^device revoked: /);
  w.ws.close();
});

test("after DeviceAdded a lagging RPC that still lists no device can't reopen the wallet path for a minute", async () => {
  deviceEvents = fakeDeviceEvents();
  records.delete(DEVICE);
  await srv.close();
  await start(deviceDeps({ list: devices.list, read: devices.read }, RP_ID, [ORIGIN]));
  const w = await connect(port);
  deviceEvents.fire(added()); // the lagging backend still returns []
  w.send(await walletSteer(alice, "wallet, list lags", CERT));
  assert.match(String((await w.next("steer.blocked")).reason), /steers from a device/);
  clock += 61_000;
  w.send(await walletSteer(alice, "a minute later the list decides", CERT));
  assert.equal((await w.next("steer.received")).device, undefined);
  w.ws.close();
});

test("deviceKeeperWatcher stamps events with their block's time, and without it when the block can't be read", async () => {
  let opts: { onLogs: (logs: unknown[]) => void } | undefined;
  const client = {
    watchContractEvent: (o: typeof opts) => { opts = o; return () => {}; },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      if (blockNumber === 9n) throw new Error("no block");
      return { timestamp: 1_700_000_000n + blockNumber };
    },
  } as unknown as PublicClient;
  const got: DeviceKeeperEvent[] = [];
  const logger = console.error;
  console.error = () => {};
  try {
    deviceKeeperWatcher(client, "0x00000000000000000000000000000000000000d7")((e) => got.push(e));
    opts!.onLogs([
      { eventName: "DeviceAdded", blockNumber: 5n, args: { certLabel: "alice", deviceLabel: "laptop", owner: alice.address } },
      { eventName: "DeviceRemoved", blockNumber: 9n, args: { certLabel: "alice", deviceLabel: "laptop", owner: alice.address } },
    ]);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    console.error = logger;
  }
  assert.deepEqual(got, [
    { kind: "added", certLabel: "alice", deviceLabel: "laptop", owner: alice.address, at: 1_700_000_005_000 },
    { kind: "removed", certLabel: "alice", deviceLabel: "laptop", owner: alice.address },
  ]);
});

test("deviceKeeperWatcher: a throwing handler is logged and the next log still goes out; RPC errors are logged", async () => {
  let opts: { onLogs: (logs: unknown[]) => void; onError: (e: Error) => void } | undefined;
  const client = { watchContractEvent: (o: typeof opts) => { opts = o; return () => {}; } } as unknown as PublicClient;
  const logged: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    const got: string[] = [];
    deviceKeeperWatcher(client, "0x00000000000000000000000000000000000000d7")((e) => {
      if (e.deviceLabel === "bad") throw new Error("boom");
      got.push(e.deviceLabel);
    });
    opts!.onLogs([
      { eventName: "DeviceRemoved", args: { certLabel: "alice", deviceLabel: "bad", owner: alice.address } },
      { eventName: "DeviceRemoved", args: { certLabel: "alice", deviceLabel: "phone", owner: alice.address } },
    ]);
    opts!.onError(new Error("filter not found"));
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(got, ["phone"]);
    assert.match(String(logged.join("\n")), /device event handler failed: Error: boom/);
    assert.match(String(logged.join("\n")), /DeviceKeeper watch failed: Error: filter not found/);
  } finally {
    console.error = orig;
  }
});

const iso = (ms: number) => new Date(ms).toISOString();
const evt = (kind: "added" | "removed", at?: number, deviceLabel = "laptop"): DeviceKeeperEvent =>
  ({ kind, certLabel: "alice", deviceLabel, owner: alice.address, ...(at !== undefined ? { at } : {}) });

/** Closes the server (saving the store), reloads the store from its file and starts again with the delays on and a fresh event source. */
async function restart(delays: { activation?: number; cooldown?: number }) {
  await srv.close();
  store = createStore(storeFile);
  await store.load(clock);
  deviceEvents = fakeDeviceEvents();
  await start(true, delays);
}

test("the last device's removal refuses the wallet's steers for the cooldown, with both times in the message; other devices keep it off", async () => {
  await restart({ cooldown: 86_400 });
  const removedAt = clock - 5_000;
  records.delete(DEVICE);
  deviceEvents!.fire(evt("removed", removedAt));
  const w = await connect(port);
  w.send(await walletSteer(alice, "wallet steer", CERT));
  const b = await w.next("steer.blocked");
  assert.equal(b.reason, `devices were removed from ${CERT} at ${iso(removedAt)}; wallet steering resumes after ${iso(removedAt + 86_400_000)}`);
  clock += 86_400_000;
  w.send(await walletSteer(alice, "after the cooldown", CERT));
  assert.equal((await w.next("steer.received")).by, CERT);
  w.ws.close();
});

test("removing one of two devices starts no cooldown for a cert that gets nothing else back: wallet steers stay refused for having a device", async () => {
  await restart({ cooldown: 86_400 });
  records.set(PHONE, record(PHONE_PASSKEY));
  records.delete(DEVICE);
  deviceEvents!.fire(evt("removed", clock));
  const w = await connect(port);
  w.send(await walletSteer(alice, "wallet steer", CERT));
  assert.match(String((await w.next("steer.blocked")).reason), /steers from a device/);
  w.ws.close();
});

test("the cooldown comes from the event's block time (or now) and survives a restart", async () => {
  await restart({ cooldown: 3600 });
  records.delete(DEVICE);
  deviceEvents!.fire(evt("removed")); // no block time: now
  const removedAt = clock;
  await restart({ cooldown: 3600 });
  const w = await connect(port);
  clock += 1000;
  w.send(await walletSteer(alice, "wallet steer", CERT));
  assert.match(String((await w.next("steer.blocked")).reason), new RegExp(`removed from ${CERT} at ${iso(removedAt)}`));
  w.ws.close();
});

test("a device the 60 s re-check finds gone starts the cooldown too", async () => {
  await restart({ cooldown: 3600 });
  const w = await connect(port);
  w.send(devicePass(SESSION));
  await w.next("device.active");
  records.delete(DEVICE);
  clock += 61_000;
  w.send(sessionSteer(SESSION, "after the re-check"));
  assert.match(String((await w.next("steer.blocked")).reason), /device revoked/);
  w.send(await walletSteer(alice, "wallet steer", CERT));
  assert.match(String((await w.next("steer.blocked")).reason), new RegExp(`removed from ${CERT} at ${iso(clock)}; wallet steering resumes after ${iso(clock + 3_600_000)}`));
  w.ws.close();
});

test("a new device can't start a session until the activation delay after its DeviceAdded block time", async () => {
  await restart({ activation: 900 });
  const addedAt = clock - 100_000;
  deviceEvents!.fire(evt("added", addedAt));
  const w = await connect(port);
  w.send(devicePass(SESSION));
  const b = await w.next("device.blocked");
  assert.equal(b.reason, `this device was added at ${iso(addedAt)}; it can steer from ${iso(addedAt + 900_000)}`);
  clock = addedAt + 900_000;
  w.send(devicePass(SESSION));
  assert.equal((await w.next("device.active")).device, DEVICE);
  w.ws.close();
});

test("without a DeviceAdded event the delay counts from the server's first sight of the device, persisted across a restart", async () => {
  await restart({ activation: 900 });
  const w = await connect(port);
  const first = clock;
  w.send(devicePass(SESSION));
  assert.equal((await w.next("device.blocked")).reason, `this device was added at ${iso(first)}; it can steer from ${iso(first + 900_000)}`);
  w.ws.close();
  await restart({ activation: 900 });
  clock += 899_000;
  const w2 = await connect(port);
  w2.send(devicePass(SESSION));
  assert.match(String((await w2.next("device.blocked")).reason), new RegExp(`added at ${iso(first)}`));
  clock += 2_000;
  w2.send(devicePass(SESSION));
  await w2.next("device.active");
  w2.ws.close();
});

test("device.added and device.removed reach the rooms where the cert is an approved member or has steered, and stay in history", async () => {
  await restart({ activation: 600 });
  const OTHER = "other.rooms.guildhall.eth";
  const STRANGER = "stranger.rooms.guildhall.eth";
  store.room(OTHER).applications.push({ certName: CERT, wallet: alice.address, at: clock, status: "approved" });
  store.room(STRANGER).applications.push({ certName: CERT, wallet: alice.address, at: clock, status: "pending" });
  store.room(ROOM).history.push({ type: "steer.received", at: clock, by: CERT, text: "earlier" });
  const w = await connect(port);
  deviceEvents!.fire(evt("added", clock, "tablet"));
  const added = await w.next("device.added");
  assert.deepEqual([added.by, added.device, added.addedAt, added.activeFrom], [CERT, `tablet.${CERT}`, clock, clock + 600_000]);
  deviceEvents!.fire(evt("removed", clock + 5, "tablet"));
  const removed = await w.next("device.removed");
  assert.deepEqual([removed.by, removed.device, removed.removedAt], [CERT, `tablet.${CERT}`, clock + 5]);
  assert.deepEqual(store.room(ROOM).history.filter((e) => e.type.startsWith("device.")).map((e) => e.type), ["device.added", "device.removed"]);
  assert.deepEqual(store.room(OTHER).history.map((e) => e.type), ["device.added", "device.removed"]);
  assert.deepEqual(store.room(STRANGER).history.map((e) => e.type), []);
  w.ws.close();
});

test("a device re-added under the same label with another passkey (events missed) gets a fresh activation delay", async () => {
  await restart({ activation: 900 });
  const addedAt = clock - 2_000_000; // long past the delay
  deviceEvents!.fire(evt("added", addedAt));
  await new Promise((r) => setTimeout(r, 0)); // the add's device read stamps the passkey
  const w = await connect(port);
  w.send(devicePass(SESSION));
  assert.equal((await w.next("device.active")).device, DEVICE);
  // removed and re-added with an attacker's passkey; neither event reached the server
  records.set(DEVICE, record(scriptedAuthenticator(PHONE_PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  w.send(devicePass(SESSION2, {}, { key: PHONE_PASSKEY }));
  assert.equal((await w.next("device.blocked")).reason, `this device was added at ${iso(clock)}; it can steer from ${iso(clock + 900_000)}`);
  w.ws.close();
});

test("a re-add event for the same label stamps the new passkey with its own block time, not the old one", async () => {
  await restart({ activation: 900 });
  deviceEvents!.fire(evt("added", clock - 2_000_000));
  await new Promise((r) => setTimeout(r, 0));
  records.set(DEVICE, record(scriptedAuthenticator(PHONE_PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey));
  deviceEvents!.fire(evt("removed", clock - 20_000));
  const readded = clock - 10_000;
  deviceEvents!.fire(evt("added", readded));
  await new Promise((r) => setTimeout(r, 0));
  const w = await connect(port);
  w.send(devicePass(SESSION2, {}, { key: PHONE_PASSKEY }));
  assert.equal((await w.next("device.blocked")).reason, `this device was added at ${iso(readded)}; it can steer from ${iso(readded + 900_000)}`);
  w.ws.close();
});

test("DeviceKeeper logs are processed in chain order across polls: a slow block read holds the next batch back; replays are skipped", async () => {
  let releaseBlock5!: () => void;
  const block5 = new Promise<void>((r) => { releaseBlock5 = r; });
  const got: string[] = [];
  const p = deviceLogProcessor(async (n) => {
    if (n === 5n) await block5;
    return Number(n) * 1000;
  }, (e) => got.push(`${e.kind} ${e.deviceLabel} @${e.at}`));
  const log = (eventName: string, deviceLabel: string, blockNumber: bigint, logIndex: number): DeviceKeeperLog =>
    ({ eventName, blockNumber, logIndex, args: { certLabel: "alice", deviceLabel, owner: alice.address } });
  p.push([log("DeviceAdded", "laptop", 5n, 0)]); // its block read is slow
  p.push([log("DeviceRemoved", "laptop", 6n, 3), log("DeviceAdded", "phone", 6n, 1)]); // out of order within the batch
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(got, [], "the second poll waits for the first");
  releaseBlock5();
  await p.idle();
  assert.deepEqual(got, ["added laptop @5000", "added phone @6000", "removed laptop @6000"]);
  // a re-delivered or older log is skipped; a later one goes out
  p.push([log("DeviceAdded", "laptop", 5n, 0), log("DeviceAdded", "phone", 6n, 1), log("DeviceAdded", "tablet", 6n, 4)]);
  await p.idle();
  assert.deepEqual(got.slice(3), ["added tablet @6000"]);
});
