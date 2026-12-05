/**
 * ENSIP-31 payment preference: a `data` record whose value is a back-to-back list of ERC-7930
 * interoperable addresses (chain + token), most preferred first.
 */
import { getAddress, type Address, type Hex } from "viem";
import { erc7930 } from "./erc7930.js";

export const PAYMENT_PREFERENCE_KEY = "payment-preference";

export type PaymentOption = { chainId: bigint; token: Address };

export function encodePaymentPreference(opts: PaymentOption[]): Hex {
  return `0x${opts.map((o) => erc7930(o.chainId, o.token).slice(2)).join("")}`;
}

/**
 * Parse a payment-preference record. Only version 0x0001, CAIP-350 eip155 entries with a 20-byte
 * address are valid; any other entry, overrun, trailing byte or an empty record makes the whole
 * record null.
 */
export function parsePaymentPreference(data: Hex): PaymentOption[] | null {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  if (!hex || hex.length % 2 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const b = Buffer.from(hex, "hex");
  const out: PaymentOption[] = [];
  let i = 0;
  while (i < b.length) {
    if (i + 5 > b.length) return null;
    if (b.readUInt16BE(i) !== 1 || b.readUInt16BE(i + 2) !== 0) return null;
    const refLen = b[i + 4]!;
    if (refLen < 1 || i + 5 + refLen + 1 > b.length) return null;
    const ref = b.subarray(i + 5, i + 5 + refLen);
    const addrLen = b[i + 5 + refLen]!;
    const start = i + 6 + refLen;
    if (addrLen !== 20 || start + 20 > b.length) return null;
    out.push({ chainId: BigInt(`0x${ref.toString("hex")}`), token: getAddress(`0x${b.subarray(start, start + 20).toString("hex")}`) });
    i = start + 20;
  }
  return out;
}

export function acceptsToken(opts: PaymentOption[] | null, chainId: number | bigint, token: Address): boolean {
  return !!opts?.some((o) => o.chainId === BigInt(chainId) && o.token.toLowerCase() === token.toLowerCase());
}
