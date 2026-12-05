import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address, PublicClient } from "viem";
import { ROLE_REGISTRAR, ROOM_KEYS, cached, canApproveMembers, isMember, memberName, memberRegistryOf, primaryProfile, readRoom } from "../src/index.js";

/** Fake PublicClient backed by maps (name -> addr, "name|key" -> text, addr -> name, name -> avatar). */
function fakeEns(init: {
  addr?: Record<string, Address>;
  text?: Record<string, string>;
  name?: Record<string, string>;
  avatar?: Record<string, string>;
} = {}) {
  const addr = new Map(Object.entries(init.addr ?? {}));
  const text = new Map(Object.entries(init.text ?? {}));
  const name = new Map(Object.entries(init.name ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const avatar = new Map(Object.entries(init.avatar ?? {}));
  const calls = { addr: 0 };
  const client = {
    getEnsAddress: async ({ name: n }: { name: string }) => (calls.addr++, addr.get(n) ?? null),
    getEnsText: async ({ name: n, key }: { name: string; key: string }) => text.get(`${n}|${key}`) ?? null,
    getEnsName: async ({ address }: { address: Address }) => name.get(address.toLowerCase()) ?? null,
    getEnsAvatar: async ({ name: n }: { name: string }) => avatar.get(n) ?? null,
  } as unknown as PublicClient;
  return { client, addr, text, name, avatar, calls };
}

const ROOM = "demo.rooms.guildhall.eth";
const CERT = "alice.certified.guildhall.eth";
const ALICE: Address = "0x00000000000000000000000000000000000A11CE";
const BOB: Address = "0x0000000000000000000000000000000000000B0B";

test("memberName puts the cert's first label under the room", () => {
  assert.equal(memberName(ROOM, CERT), "alice.demo.rooms.guildhall.eth");
});

test("isMember is true only when the member name resolves to that wallet", async () => {
  const f = fakeEns();
  assert.equal(await isMember(f.client, ROOM, CERT, ALICE), false);
  f.addr.set("alice.demo.rooms.guildhall.eth", ALICE);
  assert.equal(await isMember(f.client, ROOM, CERT, ALICE), true);
  assert.equal(await isMember(f.client, ROOM, CERT, ALICE.toLowerCase() as Address), true);
  assert.equal(await isMember(f.client, ROOM, CERT, BOB), false);
});

test("isMember is false when the lookup throws", async () => {
  const client = { getEnsAddress: async () => { throw new Error("rpc down"); } } as unknown as PublicClient;
  assert.equal(await isMember(client, ROOM, CERT, ALICE), false);
});

test("readRoom reads guild.target", async () => {
  assert.equal(ROOM_KEYS.target, "guild.target");
  const f = fakeEns({ text: { [`${ROOM}|guild.target`]: "src/demo/VulnerableVault.sol", [`${ROOM}|guild.steer`]: "certified:security" } });
  const r = await readRoom(f.client, ROOM);
  assert.equal(r.target, "src/demo/VulnerableVault.sol");
  assert.deepEqual(r.steer, { skill: "security", minScore: 0 });
});

test("primaryProfile returns name and avatar, or nulls", async () => {
  const f = fakeEns({ name: { [ALICE]: "alice.eth" }, avatar: { "alice.eth": "https://x/a.png" } });
  assert.deepEqual(await primaryProfile(f.client, ALICE), { name: "alice.eth", avatar: "https://x/a.png" });
  assert.deepEqual(await primaryProfile(f.client, BOB), { name: null, avatar: null });
});

test("cached reuses values and invalidate forces a re-read", async () => {
  let n = 0;
  const get = cached(30_000, async (k) => `${k}:${++n}`);
  assert.equal(await get("a"), "a:1");
  assert.equal(await get("a"), "a:1");
  get.invalidate("a");
  assert.equal(await get("a"), "a:2");
  assert.equal(await get("b"), "b:3");
});

test("canApproveMembers: ROLE_REGISTRAR on the room's member registry (the room's subregistry)", async () => {
  const ROOMS_REGISTRY: Address = "0x00000000000000000000000000000000000000a1";
  const MEMBERS: Address = "0x00000000000000000000000000000000000000f1";
  const holders = new Set([ALICE.toLowerCase()]);
  const reads: { address: string; functionName: string; args: unknown[] }[] = [];
  const subregistry = { demo: MEMBERS as string };
  const client = {
    readContract: async (r: { address: string; functionName: string; args: unknown[] }) => {
      reads.push(r);
      if (r.functionName === "findParentRegistry") return ROOMS_REGISTRY;
      if (r.functionName === "getSubregistry") return (subregistry as Record<string, string>)[r.args[0] as string] ?? "0x0000000000000000000000000000000000000000";
      if (r.functionName === "hasRootRoles") return r.args[0] === ROLE_REGISTRAR && holders.has((r.args[1] as string).toLowerCase());
      throw new Error(`unexpected ${r.functionName}`);
    },
  } as unknown as PublicClient;

  assert.equal(await memberRegistryOf(ROOM, client), MEMBERS);
  assert.equal(await canApproveMembers(ROOM, ALICE, client), true);
  assert.equal(await canApproveMembers(ROOM, BOB, client), false);
  const has = reads.find((r) => r.functionName === "hasRootRoles")!;
  assert.equal(has.address, MEMBERS);
  assert.equal(reads.find((r) => r.functionName === "getSubregistry")!.address, ROOMS_REGISTRY);

  holders.add(BOB.toLowerCase()); // hand-off
  assert.equal(await canApproveMembers(ROOM, BOB, client), true);

  subregistry.demo = "0x0000000000000000000000000000000000000000"; // no member registry: nobody approves
  assert.equal(await memberRegistryOf(ROOM, client), null);
  assert.equal(await canApproveMembers(ROOM, ALICE, client), false);
});
