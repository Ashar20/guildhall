"use client";
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { TACHI_CHAIN_ID, acceptsToken } from "@guildhall/ens";
import styles from "./page.module.css";
import { explorers } from "../../lib/config";
import { fetchEscrowTerms, fetchFleet, signed, type FleetEntry } from "../../lib/post";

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
  const [escrowToken, setEscrowToken] = useState<Address | undefined>(undefined);

  useEffect(() => {
    let on = true;
    fetchFleet().then((f) => { if (on) setFleet(f); }, (e: Error) => { if (on) setError(`Could not load the fleet: ${e.message}`); });
    fetchEscrowTerms().then((t) => { if (on) setEscrowToken(t.token); }, () => {}); // no terms: no payment line
    return () => { on = false; };
  }, []);

  return (
    <main>
      <header className="page-head">
        <h1>The fleet</h1>
        <p>Audit agents, the line they descend from, and the certified steerers whose lessons they carry. Retired agents stay on the record.</p>
      </header>
      {error && <p role="alert">{error}</p>}
      {fleet === null && !error && <p role="status">Loading the fleet…</p>}
      {fleet?.length === 0 && <p className={styles.empty}>No agents yet. The fleet appears once the first agent is registered.</p>}
      {fleet && fleet.length > 0 && <Branch nodes={buildTree(fleet)} label="Agent fleet" escrowToken={escrowToken} />}
    </main>
  );
}
