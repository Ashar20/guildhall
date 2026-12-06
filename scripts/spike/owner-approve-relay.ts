/**
 * Proof of the /fleet wallet path without a browser: runs the web page's own ownerReview (prepare on the room server,
 * check, sign the EIP-712 typed data, relay through the server's broadcaster) with a local viem wallet holding the
 * fleet account's owner key, the way an injected wallet would. The key stays in this process.
 *
 *   NEXT_PUBLIC_ROOM_SERVER=http://localhost:8789 node --env-file=.env --import tsx scripts/spike/owner-approve-relay.ts <txId> [approve|cancel]
 */
import { createWalletClient, getAddress, http, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ownerReview } from "../../web/lib/owner-review.js";

const [id, act = "approve"] = process.argv.slice(2);
if (!id || !/^\d+$/.test(id) || (act !== "approve" && act !== "cancel")) throw new Error("usage: owner-approve-relay.ts <txId> [approve|cancel]");
const key = process.env.DEPLOYER_KEY?.trim();
if (!key) throw new Error("DEPLOYER_KEY (the account's owner) is not set");
const account = getAddress(process.env.FLEET_ACCOUNT_ADDRESS!) as Address;
const wallet = createWalletClient({ account: privateKeyToAccount(`0x${key.replace(/^0x/, "")}`), chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
const { hash } = await ownerReview(wallet, account, BigInt(id), act);
console.log(`${act} #${id} relayed by the room server's broadcaster: https://sepolia.etherscan.io/tx/${hash}`);
