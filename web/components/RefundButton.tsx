"use client";
import { useEffect, useState } from "react";
import type { RoomSnapshot } from "../lib/room-client";
import { requestRefund } from "../lib/refund";
import { tachiRelayUrl } from "../lib/stats";
import styles from "./RefundButton.module.css";

const hex = (h: string) => (h.startsWith("0x") ? h : `0x${h}`);
const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** The escrow deadline (unix s) the server reports for the room's funded job, if any. */
const deadlineOf = (live: RoomSnapshot): bigint | undefined => (live as RoomSnapshot & { deadline?: bigint }).deadline;

/**
 * Shown for a funded job (jobId set: approved, rejected and refunded all clear it) whose deadline has
 * passed. Anyone may press it: the room server relays GuildEscrow.refundExpired on Tachi and the fee
 * goes back to the client. The room's job.refunded event then closes the job and hides this.
 */
export function RefundButton({ room, live }: { room: string; live: RoomSnapshot }) {
  const deadline = deadlineOf(live);
  const [nowS, setNowS] = useState(() => Math.floor(Date.now() / 1000));
  const [busy, setBusy] = useState(false);
  const [tx, setTx] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = !!live.jobId && deadline !== undefined && BigInt(nowS) >= deadline;
  const waiting = !!live.jobId && deadline !== undefined && !open;

  // Wake up when the deadline passes while the page is open.
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setNowS(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, [waiting]);

  if (!open && !tx) return null;

  async function refund() {
    setBusy(true);
    setError(null);
    try {
      setTx((await requestRefund(room)).tx);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const url = tachiRelayUrl();
  return (
    <section className={`card ${styles.refund}`} aria-labelledby="refund-title">
      <h2 id="refund-title" className={styles.title}>Refund</h2>
      <p className={styles.lede}>The deadline passed without a payout, so anyone can return the escrow to the client.</p>
      {!tx && (
        <div className="button-row">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void refund()}>Refund the client</button>
        </div>
      )}
      {tx && (
        <p role="status" className={styles.done}>
          Refund sent on Tachi:{" "}
          {url ? <a href={url} title={`GuildEscrowRelay on Tachi; find tx ${hex(tx)}`}>tx {hex(tx).slice(0, 10)}…</a> : <>tx {hex(tx).slice(0, 10)}…</>}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
