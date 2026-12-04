"use client";
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { primaryProfile } from "@guildhall/ens";
import { browserEnsClient } from "../lib/ens-client";
import styles from "./Identity.module.css";

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Primary ENS name + avatar for an address; falls back to a short address. */
export function Identity({ address }: { address: Address }) {
  const [profile, setProfile] = useState<{ name: string | null; avatar: string | null } | null>(null);

  useEffect(() => {
    let live = true;
    setProfile(null);
    (async () => {
      try {
        const p = await primaryProfile(browserEnsClient(), address);
        if (live) setProfile(p);
      } catch {
        if (live) setProfile({ name: null, avatar: null });
      }
    })();
    return () => { live = false; };
  }, [address]);

  return (
    <span className={styles.identity} title={address}>
      {profile?.avatar && <img className={styles.avatar} src={profile.avatar} alt={profile.name ?? address} />}
      <span>{profile?.name ?? shortAddress(address)}</span>
    </span>
  );
}
