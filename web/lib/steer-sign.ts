import type { WalletClient } from "viem";
import { buildSteer, STEER_DOMAIN, STEER_TYPES, type SignedSteer } from "@guildhall/steer";
import { SEPOLIA_CHAIN_ID } from "./wagmi";

/** Builds and signs a Steer (EIP-712, "Guildhall" v1 domain) with the wallet. */
export async function signSteer(
  wallet: WalletClient,
  room: string,
  jobId: bigint,
  text: string,
  nonce: bigint,
  certName: string,
): Promise<SignedSteer> {
  if (!wallet.account) throw new Error("wallet client has no account");
  const message = buildSteer(room, jobId, text, nonce);
  const signature = await wallet.signTypedData({
    account: wallet.account,
    domain: STEER_DOMAIN(SEPOLIA_CHAIN_ID),
    types: STEER_TYPES,
    primaryType: "Steer",
    message,
  });
  return { message, text, signature, certName };
}
