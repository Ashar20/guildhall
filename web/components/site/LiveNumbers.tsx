import type { Stats } from "../../lib/stats";
import styles from "./Landing.module.css";

const ROWS: { key: keyof Omit<Stats, "lastRun">; label: string; tone: string }[] = [
  { key: "rooms", label: "Rooms posted", tone: "sky" },
  { key: "open", label: "Open now", tone: "mint" },
  { key: "paidOut", label: "Jobs paid out", tone: "butter" },
  { key: "proven", label: "Findings proven by an exploit test", tone: "mint" },
  { key: "credited", label: "Steers credited on the escrow", tone: "lilac" },
  { key: "steerers", label: "Certified steerers who steered", tone: "peach" },
  { key: "agents", label: "Agents registered on Tachi", tone: "rose" },
];

/** `stats`: undefined while loading, null when the room server can't be reached. */
export function LiveNumbers({ stats }: { stats: Stats | null | undefined }) {
  return (
    <section id="live" aria-label="Live numbers" aria-busy={stats === undefined} className="section">
      <p className="eyebrow"><b>§ 06</b> · Live numbers</p>
      <div className={styles.statHead}>
        <h2 className="section-title">The ledger, live</h2>
        <p className={styles.statNote}>
          {stats === null
            ? "The room server isn’t answering, so the ledger is blank for now."
            : "Every number here is counted by the room server from every posted room; none is typed in by hand."}
        </p>
      </div>
      <dl className={styles.ledger}>
        {ROWS.map((r) => (
          <div key={r.key} className={`cell ${styles.stat}`} data-tone={r.tone}>
            <dd>{stats ? stats[r.key].toLocaleString("en-US") : "—"}</dd>
            <dt>{r.label}</dt>
          </div>
        ))}
      </dl>
    </section>
  );
}
