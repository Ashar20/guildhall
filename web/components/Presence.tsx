"use client";
import { useState } from "react";
import type { Address } from "viem";
import { useWalletClient } from "wagmi";
import type { ClientMsg } from "@guildhall/steer";
import { Identity } from "./Identity";
import { signHello } from "../lib/room-client";
import styles from "./Presence.module.css";

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Who is in the room now: wallets whose hello they signed (the server lists no unsigned address), each by primary
 * name. A connected wallet stays an anonymous viewer until its holder clicks [Show my name here], which asks for one
 * personal_sign; the signature is saved and reused on reloads and reconnects for 24 h with no further prompt.
 */
export function Presence({ addresses, room, me, send }: { addresses: Address[]; room?: string; me?: Address; send?: (m: ClientMsg) => void }) {
  const { data: wallet } = useWalletClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listed = addresses.some((a) => same(a, me));

  async function showMe() {
    if (!room || !me || !send || !wallet || busy) return;
    setBusy(true);
    setError(null);
    try {
      send(await signHello(wallet, room, me));
    } catch (e) {
      setError((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <p aria-label="Here now" className={styles.presence}>
      <span className={styles.label}>Here now:</span>{" "}
      {addresses.length === 0 ? <span className={styles.none}>nobody signed in</span> : addresses.map((a, i) => (
        // The chips are visually apart; the comma keeps screen readers from running names together.
        <span key={a} className={styles.who}>{i > 0 && <span className="sr-only">, </span>}<Identity address={a} /></span>
      ))}
      {me && send && room && !listed && (
        <button type="button" disabled={busy || !wallet} onClick={() => void showMe()}>{busy ? "Signing…" : "Show my name here"}</button>
      )}
      {error && <span role="alert">{error}</span>}
    </p>
  );
}
