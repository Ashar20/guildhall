// Pure Bloxchain helpers for the fleet account: constants, role grants, catalog addresses, the classification of
// held payments and pending requests, and the owner's approve/cancel meta-tx builders (wallet-free: the unsigned
// meta-tx comes from the account's own views, the typed data is what the owner's wallet signs). Shared by the CLI
// (scripts/lib/blox.ts, which signs with DEPLOYER_KEY) and the room server's owner relay (agent/src/owner-relay.ts,
// where the owner signs in the browser). Key-bound code lives in scripts/lib/blox.ts.
import { decodeAbiParameters, formatEther, keccak256, parseAbiItem, toBytes, type AbiFunction, type Address, type Hex, type PublicClient } from "viem";
import {
  EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as GUARD, META_TX_TYPES, TxAction, TxStatus,
  basicFactorySendGasLimit, buildMetaTxTypedData, getOfficialBasicMint, metaTxDeadlineFor, resolveOfficialNetwork,
  type GuardController, type MetaTransaction, type OfficialAddressesFile, type TxRecord,
} from "@bloxchain/sdk";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import { decodeParams, dnsDecode, type DecodedCall } from "./decode-call.js";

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

// ── pending requests (any time-locked call waiting for the owner) ───────────

/** The TxRecord fields a pending request is described from. */
export type PendingRecordLike = Pick<TxRecord, "txId" | "status" | "releaseTime"> & {
  params: Pick<TxRecord["params"], "requester" | "target" | "value" | "operationType" | "executionSelector" | "executionParams">;
};

/** How a pending ENS setup request compares with what the fleet would file for that child (agent/src/blox-ens.ts). */
export type SetupMatch = {
  stage: "deploy" | "grants" | "register";
  /** The child it is for; undefined when no known child's setup has this target (and salt or label). */
  child?: string;
  /** Byte for byte what ensSetupRequest builds for the child (target, selector, params, gas limit, value, operation). */
  planned: boolean;
  /** One line for the owner: the stage's description, or "UNEXPECTED: does not match the planned setup ...". */
  what: string;
};

/**
 * A time-locked request waiting for the owner: `fn` is "native transfer", or the function signature the account has
 * registered for the selector, or the bare selector when the account does not know it; `args` a one-line summary.
 * `decoded` is the full call (nothing clipped, nested calls decoded). `planned` is true for a native transfer (its
 * recipient and amount are the whole request) and for an ENS setup step that is exactly the planned one; false for
 * anything else, which the owner should not approve without reading `decoded`. `setup` names the ENS stage.
 */
export type PendingRequest = {
  txId: bigint; requester: Address; target: Address; value: bigint; releaseTime: bigint;
  selector: Hex; fn: string; args: string;
  planned: boolean; decoded: DecodedCall; setup?: SetupMatch;
};

const NATIVE = EngineBlox.NATIVE_TRANSFER_SELECTOR.toLowerCase();

export { dnsDecode } from "./decode-call.js";

const CLIP = 80;
const clip = (s: string) => (s.length > CLIP ? `${s.slice(0, CLIP - 1)}…` : s);

/** One argument for the summary: DNS-encoded names decoded, long values clipped. */
function arg(type: string, v: unknown): string {
  if (type === "bytes" && typeof v === "string") return dnsDecode(v as Hex) ?? clip(v);
  if (typeof v === "string") return clip(type === "string" ? JSON.stringify(v) : v);
  if (typeof v === "bigint") return v.toString();
  return clip(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}

/** `executionParams` decoded against `signature` ("setText(bytes,string,string)"); the raw params when that fails. */
export function summarizeCall(signature: string, params: Hex): string {
  try {
    const fn = parseAbiItem(`function ${signature}`) as AbiFunction;
    const values = decodeAbiParameters(fn.inputs, params);
    return fn.inputs.map((p, i) => arg(p.type, values[i])).join(", ");
  } catch {
    return params === "0x" ? "" : clip(params);
  }
}

/**
 * PENDING records as requests for the owner, oldest first. `signatures` maps a lowercase selector to the signature the
 * account registered for it (getFunctionSchema); a native transfer needs none.
 */
export function pendingRequests<R extends PendingRecordLike>(
  records: R[], signatures: ReadonlyMap<string, string>, classify?: (r: R) => SetupMatch | undefined,
): PendingRequest[] {
  return records
    .filter((r) => r.status === TxStatus.PENDING)
    .map((r) => {
      const selector = r.params.executionSelector.toLowerCase() as Hex;
      const base = { txId: r.txId, requester: r.params.requester, target: r.params.target, value: r.params.value, releaseTime: r.releaseTime, selector };
      if (selector === NATIVE) {
        return { ...base, fn: "native transfer", args: `${formatEther(r.params.value)} ETH to ${r.params.target}`, planned: true, decoded: { fn: "native transfer", args: [{ name: "to", type: "address", value: r.params.target }, { name: "value", type: "uint256", value: `${r.params.value} wei` }] } };
      }
      const sig = signatures.get(selector);
      const setup = classify?.(r);
      const decoded: DecodedCall = sig ? decodeParams(sig, r.params.executionParams) : { fn: selector, args: [], raw: r.params.executionParams };
      const out: PendingRequest = { ...base, fn: sig ?? selector, args: summarizeCall(sig ?? "x()", r.params.executionParams), planned: !!setup?.planned, decoded };
      return setup ? { ...out, setup } : out;
    });
}

// ── the owner's approve / cancel meta-transactions ───────────────────────────

/** What the account's owner may sign for an existing time-locked request. */
export type OwnerAction = "approve" | "cancel";

/** The handler each owner action is submitted to, the action it signs, and the status the record must end in. */
export const OWNER_ACTIONS: Record<OwnerAction, { handlerSelector: Hex; action: number; expect: number }> = {
  approve: { handlerSelector: GUARD.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex, action: TxAction.SIGN_META_APPROVE, expect: TxStatus.COMPLETED },
  cancel: { handlerSelector: GUARD.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR as Hex, action: TxAction.SIGN_META_CANCEL, expect: TxStatus.CANCELLED },
};

/** The owner action a meta-tx's (handlerSelector, action) pair is, or undefined when it is none of them. */
export function ownerActionOf(p: { handlerSelector: Hex; action: number | bigint }): OwnerAction | undefined {
  for (const [name, a] of Object.entries(OWNER_ACTIONS) as [OwnerAction, (typeof OWNER_ACTIONS)[OwnerAction]][]) {
    if (a.handlerSelector.toLowerCase() === p.handlerSelector.toLowerCase() && a.action === Number(p.action)) return name;
  }
  return undefined;
}

/** How long an owner meta-tx stays valid. */
export const OWNER_META_TTL_SEC = 600n;

/**
 * The unsigned owner meta-tx approving or cancelling request `txId`, from the account's own views (createMetaTxParams,
 * generateUnsignedMetaTransactionForExisting). `guard` is any reader bound to the account; no wallet needed.
 */
export async function unsignedOwnerMetaTx(o: {
  guard: GuardController; pub: PublicClient; account: Address; owner: Address; txId: bigint; action: OwnerAction; ttlSec?: bigint;
}): Promise<MetaTransaction> {
  const a = OWNER_ACTIONS[o.action];
  const params = await o.guard.createMetaTxParams(o.account, a.handlerSelector, a.action as never, await metaTxDeadlineFor(o.pub, o.ttlSec ?? OWNER_META_TTL_SEC), 0n, o.owner);
  return o.guard.generateUnsignedMetaTransactionForExisting(o.txId, params);
}

/**
 * The EIP-712 payload an owner wallet signs for `metaTx` (what MetaTransactionSigner.signMetaTransactionWithWallet
 * signs), with the bare META_TX_TYPES (viem adds EIP712Domain itself). `protocolVersion` is the account's domain version.
 */
export function ownerTypedData(metaTx: MetaTransaction, account: Address, protocolVersion: string) {
  const t = buildMetaTxTypedData(metaTx, account, metaTx.params.chainId, protocolVersion);
  return { domain: t.domain, types: META_TX_TYPES, primaryType: t.primaryType, message: t.message };
}
