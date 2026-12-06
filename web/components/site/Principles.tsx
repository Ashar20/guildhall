import { PixelArt } from "../PixelArt";
import type { PixelSceneName } from "../../lib/pixel";
import styles from "./Landing.module.css";

const RULES: { n: string; title: string; body: string; tone: string; scene: PixelSceneName }[] = [
  { n: "01", title: "Proof before pay", body: "Credit only for a passing test.", tone: "lilac", scene: "proof" },
  { n: "02", title: "Roles live on ENS", body: "Rights are re-read on every message.", tone: "butter", scene: "roles" },
  { n: "03", title: "You sign, not the server", body: "Every decision is your signature.", tone: "rose", scene: "sign" },
  { n: "04", title: "A human approves spending", body: "Funding waits in a time-lock.", tone: "sky", scene: "wait" },
];

export function Principles() {
  return (
    <section id="principles" aria-labelledby="principles-title" className="section">
      <p className="eyebrow"><b>§ 03</b> · Principles // 01–04</p>
      <h2 id="principles-title" className="section-title">Four rules the system is built around.</h2>
      <ul className="cells cols-4">
        {RULES.map((r) => (
          <li key={r.n} className="cell">
            <PixelArt name={r.scene} tone={r.tone} />
            <div className={styles.topline}><h3>{r.title}</h3><span className={styles.num}>{r.n}</span></div>
            <p>{r.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
