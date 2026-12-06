/**
 * The EIP-712 payload of the fleet account owner's approve / cancel meta-tx, rebuilt in the browser from the meta-tx
 * itself, so the wallet never signs typed data the room server made up. A copy of what agent/src/blox.ts
 * `ownerTypedData` builds through @bloxchain/sdk `buildMetaTxTypedData` (the web app does not bundle the SDK);
 * agent/test/owner-relay.test.ts checks that both build the same payload and that the action table matches the SDK.
 * Only viem types here: imported by the web app and by that agent test.
 */
import type { Address, Hex } from "viem";

export type OwnerAction = "approve" | "cancel";

/** GuardController's owner meta-tx handlers and the TxAction each signs (SIGN_META_APPROVE = 4, SIGN_META_CANCEL = 5). */
export const OWNER_META_ACTIONS: Record<OwnerAction, { handlerSelector: Hex; action: number }> = {
  approve: { handlerSelector: "0x532abced", action: 4 },
  cancel: { handlerSelector: "0x4420bbdc", action: 5 },
};

export const META_TX_DOMAIN_NAME = "Bloxchain";
export const META_TX_PRIMARY_TYPE = "MetaTransaction";

/** @bloxchain/sdk META_TX_TYPES (viem adds EIP712Domain itself). */
export const META_TX_TYPES = {
  MetaTransaction: [
    { name: "txRecord", type: "MetaTxRecord" },
    { name: "params", type: "MetaTxParams" },
    { name: "data", type: "bytes" },
  ],
  MetaTxRecord: [
    { name: "txId", type: "uint256" },
    { name: "params", type: "TxParams" },
    { name: "payment", type: "PaymentDetails" },
  ],
  TxParams: [
    { name: "requester", type: "address" },
    { name: "target", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gasLimit", type: "uint256" },
    { name: "operationType", type: "bytes32" },
    { name: "executionSelector", type: "bytes4" },
    { name: "executionParams", type: "bytes" },
  ],
  MetaTxParams: [
    { name: "chainId", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "handlerContract", type: "address" },
    { name: "handlerSelector", type: "bytes4" },
    { name: "action", type: "uint8" },
    { name: "deadline", type: "uint256" },
    { name: "maxGasPrice", type: "uint256" },
    { name: "signer", type: "address" },
  ],
  PaymentDetails: [
    { name: "recipient", type: "address" },
    { name: "nativeTokenAmount", type: "uint256" },
    { name: "erc20TokenAddress", type: "address" },
    { name: "erc20TokenAmount", type: "uint256" },
  ],
} as const;

/** The meta-tx fields the typed data covers. */
export type OwnerMetaTx = {
  txRecord: {
    txId: bigint;
    params: { requester: Address; target: Address; value: bigint; gasLimit: bigint; operationType: Hex; executionSelector: Hex; executionParams: Hex };
    payment: { recipient: Address; nativeTokenAmount: bigint; erc20TokenAddress: Address; erc20TokenAmount: bigint };
  };
  params: {
    chainId: bigint; nonce: bigint; handlerContract: Address; handlerSelector: Hex; action: number | bigint;
    deadline: bigint; maxGasPrice: bigint; signer: Address;
  };
  data?: Hex;
};

/** The owner action a meta-tx's (handlerSelector, action) pair is, or undefined. */
export function ownerActionOfMeta(p: { handlerSelector: string; action: number | bigint }): OwnerAction | undefined {
  for (const [name, a] of Object.entries(OWNER_META_ACTIONS) as [OwnerAction, (typeof OWNER_META_ACTIONS)[OwnerAction]][]) {
    if (a.handlerSelector.toLowerCase() === String(p.handlerSelector).toLowerCase() && a.action === Number(p.action)) return name;
  }
  return undefined;
}

/** What the owner's wallet signs for `metaTx` on `account` (domain `version` is the account's protocol version). */
export function buildOwnerTypedData(metaTx: OwnerMetaTx, account: Address, version: string) {
  const r = metaTx.txRecord, p = r.params, pay = r.payment, m = metaTx.params;
  return {
    domain: { name: META_TX_DOMAIN_NAME, version, chainId: m.chainId, verifyingContract: account },
    types: META_TX_TYPES,
    primaryType: META_TX_PRIMARY_TYPE,
    message: {
      txRecord: {
        txId: r.txId,
        params: {
          requester: p.requester, target: p.target, value: p.value, gasLimit: p.gasLimit,
          operationType: p.operationType, executionSelector: p.executionSelector, executionParams: p.executionParams,
        },
        payment: { recipient: pay.recipient, nativeTokenAmount: pay.nativeTokenAmount, erc20TokenAddress: pay.erc20TokenAddress, erc20TokenAmount: pay.erc20TokenAmount },
      },
      params: {
        chainId: m.chainId, nonce: m.nonce, handlerContract: m.handlerContract, handlerSelector: m.handlerSelector,
        action: Number(m.action), deadline: m.deadline, maxGasPrice: m.maxGasPrice, signer: m.signer,
      },
      data: metaTx.data ?? "0x",
    },
  };
}

/** Canonical JSON for comparing typed data: numbers and bigints as decimal strings, hex lowercased, keys sorted. */
export function canonical(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (typeof x === "bigint" || typeof x === "number") return BigInt(x).toString();
    if (typeof x === "string") return /^0x[0-9a-fA-F]*$/.test(x) ? x.toLowerCase() : x;
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])]));
    return x;
  };
  return JSON.stringify(norm(v));
}
