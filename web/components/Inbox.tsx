"use client";
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { useAccount, useWalletClient } from "wagmi";
import { readCertification, type Certification } from "@guildhall/ens";
import type { ClientMsg, ServerEvent } from "@guildhall/steer";
import { ChainGuard } from "./ChainGuard";
import { Identity } from "./Identity";
import type { LessonView } from "./Playbook";
import { browserEnsClient } from "../lib/ens-client";
import { randomNonce } from "../lib/post";
import { useSigner } from "../lib/signer";
import type { Application, RoomSnapshot } from "../lib/room-client";
import styles from "./Inbox.module.css";
import { MESSAGE_TTL_S, creditMsg, draftExpired, expiryIn, leadAccept, memberMintTxs, pointsFor, releaseMsg, sendTxs } from "../lib/room-actions";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

type Proven = { id: string; title: string; severity: string; via: string; duplicateOf?: string };

/**
 * Findings proven through a steer in the current job (from job.started on) that no steer.credited has
 * paid yet, matched by finding id. Steer findings the agent had already proven on its own come with
 * duplicateOf: listed as "already found by the agent", without credit buttons (the server refuses them).
 */
function uncredited(feed: ServerEvent[], jobId: string): Proven[] {
  const start = feed.findLastIndex((e) => e.type === "job.started" && e.jobId === jobId);
  const open: Proven[] = [];
  const paid = new Set<string>();
  for (const e of feed.slice(Math.max(start, 0))) {
    if (e.type === "finding.proven" && e.via && e.id) open.push({ id: e.id, title: e.title, severity: e.severity, via: e.via, duplicateOf: e.duplicateOf });
    if (e.type === "steer.credited" && e.findingId) paid.add(e.findingId);
  }
  return open.filter((p) => !paid.has(p.id));
}

/**
 * The decision inbox for the client and the lead: the invited lead's [Accept], applications
 * ([Approve]/[Decline] for whoever holds the registrar role), proven steers to credit and the payout
 * (evaluator only), and pause/resume.
 */
export function Inbox(p: {
  live: RoomSnapshot;
  feed: ServerEvent[];
  me: Address;
  canApprove: boolean;
  lessons: LessonView[];
  send: (m: ClientMsg) => void;
}) {
  const { live, feed, me, send } = p;
  const signer = useSigner();
  const { chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<string[]>([]);

  const evaluator = same(me, live.evaluator);
  const jobId = live.jobId;

  async function run(label: string, f: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  const accept = () => run("accept", async () => {
    const m = leadAccept(live);
    const leadSig = await signer.signAcceptLead(m);
    send({ type: "lead.accept", leadSig, leadNonce: m.nonce, leadExpiry: m.expiry });
  });

  const approve = (a: Application) => run(`approve:${a.certName}`, async () => {
    if (!minted.includes(a.certName)) {
      const c = browserEnsClient();
      await sendTxs(wallet, chainId, await memberMintTxs(live.name, a.certName, a.wallet, me, c), c, (i) => setBusy(`approve:${a.certName}:${i + 1}`));
      setMinted((m) => [...m, a.certName]);
    }
    // The server re-reads ENS; if its RPC lags, the row offers [Confirm membership] to resend.
    send({ type: "member.added", certName: a.certName });
  });

  const credit = (pr: Proven, points: number) => run(`credit:${pr.id}`, async () => {
    const steerer = live.applications.findLast((a) => a.status === "approved" && a.certName === pr.via)?.wallet;
    if (!steerer || !jobId) throw new Error(`${pr.via} is not an approved member of this room`);
    const m = creditMsg(jobId, steerer, points, pr.id);
    send({ type: "credit", credit: m, sig: await signer.signCredit(m), findingId: pr.id });
  });

  const release = (ok: boolean) => run(ok ? "approve-payout" : "reject", async () => {
    const m = releaseMsg(jobId!, ok);
    send({ type: "release", release: m, sig: await signer.signRelease(m) });
  });

  // A signed Decline: the server marks the application declined and every viewer's row goes on apply.declined.
  const decline = (a: Application) => run(`decline:${a.certName}`, async () => {
    const m = { room: live.name, certName: a.certName, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) };
    send({ type: "decline", decline: { message: m, signature: await signer.signDecline(m) } });
  });

  const control = (action: "pause" | "resume") => run(action, async () => {
    const m = { room: live.name, action, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) };
    send({ type: "control", control: { message: m, signature: await signer.signControl(m) } });
  });

  const pendingApps = live.applications.filter((a) => a.status === "pending");
  const proven = evaluator && jobId ? uncredited(feed, jobId) : [];

  return (
    <section className={`card ${styles.inbox}`} aria-labelledby="decisions-title">
      <h2 id="decisions-title" className={styles.title}>Decisions</h2>
      {live.pending && !draftExpired(live.pending) && (
        same(me, live.pending.leadAddress)
          ? <div className={styles.invite}><p>You're invited to lead this task.</p><ChainGuard><button type="button" className="btn-primary" disabled={!!busy} onClick={() => void accept()}>Accept</button></ChainGuard></div>
          : <p className={styles.muted}>Waiting for the lead to accept</p>
      )}

      <h3 className={styles.sub}>Requests to steer</h3>
      {pendingApps.length === 0 ? <p className={styles.muted}>No pending requests.</p> : (
        <ul className={styles.rows}>
          {pendingApps.map((a) => (
            <li key={a.certName}>
              <Applicant app={a} lessons={p.lessons} />{" "}
              {p.canApprove ? (
                <div className="button-row">
                <ChainGuard>
                  <button type="button" className="btn-primary" disabled={!!busy} onClick={() => void approve(a)}>
                    {busy?.startsWith(`approve:${a.certName}`) ? "Approving…" : minted.includes(a.certName) ? "Confirm membership" : "Approve"}
                  </button>{" "}
                  <button type="button" disabled={!!busy} onClick={() => void decline(a)}>{busy === `decline:${a.certName}` ? "Declining…" : "Decline"}</button>
                </ChainGuard>
                </div>
              ) : <small>the client decides (or you, once they hand decisions to you)</small>}
            </li>
          ))}
        </ul>
      )}

      {evaluator && jobId && (
        <>
          <h3 className={styles.sub}>Proven steers</h3>
          {proven.length === 0 ? <p className={styles.muted}>Nothing to credit.</p> : <ul className={styles.rows}>{proven.map((pr) => <CreditRow key={pr.id} proven={pr} busy={!!busy} onCredit={(n) => void credit(pr, n)} />)}</ul>}
          <h3 className={styles.sub}>Payout</h3>
          <div className="button-row">
            <ChainGuard>
              <button type="button" className="btn-primary" disabled={!!busy} onClick={() => void release(true)}>Approve payout</button>{" "}
              <button type="button" className="btn-danger" disabled={!!busy} onClick={() => void release(false)}>Reject</button>
            </ChainGuard>
          </div>
        </>
      )}

      {jobId && (
        <p className={`button-row ${styles.control}`}>
          <ChainGuard>
            {live.paused
              ? <button type="button" disabled={!!busy} onClick={() => void control("resume")}>Resume</button>
              : <button type="button" disabled={!!busy} onClick={() => void control("pause")}>Pause</button>}
          </ChainGuard>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

/** An applicant as the decision-maker sees them: name, certification, skills, score and lessons taught. */
function Applicant({ app, lessons }: { app: Application; lessons: LessonView[] }) {
  const [cert, setCert] = useState<Certification | null>(null);
  useEffect(() => {
    let live = true;
    readCertification(browserEnsClient(), app.certName, app.wallet).then((c) => { if (live) setCert(c); }, () => {});
    return () => { live = false; };
  }, [app.certName, app.wallet]);
  const taught = lessons.filter((l) => l.taughtBy === app.certName).length;
  return (
    <div className={styles.applicant}>
      <span className={styles.cert}><Identity address={app.wallet} /> {app.certName}</span>
      <span className={styles.facts}>
        {cert && <><span>{cert.skills.join(", ") || "no skills"}</span><span>score {cert.score}</span></>}
        {taught > 0 && <span>{taught} lesson{taught === 1 ? "" : "s"}</span>}
      </span>
    </div>
  );
}

/** Credit 1 (low), 2 (medium) or 3 (high/critical), preselected from the finding's severity. */
function CreditRow({ proven, busy, onCredit }: { proven: Proven; busy: boolean; onCredit: (points: number) => void }) {
  const [points, setPoints] = useState<number>(pointsFor(proven.severity));
  if (proven.duplicateOf) {
    return <li className={styles.dup}><span className={styles.finding}>{proven.title} ({proven.severity}) by {proven.via}</span>: <em>already found by the agent</em>, not creditable</li>;
  }
  return (
    <li>
      <span className={styles.finding}>{proven.title} ({proven.severity}) by {proven.via}</span>{" "}
      <span className={styles.credit}>
        <span role="radiogroup" aria-label="Points" className={styles.points}>
          {[1, 2, 3].map((n) => (
            <label key={n}><input type="radio" name={`points-${proven.id}`} checked={points === n} onChange={() => setPoints(n)} />{n}</label>
          ))}
        </span>{" "}
        <ChainGuard><button type="button" className="btn-primary" disabled={busy} onClick={() => onCredit(points)}>Credit {points}</button></ChainGuard>
      </span>
    </li>
  );
}
