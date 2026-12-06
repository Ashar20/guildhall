import styles from "./Landing.module.css";

const BUILT_ON = ["ENS", "Tachi", "Bloxchain", "Ethereum Sepolia", "Bitcoin Signet", "Foundry", "Claude", "WebAuthn", "EIP-712"];

export function LogoStrip() {
  return (
    <section aria-label="Built on" className={styles.strip}>
      <p className={styles.stripLabel}>Built on</p>
      <ul className={styles.stripList}>
        {BUILT_ON.map((n) => <li key={n}>{n}</li>)}
      </ul>
    </section>
  );
}
