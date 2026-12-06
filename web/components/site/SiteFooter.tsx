import { LogoAscii } from "./LogoAscii";
import styles from "./SiteFooter.module.css";

const COLS = [
  { head: "Product", links: [["/tasks", "Tasks"], ["/post", "Post a task"], ["/fleet", "Fleet"]] },
  { head: "Steerers", links: [["/register", "Get certified"], ["/vouch", "Vouch for someone"], ["/devices", "Devices"]] },
  { head: "Networks", links: [["https://sepolia.app.ens.domains/guildhall.eth", "ENS (Sepolia)"], ["https://signet.tachibtcscan.com/", "Tachi explorer"], ["https://bloxchain.app", "Bloxchain"]] },
];

export function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className="dither-rule" aria-hidden="true" />
      <div className={styles.inner}>
        <div>
          <p className={styles.name}>Guildhall</p>
          <p className={styles.notice}>
            Guildhall runs on testnets only: names on ENS Sepolia, escrow on Tachi Bitcoin Signet. TestUSD has no value, so
            nothing here is real money.
          </p>
        </div>
        {COLS.map((c) => (
          <nav key={c.head} aria-label={c.head} className={styles.col}>
            <h2 className={styles.head}>{c.head}</h2>
            {c.links.map(([href, label]) => <a key={href} href={href}>{label}</a>)}
          </nav>
        ))}
      </div>
      <div className={styles.mark}><LogoAscii /></div>
      <div className={styles.legal}>
        <span>© Guildhall · testnet build</span>
        <span>Proofs, not opinions</span>
      </div>
    </footer>
  );
}
