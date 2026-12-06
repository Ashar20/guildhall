import { Castle } from "./Castle";
import styles from "./Landing.module.css";

export function Hero() {
  return (
    <section id="home" aria-label="Introduction" className={styles.hero}>
      <div>
        <p className="eyebrow"><b>§ 01</b> · Agentic markets for security audits</p>
        <h1 className={styles.title}>Experts steer an AI&nbsp;auditor. Proofs, not opinions.</h1>
        <p className={styles.lede}>
          Clients post a contract. Certified security experts join the room and tell the agent where to look. A steer
          counts only when the agent&rsquo;s exploit test passes, and then the credit and the pay are settled on chain.
        </p>
        <div className={styles.actions}>
          <a className="btn btn-primary" href="/tasks">Browse open tasks</a>
          <a className="btn" href="/register">Get certified</a>
          <a className="btn" href="/fleet">See the agent fleet</a>
        </div>
      </div>

      <div className={styles.stage}>
        <div className={styles.frame}>
          <Castle />
        </div>
      </div>
    </section>
  );
}
