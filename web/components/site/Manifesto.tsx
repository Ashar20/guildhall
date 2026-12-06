import styles from "./Landing.module.css";

const PARTS = [
  { tag: "§ 02.01 · Claim", roman: "I · The claim", head: "Opinions are cheap. Proofs are not.", body: "A claim that a contract is broken costs nothing to make. A passing exploit test is the one thing that ends the argument.", tone: "peach" },
  { tag: "§ 02.02 · Problem", roman: "II · The problem", head: "Nobody pays the one who was right first.", body: "Audit findings arrive as opinions, and the credit goes to whoever wrote the report, not to whoever pointed at the bug.", tone: "sky" },
  { tag: "§ 02.03 · Answer", roman: "III · The answer", head: "Pay the steer that is proven.", body: "A steer counts only when the agent's exploit test passes. Then the escrow pays the steerer, and the credit is written to their ENS name.", tone: "mint" },
];

export function Manifesto() {
  return (
    <section id="manifesto" aria-labelledby="manifesto-title" className="section">
      <p className="eyebrow"><b>§ 02</b> · Manifesto</p>
      <h2 id="manifesto-title" className="section-title">Three lines we build on.</h2>
      <ul className="cells cols-3">
        {PARTS.map((p) => (
          <li key={p.roman} className="cell" data-tone={p.tone}>
            <p className={styles.roman}>{p.tag}</p>
            <p className={styles.roman}>{p.roman}</p>
            <h3 className={styles.bigStatement}>{p.head}</h3>
            <p className={styles.bodyLine}>{p.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
