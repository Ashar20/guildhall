"use client";
import { useAccount } from "wagmi";
import { ChainGuard } from "./ChainGuard";
import { Identity } from "./Identity";

export function WalletBar() {
  const { address } = useAccount();
  return <ChainGuard>{address && <Identity address={address} />}</ChainGuard>;
}
