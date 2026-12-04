"use client";
import type { ReactNode } from "react";
import { useAccount, useConnect, useSwitchChain } from "wagmi";
import { SEPOLIA_CHAIN_ID } from "../lib/wagmi";

/** Wrap every action button: shows Connect / Switch to Sepolia instead of the child until the wallet is ready. */
export function ChainGuard({ children }: { children: ReactNode }) {
  const { isConnected, chainId } = useAccount();
  const { switchChain } = useSwitchChain();
  const { connect, connectors } = useConnect();

  if (!isConnected) {
    return <button type="button" onClick={() => connect({ connector: connectors[0] })}>Connect wallet</button>;
  }
  if (chainId !== SEPOLIA_CHAIN_ID) {
    return <button type="button" onClick={() => switchChain({ chainId: SEPOLIA_CHAIN_ID })}>Switch to Sepolia</button>;
  }
  return <>{children}</>;
}
