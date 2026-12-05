"use client";
import { useEffect, useState } from "react";
import { formatEther, type Address } from "viem";
import { TACHI_CHAIN_ID, acceptsToken } from "@guildhall/ens";
import styles from "./page.module.css";
import { explorers } from "../../lib/config";
import { fetchEscrowTerms, fetchFleet, fetchFleetAccount, signed, type FleetAccount, type FleetEntry } from "../../lib/post";
import { ServerError } from "../../lib/server";

type Node = { agent: FleetEntry; children: Node[] };

/** Nested by `parent`; a parent that is not in the list makes its child a root. */
function buildTree(fleet: FleetEntry[]): Node[] {
  const nodes = new Map(fleet.map((a) => [a.ensName, { agent: a, children: [] as Node[] }]));
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    const parent = n.agent.parent === null ? undefined : nodes.get(n.agent.parent);
    (parent ?? { children: roots }).children.push(n);
  }
  return roots;
}

function rating(a: FleetEntry): string {
  if (!a.jobs) return "no ratings yet";
  const count = `${a.jobs} rating${a.jobs === 1 ? "" : "s"}`;
  if (a.scoreSum === undefined) return count;
  return `avg ${signed(Math.round(a.scoreSum / a.jobs))} · ${count}`;
}

function reported(a: FleetEntry): string[] {
  const r = a.selfReported;
  return [
    r.jobs !== null && `${r.jobs} job${r.jobs === 1 ? "" : "s"}`,
    r.findings !== null && `${r.findings} finding${r.findings === 1 ? "" : "s"}`,
    r.rating !== null && `rating ${signed(r.rating)}`,
  ].filter((x): x is string => x !== false);
}

/** 86400 -> "1 day", 7200 -> "2 hours"; a value that is not a whole number of days, hours or minutes is shown in seconds. */
function duration(sec: number): string {
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;
  if (sec > 0 && sec % 86_400 === 0) return unit(sec / 86_400, "day");
  if (sec > 0 && sec % 3600 === 0) return unit(sec / 3600, "hour");
  if (sec > 0 && sec % 60 === 0) return unit(sec / 60, "minute");
  return unit(sec, "second");
}

/** The account governing the fleet: who owns it, what the bot may do, and payments waiting for the owner's review. */
function AccountPanel({ account: a, fleet }: { account: FleetAccount; fleet: FleetEntry[] }) {
  const sepolia = explorers().sepolia;
  const nameOf = (addr: Address) => fleet.find((f) => f.owner.toLowerCase() === addr.toLowerCase())?.ensName ?? addr;
  const addr = (x: Address) => <a href={`${sepolia}/address/${x}`}>{x}</a>;
  return (
    <section className={`card ${styles.account}`} aria-labelledby="fleet-account">
      <h2 id="fleet-account" className={styles.accountTitle}>Governed by a Bloxchain account</h2>
      <p className={styles.accountAddr}>{addr(a.address)}</p>
      <dl className={styles.facts}>
        <div><dt>Owner</dt><dd>{addr(a.owner)}</dd></div>
        <div><dt>Fleet bot</dt><dd>{addr(a.bot)}</dd></div>
        {a.broadcasters.map((b) => <div key={b}><dt>Broadcaster</dt><dd>{addr(b)}</dd></div>)}
        <div><dt>Time-lock</dt><dd>{duration(a.timeLockSec)}</dd></div>
        <div><dt>Balance</dt><dd>{formatEther(a.balance)} ETH</dd></div>
      </dl>
      <p className={styles.allowed}>{a.whitelisted} agent resolver{a.whitelisted === 1 ? "" : "s"} allowed</p>
      <h3 className={styles.heldTitle}>Held payments</h3>
      {a.held.length === 0 ? (
        <p className={styles.none}>No payments held</p>
      ) : (
        <ul className={styles.held}>
          {a.held.map((h) => (
            <li key={String(h.txId)}>payment #{String(h.txId)} · {formatEther(h.value)} ETH to {nameOf(h.to)} · awaiting the owner</li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** `escrowToken`: the escrow's token (GET /escrow/terms); undefined while it loads or when it failed: no payment line. */
function AgentCard({ agent: a, escrowToken }: { agent: FleetEntry; escrowToken: Address | undefined }) {
  const tachi = explorers().tachi;
  const rep = reported(a);
  const paysTachi = escrowToken !== undefined && acceptsToken(a.payment, TACHI_CHAIN_ID, escrowToken);
  return (
    <article className={`card ${styles.agent}`} data-status={a.status}>
      <div className={styles.top}>
        <h2 className={styles.name}><a href={`https://sepolia.app.ens.domains/${a.ensName}`}>{a.ensName}</a></h2>
        <p className={styles.badges}>
          <span className={styles.gen}>gen {a.generation}</span>
          {a.status === "retired" && <span className={styles.state}>Retired</span>}
          {a.status === "unknown" && <span className={styles.state}>status unavailable</span>}
        </p>
      </div>
      <p className={styles.cap}>{a.capability}</p>
      <p className={styles.rating}>{rating(a)}</p>
      {rep.length > 0 && <p className={styles.reported}>Reported by the agent on ENS: {rep.join(" · ")}</p>}
      {paysTachi && <p className={styles.pay}>Paid in tUSD on Tachi</p>}
      <p className={styles.owner}>
        <span>Owner</span>
        <a href={`${tachi}/evm/address/${a.owner}`}>{a.owner}</a>
      </p>
      <div className={styles.teachers}>
        <h3>Teachers</h3>
        {a.teachers.length === 0 ? (
          <p className={styles.none}>No lessons yet</p>
        ) : (
          <ul>
            {a.teachers.map((t) => (
              <li key={t.certName}>
                {t.certName} · {t.lessons} lesson{t.lessons === 1 ? "" : "s"}
                {t.inherited > 0 && <span className={styles.inherited}> ({t.inherited} inherited)</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

function Branch({ nodes, label, escrowToken }: { nodes: Node[]; label: string; escrowToken: Address | undefined }) {
  return (
    <ul className={styles.tree} aria-label={label}>
      {nodes.map((n) => (
        <li key={n.agent.ensName} className={styles.item}>
          <AgentCard agent={n.agent} escrowToken={escrowToken} />
          {n.children.length > 0 && <Branch nodes={n.children} label={`Children of ${n.agent.ensName}`} escrowToken={escrowToken} />}
        </li>
      ))}
    </ul>
  );
}

export default function FleetPage() {
  const [fleet, setFleet] = useState<FleetEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<FleetAccount | null>(null);
  const [accountDown, setAccountDown] = useState(false);
  const [escrowToken, setEscrowToken] = useState<Address | undefined>(undefined);

  useEffect(() => {
    let on = true;
    fetchFleet().then((f) => { if (on) setFleet(f); }, (e: Error) => { if (on) setError(`Could not load the fleet: ${e.message}`); });
    fetchEscrowTerms().then((t) => { if (on) setEscrowToken(t.token); }, () => {}); // no terms: no payment line
    // 404: no fleet account configured, no panel. Any other failure: say so; the fleet tree is unaffected.
    fetchFleetAccount().then((a) => { if (on) setAccount(a); }, (e: unknown) => { if (on && !(e instanceof ServerError && e.status === 404)) setAccountDown(true); });
    return () => { on = false; };
  }, []);

  return (
    <main>
      <header className="page-head">
        <h1>The fleet</h1>
        <p>Audit agents, the line they descend from, and the certified steerers whose lessons they carry. Retired agents stay on the record.</p>
      </header>
      {account && <AccountPanel account={account} fleet={fleet ?? []} />}
      {accountDown && <p className={styles.empty}>Fleet account unavailable</p>}
      {error && <p role="alert">{error}</p>}
      {fleet === null && !error && <p role="status">Loading the fleet…</p>}
      {fleet?.length === 0 && <p className={styles.empty}>No agents yet. The fleet appears once the first agent is registered.</p>}
      {fleet && fleet.length > 0 && <Branch nodes={buildTree(fleet)} label="Agent fleet" escrowToken={escrowToken} />}
    </main>
  );
}
