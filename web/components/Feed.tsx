import type { ReactNode } from "react";
import type { ServerEvent } from "@guildhall/steer";
import { Identity } from "./Identity";
import { starsForScore } from "../lib/room-actions";
import { tachiRegistryUrl } from "../lib/stats";
import styles from "./Feed.module.css";

/** A UTC minute, e.g. 2026-12-06 14:30 UTC: fixed, so a feed reads the same for everyone. */
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** One line per event; null for events that aren't feed items (presence, lead offers). */
function line(e: ServerEvent): ReactNode | null {
  switch (e.type) {
    case "presence": case "lead.offered": return null;
    case "job.started": return <>Job {e.jobId} started on {e.target}</>;
    case "agent.thinking": return e.text;
    case "agent.testing": return <>Testing {e.title} ({e.fn})</>;
    case "finding.proven": return <>Proven: {e.title} ({e.severity}){e.via && <> via {e.via}</>}{e.duplicateOf && <> (already found by the agent)</>}</>;
    case "finding.unproven": return <>Not proven: {e.title} ({e.severity})</>;
    case "agent.verdict": return <>Verdict: {e.proven} proven, {e.critical} critical</>;
    case "agent.error": return <>Agent error: {e.message}</>;
    case "agent.paused": return <>Paused by <Identity address={e.by} /></>;
    case "agent.resumed": return <>Resumed by <Identity address={e.by} /></>;
    case "control.rejected": return <>Pause/resume refused: {e.reason}</>;
    case "device.active": return <>{e.by} is now steering from {e.device}{e.synced && " (synced passkey)"}</>;
    case "steer.blocked": return <>Steer blocked: {e.reason}</>;
    case "steer.received": return <>{e.by}: “{e.text}”{e.device && <> · from {e.device} · {e.synced ? "synced passkey" : "device-bound"}</>}</>;
    case "steer.confirmed": return <>Steer by {e.by} confirmed: {e.explanation}</>;
    case "steer.contradicted": return <>Steer by {e.by} contradicted: {e.explanation}</>;
    case "steer.unverified": return <>Steer by {e.by} unverified: {e.explanation}</>;
    case "playbook.lesson": return <>New lesson #{e.id} from {e.from}: {e.rule}</>;
    case "apply.received": return <>{e.certName} asked to steer</>;
    case "member.approved": return <>{e.member} approved</>;
    case "apply.declined": return <>{e.certName}'s request was declined</>;
    case "device.revoked": return <>{e.by} stopped steering from {e.device}: the device was removed</>;
    case "device.added": return <>{e.by} added a device {e.device}{e.activeFrom !== undefined && <>; it can steer from {utc(e.activeFrom)}</>}</>;
    case "device.removed": return <>{e.by} removed the device {e.device}</>;
    case "lead.invited": return <>Lead invited: <Identity address={e.lead} /></>;
    case "job.funded": return <>Escrow funded (job {e.jobId})</>;
    case "steer.credited": return <>{e.certName} credited {e.points} point{e.points === 1 ? "" : "s"}</>;
    case "score.updated": return <>{e.certName} score is now {e.score}</>;
    case "score.failed": return <>Score update for {e.certName} failed ({e.reason}); the credit stands</>;
    case "job.approved": return <>Payout approved</>;
    case "job.rejected": return <>Payout rejected</>;
    case "job.refunded": return <>Deadline passed: the fee was refunded to the client</>;
    case "lead.changed": return <>Lead changed to <Identity address={e.lead} /></>;
    case "relay.failed": return <>Relay failed ({e.action}: {e.reason}); you can retry</>;
    case "agent.feedback": return <Rating e={e} />;
    case "error": return <>Error: {e.message}</>;
    default: return null;
  }
}

const hex = (h: string) => (h.startsWith("0x") ? h : `0x${h}`);

/** <who> rated the agent n/5 (score), the note, and the giveFeedbackBySig tx on the registry's Tachi page. */
function Rating({ e }: { e: Extract<ServerEvent, { type: "agent.feedback" }> }) {
  const url = tachiRegistryUrl();
  const tx = hex(e.tx);
  const short = `${tx.slice(0, 10)}…`;
  const score = e.score > 0 ? `+${e.score}` : e.score < 0 ? `\u2212${-e.score}` : "0";
  return (
    <>
      <Identity address={e.from} /> rated the agent {starsForScore(e.score)}/5 (score {score}){e.uri && <>: “{e.uri}”</>}
      {e.tx && <> · {url ? <a href={url} title={`AgentRegistry on Tachi; find tx ${tx}`}>tx {short}</a> : <>tx {short}</>}</>}
    </>
  );
}

/** Who speaks in a feed line, as in the landing's proof sheet: the margin of the log. Decorative: every line reads on its own. */
function who(type: ServerEvent["type"]): string {
  if (type.startsWith("steer.") && type !== "steer.credited") return "steer";
  if (type.startsWith("finding.")) return "forge";
  if (type === "agent.feedback") return "rating";
  if (type.startsWith("agent.") || type === "playbook.lesson") return "agent";
  if (type.startsWith("score.")) return "ens";
  if (type === "job.funded" || type === "job.refunded" || type === "relay.failed") return "escrow";
  if (type === "steer.credited" || type === "job.approved" || type === "job.rejected") return "lead";
  return "room";
}

/** How a line reads: proven findings in gilt (the proof), failures in seal, the agent's working notes quiet. */
function tone(type: ServerEvent["type"]): string | undefined {
  switch (type) {
    case "finding.proven": return "proven";
    case "agent.error": case "error": case "relay.failed": case "score.failed": case "control.rejected": case "steer.blocked": case "job.rejected": case "device.revoked": case "device.removed": return "alert";
    case "agent.thinking": case "finding.unproven": case "steer.unverified": case "apply.received": case "apply.declined": return "quiet";
    case "agent.testing": return "test";
    case "steer.received": return "steer";
    case "job.started": case "job.funded": case "job.approved": case "agent.feedback": case "steer.credited": case "score.updated": case "agent.verdict": case "steer.confirmed": return "mark";
    default: return undefined;
  }
}

/** The room's events: catch-up history first, then live events. Proven findings stand out in gilt. */
export function Feed({ events }: { events: ServerEvent[] }) {
  const items = events.map((e, i) => ({ e, i, node: line(e) })).filter((x) => x.node !== null);
  return (
    <section aria-labelledby="feed-title">
      <h2 id="feed-title" className={styles.title}>Feed</h2>
      {items.length === 0 ? <p className={styles.empty}>Nothing yet. The agent's work and every steer appear here as they happen.</p> : (
        <ul aria-label="Feed" className={styles.log}>
          {items.map(({ e, i, node }) => {
            const proven = e.type === "finding.proven";
            return (
              <li key={i} data-proven={proven ? "true" : undefined} data-tone={tone(e.type)} className={styles.line}>
                <span className={styles.who} aria-hidden="true">{who(e.type)}</span>
                <span className={styles.what}>{node}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
