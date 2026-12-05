import type { Requirement, RoomRules } from "@guildhall/ens";
import styles from "./Rules.module.css";

const req = (r: Requirement | null) => (r ? `certified in ${r.skill}${r.minScore ? `, score ≥ ${r.minScore}` : ""}` : "anyone");
const join = (j: RoomRules["join"]) => (j.kind === "stake" ? `stake ${j.amount}` : j.kind === "open" ? "open" : "by approval");

/** The room's rules, straight from its guild.* ENS records. */
export function Rules({ rules }: { rules: RoomRules | null }) {
  const title = <h2 id="rules-title" className={styles.title}>Rules</h2>;
  if (!rules) return <>{title}<p className={styles.reading}>Reading the room's rules from ENS…</p></>;
  return (
    <>
      {title}
      <dl className={styles.rules}>
        <dt>Contract</dt><dd className={styles.code}>{rules.target ?? "not set"}</dd>
        <dt>Steer</dt><dd>{req(rules.steer)}</dd>
        <dt>Lead</dt><dd>{req(rules.evaluate)}</dd>
        <dt>Join</dt><dd>{join(rules.join)}</dd>
        <dt>Split</dt><dd>{Object.entries(rules.split).map(([k, v]) => `${k} ${v}%`).join(", ")}</dd>
      </dl>
      <p className={styles.source}>Read from the room's ENS records.</p>
    </>
  );
}
