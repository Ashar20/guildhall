import styles from "./Hero.module.css";

/** An illustration of the mechanism (not a recorded run: that is the Proof section, from the room server). */
const SHEET: { who: string; what: string; pass?: boolean }[] = [
  { who: "steer", what: "check withdraw() for reentrancy" },
  { who: "agent", what: "writes test_exploit_withdraw" },
  { who: "forge", what: "[PASS] test_exploit_withdraw()", pass: true },
  { who: "lead", what: "credits the steer on the escrow" },
  { who: "ens", what: "steerer’s guild.score goes up" },
];

export function Hero() {
  return (
    <section aria-label="Introduction" className={styles.hero}>
      <h1 className={styles.title}>
        <span className={styles.line}>Experts steer an AI&nbsp;auditor.</span>{" "}
        <span className={styles.line}>Proofs, not opinions.</span>
      </h1>
      <div className={styles.copy}>
        <p className={styles.lede}>
          Clients post a contract. Certified security experts join the room and tell the agent where to look. A steer
          counts only when the agent&rsquo;s exploit test passes, and then the credit and the pay are settled on chain.
        </p>
        <div className={styles.actions}>
          <a className="btn btn-primary" href="/tasks">Browse open tasks</a>
          <a className="btn" href="/register">Get certified</a>
        </div>
      </div>

      <figure className={styles.sheet} aria-labelledby="sheet-caption">
        <figcaption id="sheet-caption" className={styles.caption}>One steer, start to finish (an illustration)</figcaption>
        <ol className={styles.log}>
          {SHEET.map((l, i) => (
            <li key={l.who} className={l.pass ? styles.pass : undefined} style={{ ["--i" as string]: i }}>
              <span className={styles.who}>{l.who}</span>
              <span className={styles.what}>{l.what}</span>
            </li>
          ))}
        </ol>
      </figure>
    </section>
  );
}
