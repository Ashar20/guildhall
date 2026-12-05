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
import { createRoomServer, deviceDeps, type AgentRunner } from "../src/room-server.js";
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

async function start(withDevices: boolean | typeof devices = true) {
  const dep = withDevices === true ? devices : withDevices || undefined;
  srv = createRoomServer({ ens: ens.c, store, agent, now: () => clock, steerIntervalMs: 0, ...(dep ? { devices: dep } : {}) });
  port = await srv.listen(0);
}

beforeEach(async () => {
  clock = 1_800_000_000_000;
  ens = fakeEns();
  store = createStore(path.join(await mkdtemp(path.join(tmpdir(), "devices-")), "rooms.json"));
  Object.assign(store.room(ROOM), { jobId: "1", target: TARGET, client: client.address });
  certify(alice, CERT);
  certify(bob, BOB_CERT);
  records = new Map([[DEVICE, record(scriptedAuthenticator(PASSKEY, { rpId: RP_ID, origin: ORIGIN }).publicKey, { synced: true })]]);
  reads = 0;
  lessons = 0;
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
