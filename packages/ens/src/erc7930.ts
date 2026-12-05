/**
 * ERC-7930 interoperable addresses, as ENSIP-25's agent-registration[<registry>][<agentId>] key expects.
 * EVM profile (CAIP-350 eip155): chain reference = the chain id big-endian with leading zero bytes
 * dropped; 20-byte address, lowercase hex.
 *
 *   0x0001 | 0000 (eip155) | ref length (1 byte) | chain id | 14 | address
 */
import { isAddress, type Address, type Hex } from "viem";

/** Tachi Signet's EVM chain id, "TCHI" (1413695561). */
export const TACHI_CHAIN_ID = 0x54434849;

export function erc7930(chainId: number | bigint, addr: Address): Hex {
  const id = BigInt(chainId);
  if (id <= 0n) throw new Error(`erc7930: chain id must be positive, got ${chainId}`);
  if (!isAddress(addr, { strict: false })) throw new Error(`erc7930: not an address: ${addr}`);
  let ref = id.toString(16);
  if (ref.length % 2) ref = `0${ref}`;
  const len = (ref.length / 2).toString(16).padStart(2, "0");
  return `0x00010000${len}${ref}14${addr.slice(2).toLowerCase()}`;
}

/** ENSIP-25 text record key linking an ENS name to an agent registry entry. */
export const agentRegistrationKey = (chainId: number | bigint, registry: Address, agentId: bigint | number | string) =>
  `agent-registration[${erc7930(chainId, registry)}][${agentId}]`;
