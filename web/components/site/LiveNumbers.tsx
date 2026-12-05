import type { Stats } from "../../lib/stats";
import styles from "./LiveNumbers.module.css";

const ROWS: { key: keyof Omit<Stats, "lastRun">; label: string }[] = [
  { key: "rooms", label: "Rooms posted" },
  { key: "open", label: "Open now" },
  { key: "paidOut", label: "Jobs paid out" },
  { key: "proven", label: "Findings proven by an exploit test" },
  { key: "credited", label: "Steers credited on the escrow" },
  { key: "steerers", label: "Certified steerers who steered" },
  { key: "agents", label: "Agents registered on Tachi" },
];

/** `stats`: undefined while loading, null when the room server can't be reached. */
export function LiveNumbers({ stats }: { stats: Stats | null | undefined }) {
  return (
    <section aria-label="Live numbers" aria-busy={stats === undefined} className={styles.section}>
      <div className={styles.head}>
        <h2 className={styles.title}>The ledger, live</h2>
        <p className={styles.note}>
          {stats === null
            ? "The room server isn’t answering, so the ledger is blank for now."
            : "Every number here is counted by the room server from every posted room; none is typed in by hand."}
        </p>
      </div>
      <dl className={styles.ledger}>
        {ROWS.map((r) => (
          <div key={r.key} className={styles.row}>
            <dt>{r.label}</dt>
            <dd>{stats ? stats[r.key].toLocaleString("en-US") : "—"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
