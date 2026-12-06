"use client";
import { useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import type { ServerEvent } from "@guildhall/steer";
import { readRoom, type RoomRules } from "@guildhall/ens";
import { WalletBar } from "../../components/WalletBar";
import { Identity } from "../../components/Identity";
import { Rules } from "../../components/Rules";
import { RoleBadge } from "../../components/RoleBadge";
import { Presence } from "../../components/Presence";
import { Feed } from "../../components/Feed";
import { Playbook, type LessonView } from "../../components/Playbook";
import { SteerBox } from "../../components/SteerBox";
import { Inbox } from "../../components/Inbox";
import { CandidateAccept, LeadControls } from "../../components/LeadControls";
import { ChainGuard } from "../../components/ChainGuard";
import { RateAgent } from "../../components/RateAgent";
import { RefundButton } from "../../components/RefundButton";
import { browserEnsClient } from "../../lib/ens-client";
import { getJson } from "../../lib/server";
import { randomNonce, USD_DECIMALS } from "../../lib/post";
import { useSigner } from "../../lib/signer";
import { liveRoom, useRoom, type RoomSnapshot } from "../../lib/room-client";
import { useViewer, viewerRole } from "../../lib/role";
import styles from "./page.module.css";
import { MESSAGE_TTL_S, draftExpired, expiryIn } from "../../lib/room-actions";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** Same words as the task list (app/tasks/page.tsx STATUS) for a closed job. */
const CLOSED: Record<string, string> = { "job.approved": "Paid out", "job.rejected": "Rejected", "job.refunded": "Refunded" };

function status(r: RoomSnapshot, feed: ServerEvent[]): string {
  if (r.pending) return draftExpired(r.pending) ? "This task expired before the lead accepted" : "Waiting for the lead";
  if (r.jobId) return r.paused ? "Paused" : "In progress";
  const last = [...feed].reverse().find((e) => e.type in CLOSED);
  return last ? CLOSED[last.type]! : "No job running";
}

export default function RoomPage() {
  const params = useParams<{ room: string }>();
  const name = decodeURIComponent(params.room);
  const invitedLead = useSearchParams().get("lead");
  const { address } = useAccount();
  const signer = useSigner();
  const { state, events, error, send, connected } = useRoom(name);
  const [rules, setRules] = useState<RoomRules | null>(null);
  // The playbook of the room's agent (ids are per book), or the legacy one for a room without an agent.
  const [book, setBook] = useState<{ agent: string | undefined; lessons: LessonView[] }>({ agent: undefined, lessons: [] });
  const [refresh, setRefresh] = useState(0);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    let on = true;
    setRules(null);
    readRoom(browserEnsClient(), name).then((r) => { if (on) setRules(r); }, () => {});
    return () => { on = false; };
  }, [name]);

  const loaded = state !== null;
  const agentName = typeof state?.agentName === "string" ? state.agentName : undefined;
  useEffect(() => {
    if (!loaded) return;
    let on = true;
    setBook({ agent: agentName, lessons: [] });
    getJson<LessonView[]>(agentName ? `/playbook?agent=${encodeURIComponent(agentName)}` : "/playbook")
      .then((l) => { if (on) setBook({ agent: agentName, lessons: l }); }, () => {});
    return () => { on = false; };
  }, [name, loaded, agentName]);

  // Presence: once the socket is open (and again if the wallet changes), re-send this room's saved signed hello, if any.
  // No prompt here: signing happens only on [Show my name here] (Presence).
  useEffect(() => {
    if (connected && address) {
      try { send({ type: "hello", address }); } catch { /* socket closed meanwhile */ }
    }
  }, [connected, address, send]);

  const live = useMemo(() => (state ? liveRoom(state as unknown as RoomSnapshot, events) : null), [state, events]);
  const feed = useMemo(() => [...(live?.history ?? []), ...events], [live?.history, events]);
  const allLessons = useMemo(() => {
    // live lessons merge only into the book they were taught to: an id from another book is another lesson
    const extra = events.flatMap((e) =>
      e.type === "playbook.lesson" && e.agent === book.agent && !book.lessons.some((l) => l.id === e.id) ? [{ id: e.id, rule: e.rule, taughtBy: e.from }] : []);
    return [...book.lessons, ...extra];
  }, [book, events]);
  const viewer = useViewer(name, address, rules, events, refresh);
  const role = live ? viewerRole(live, viewer, address) : "visitor";

  async function requestToSteer() {
    if (!viewer.certName) return;
    setApplying(true);
    setApplyError(null);
    try {
      const message = { room: name, certName: viewer.certName, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) };
      send({ type: "apply", apply: { message, signature: await signer.signApply(message) } });
    } catch (e) {
      setApplyError(errText(e));
    } finally {
      setApplying(false);
    }
  }

  return (
    <main className={styles.page}>
      <header className={styles.head}>
        <p className={styles.back}><a href="/tasks">Open tasks</a></p>
        <h1 className={styles.title}>{name}</h1>
        <div className={styles.wallet}><WalletBar /></div>
      </header>
      {error && <p role="alert" className={styles.serverError}>Room server: {error}</p>}
      {!live ? (
        <div className={styles.loading}>
          <section aria-labelledby="rules-title" className={`card ${styles.panel}`}><Rules rules={rules} /></section>
          <p role="status">Loading the room…</p>
        </div>
      ) : (
        <div className={styles.layout}>
          <aside className={styles.side} aria-label="About this room">
            <section aria-label="Your place in the room" className={`card ${styles.panel}`}>
              <p className={styles.standing}>
                <RoleBadge role={role} />
                <span className={styles.status}>{status(live, feed)}</span>
                {live.reward !== undefined && <span className={styles.reward}>{formatUnits(live.reward, USD_DECIMALS)} tUSD</span>}
              </p>
              {live.client && (
                <dl className={styles.people}>
                  <div><dt>Client</dt><dd><Identity address={live.client} /></dd></div>
                  {live.evaluator && <div><dt>Lead</dt><dd><Identity address={live.evaluator} /></dd></div>}
                </dl>
              )}
              <Presence addresses={live.presence} room={name} me={address} send={send} />
            </section>
            <section aria-labelledby="rules-title" className={`card ${styles.panel}`}><Rules rules={rules} /></section>
            {address && (role === "client" || role === "lead") && (
              <Inbox live={live} feed={feed} me={address} canApprove={viewer.canApprove} lessons={allLessons} send={send} />
            )}
            <RefundButton room={name} live={live} />
            {address && <RateAgent live={live} feed={feed} me={address} send={send} />}
            {address && role === "client" && (
              <LeadControls live={live} me={address} rules={rules} send={send} onRolesChanged={() => setRefresh((n) => n + 1)} />
            )}
          </aside>

          <div className={styles.work}>
            {role === "visitor" && (viewer.certName
              ? <p className={styles.note}>{viewer.certName} doesn't meet this room's minimum to steer.</p>
              : <p className={styles.note}><a className="btn btn-primary" href="/register">Register to steer</a></p>)}
            {role === "certified" && (
              <div className={`button-row ${styles.note}`}>
                <ChainGuard><button type="button" className="btn-primary" disabled={applying} onClick={() => void requestToSteer()}>Request to steer</button></ChainGuard>
                {applyError && <span role="alert">{applyError}</span>}
              </div>
            )}
            {role === "applicant" && <p className={styles.note}>Waiting for approval</p>}
            {role === "steerer" && viewer.certName && <SteerBox room={name} jobId={live.jobId} certName={viewer.certName} send={send} events={events} />}
            {address && invitedLead && <CandidateAccept live={live} me={address} invited={invitedLead} send={send} />}

            <Feed events={feed} />
            <Playbook lessons={allLessons} />
          </div>
        </div>
      )}
    </main>
  );
}
