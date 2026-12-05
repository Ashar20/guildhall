"use client";
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { MAX_FEEDBACK_URI, type ClientMsg, type ServerEvent } from "@guildhall/steer";
import { ChainGuard } from "./ChainGuard";
import { fetchAgents, type AgentEntry } from "../lib/post";
import { useSigner } from "../lib/signer";
import type { RoomSnapshot } from "../lib/room-client";
import { agentFor, feedbackMsg, rateable, scoreForStars } from "../lib/room-actions";
import styles from "./RateAgent.module.css";

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
const WORDS = ["poor", "weak", "neutral", "good", "excellent"];

/**
 * After the job is approved or rejected, its client and its lead (at release) each rate the agent once:
 * 1–5 stars (AgentRegistry's -100..100: 1 = −100, 3 = 0, 5 = +100) and an optional note (the uri). The
 * wallet signs Feedback over the AgentRegistry's domain; the room server relays it to Tachi
 * (giveFeedbackBySig) and broadcasts agent.feedback, which hides this form for that party.
 */
export function RateAgent({ live, feed, me, send }: { live: RoomSnapshot; feed: ServerEvent[]; me: Address; send: (m: ClientMsg) => void }) {
  const signer = useSigner();
  const [agents, setAgents] = useState<AgentEntry[] | null>(null);
  const [stars, setStars] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  /** feed length when we sent: a relay.failed after it is ours (server and browser clocks may differ). */
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const job = rateable(live, feed, me);

  useEffect(() => {
    if (!job) return;
    let on = true;
    fetchAgents().then((a) => { if (on) setAgents(a); }, (e) => { if (on) setError(`Could not load the agent: ${errText(e)}`); });
    return () => { on = false; };
  }, [job?.jobId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!job) return null;
  const agent = agents ? agentFor(agents, job.agentOwner) : undefined;
  // After our send: our own relay failure (relay.failed names its signer; the sender-only "unavailable" names
  // none), or the server's error reply to our feedback. Either ends the wait; the form signs afresh on retry.
  const after = sentAt === null ? [] : feed.slice(sentAt);
  const failed = after.some((e) => e.type === "relay.failed" && e.action === "feedback" && (!e.from || same(e.from, me)));
  const refused = [...after].reverse().find((e): e is Extract<ServerEvent, { type: "error" }> => e.type === "error" && e.action === "feedback");
  const waiting = sentAt !== null && !failed && !refused;

  async function submit() {
    if (!agent || stars === null || !job) return;
    setBusy(true);
    setError(null);
    try {
      const { feedback, uri } = feedbackMsg(agent.agentId, job.jobId, scoreForStars(stars), note);
      const sig = await signer.signFeedback(feedback);
      setSentAt(feed.length);
      send({ type: "feedback", feedback, uri, sig });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`card ${styles.rate}`} aria-labelledby="rate-title">
      <h2 id="rate-title" className={styles.title}>Rate the agent</h2>
      <p className={styles.lede}>
        {agent ? <>How did <strong className={styles.agent}>{agent.ensName}</strong> do on job {job.jobId}?</> : agents ? <>The agent for this job is not in the registry.</> : <>Loading the agent…</>}{" "}
        Your rating is recorded on Tachi in the AgentRegistry, once per job.
      </p>
      {agent && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <fieldset className={styles.stars}>
            <legend>Rating</legend>
            {[1, 2, 3, 4, 5].map((n) => (
              <label key={n} title={WORDS[n - 1]}>
                <input type="radio" name="rate-stars" aria-label={`${n} star${n === 1 ? "" : "s"}`} checked={stars === n} onChange={() => setStars(n)} />
                <span aria-hidden="true">{n}</span>
              </label>
            ))}
          </fieldset>
          {stars !== null && <p className="field-hint">{WORDS[stars - 1]}: score {scoreForStars(stars) > 0 ? "+" : ""}{scoreForStars(stars)} of −100..+100</p>}
          <div className="field">
            <label htmlFor="rate-note">Note (optional)</label>
            <input id="rate-note" value={note} maxLength={MAX_FEEDBACK_URI} onChange={(e) => setNote(e.target.value)} placeholder="what stood out" autoComplete="off" />
          </div>
          <div className="button-row">
            <ChainGuard><button type="submit" className="btn-primary" disabled={busy || waiting || stars === null}>Sign and send rating</button></ChainGuard>
          </div>
          {waiting && <p role="status" className={styles.muted}>Sent. Waiting for Tachi to record it…</p>}
          {failed && <p role="alert">The relay failed; you can send the rating again.</p>}
          {refused && !failed && <p role="alert">{refused.message}</p>}
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
