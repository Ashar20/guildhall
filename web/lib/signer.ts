"use client";
import { useAccount, useWalletClient } from "wagmi";
import type { Address } from "viem";
import {
  escrowDomain,
  tokenDomain,
  signAcceptLead,
  signApply,
  signControl,
  signCreateJob,
  signCredit,
  signPermit,
  signRelease,
  signSetEvaluator,
  TACHI_SALT,
  type AcceptLead,
  type ApplyMessage,
  type CreateJobReq,
  type Credit,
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

/** Typed-data signers bound to the connected wallet. Every call rejects with WrongChain off Sepolia. */
export function useSigner() {
  const { chainId } = useAccount();
  const { data: wallet } = useWalletClient();

  const guarded = <A extends unknown[], R>(fn: (w: NonNullable<typeof wallet>, ...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
      if (!wallet) throw new Error("Wallet not connected");
      return fn(wallet, ...a);
    };

  const relay = () => escrowDomain(config.escrowRelay as Address, TACHI_SALT);
  const usd = () => tokenDomain(config.usd as Address, TACHI_SALT);

  return {
    signCreateJob: guarded((w, m: CreateJobReq) => signCreateJob(w, relay(), m)),
    signAcceptLead: guarded((w, m: AcceptLead) => signAcceptLead(w, relay(), m)),
    signSetEvaluator: guarded((w, m: SetEvaluator) => signSetEvaluator(w, relay(), m)),
    signCredit: guarded((w, m: Credit) => signCredit(w, relay(), m)),
    signRelease: guarded((w, m: Release) => signRelease(w, relay(), m)),
    signPermit: guarded((w, m: Permit) => signPermit(w, usd(), m)),
    signApply: guarded((w, m: ApplyMessage) => signApply(w, SEPOLIA_CHAIN_ID, m)),
    signControl: guarded((w, m: RoomControlMessage) => signControl(w, SEPOLIA_CHAIN_ID, m)),
    signSteer: guarded((w, room: string, jobId: bigint, text: string, nonce: bigint, certName: string): Promise<SignedSteer> =>
      signSteer(w, room, jobId, text, nonce, certName)),
  };
}
