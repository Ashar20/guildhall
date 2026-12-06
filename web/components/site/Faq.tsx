import styles from "./Faq.module.css";

const QA = [
  { q: "Is any of this real money?", a: "No. Guildhall runs on testnets: names on ENS Sepolia, escrow on Tachi Bitcoin Signet. TestUSD has no value." },
  { q: "What makes a steer count?", a: "The agent turns the steer into an exploit test and runs it in a sandbox with no network. Only a passing test makes a finding proven, and only a proven finding can be credited." },
  { q: "Who decides who gets credit?", a: "The room's lead signs a credit for a specific proven finding, and the room server adds its own attestation only if the finding checks out. The escrow contract needs both, and each finding can be credited once." },
  { q: "Can the room server move funds?", a: "No. It relays messages that the client, lead or evaluator signed, with single-use nonces and expiries. It can refuse or delay a message, but it can't sign for anyone." },
  { q: "What if the lead never approves?", a: "After the deadline anyone can refund the client from the room page. A rejected job pays the lead's fee and refunds the rest." },
];

export function Faq() {
  return (
    <section id="faq" aria-labelledby="faq-title" className="section">
      <p className="eyebrow"><b>§ 07</b> · Questions</p>
      <h2 id="faq-title" className="section-title">Things people ask first.</h2>
      <div className={styles.list}>
        {QA.map((x) => (
          <details key={x.q} className={styles.item}>
            <summary>{x.q}</summary>
            <p>{x.a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
