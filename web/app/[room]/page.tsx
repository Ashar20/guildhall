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
import { browserEnsClient } from "../../lib/ens-client";
import { getJson } from "../../lib/server";
import { randomNonce, USD_DECIMALS } from "../../lib/post";
import { useSigner } from "../../lib/signer";
import { liveRoom, useRoom, type RoomSnapshot } from "../../lib/room-client";
import { useViewer, viewerRole } from "../../lib/role";
import { MESSAGE_TTL_S, draftExpired, expiryIn } from "../../lib/room-actions";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** Same words as the home list (app/page.tsx STATUS) for a closed job. */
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
  const [lessons, setLessons] = useState<LessonView[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    let on = true;
    setRules(null);
    readRoom(browserEnsClient(), name).then((r) => { if (on) setRules(r); }, () => {});
    getJson<LessonView[]>("/playbook").then((l) => { if (on) setLessons(l); }, () => {});
    return () => { on = false; };
  }, [name]);

  // Presence: say who we are once the socket is open (and again if the wallet changes).
  useEffect(() => {
    if (connected && address) {
      try { send({ type: "hello", address }); } catch { /* socket closed meanwhile */ }
    }
  }, [connected, address, send]);

  const live = useMemo(() => (state ? liveRoom(state as unknown as RoomSnapshot, events) : null), [state, events]);
  const feed = useMemo(() => [...(live?.history ?? []), ...events], [live?.history, events]);
  const allLessons = useMemo(() => {
    const extra = events.flatMap((e) => (e.type === "playbook.lesson" && !lessons.some((l) => l.id === e.id) ? [{ id: e.id, rule: e.rule, taughtBy: e.from }] : []));
    return [...lessons, ...extra];
  }, [lessons, events]);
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
    <main>
      <p><a href="/">← Open tasks</a></p>
      <h1 style={{ wordBreak: "break-all" }}>{name}</h1>
      <WalletBar />
      <Rules rules={rules} />
      {error && <p role="alert">Room server: {error}</p>}
      {!live ? <p>Loading the room…</p> : (
        <>
          <p>
            <RoleBadge role={role} /> · <span>{status(live, feed)}</span>
            {live.reward !== undefined && <> · {formatUnits(live.reward, USD_DECIMALS)} tUSD</>}
          </p>
          {live.client && <p>Client <Identity address={live.client} />{live.evaluator && <> · Lead <Identity address={live.evaluator} /></>}</p>}
          <Presence addresses={live.presence} />

          {role === "visitor" && (viewer.certName
            ? <p>{viewer.certName} doesn't meet this room's minimum to steer.</p>
            : <p><a href="/register">Register to steer</a></p>)}
          {role === "certified" && (
            <p>
              <ChainGuard><button type="button" disabled={applying} onClick={() => void requestToSteer()}>Request to steer</button></ChainGuard>
              {applyError && <span role="alert"> {applyError}</span>}
            </p>
          )}
          {role === "applicant" && <p>Waiting for approval</p>}
          {role === "steerer" && viewer.certName && <SteerBox room={name} jobId={live.jobId} certName={viewer.certName} send={send} />}
          {address && invitedLead && <CandidateAccept live={live} me={address} invited={invitedLead} send={send} />}
          {address && (role === "client" || role === "lead") && (
            <Inbox live={live} feed={feed} me={address} canApprove={viewer.canApprove} lessons={allLessons} send={send} />
          )}
          {address && role === "client" && (
            <LeadControls live={live} me={address} rules={rules} send={send} onRolesChanged={() => setRefresh((n) => n + 1)} />
          )}

          <Feed events={feed} />
          <Playbook lessons={allLessons} />
        </>
      )}
    </main>
  );
}
