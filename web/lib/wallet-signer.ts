/**
 * The typed-data signers the pages use, bound to a viem WalletClient (or a local account's client).
 * Pure: no React, no wagmi hooks, so Node (scripts/e2e.ts) signs exactly what the browser signs.
 * `useSigner` (./signer) wraps these with the connected wallet and a Sepolia check.
 */
import type { Address, WalletClient } from "viem";
import {
  escrowDomain,
  registryDomain,
  tokenDomain,
  signAcceptLead,
  signApply,
  signControl,
  signCreateJob,
  signDecline,
  signCredit,
  signFeedback,
  signPermit,
  signRelease,
  signSetEvaluator,
  TACHI_SALT,
  type AcceptLead,
  type ApplyMessage,
  type CreateJobReq,
  type DeclineMessage,
  type Credit,
  type Feedback,
  type Permit,
  type Release,
  type RoomControlMessage,
  type SetEvaluator,
  type SignedSteer,
} from "@guildhall/steer";
import { signSteer } from "./steer-sign";
import { config } from "./config";
import { SEPOLIA_CHAIN_ID } from "./wagmi";

export class WrongChain extends Error {
  constructor(public readonly chainId: number | undefined) {
    super(`Wallet is on chain ${chainId ?? "unknown"}; switch to Sepolia (${SEPOLIA_CHAIN_ID})`);
    this.name = "WrongChain";
  }
}

const relay = () => escrowDomain(config.escrowRelay as Address, TACHI_SALT);
const usd = () => tokenDomain(config.usd as Address, TACHI_SALT);
const registry = () => registryDomain(config.agentRegistry as Address, TACHI_SALT);

/** Every signer the pages use, for one wallet. Escrow messages use GuildEscrowRelay's domain, permits TestUSD's, agent feedback AgentRegistry's. */
export function walletSigner(w: WalletClient) {
  return {
    signCreateJob: (m: CreateJobReq) => signCreateJob(w, relay(), m),
    signAcceptLead: (m: AcceptLead) => signAcceptLead(w, relay(), m),
    signSetEvaluator: (m: SetEvaluator) => signSetEvaluator(w, relay(), m),
    signCredit: (m: Credit) => signCredit(w, relay(), m),
    signRelease: (m: Release) => signRelease(w, relay(), m),
    signPermit: (m: Permit) => signPermit(w, usd(), m),
    signFeedback: (m: Feedback) => signFeedback(w, registry(), m),
    signApply: (m: ApplyMessage) => signApply(w, SEPOLIA_CHAIN_ID, m),
    signControl: (m: RoomControlMessage) => signControl(w, SEPOLIA_CHAIN_ID, m),
    signDecline: (m: DeclineMessage) => signDecline(w, SEPOLIA_CHAIN_ID, m),
    signSteer: (room: string, jobId: bigint, text: string, nonce: bigint, certName: string): Promise<SignedSteer> =>
      signSteer(w, room, jobId, text, nonce, certName),
  };
}

export type WalletSigner = ReturnType<typeof walletSigner>;
