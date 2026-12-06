import { PixelArt } from "../PixelArt";
import type { PixelSceneName } from "../../lib/pixel";
import styles from "./Landing.module.css";

const STEPS: { n: string; title: string; body: string; tag: string; scene: PixelSceneName; tone: string }[] = [
  { n: "01", title: "Post", body: "The reward goes into escrow.", tag: "client", scene: "post", tone: "peach" },
  { n: "02", title: "Register", body: "Mint your name on ENS.", tag: "steerer", scene: "register", tone: "sky" },
  { n: "03", title: "Steer", body: "Signed hints reach the agent.", tag: "room", scene: "steer", tone: "lilac" },
  { n: "04", title: "Prove and get paid", body: "A passing test splits the fee.", tag: "escrow", scene: "prove", tone: "mint" },
];

export function HowItWorks() {
  return (
    <section id="how" aria-labelledby="how-title" className="section">
      <p className="eyebrow"><b>§ 04c</b> · How a job runs</p>
      <h2 id="how-title" className="section-title">From a posted contract to a paid proof.</h2>
      <ol className="cells cols-4" style={{ paddingLeft: 0 }}>
        {STEPS.map((s) => (
          <li key={s.n} className="cell">
            <PixelArt name={s.scene} tone={s.tone} />
            <div className={styles.topline}><span className={styles.num}>{s.n}</span><span className="chip">{s.tag}</span></div>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
