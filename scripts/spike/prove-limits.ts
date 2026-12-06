/**
 * Live proof of the three redeploy fixes (Sepolia + Tachi). Never prints keys.
 *   1. The lead calling GuildEscrow.creditSteer directly is refused (NotRelay), simulated from the lead's Tachi identity.
 *   2. creditBySig with the lead's signature but a forged attestation is refused (BadSig), simulated.
 *   3. The client takes the lead's roles back in a new room; the lead's setAddr on the room's member resolver is then refused.
 * Usage: node --env-file=.env --import tsx scripts/spike/prove-limits.ts <room> <jobId> <steerer>
 */
import { createPublicClient, createWalletClient, decodeErrorResult, decodeFunctionResult, encodeFunctionData, http, parseAbi, type Address, type Hex } from "viem";
import { TachiClient } from "@tachibtc/tachi-sdk-ts";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { roomResolverOf, setAddrCalldata } from "../../packages/ens/src/v2.js";

import { sendTxs, takeBackTxs } from "../../web/lib/room-actions.js";

const [room, jobIdRaw, steerer] = process.argv.slice(2) as [string, string, Address];
const env = process.env;
const key = (k: string) => (env[k]!.startsWith("0x") ? env[k]! : `0x${env[k]}`) as Hex;
const lead = privateKeyToAccount(key("E2E_LEAD_KEY"));
const client = privateKeyToAccount(key(env.E2E_CLIENT2_KEY ? "E2E_CLIENT2_KEY" : "E2E_CLIENT_KEY"));
const tachi = new TachiClient({ baseUrl: env.TACHI_RPC_URL! });
const sep = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
// Tachi's msg.sender for a key is the address of its even-Y form; the escrow names that address as evaluator.
const escrowAbi = parseAbi(["function creditSteer(uint256,address,uint32)", "function jobs(uint256) view returns (address,address,address,uint96,uint64,uint8,uint32,uint16)"]);
const errAbi = parseAbi(["error NotRelay()", "error BadSig()", "error NotEvaluator()", "error Expired()", "error NonceUsed()", "error AlreadyCredited()", "error BadStatus()"]);
const jr = await tachi.evmCall({ to: env.ESCROW_ADDRESS as Address, data: encodeFunctionData({ abi: escrowAbi, functionName: "jobs", args: [BigInt(jobIdRaw)] }) });
const evaluator = (decodeFunctionResult({ abi: escrowAbi, functionName: "jobs", data: jr.return_data as Hex }) as readonly unknown[])[2] as Address;
/** Simulates on Tachi; returns the decoded revert, or "ok". */
async function sim(from: Address | undefined, to: Address, data: Hex) {
  const r = await tachi.evmCall({ ...(from ? { from } : {}), to, data });
  if (r.status === 1) return "ok";
  try { return decodeErrorResult({ abi: errAbi, data: r.return_data as Hex }).errorName; } catch { return `reverted (${r.error ?? r.return_data})`; }
}
const reason = (e: unknown) => String((e as { shortMessage?: string }).shortMessage ?? e).split("\n")[0];

console.log(`1. evaluator ${evaluator} calling GuildEscrow.creditSteer directly: ${await sim(evaluator, env.ESCROW_ADDRESS as Address, encodeFunctionData({ abi: escrowAbi, functionName: "creditSteer", args: [BigInt(jobIdRaw), steerer, 3] }))}`);

const relayAbi = parseAbi(["function creditBySig(uint256,address,uint32,bytes32,uint256,uint64,bytes,bytes)"]);
const junk = `0x${"11".repeat(64)}1b` as Hex;
console.log(`2. creditBySig with forged signatures: ${await sim(undefined, env.ESCROW_RELAY_ADDRESS as Address, encodeFunctionData({ abi: relayAbi, functionName: "creditBySig", args: [BigInt(jobIdRaw), steerer, 3, `0x${"ab".repeat(32)}`, 999n, BigInt(Math.floor(Date.now() / 1000) + 600), junk, junk] }))}`);

const resolver = await roomResolverOf(room, sep as never);
const w = createWalletClient({ account: client, chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
const hashes = await sendTxs(w as never, sepolia.id, await takeBackTxs(room, lead.address, sep as never), sep as never);
for (const h of hashes) console.log(`3. client takes back the lead's roles: https://sepolia.etherscan.io/tx/${h}`);
const call = setAddrCalldata(resolver as Address, `alice.${room}`, lead.address);
try {
  await sep.call({ account: lead.address, to: call.to, data: call.data });
  console.log("3. UNEXPECTED: the replaced lead could still set a member's address");
} catch (e) { console.log(`3. lead ${lead.address} setAddr(alice.${room}) on the room resolver ${resolver} after take-back: refused (${reason(e)})`); }
