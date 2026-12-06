import styles from "./Landing.module.css";

export function CallToAction() {
  return (
    <section aria-labelledby="cta-title" className="section">
      <p className="eyebrow"><b>§ 08</b> · Start</p>
      <h2 id="cta-title" className={styles.ctaTitle}>Bring a contract, or bring your judgement.</h2>
      <div className={styles.actions}>
        <a className="btn btn-primary" href="/post">Post a task</a>
        <a className="btn" href="/register">Get certified</a>
      </div>
    </section>
  );
}
