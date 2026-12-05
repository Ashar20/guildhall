"use client";
import { useState } from "react";
import type { ClientMsg } from "@guildhall/steer";
import { ChainGuard } from "./ChainGuard";
import { useSigner } from "../lib/signer";
import { randomNonce } from "../lib/post";
import styles from "./SteerBox.module.css";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/**
 * An approved steerer's input: signs a Steer (room, job, text hash, fresh nonce, short expiry) and
 * sends { type: "steer" }; useRoom's send puts bigints on the wire as "<n>n".
 */
export function SteerBox({ room, jobId, certName, send }: { room: string; jobId?: string; certName: string; send: (m: ClientMsg) => void }) {
  const signer = useSigner();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!jobId) return <p className={styles.waiting}>You're approved. The steer box opens when the job starts.</p>;

  async function submit() {
    if (!text.trim() || !jobId) return;
    setBusy(true);
    setError(null);
    try {
      const steer = await signer.signSteer(room, BigInt(jobId), text.trim(), randomNonce(), certName);
      send({ type: "steer", steer });
      setText("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={`card form ${styles.box}`} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field">
        <label htmlFor="steer-text">Steer</label>
        <textarea id="steer-text" value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Point the agent at a bug: what and where" />
        <p className="field-hint">Signed as {certName}. It counts only if the agent's exploit test passes.</p>
      </div>
      <div className="button-row">
        <ChainGuard>
          <button type="submit" disabled={busy || !text.trim()}>{busy ? "Signing…" : "Send steer"}</button>
        </ChainGuard>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
