"use client";
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { primaryProfile } from "@guildhall/ens";
import { browserEnsClient } from "../lib/ens-client";
import styles from "./Identity.module.css";

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

type Profile = { name: string | null; avatar: string | null };

/** The address's primary ENS name and avatar (null while loading). */
export function useProfile(address: Address | undefined): Profile | null {
  const [profile, setProfile] = useState<Profile | null>(null);

  useEffect(() => {
    let live = true;
    setProfile(null);
    if (!address) return;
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

  return profile;
}

/** The address's primary name, or its short form. */
export const useDisplayName = (address: Address | undefined) => {
  const p = useProfile(address);
  return address ? (p?.name ?? shortAddress(address)) : "";
};

/** Primary ENS name + avatar for an address; falls back to a short address. */
export function Identity({ address }: { address: Address }) {
  const profile = useProfile(address);
  return (
    <span className={styles.identity} title={address}>
      {profile?.avatar && <img className={styles.avatar} src={profile.avatar} alt={profile.name ?? address} />}
      <span className={profile?.name ? styles.name : styles.address}>{profile?.name ?? shortAddress(address)}</span>
    </span>
  );
}
