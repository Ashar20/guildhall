"use client";
import { useEffect, useState } from "react";
import { formatEther, type Address, type Hex } from "viem";
import { useAccount, useWalletClient } from "wagmi";
import { TACHI_CHAIN_ID, acceptsToken } from "@guildhall/ens";
import styles from "./page.module.css";
import { explorers } from "../../lib/config";
import { fetchEscrowTerms, fetchFleet, fetchFleetAccount, signed, type DecodedCall, type FleetAccount, type FleetEntry, type PendingRequest } from "../../lib/post";
import { ServerError } from "../../lib/server";
import { ownerReview, type OwnerAction } from "../../lib/owner-review";
import { ChainGuard } from "../../components/ChainGuard";
import { PageHero } from "../../components/PageHero";
import { PixelAvatar } from "../../components/PixelAvatar";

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

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** "2026-12-06 14:05 UTC" */
const utc = (sec: bigint) => `${new Date(Number(sec) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The requests waiting for the owner; servers older than the owner relay only list held payments. */
function pendingOf(a: FleetAccount): PendingRequest[] {
  return a.pending ?? a.held.map((h) => ({ txId: h.txId, requester: a.bot, target: h.to, value: h.value, releaseTime: h.releaseTime, selector: "0x", fn: "native transfer", args: "" }));
}

/** One held request: a payment as before; any other call by its decoded function and arguments. */
function requestLine(p: PendingRequest, nameOf: (a: Address) => string): string {
  if (p.fn === "native transfer") return `payment #${p.txId} · ${formatEther(p.value)} ETH to ${nameOf(p.target)} · awaiting the owner`;
  const value = p.value > 0n ? ` · ${formatEther(p.value)} ETH` : "";
  return `request #${p.txId} · ${p.fn} on ${nameOf(p.target)}${p.args ? ` · ${p.args}` : ""}${value} · awaiting the owner`;
}

/** The full decoded call, nothing clipped: each argument, and nested calls (a multicall's inner calls) beneath it. */
function CallTree({ call }: { call: DecodedCall }) {
  return (
    <div className={styles.call}>
      <code>{call.fn}</code>
      {call.raw && call.raw !== "0x" && <div className={styles.arg}>raw <code>{call.raw}</code></div>}
      {call.args.length > 0 && (
        <ul className={styles.args}>
          {call.args.map((a, i) => (
            <li key={i} className={styles.arg}>
              <span>{a.name || `arg ${i}`} ({a.type}): </span>
              {a.calls ? (
                <>
                  <span>{a.value}</span>
                  <ol className={styles.inner}>
                    {a.calls.map((c, j) => <li key={j}><CallTree call={c} /></li>)}
                  </ol>
                </>
              ) : a.call ? (
                <CallTree call={a.call} />
              ) : (
                <code>{a.value}</code>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const UNEXPECTED = "UNEXPECTED: does not match the planned setup";

type Done = { action: OwnerAction; hash: Hex };

/**
 * The account governing the fleet: who owns it, what the bot may do, and the requests waiting for the owner. When
 * the connected wallet is the owner and the server relays, each request gets Approve / Cancel: the wallet signs the
 * owner meta-tx and the server's broadcaster only submits it.
 */
function AccountPanel({ account: a, fleet }: { account: FleetAccount; fleet: FleetEntry[] }) {
  const sepolia = explorers().sepolia;
  const { address } = useAccount();
  const { data: wallet } = useWalletClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, Done>>({});
  const [error, setError] = useState<string | null>(null);
  const nameOf = (addr: Address) => fleet.find((f) => f.owner.toLowerCase() === addr.toLowerCase())?.ensName ?? addr;
  const addr = (x: Address) => <a href={`${sepolia}/address/${x}`}>{x}</a>;
  const pending = pendingOf(a);
  const isOwner = !!address && address.toLowerCase() === a.owner.toLowerCase();

  async function review(p: PendingRequest, action: OwnerAction) {
    const id = String(p.txId);
    setError(null);
    setBusy(`${action}:${id}`);
    try {
      if (!wallet) throw new Error("Wallet not connected");
      if (action === "approve" && p.planned === false) {
        const ok = window.confirm(`Request #${id} is ${UNEXPECTED}. Approving lets the fleet account execute exactly the decoded call shown. Approve anyway?`);
        if (!ok) return;
      }
      const { hash } = await ownerReview(wallet, a.address, { txId: p.txId, target: p.target, value: p.value }, action);
      setDone((d) => ({ ...d, [id]: { action, hash } }));
    } catch (e) {
      setError(`Could not ${action} request #${id}: ${errText(e)}`);
    } finally {
      setBusy(null);
    }
  }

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
      <h3 className={styles.heldTitle}>Held requests</h3>
      {pending.length === 0 ? (
        <p className={styles.none}>No requests held</p>
      ) : (
        <ul className={styles.held}>
          {pending.map((p) => {
            const id = String(p.txId);
            const d = done[id];
            return (
              <li key={id} className={styles.request} data-unplanned={p.planned === false ? "" : undefined}>
                <span className={styles.heldLine}><span className="chip" data-tone="held">held</span><span>{requestLine(p, nameOf)}</span></span>
                {p.planned === false && (
                  <div className={styles.unexpected} role="note">
                    <strong>{UNEXPECTED}</strong>
                    {p.setup?.what && <span> · {p.setup.what.replace(`${UNEXPECTED}: `, "")}</span>}
                    <span>. Cancel it unless you know exactly what it does. The full call:</span>
                    {p.decoded && <CallTree call={p.decoded} />}
                  </div>
                )}
                <span className={styles.release}>releases {utc(p.releaseTime)}</span>
                {d ? (
                  <span className={styles.reviewed}>
                    {d.action === "approve" ? "Approved" : "Cancelled"} · <a href={`${sepolia}/tx/${d.hash}`}>{d.hash}</a>
                  </span>
                ) : isOwner && a.ownerRelay ? (
                  <span className={styles.review}>
                    <ChainGuard>
                      <button type="button" disabled={busy !== null} onClick={() => review(p, "approve")} aria-label={`Approve request #${id}`}>
                        {busy === `approve:${id}` ? "Approving…" : "Approve"}
                      </button>
                      <button type="button" disabled={busy !== null} onClick={() => review(p, "cancel")} aria-label={`Cancel request #${id}`}>
                        {busy === `cancel:${id}` ? "Cancelling…" : "Cancel"}
                      </button>
                    </ChainGuard>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {isOwner && !a.ownerRelay && pending.length > 0 && (
        <p className={styles.none}>This server has no broadcaster key, so approvals need the CLI: <code>npm run fleet -- --approve &lt;id&gt;</code></p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

/** `escrowToken`: the escrow's token (GET /escrow/terms); undefined while it loads or when it failed: no payment line. */
function AgentCard({ agent: a, escrowToken }: { agent: FleetEntry; escrowToken: Address | undefined }) {
  const tachi = explorers().tachi;
  const rep = reported(a);
  const paysTachi = escrowToken !== undefined && acceptsToken(a.payment, TACHI_CHAIN_ID, escrowToken);
  return (
    <article className={`card ${styles.agent}`} data-status={a.status} data-gen={((a.generation - 1) % 4 + 4) % 4}>
      <div className={styles.top}>
        <div className={styles.who}>
          <PixelAvatar generation={a.generation} retired={a.status === "retired"} />
          <h2 className={styles.name}><a href={`https://sepolia.app.ens.domains/${a.ensName}`}>{a.ensName}</a></h2>
        </div>
        <p className={styles.badges}>
          <span className={`chip ${styles.gen}`}>gen {a.generation}</span>
          {a.status === "retired" && <span className="chip" data-tone="refused">Retired</span>}
          {a.status === "unknown" && <span className="chip" data-tone="held">status unavailable</span>}
        </p>
      </div>
      <p className={styles.cap}>{a.capability}</p>
      <p className={styles.rating}>{rating(a)}</p>
      {!!a.jobs && a.scoreSum !== undefined && (
        <div className={styles.meter} aria-hidden="true">
          <span data-neg={a.scoreSum < 0 ? "" : undefined} style={{ width: `${Math.max(2, Math.min(100, (a.scoreSum / a.jobs + 100) / 2))}%` }} />
        </div>
      )}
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
      <PageHero eyebrow="§ Agents · lineage and ratings" title="The fleet" scene="fleet" tone="lilac">
        <p>Audit agents, the line they descend from, and the certified steerers whose lessons they carry. Retired agents stay on the record.</p>
      </PageHero>
      {account && <AccountPanel account={account} fleet={fleet ?? []} />}
      {accountDown && <p className={styles.empty}>Fleet account unavailable</p>}
      {error && <p role="alert">{error}</p>}
      {fleet === null && !error && <p role="status">Loading the fleet…</p>}
      {fleet?.length === 0 && <p className={styles.empty}>No agents yet. The fleet appears once the first agent is registered.</p>}
      {fleet && fleet.length > 0 && <Branch nodes={buildTree(fleet)} label="Agent fleet" escrowToken={escrowToken} />}
    </main>
  );
}
