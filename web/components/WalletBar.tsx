"use client";
import { useAccount } from "wagmi";
import { ChainGuard } from "./ChainGuard";
import { Identity } from "./Identity";
import styles from "./WalletBar.module.css";

export function WalletBar() {
  const { address } = useAccount();
  return (
    <div className={styles.bar}>
      <ChainGuard>{address && <><span className={styles.label}>Signed in as</span> <Identity address={address} /></>}</ChainGuard>
    </div>
  );
}
