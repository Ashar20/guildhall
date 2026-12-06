import { describe, expect, it } from "vitest";
import { decodeFunctionData, getAddress, type Address } from "viem";
import { ENS_V2, ROLE_REGISTRAR, ROLE_SET_ADDRESS, dnsEncode, factoryAbi, registryAbi, resolverAbi, resolverSalt, roomResolverSalt } from "@guildhall/ens";
import { handOffTxs, memberMintTxs, takeBackTxs } from "../lib/room-actions";

const ROOM = "vulnerablevault-k3f9.rooms.guildhall.eth";
const CLIENT = getAddress("0x00000000000000000000000000000000000000c0");
const LEAD = getAddress("0x00000000000000000000000000000000000000b0");
const APPLICANT = getAddress("0x00000000000000000000000000000000000000ca");
const ROOMS_REGISTRY = getAddress("0x00000000000000000000000000000000000000a1");
const MEMBERS = getAddress("0x00000000000000000000000000000000000000f1");
const ROOM_RESOLVER = getAddress("0x00000000000000000000000000000000000000f2");
const LEAD_RESOLVER = getAddress("0x00000000000000000000000000000000000000b1");

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Sepolia as the builders read it: the room is held by CLIENT; `deployed` = proxies with code. */
function fakeChain(deployed: Address[]) {
  const has = new Set(deployed.map((a) => a.toLowerCase()));
  return {
    getCode: async ({ address }: { address: Address }) => (has.has(address.toLowerCase()) ? "0x6000" : undefined),
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (functionName === "findParentRegistry") return ROOMS_REGISTRY;
      if (functionName === "getSubregistry") return MEMBERS;
      if (functionName === "findOwner") return CLIENT;
      if (functionName === "predictProxyAddress") {
        const [deployer, salt] = args as [Address, bigint];
        if (same(deployer, CLIENT) && salt === roomResolverSalt(ROOM)) return ROOM_RESOLVER;
        if (same(deployer, LEAD) && salt === resolverSalt(LEAD)) return LEAD_RESOLVER;
        throw new Error(`unexpected predict ${deployer} ${salt}`);
      }
      throw new Error(`unexpected read ${functionName}`);
    },
  } as never;
}
const newRoom = fakeChain([ROOM_RESOLVER]);
const oldRoom = fakeChain([]);

describe("memberMintTxs", () => {
  it("new room: registers the member with the room's resolver and sets its address there, whoever approves", async () => {
    for (const approver of [CLIENT, LEAD]) {
      const txs = await memberMintTxs(ROOM, "carol.certified.guildhall.eth", APPLICANT, approver, newRoom);
      expect(txs.map((t) => t.to)).toEqual([MEMBERS, ROOM_RESOLVER]);
      const reg = decodeFunctionData({ abi: registryAbi, data: txs[0]!.data });
      expect(reg.functionName).toBe("register");
      expect(reg.args.slice(0, 4)).toEqual(["carol", APPLICANT, "0x0000000000000000000000000000000000000000", ROOM_RESOLVER]);
      const set = decodeFunctionData({ abi: resolverAbi, data: txs[1]!.data });
      expect(set).toMatchObject({ functionName: "setAddress", args: [dnsEncode(`carol.${ROOM}`), 60n, APPLICANT.toLowerCase()] });
    }
  });

  it("old room (no room resolver): the approver's own resolver, deployed by the first approval", async () => {
    const txs = await memberMintTxs(ROOM, "carol.certified.guildhall.eth", APPLICANT, LEAD, oldRoom);
    expect(txs.map((t) => t.to)).toEqual([ENS_V2.factory, MEMBERS, LEAD_RESOLVER]);
    expect(decodeFunctionData({ abi: factoryAbi, data: txs[0]!.data }).args[1]).toBe(resolverSalt(LEAD));
    expect(decodeFunctionData({ abi: registryAbi, data: txs[1]!.data }).args[3]).toBe(LEAD_RESOLVER);
    const again = await memberMintTxs(ROOM, "carol.certified.guildhall.eth", APPLICANT, LEAD, fakeChain([LEAD_RESOLVER]));
    expect(again.map((t) => t.to)).toEqual([MEMBERS, LEAD_RESOLVER]);
  });
});

describe("handOffTxs / takeBackTxs", () => {
  it("new room: hand-off grants ROLE_SET_ADDRESS on the room resolver, then ROLE_REGISTRAR; take-back revokes both in the same order", async () => {
    const grant = await handOffTxs(ROOM, LEAD, newRoom);
    expect(grant.map((t) => t.to)).toEqual([ROOM_RESOLVER, MEMBERS]);
    expect(decodeFunctionData({ abi: resolverAbi, data: grant[0]!.data })).toMatchObject({ functionName: "grantRootRoles", args: [ROLE_SET_ADDRESS, LEAD] });
    expect(decodeFunctionData({ abi: registryAbi, data: grant[1]!.data })).toMatchObject({ functionName: "grantRootRoles", args: [ROLE_REGISTRAR, LEAD] });

    const back = await takeBackTxs(ROOM, LEAD, newRoom);
    expect(back.map((t) => t.to)).toEqual([ROOM_RESOLVER, MEMBERS]);
    expect(decodeFunctionData({ abi: resolverAbi, data: back[0]!.data })).toMatchObject({ functionName: "revokeRootRoles", args: [ROLE_SET_ADDRESS, LEAD] });
    expect(decodeFunctionData({ abi: registryAbi, data: back[1]!.data })).toMatchObject({ functionName: "revokeRootRoles", args: [ROLE_REGISTRAR, LEAD] });
  });

  it("old room: the registrar role only, as before", async () => {
    const grant = await handOffTxs(ROOM, LEAD, oldRoom);
    expect(grant).toHaveLength(1);
    expect(decodeFunctionData({ abi: registryAbi, data: grant[0]!.data })).toMatchObject({ functionName: "grantRootRoles", args: [ROLE_REGISTRAR, LEAD] });
    const back = await takeBackTxs(ROOM, LEAD, oldRoom);
    expect(back).toHaveLength(1);
    expect(decodeFunctionData({ abi: registryAbi, data: back[0]!.data })).toMatchObject({ functionName: "revokeRootRoles", args: [ROLE_REGISTRAR, LEAD] });
  });
});
