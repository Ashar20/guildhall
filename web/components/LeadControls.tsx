"use client";
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { useAccount, useWalletClient } from "wagmi";
import type { RoomRules } from "@guildhall/ens";
import type { ClientMsg } from "@guildhall/steer";
import { ChainGuard } from "./ChainGuard";
import { useDisplayName } from "./Identity";
import { browserEnsClient } from "../lib/ens-client";
import { checkLead, type LeadCheck } from "../lib/post";
import { canApprove, invalidateApprover } from "../lib/role";
import { useSigner } from "../lib/signer";
import type { RoomSnapshot } from "../lib/room-client";
import styles from "./LeadControls.module.css";
import { handOffTxs, holdsLeadRoles, leadOffer, sendTxs, setEvaluatorMsg, takeBackTxs } from "../lib/room-actions";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const nowS = () => BigInt(Math.floor(Date.now() / 1000));

/**
 * Client only. [Hand decisions to <lead>] grants the lead ROLE_SET_ADDRESS on the room's member resolver
 * and ROLE_REGISTRAR on its member registry (they can then approve applicants); [Take back] revokes both
 * (rooms opened before room resolvers: the registrar role only). [Change lead]: the new lead opens the
 * room with ?lead=<their name> and offers (signs AcceptLead); the client then signs SetEvaluator and
 * the server relays lead.change. Once lead.changed arrives (and only then), the outgoing lead's
 * roles are revoked.
 */
export function LeadControls({ live, me, rules, send, onRolesChanged }: {
  live: RoomSnapshot;
  me: Address;
  rules: RoomRules | null;
  send: (m: ClientMsg) => void;
  onRolesChanged: () => void;
}) {
  const signer = useSigner();
  const { chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const lead = live.evaluator;
  const leadName = useDisplayName(lead);
  const [leadHolds, setLeadHolds] = useState<boolean | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newLead, setNewLead] = useState("");
  const [check, setCheck] = useState<LeadCheck | "checking" | null>(null);
  /** The outgoing lead who held a decision role: revoked after lead.changed, never before. */
  const [outgoing, setOutgoing] = useState<Address | null>(null);

  useEffect(() => {
    if (!lead) return;
    let on = true;
    setLeadHolds(null);
    // registrar OR the room resolver's address role: a half-done hand-off still offers [Take back]
    canApprove(live.name, lead).then((v) => holdsLeadRoles(live.name, lead, v, browserEnsClient()))
      .then((v) => { if (on) setLeadHolds(v); }, () => { if (on) setLeadHolds(false); });
    return () => { on = false; };
  }, [live.name, lead, refresh]);

  const skill = rules?.evaluate ?? rules?.steer;
  useEffect(() => {
    const name = newLead.trim();
    if (!name || !skill) return setCheck(null);
    let on = true;
    setCheck("checking");
    const t = setTimeout(() => {
      checkLead(browserEnsClient(), { name, client: me, skill: skill.skill, minScore: skill.minScore })
        .then((r) => { if (on) setCheck(r.ok && same(r.address, lead) ? { ok: false, error: `${name} is already the lead` } : r); })
        .catch((e) => { if (on) setCheck({ ok: false, error: `Could not check the lead: ${errText(e)}` }); });
    }, 300);
    return () => { on = false; clearTimeout(t); };
  }, [newLead, me, skill, lead]);

  // lead.changed has arrived (the evaluator moved on): now take the outgoing lead's approval role back.
  useEffect(() => {
    if (!outgoing || !lead || same(lead, outgoing)) return;
    const who = outgoing;
    void run("revoke", async () => {
      await setRole(false, who);
      setOutgoing(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead, outgoing]);

  if (!lead) return null;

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

  async function setRole(grant: boolean, who: Address) {
    const c = browserEnsClient();
    await sendTxs(wallet, chainId, await (grant ? handOffTxs : takeBackTxs)(live.name, who, c), c);
    invalidateApprover(live.name, who);
    setRefresh((n) => n + 1);
    onRolesChanged();
  }

  const ok = check !== null && check !== "checking" && check.ok ? check : null;
  const offer = ok ? live.leadOffers?.find((o) => same(o.lead, ok.address) && o.accept.expiry > nowS()) : undefined;
  const invite = ok && typeof window !== "undefined" ? `${window.location.origin}/${live.name}?lead=${encodeURIComponent(newLead.trim())}` : "";

  const change = () => run("change", async () => {
    if (!ok || !offer || !live.jobId) return;
    const m = setEvaluatorMsg(live.jobId, ok.address);
    send({ type: "lead.change", setEvaluator: m, sig: await signer.signSetEvaluator(m), accept: offer.accept, leadSig: offer.leadSig });
    if (leadHolds) setOutgoing(lead); // revoked once lead.changed arrives
    setNewLead("");
  });

  return (
    <section className={`card ${styles.lead}`} aria-labelledby="lead-title">
      <h2 id="lead-title" className={styles.title}>Lead</h2>
      <div className={`button-row ${styles.roles}`}>
        <ChainGuard>
          {leadHolds === false && <button type="button" disabled={!!busy} onClick={() => void run("hand", () => setRole(true, lead))}>Hand decisions to {leadName}</button>}
          {leadHolds && <><span className={styles.holds}>{leadName} approves steerers.</span> <button type="button" disabled={!!busy} onClick={() => void run("take", () => setRole(false, lead))}>Take back</button></>}
        </ChainGuard>
      </div>
      {live.jobId && (
        <form className={`form ${styles.change}`} onSubmit={(e) => { e.preventDefault(); void change(); }}>
          <div className="field">
            <label htmlFor="new-lead">New lead</label>
            <input id="new-lead" value={newLead} onChange={(e) => setNewLead(e.target.value)} placeholder="carol.eth" autoComplete="off" aria-invalid={check !== null && check !== "checking" && !check.ok} />
            {check === "checking" && <p className="field-hint">checking…</p>}
            {check !== null && check !== "checking" && !check.ok && <p role="alert">{check.error}</p>}
          </div>
          {ok && !offer && <p className={styles.invite}>Waiting for {newLead.trim()} to accept. Send them this link: <code>{invite}</code></p>}
          {ok && offer && <div className="button-row"><ChainGuard><button type="submit" disabled={!!busy}>Change lead to {newLead.trim()}</button></ChainGuard></div>}
        </form>
      )}
      {outgoing && busy !== "revoke" && error && (
        <p className={styles.retry}><button type="button" onClick={() => void run("revoke", async () => { await setRole(false, outgoing); setOutgoing(null); })}>Retry taking back the old lead's approvals</button></p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

/**
 * For the invited replacement lead (the room opened with ?lead=<their name>): [Accept lead role] signs
 * AcceptLead for the funded job and sends lead.offer; the client completes the change.
 */
export function CandidateAccept({ live, me, invited, send }: { live: RoomSnapshot; me: Address; invited: string; send: (m: ClientMsg) => void }) {
  const signer = useSigner();
  const [isInvitee, setIsInvitee] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let on = true;
    setIsInvitee(false);
    browserEnsClient().getEnsAddress({ name: invited }).then((a) => { if (on) setIsInvitee(same(a ?? undefined, me)); }, () => {});
    return () => { on = false; };
  }, [invited, me]);

  if (!isInvitee || !live.jobId || live.leadBps === undefined || same(me, live.client) || same(me, live.evaluator)) return null;
  if (live.leadOffers?.some((o) => same(o.lead, me) && o.accept.expiry > nowS())) return <p className={styles.offered}>You offered to lead. Waiting for the client to confirm.</p>;

  async function offer() {
    setBusy(true);
    setError(null);
    try {
      const accept = leadOffer(live);
      send({ type: "lead.offer", accept, leadSig: await signer.signAcceptLead(accept) });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`card ${styles.candidate}`} aria-label="Lead invitation">
      <p>The client asked you to take over as lead (fee {live.leadBps / 100}%).</p>
      <div className="button-row"><ChainGuard><button type="button" className="btn-primary" disabled={busy} onClick={() => void offer()}>Accept lead role</button></ChainGuard></div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
