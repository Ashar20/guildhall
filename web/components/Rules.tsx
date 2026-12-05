import type { Requirement, RoomRules } from "@guildhall/ens";

const req = (r: Requirement | null) => (r ? `certified in ${r.skill}${r.minScore ? `, score ≥ ${r.minScore}` : ""}` : "anyone");
const join = (j: RoomRules["join"]) => (j.kind === "stake" ? `stake ${j.amount}` : j.kind === "open" ? "open" : "by approval");

/** The room's rules, straight from its guild.* ENS records. */
export function Rules({ rules }: { rules: RoomRules | null }) {
  if (!rules) return <p>Reading the room's rules from ENS…</p>;
  return (
    <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "0.15rem 1rem", margin: "0.5rem 0" }}>
      <dt>Contract</dt><dd style={{ margin: 0 }}>{rules.target ?? "not set"}</dd>
      <dt>Steer</dt><dd style={{ margin: 0 }}>{req(rules.steer)}</dd>
      <dt>Lead</dt><dd style={{ margin: 0 }}>{req(rules.evaluate)}</dd>
      <dt>Join</dt><dd style={{ margin: 0 }}>{join(rules.join)}</dd>
      <dt>Split</dt><dd style={{ margin: 0 }}>{Object.entries(rules.split).map(([k, v]) => `${k} ${v}%`).join(" · ")}</dd>
    </dl>
  );
}
