import styles from "./HowItWorks.module.css";

const STEPS = [
  {
    n: "I",
    title: "Post",
    body: "A client picks a contract, sets the reward in TestUSD and invites a certified lead. When the lead accepts, the reward moves into escrow on Tachi.",
  },
  {
    n: "II",
    title: "Register",
    body: "Security experts mint a certification name on ENS and apply to the room. The client, or the lead they hand it to, approves who joins.",
  },
  {
    n: "III",
    title: "Steer",
    body: "Members tell the agent where to look. Every steer is signed, and the room re-checks the steerer’s ENS role on every message.",
  },
  {
    n: "IV",
    title: "Prove and get paid",
    body: "The agent turns the steer into an exploit test and runs it. When it passes, the lead credits the steerer and releases the escrow, and the fee splits between agent owner, steerers and platform.",
  },
];

export function HowItWorks() {
  return (
    <section aria-labelledby="how-title" className={styles.section}>
      <h2 id="how-title" className={styles.title}>How a job runs</h2>
      <ol className={styles.steps}>
        {STEPS.map((s) => (
          <li key={s.n} className={styles.step}>
            <span className={styles.numeral} aria-hidden="true">{s.n}</span>
            <h3 className={styles.name}>{s.title}</h3>
            <p className={styles.body}>{s.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
