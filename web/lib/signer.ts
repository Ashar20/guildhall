"use client";
import { useAccount, useWalletClient } from "wagmi";
import { SEPOLIA_CHAIN_ID } from "./wagmi";
import { WrongChain, walletSigner, type WalletSigner } from "./wallet-signer";

export { WrongChain };

/** Typed-data signers bound to the connected wallet. Every call rejects with WrongChain off Sepolia. */
export function useSigner(): WalletSigner {
  const { chainId } = useAccount();
  const { data: wallet } = useWalletClient();

  const guarded = <K extends keyof WalletSigner>(k: K): WalletSigner[K] =>
    (async (...a: unknown[]) => {
      if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
      if (!wallet) throw new Error("Wallet not connected");
      return (walletSigner(wallet)[k] as (...x: unknown[]) => Promise<unknown>)(...a);
    }) as WalletSigner[K];

  return {
    signCreateJob: guarded("signCreateJob"),
    signAcceptLead: guarded("signAcceptLead"),
    signSetEvaluator: guarded("signSetEvaluator"),
    signCredit: guarded("signCredit"),
    signRelease: guarded("signRelease"),
    signPermit: guarded("signPermit"),
    signFeedback: guarded("signFeedback"),
    signApply: guarded("signApply"),
    signControl: guarded("signControl"),
    signDecline: guarded("signDecline"),
    signSteer: guarded("signSteer"),
  };
}
