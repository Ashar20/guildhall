import type { ReactNode } from "react";
import type { ServerEvent } from "@guildhall/steer";
import { Identity } from "./Identity";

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
    case "steer.blocked": return <>Steer blocked: {e.reason}</>;
    case "steer.received": return <>{e.by}: “{e.text}”</>;
    case "steer.confirmed": return <>Steer by {e.by} confirmed: {e.explanation}</>;
    case "steer.contradicted": return <>Steer by {e.by} contradicted: {e.explanation}</>;
    case "steer.unverified": return <>Steer by {e.by} unverified: {e.explanation}</>;
    case "playbook.lesson": return <>New lesson #{e.id} from {e.from}: {e.rule}</>;
    case "apply.received": return <>{e.certName} asked to steer</>;
    case "member.approved": return <>{e.member} approved</>;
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
    case "error": return <>Error: {e.message}</>;
    default: return null;
  }
}

/** The room's events: catch-up history first, then live events. Proven findings in red. */
export function Feed({ events }: { events: ServerEvent[] }) {
  const items = events.map((e, i) => ({ e, i, node: line(e) })).filter((x) => x.node !== null);
  return (
    <section>
      <h2>Feed</h2>
      {items.length === 0 ? <p>Nothing yet.</p> : (
        <ul aria-label="Feed" style={{ listStyle: "none", padding: 0 }}>
          {items.map(({ e, i, node }) => {
            const proven = e.type === "finding.proven";
            return (
              <li key={i} data-proven={proven ? "true" : undefined} style={proven ? { color: "crimson", fontWeight: 600 } : undefined}>
                {node}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
