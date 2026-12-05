// Pure Bloxchain helpers for the fleet account: constants, role grants, catalog
// addresses and the classification of held payments. Chain-bound code lives in scripts/lib/blox.ts.
import { keccak256, toBytes, type Address, type Hex } from "viem";
import {
  EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as GUARD, TxAction, TxStatus,
  basicFactorySendGasLimit, getOfficialBasicMint, resolveOfficialNetwork, type OfficialAddressesFile, type TxRecord,
} from "@bloxchain/sdk";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };

const SEPOLIA_CHAIN_ID = 11155111;

export const FLEET_BOT_ROLE: Hex = keccak256(toBytes("FLEET_BOT"));
export const SET_TEXT_SIGNATURE = "setText(bytes,string,string)";
export const SET_TEXT_SELECTOR: Hex = "0xc7279f88";
export const FLEET_TIMELOCK_SEC = 86_400n;

/** Bitmap of TxAction numbers: `1 << action`, or-ed. */
export function bits(...actions: number[]): number {
  return actions.reduce((m, a) => m | (1 << a), 0);
}

export type Grant = { role: Hex; selector: Hex; bitmap: number };

/** The seven function grants of the role batch (research section 2, rows 3 to 9), in order. */
export function fleetGrants(): Grant[] {
  const native = EngineBlox.NATIVE_TRANSFER_SELECTOR;
  return [
    { role: FLEET_BOT_ROLE, selector: SET_TEXT_SELECTOR, bitmap: bits(TxAction.SIGN_META_REQUEST_AND_APPROVE) },
    { role: FLEET_BOT_ROLE, selector: GUARD.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, bitmap: bits(TxAction.SIGN_META_REQUEST_AND_APPROVE) },
    { role: FLEET_BOT_ROLE, selector: native, bitmap: bits(TxAction.EXECUTE_TIME_DELAY_REQUEST) },
    { role: FLEET_BOT_ROLE, selector: GUARD.EXECUTE_WITH_TIMELOCK_SELECTOR, bitmap: bits(TxAction.EXECUTE_TIME_DELAY_REQUEST) },
    { role: EngineBlox.BROADCASTER_ROLE, selector: SET_TEXT_SELECTOR, bitmap: bits(TxAction.EXECUTE_META_REQUEST_AND_APPROVE) },
    { role: EngineBlox.BROADCASTER_ROLE, selector: native, bitmap: bits(TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL) },
    {
      role: EngineBlox.OWNER_ROLE, selector: native,
      bitmap: bits(TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL, TxAction.SIGN_META_APPROVE, TxAction.SIGN_META_CANCEL),
    },
  ];
}

/** Official Sepolia deployment, read from the catalog. `account` is the BasicAccount template, never operated. */
export function officialSepolia(): { factory: Address; account: Address; network: ReturnType<typeof resolveOfficialNetwork>; sendGasLimit: bigint } {
  const network = resolveOfficialNetwork(official as OfficialAddressesFile, SEPOLIA_CHAIN_ID);
  const { factory, implementation } = getOfficialBasicMint(network);
  return { factory, account: implementation, network, sendGasLimit: basicFactorySendGasLimit(network) };
}

/** The TxRecord fields used here. */
export type TxRecordLike = Pick<TxRecord, "txId" | "status" | "releaseTime"> & {
  params: Pick<TxRecord["params"], "executionSelector" | "target" | "value">;
};

export type HeldPayment = { txId: bigint; to: Address; value: bigint; releaseTime: bigint };

const isNative = (r: TxRecordLike) => r.params.executionSelector.toLowerCase() === EngineBlox.NATIVE_TRANSFER_SELECTOR.toLowerCase();

/** PENDING native transfers: payments waiting for the owner's review. */
export function heldPayments(records: TxRecordLike[]): HeldPayment[] {
  return records
    .filter((r) => r.status === TxStatus.PENDING && isNative(r))
    .map((r) => ({ txId: r.txId, to: r.params.target, value: r.params.value, releaseTime: r.releaseTime }));
}

export type FundingState = "funded" | "held" | "cancelled" | "unfunded";

export function childFundingState(o: {
  nonce: number; balance: bigint; min: bigint; records: TxRecordLike[]; child: Address;
}): { state: FundingState; txId?: bigint } {
  if (o.nonce > 0 || o.balance >= o.min) return { state: "funded" };
  const toChild = o.records.filter((r) => isNative(r) && r.params.target.toLowerCase() === o.child.toLowerCase());
  if (toChild.some((r) => r.status === TxStatus.COMPLETED)) return { state: "funded" };
  const pending = toChild.find((r) => r.status === TxStatus.PENDING);
  if (pending) return { state: "held", txId: pending.txId };
  if (toChild.some((r) => r.status === TxStatus.CANCELLED)) return { state: "cancelled" };
  return { state: "unfunded" };
}
