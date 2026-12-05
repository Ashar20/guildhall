import styles from "./SiteFooter.module.css";

export function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className={styles.inner}>
        <p className={styles.notice}>
          Guildhall runs on testnets only: names on ENS Sepolia, escrow on Tachi Bitcoin Signet. TestUSD has no value, so
          nothing here is real money.
        </p>
        <nav aria-label="Footer" className={styles.nav}>
          <a href="/tasks">Tasks</a>
          <a href="/post">Post a task</a>
          <a href="/register">Get certified</a>
        </nav>
      </div>
    </footer>
  );
}
