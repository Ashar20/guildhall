"use client";
import { useEffect, useState } from "react";
import { formatUnits, parseUnits, type Address } from "viem";
import { useAccount, useWalletClient } from "wagmi";
import { ChainGuard } from "../../components/ChainGuard";
import { PageHero } from "../../components/PageHero";
import { PixelArt } from "../../components/PixelArt";
import { Identity } from "../../components/Identity";
import { TACHI_CHAIN_ID, acceptsToken, readAgentProfile } from "@guildhall/ens";
import { browserEnsClient } from "../../lib/ens-client";
import { WrongChain, useSigner } from "../../lib/signer";
import { SEPOLIA_CHAIN_ID } from "../../lib/wagmi";
import { config } from "../../lib/config";
import { SKILLS } from "../../lib/register";
import styles from "./page.module.css";
import {
  DEFAULT_DEADLINE_HOURS,
  LEAD_FEE_PCT,
  PENDING_DRAFT_ERROR,
  USD_DECIMALS,
  checkLead,
  draftJob,
  agentLabel,
  fetchAgents,
  fetchEscrowTerms,
  splitRecord,
  splitText,
  fetchPermit,
  fetchTargets,
  postDraft,
  requestFaucet,
  requirement,
  roomNameOf,
  roomSlug,
  roomTxs,
  type AgentEntry,
  type Draft,
  type EscrowTerms,
  type LeadCheck,
} from "../../lib/post";

const MAX_UINT96 = 2n ** 96n - 1n;
const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** tUSD amount in base units, or null if not a positive amount with at most 6 decimals. */
function parseReward(v: string): bigint | null {
  if (!/^\d+(\.\d{1,6})?$/.test(v.trim())) return null;
  const n = parseUnits(v.trim(), USD_DECIMALS);
  return n > 0n && n <= MAX_UINT96 ? n : null;
}

export default function PostPage() {
  const { address, chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const signer = useSigner();

  const [targets, setTargets] = useState<string[]>([]);
  /** Capabilities on offer, in registry order (from every registered agent). */
  const [services, setServices] = useState<string[]>([]);
  const [service, setService] = useState("");
  /** Agents the server discovered for the chosen capability. */
  const [agents, setAgents] = useState<AgentEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const [agentId, setAgentId] = useState("");
  const [reward, setReward] = useState("100");
  const [skill, setSkill] = useState<string>(SKILLS[0]);
  const [minScore, setMinScore] = useState("0");
  const [leadName, setLeadName] = useState("");
  const [lead, setLead] = useState<LeadCheck | "checking" | null>(null);
  const [feePct, setFeePct] = useState(String(LEAD_FEE_PCT.default));
  const [hours, setHours] = useState(String(DEFAULT_DEADLINE_HOURS));
  const [faucet, setFaucet] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [terms, setTerms] = useState<EscrowTerms | null>(null);
  /** The chosen agent's ENS payment preference: reading, listed (tUSD on Tachi), not listed, or unreadable. */
  const [payment, setPayment] = useState<"reading" | "ok" | "missing" | "error">("reading");
  const [done, setDone] = useState<{ room: string; lead: string } | null>(null);
  /** The room exists and the job is signed, but POST /jobs/draft failed: Retry re-posts this, no new txs. */
  const [unsent, setUnsent] = useState<{ room: string; lead: string; draft: Draft } | null>(null);

  useEffect(() => {
    fetchTargets()
      .then((t) => { setTargets(t); setTarget((cur) => cur || t[0] || ""); })
      .catch((e) => setLoadError(`Could not load contracts: ${errText(e)}`));
    fetchEscrowTerms()
      .then((t) => {
        if (t.token.toLowerCase() !== config.usd.toLowerCase()) setLoadError("escrow token doesn't match NEXT_PUBLIC_USD");
        else setTerms(t);
      })
      .catch((e) => setLoadError(`Could not load the escrow terms: ${errText(e)}`));
    fetchAgents()
      .then((a) => {
        const caps = [...new Set(a.map((x) => x.capability))];
        setServices(caps);
        setService((cur) => cur || caps[0] || "");
      })
      .catch((e) => setLoadError(`Could not load agents: ${errText(e)}`));
  }, []);

  // Discover by capability: ask the room server for the agents offering the chosen service.
  useEffect(() => {
    if (!service) return;
    let live = true;
    fetchAgents(service)
      .then((a) => {
        if (!live) return;
        setAgents(a);
        setAgentId((cur) => (a.some((x) => String(x.agentId) === cur) ? cur : a[0] ? String(a[0].agentId) : ""));
      })
      .catch((e) => live && setLoadError(`Could not load agents: ${errText(e)}`));
    return () => { live = false; };
  }, [service]);

  const agent = agents.find((a) => String(a.agentId) === agentId);
  // The escrow refuses a job whose client is the agent's owner (client ≠ evaluator ≠ agent owner).
  const ownAgent = !!agent && !!address && agent.owner.toLowerCase() === address.toLowerCase();
  const agentName = agent?.ensName;

  useEffect(() => {
    if (!agentName) return;
    let live = true;
    setPayment("reading");
    readAgentProfile(browserEnsClient(), agentName)
      .then((p) => { if (live) setPayment(acceptsToken(p.payment, TACHI_CHAIN_ID, config.usd) ? "ok" : "missing"); })
      .catch(() => { if (live) setPayment("error"); });
    return () => { live = false; };
  }, [agentName]);

  const score = /^\d+$/.test(minScore) ? Number(minScore) : null;

  useEffect(() => {
    if (!leadName.trim() || !address || score === null) {
      setLead(null);
      return;
    }
    let live = true;
    setLead("checking");
    const t = setTimeout(() => {
      checkLead(browserEnsClient(), { name: leadName.trim(), client: address, agentOwner: agent?.owner, skill, minScore: score })
        .then((r) => { if (live) setLead(r); })
        .catch((e) => { if (live) setLead({ ok: false, error: `Could not check the lead: ${errText(e)}` }); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [leadName, address, agent?.owner, skill, score]);

  const amount = parseReward(reward);
  const fee = Number(feePct);
  const feeOk = feePct.trim() !== "" && fee >= 0 && fee <= LEAD_FEE_PCT.max;
  const hrs = Number(hours);
  const hoursOk = Number.isFinite(hrs) && hrs >= 1;
  const leadOk = lead !== null && lead !== "checking" && lead.ok ? lead : null;
  const canPost = !!address && !!target && !!agent && !ownAgent && !!terms && payment === "ok" && amount !== null && score !== null && feeOk && hoursOk && !!leadOk && !busy && !unsent;

  async function getTestUsd() {
    if (!address) return;
    setFaucet("Minting…");
    try {
      const { tx, amount: minted } = await requestFaucet(address);
      setFaucet(`Minted ${formatUnits(minted, USD_DECIMALS)} tUSD (tx ${tx.slice(0, 10)}…)`);
    } catch (e) {
      setFaucet(`Faucet failed: ${errText(e)}`);
    }
  }

  async function post() {
    if (!canPost || !terms || !address || !agent || !leadOk || amount === null || score === null) return;
    setError(null);
    try {
      if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
      if (!wallet?.account) throw new Error("Wallet not connected");
      const slug = roomSlug(target, Date.now());
      const room = roomNameOf(slug);

      setBusy("Reading the token…");
      const permit = await fetchPermit(address);
      if (permit.pending) throw new Error(PENDING_DRAFT_ERROR);
      if (permit.token.toLowerCase() !== config.usd.toLowerCase()) throw new Error(`The room server's token ${permit.token} is not NEXT_PUBLIC_USD`);
      if (permit.spender.toLowerCase() !== config.escrow.toLowerCase()) throw new Error(`The room server's escrow ${permit.spender} is not NEXT_PUBLIC_ESCROW`);

      // Signatures first: they cost nothing, so a rejection here leaves no half-made room behind.
      setBusy("Sign the job and the permit…");
      const deadline = BigInt(Math.floor(Date.now() / 1000) + Math.round(hrs * 3600));
      const draft = await draftJob(signer, {
        room, client: address, agentOwner: agent.owner, lead: leadOk.address, amount, leadBps: Math.round(fee * 100), deadline, permit,
      });

      const txs = await roomTxs(slug, address, { target, steer: requirement(skill, score), split: splitRecord(terms), escrow: config.escrow }, browserEnsClient());
      for (const [i, tx] of txs.entries()) {
        setBusy(`Creating ${room} (${i + 1}/${txs.length})…`);
        const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: tx.to, data: tx.data });
        const receipt = await browserEnsClient().waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`Transaction reverted (${hash})`);
      }

      setUnsent({ room, lead: leadName.trim(), draft });
      await send(room, leadName.trim(), draft);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  async function send(room: string, leadLabel: string, draft: Draft) {
    if (!address) return;
    setBusy("Sending the job to the room…");
    await postDraft(room, draft, address);
    setUnsent(null);
    setDone({ room, lead: leadLabel });
  }

  async function retry() {
    if (!unsent) return;
    setError(null);
    try {
      await send(unsent.room, unsent.lead, unsent.draft);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  if (done) {
    return (
      <main className={styles.page}>
        <header className="page-head"><h1>Post a task</h1></header>
        <div className={`card ${styles.done}`}>
          <p className={styles.waiting}>Waiting for {done.lead} to accept</p>
          <p className={styles.room}>Room: <a href={`/${done.room}`}>{done.room}</a></p>
        </div>
      </main>
    );
  }

  return (
    <main className={styles.page}>
      <PageHero eyebrow="§ Client · post a task" title="Post a task" scene="post" tone="peach">
        <p>The agent audits the contract; certified steerers guide it. Your reward is locked in escrow once the lead accepts.</p>
      </PageHero>
      {loadError && <p role="alert" className={styles.loadError}>{loadError}</p>}
      {!address && (
        <section className={`card ${styles.gate}`} aria-labelledby="gate-title">
          <PixelArt name="sign" tone="rose" />
          <div className={styles.gateCopy}>
            <h2 id="gate-title">Connect a wallet to post</h2>
            <p>You sign the job and the reward permit yourself. The room server never holds your key.</p>
            <ChainGuard>{null}</ChainGuard>
          </div>
        </section>
      )}
      {address && <ChainGuard>
        {address && (
          <form className={`card form ${styles.form}`} onSubmit={(e) => { e.preventDefault(); void post(); }}>
            <p className={styles.wallet}>Client <Identity address={address} /></p>

            <div className="field-row">
              <div className="field">
                <label htmlFor="post-contract">Contract</label>
                <select id="post-contract" value={target} onChange={(e) => setTarget(e.target.value)}>
                  {targets.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div className="field">
                <label htmlFor="post-service">Service</label>
                <select id="post-service" value={service} onChange={(e) => setService(e.target.value)}>
                  {services.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div className="field">
                <label htmlFor="post-agent">Agent</label>
                <select id="post-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                  {agents.map((a) => <option key={String(a.agentId)} value={String(a.agentId)}>{agentLabel(a)}</option>)}
                </select>
                {agent && <p className="field-hint">Owned by <Identity address={agent.owner as Address} /></p>}
                {agent && payment === "ok" && <p className={`field-hint ${styles.ok}`}>Paid in tUSD on Tachi — from {agent.ensName}'s ENS payment preferences</p>}
                {agent && payment === "reading" && <p className="field-hint">reading {agent.ensName}'s ENS payment preferences…</p>}
                {agent && payment === "missing" && <p role="alert">{agent.ensName} does not list tUSD on Tachi in its ENS payment preferences</p>}
                {agent && payment === "error" && <p role="alert">Could not read {agent.ensName}'s ENS payment preferences</p>}
                {services.length === 0 && !loadError && <p role="alert">No agent is registered yet.</p>}
                {ownAgent && <p role="alert">You own this agent; post from another wallet.</p>}
              </div>
            </div>

            <div className="field">
              <label htmlFor="post-reward">Reward (tUSD)</label>
              <div className={styles.reward}>
                <input id="post-reward" value={reward} onChange={(e) => setReward(e.target.value)} inputMode="decimal" size={10} aria-invalid={amount === null} />
                <button type="button" onClick={() => void getTestUsd()}>Get test tUSD</button>
              </div>
              {faucet && <p className="field-hint" role="status">{faucet}</p>}
              {amount === null && <p role="alert">Enter a positive amount (up to 6 decimals)</p>}
            </div>

            <fieldset>
              <legend>Minimum to steer and to lead</legend>
              <div className="field-row">
                <div className="field">
                  <label htmlFor="post-skill">Skill</label>
                  <select id="post-skill" value={skill} onChange={(e) => setSkill(e.target.value)}>
                    {SKILLS.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="post-min-score">Minimum score</label>
                  <input id="post-min-score" value={minScore} onChange={(e) => setMinScore(e.target.value)} inputMode="numeric" size={4} />
                </div>
              </div>
            </fieldset>

            <div className="field">
              <label htmlFor="post-lead">Lead</label>
              <input id="post-lead" value={leadName} onChange={(e) => setLeadName(e.target.value)} placeholder="bob.eth" autoComplete="off" aria-invalid={lead !== null && lead !== "checking" && !lead.ok} />
              {leadOk && <p className={`field-hint ${styles.ok}`}>certified as {leadOk.certName}</p>}
              {lead === "checking" && <p className="field-hint">checking…</p>}
              {lead !== null && lead !== "checking" && !lead.ok && <p role="alert">{lead.error}</p>}
            </div>

            <div className="field-row">
              <div className="field">
                <label htmlFor="post-fee">Lead fee (%)</label>
                <input id="post-fee" type="number" min={0} max={LEAD_FEE_PCT.max} step={0.5} value={feePct} onChange={(e) => setFeePct(e.target.value)} aria-invalid={!feeOk} />
                <p className="field-hint">paid from the agent owner's share, on approve or reject</p>
                {terms && feeOk && <p className="field-hint">{splitText(terms, fee)}</p>}
                {!feeOk && <p role="alert">The lead fee is 0–{LEAD_FEE_PCT.max}%</p>}
              </div>
              <div className="field">
                <label htmlFor="post-hours">Deadline (hours)</label>
                <input id="post-hours" type="number" min={1} value={hours} onChange={(e) => setHours(e.target.value)} />
              </div>
            </div>

            <div className="button-row">
              <button type="submit" disabled={!canPost}>{busy ?? "Post task"}</button>
            </div>
            {error && <p role="alert">{error}</p>}
            {unsent && !busy && (
              <p className={styles.unsent}>
                {unsent.room} is created and the job is signed, but the room server didn't take it.{" "}
                <button type="button" className="btn-primary" onClick={() => void retry()}>Retry</button>
              </p>
            )}
          </form>
        )}
      </ChainGuard>}
    </main>
  );
}
