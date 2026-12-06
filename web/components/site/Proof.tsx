import { tachiRelayUrl, type Stats } from "../../lib/stats";
import styles from "./Proof.module.css";

const full = (tx: string) => (tx.startsWith("0x") ? tx : `0x${tx}`);
const short = (tx: string) => `${full(tx).slice(0, 10)}…${full(tx).slice(-6)}`;

/** The latest paid-out job, from GET /stats. Escrow funding, credit and release are all relayed on Tachi. */
export function Proof({ stats }: { stats: Stats | null | undefined }) {
  const run = stats?.lastRun;
  const steps: { label: string; what: string; tx?: string }[] = run
    ? [
        { label: "Escrow funded", what: "The lead accepted and the reward moved into escrow.", tx: run.fundTx },
        { label: "Steer credited", what: "The lead credited a proven steer.", tx: run.creditTx },
        { label: "Escrow released", what: "The lead approved the job and the fee was split.", tx: run.releaseTx },
      ]
    : [];
  const txs = steps.flatMap((s) => (s.tx ? [{ ...s, tx: s.tx }] : []));
  const relay = tachiRelayUrl();

  return (
    <section aria-label="The recorded run" className={styles.section}>
      <p className="eyebrow"><b>§ 05</b> · The recorded run</p>
      <h2 className={styles.title}>Don&rsquo;t take our word for it</h2>
      {run ? (
        <div className={styles.run}>
          <p className={styles.intro}>
            The latest job paid out on this server ran in{" "}
            <a href={`/${run.room}`} className={styles.room}>{run.room}</a>, job {run.jobId}. Every step of the payout
            is a transaction you can check. Tachi&rsquo;s explorer lists them on the escrow relay&rsquo;s page, which every
            escrow transaction is sent to: look for these hashes in its transaction list.
          </p>
          {txs.length > 0 && (
            <ol className={styles.txs}>
              {txs.map(({ label, what, tx }) => (
                <li key={label}>
                  <span className={styles.label}>{label} on Tachi</span>
                  <span className={styles.what}>{what}</span>
                  <span className={styles.hashline}>
                    Tx <code className={styles.hash} title={full(tx)}><span aria-hidden="true">{short(tx)}</span><span className="sr-only">{full(tx)}</span></code>
                  </span>
                  {relay && (
                    <a href={relay} target="_blank" rel="noreferrer" className={styles.tx} aria-label={`${label}: find it in the relay's transactions on Tachi`}>
                      Find it in the relay&rsquo;s transactions
                    </a>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : (
        <p className={styles.intro}>
          {stats === undefined
            ? "Reading the latest run from the room server."
            : stats === null
              ? "The room server isn’t answering, so the latest run can’t be shown right now."
              : "No job has been paid out on this server yet. When one is, its escrow transactions appear here with explorer links."}
        </p>
      )}
    </section>
  );
}
