import styles from "./Landing.module.css";

const ITEMS = ["Guildhall · Series G-01", "Testnet only", "ENS Sepolia", "Tachi Bitcoin Signet", "Bloxchain governed fleet", "Proofs, not opinions", "Dither / paper / ink"];

/** A marquee strip, decorative (the same words are in the page). Two identical halves so the loop is seamless. */
export function Ticker() {
  const half = ITEMS.map((t) => <span key={t}>{t} ·</span>);
  return (
    <div className={styles.ticker} aria-hidden="true">
      <div className={styles.track}>{half}{half}</div>
    </div>
  );
}
