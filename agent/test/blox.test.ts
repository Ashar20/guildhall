import { test } from "node:test";
import assert from "node:assert/strict";
import { toFunctionSelector, type Address, type Hex } from "viem";
import { EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as G, TxStatus, type TxRecord } from "@bloxchain/sdk";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import {
  FLEET_BOT_ROLE, SET_TEXT_SELECTOR, SET_TEXT_SIGNATURE, FLEET_TIMELOCK_SEC,
  bits, fleetGrants, officialSepolia, heldPayments, childFundingState,
} from "../src/blox.js";

const NATIVE = EngineBlox.NATIVE_TRANSFER_SELECTOR;
const child = "0x00000000000000000000000000000000000000c1" as Address;
const other = "0x00000000000000000000000000000000000000d2" as Address;

function rec(over: { status: number; to?: Address; selector?: Hex; txId?: bigint; value?: bigint; releaseTime?: bigint }): TxRecord {
  return {
    txId: over.txId ?? 1n,
    releaseTime: over.releaseTime ?? 1000n,
    status: over.status as TxRecord["status"],
    params: {
      requester: other, target: over.to ?? child, value: over.value ?? 2_000_000_000_000_000n, gasLimit: 0n,
      operationType: "0x", executionSelector: over.selector ?? NATIVE, executionParams: "0x",
    },
    message: "0x", resultHash: "0x",
    payment: {} as TxRecord["payment"],
  };
}

test("constants", () => {
  assert.equal(SET_TEXT_SIGNATURE, "setText(bytes,string,string)");
  assert.equal(SET_TEXT_SELECTOR, toFunctionSelector(SET_TEXT_SIGNATURE));
  assert.equal(SET_TEXT_SELECTOR, "0xc7279f88");
  assert.equal(FLEET_TIMELOCK_SEC, 86_400n);
  assert.equal(FLEET_BOT_ROLE, "0xccd5540f3cf446bd304bcb7a1789bc33a3d2f2b81217a4b125245aa5dd0883ff");
});

test("SDK selectors match our reading", () => {
  assert.equal(G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, "0xde0df793");
  assert.equal(G.EXECUTE_WITH_TIMELOCK_SELECTOR, "0xe85b3c5e");
  assert.equal(G.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, "0x532abced");
  assert.equal(NATIVE, "0xd8cb519d");
});

test("bits", () => {
  assert.equal(bits(), 0);
  assert.equal(bits(3), 8);
  assert.equal(bits(7, 8), 384);
  assert.equal(bits(1, 2, 4, 5), 54);
});

test("fleetGrants is the seven grants of the research, in order", () => {
  const g = fleetGrants();
  assert.deepEqual(g.map((x) => x.bitmap), [8, 8, 1, 1, 64, 384, 54]);
  assert.deepEqual(g.map((x) => x.selector), ["0xc7279f88", "0xde0df793", "0xd8cb519d", "0xe85b3c5e", "0xc7279f88", "0xd8cb519d", "0xd8cb519d"]);
  assert.deepEqual(g.map((x) => x.role), [
    FLEET_BOT_ROLE, FLEET_BOT_ROLE, FLEET_BOT_ROLE, FLEET_BOT_ROLE,
    EngineBlox.BROADCASTER_ROLE, EngineBlox.BROADCASTER_ROLE, EngineBlox.OWNER_ROLE,
  ]);
});

test("officialSepolia reads the catalog", () => {
  const o = officialSepolia();
  const cat = (official as any).catalog.contracts;
  assert.equal(o.factory.toLowerCase(), cat.BasicFactory.address.toLowerCase());
  assert.equal(o.account.toLowerCase(), cat.BasicAccount.address.toLowerCase());
  assert.equal(o.sendGasLimit, 100_000_000n);
});

test("heldPayments keeps only PENDING native transfers", () => {
  const records = [
    rec({ status: TxStatus.PENDING, txId: 1n, releaseTime: 5n }),
    rec({ status: TxStatus.COMPLETED, txId: 2n }),
    rec({ status: TxStatus.CANCELLED, txId: 3n }),
    rec({ status: TxStatus.PENDING, txId: 4n, selector: SET_TEXT_SELECTOR }),
    rec({ status: TxStatus.PENDING, txId: 5n, to: other, value: 7n, releaseTime: 9n }),
  ];
  assert.deepEqual(heldPayments(records), [
    { txId: 1n, to: child, value: 2_000_000_000_000_000n, releaseTime: 5n },
    { txId: 5n, to: other, value: 7n, releaseTime: 9n },
  ]);
});

test("childFundingState: the four states", () => {
  const base = { nonce: 0, balance: 0n, min: 10n, child };
  assert.deepEqual(childFundingState({ ...base, nonce: 1, records: [] }), { state: "funded" });
  assert.deepEqual(childFundingState({ ...base, balance: 10n, records: [] }), { state: "funded" });
  assert.deepEqual(childFundingState({ ...base, records: [rec({ status: TxStatus.COMPLETED })] }), { state: "funded" });
  assert.deepEqual(childFundingState({ ...base, records: [rec({ status: TxStatus.PENDING, txId: 7n })] }), { state: "held", txId: 7n });
  assert.deepEqual(childFundingState({ ...base, records: [rec({ status: TxStatus.CANCELLED, txId: 8n })] }), { state: "cancelled" });
  assert.deepEqual(childFundingState({ ...base, records: [] }), { state: "unfunded" });
  assert.deepEqual(childFundingState({ ...base, records: [rec({ status: TxStatus.PENDING, to: other })] }), { state: "unfunded" });
});

test("dnsDecode reads DNS wire names and refuses anything else", async () => {
  const { dnsDecode } = await import("../src/blox.js");
  assert.equal(dnsDecode("0x05616c6963650365746800"), "alice.eth");
  assert.equal(dnsDecode("0x05616c696365"), undefined);
  assert.equal(dnsDecode("0x00"), undefined);
  assert.equal(dnsDecode("0x"), undefined);
});

test("pendingRequests describes every pending request: native transfers, registered calls, unknown selectors", async () => {
  const { pendingRequests } = await import("../src/blox.js");
  const { encodeAbiParameters, parseAbiParameters } = await import("viem");
  const resolver = "0x00000000000000000000000000000000000000e5" as Address;
  const setText = encodeAbiParameters(parseAbiParameters("bytes, string, string"), ["0x05616c6963650365746800", "guild.status", "active"]);
  const records = [
    rec({ status: TxStatus.PENDING, txId: 1n }),
    { ...rec({ status: TxStatus.PENDING, txId: 2n, to: resolver, selector: SET_TEXT_SELECTOR, value: 0n }), params: { ...rec({ status: 1 }).params, target: resolver, value: 0n, executionSelector: SET_TEXT_SELECTOR, executionParams: setText } },
    rec({ status: TxStatus.PENDING, txId: 3n, selector: "0xdeadbeef", value: 0n }),
    rec({ status: TxStatus.COMPLETED, txId: 4n }),
  ];
  const out = pendingRequests(records, new Map([[SET_TEXT_SELECTOR, SET_TEXT_SIGNATURE]]));
  assert.deepEqual(out.map((r) => r.txId), [1n, 2n, 3n]);
  assert.equal(out[0]!.fn, "native transfer");
  assert.equal(out[0]!.args, `0.002 ETH to ${child}`);
  assert.equal(out[1]!.fn, SET_TEXT_SIGNATURE);
  assert.equal(out[1]!.target, resolver);
  assert.equal(out[1]!.args, 'alice.eth, "guild.status", "active"');
  assert.equal(out[2]!.fn, "0xdeadbeef");
  assert.equal(out[2]!.args, "");
});

test("owner actions: approve and cancel handlers, and nothing else", async () => {
  const { OWNER_ACTIONS, ownerActionOf } = await import("../src/blox.js");
  const { TxAction } = await import("@bloxchain/sdk");
  assert.equal(OWNER_ACTIONS.approve.handlerSelector, G.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR);
  assert.equal(ownerActionOf({ handlerSelector: G.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex, action: TxAction.SIGN_META_APPROVE }), "approve");
  assert.equal(ownerActionOf({ handlerSelector: G.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR as Hex, action: TxAction.SIGN_META_CANCEL }), "cancel");
  assert.equal(ownerActionOf({ handlerSelector: G.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR as Hex, action: TxAction.SIGN_META_APPROVE }), undefined);
  assert.equal(ownerActionOf({ handlerSelector: G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex, action: TxAction.SIGN_META_REQUEST_AND_APPROVE }), undefined);
});
