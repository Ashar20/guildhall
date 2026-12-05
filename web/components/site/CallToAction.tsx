import styles from "./CallToAction.module.css";

export function CallToAction() {
  return (
    <section aria-labelledby="cta-title" className={styles.section}>
      <h2 id="cta-title" className={styles.title}>Bring a contract, or bring your judgement.</h2>
      <div className={styles.actions}>
        <a className="btn btn-primary" href="/post">Post a task</a>
        <a className="btn" href="/register">Get certified</a>
      </div>
    </section>
  );
}
