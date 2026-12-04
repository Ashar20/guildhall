import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { STEER_DOMAIN, STEER_TYPES, buildSteer, memoryNonceStore, verifySteer } from "../src/index.js";
import { ROOM_TYPES, signApply, signControl, verifyApply, verifyControl, type ApplyMessage, type RoomControlMessage } from "../src/room.js";

const alice = privateKeyToAccount(`0x${"0a".repeat(32)}`);
const ROOM = "demo.rooms.guildhall.eth";
const CHAIN = 11155111;
const NOW = 1_900_000_000;

const apply: ApplyMessage = { room: ROOM, certName: "alice.certified.guildhall.eth", nonce: 1n, expiry: BigInt(NOW + 60) };
const control: RoomControlMessage = { room: ROOM, action: "pause", nonce: 2n, expiry: BigInt(NOW + 60) };

test("type strings", () => {
  const str = (t: keyof typeof ROOM_TYPES) => `${t}(${ROOM_TYPES[t].map((f) => `${f.type} ${f.name}`).join(",")})`;
  assert.equal(str("Apply"), "Apply(string room,string certName,uint256 nonce,uint64 expiry)");
  assert.equal(str("RoomControl"), "RoomControl(string room,string action,uint256 nonce,uint64 expiry)");
  assert.deepEqual(STEER_DOMAIN(CHAIN), { name: "Guildhall", version: "1", chainId: CHAIN });
});

test("apply and control sign, verify and recover the signer", async () => {
  const a = { message: apply, signature: await signApply(alice, CHAIN, apply) };
  const c = { message: control, signature: await signControl(alice, CHAIN, control) };
  const seen = memoryNonceStore();
  assert.deepEqual(await verifyApply(a, { chainId: CHAIN, room: ROOM, seenNonce: seen, now: NOW }), { ok: true, signer: alice.address });
  assert.deepEqual(await verifyControl(c, { chainId: CHAIN, room: ROOM, seenNonce: seen, now: NOW }), { ok: true, signer: alice.address });
});

test("verify rejects wrong room, expired, replayed, bad action and wrong chain", async () => {
  const sig = await signApply(alice, CHAIN, apply);
  const opts = (over = {}) => ({ chainId: CHAIN, room: ROOM, seenNonce: memoryNonceStore(), now: NOW, ...over });
  assert.deepEqual(await verifyApply({ message: apply, signature: sig }, opts({ room: "other.eth" })), { ok: false, reason: "wrong-room" });
  assert.deepEqual(await verifyApply({ message: apply, signature: sig }, opts({ now: NOW + 61 })), { ok: false, reason: "expired" });
  const o = opts();
  assert.equal((await verifyApply({ message: apply, signature: sig }, o)).ok, true);
  assert.deepEqual(await verifyApply({ message: apply, signature: sig }, o), { ok: false, reason: "replayed" });
  // Signed on another chain: recovers some other address, never alice.
  const r = await verifyApply({ message: apply, signature: await signApply(alice, 1, apply) }, opts());
  assert.ok(!r.ok || r.signer !== alice.address);
  const bad = { ...control, action: "drain" } as unknown as RoomControlMessage;
  assert.deepEqual(await verifyControl({ message: bad, signature: await signControl(alice, CHAIN, control) }, opts()), { ok: false, reason: "bad-action" });
});

test("expiry more than 600 s ahead is rejected (apply, control, steer)", async () => {
  const opts = () => ({ chainId: CHAIN, room: ROOM, seenNonce: memoryNonceStore(), now: NOW });
  const far = { ...apply, expiry: BigInt(NOW + 601) };
  assert.deepEqual(await verifyApply({ message: far, signature: await signApply(alice, CHAIN, far) }, opts()), { ok: false, reason: "expiry too far" });
  const ok = { ...apply, expiry: BigInt(NOW + 600) };
  assert.equal((await verifyApply({ message: ok, signature: await signApply(alice, CHAIN, ok) }, opts())).ok, true);
  const farC = { ...control, expiry: BigInt(NOW + 601) };
  assert.deepEqual(await verifyControl({ message: farC, signature: await signControl(alice, CHAIN, farC) }, opts()), { ok: false, reason: "expiry too far" });
  const msg = { ...buildSteer(ROOM, 1n, "hi", 5n), expiry: BigInt(NOW + 601) };
  const signature = await alice.signTypedData({ domain: STEER_DOMAIN(CHAIN), types: STEER_TYPES, primaryType: "Steer", message: msg });
  assert.deepEqual(await verifySteer({ message: msg, text: "hi", signature, certName: "a" }, opts()), { ok: false, reason: "expiry too far" });
});
