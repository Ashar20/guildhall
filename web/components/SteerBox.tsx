"use client";
import { useState } from "react";
import type { ClientMsg } from "@guildhall/steer";
import { ChainGuard } from "./ChainGuard";
import { useSigner } from "../lib/signer";
import { randomNonce } from "../lib/post";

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

  if (!jobId) return <p>You're approved. The steer box opens when the job starts.</p>;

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
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <p>
        <label>
          Steer<br />
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} cols={60} placeholder="Point the agent at a bug: what and where" />
        </label>
      </p>
      <ChainGuard>
        <button type="submit" disabled={busy || !text.trim()}>{busy ? "Signing…" : "Send steer"}</button>
      </ChainGuard>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
