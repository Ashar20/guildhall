/**
 * Live run 1's job #1 is stuck in the retired escrow 0x3F2614F7…E56E: its refundExpired is client-only, and the client's
 * key has odd Y, so on Tachi it signs as a different address (BIP-340) and can never act as the job's client. The 100 tUSD
 * there is written off; this script makes the client whole once by minting 100 tUSD (TestUSD faucet, under FAUCET_CAP)
 * to the address that key really controls on Tachi.
 *
 *   node --env-file=<server env> --import tsx scripts/write-off-job1.ts <tachi address of the client key> [--again]
 */
import { TachiClient } from "@tachibtc/tachi-sdk-ts";
import { getAddress, isAddress, type Address } from "viem";
import { tachiRelay } from "../agent/src/tachi-relay.js";

const AMOUNT = 100_000_000n; // 100 tUSD (6 decimals), job #1's fee
const to = process.argv[2];
if (!to || !isAddress(to)) throw new Error("usage: write-off-job1.ts <tachi address>");
const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const relay = tachiRelay({
  client: new TachiClient({ baseUrl: need("TACHI_RPC_URL") }),
  key: need("TACHI_RELAY_KEY"),
  attestorKey: need("CREDIT_ATTESTOR_KEY"),
  relay: getAddress(need("ESCROW_RELAY_ADDRESS")),
});
const before = await relay.tokenBalance(to as Address);
// One-off: done 2026-12-06 (tx 6df5425c…8228). Refuse a second mint unless asked.
if (before >= AMOUNT && !process.argv.includes("--again")) throw new Error(`${to} already holds ${before} (>= 100 tUSD): already made whole; pass --again to mint anyway`);
const { tx } = await relay.mint(getAddress(to), AMOUNT);
const after = await relay.tokenBalance(to as Address);
console.log(`minted 100 tUSD to ${getAddress(to)}: ${tx} (balance ${before} -> ${after})`);
