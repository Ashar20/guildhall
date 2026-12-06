import styles from "./Landing.module.css";

/** The three integrations get their logos (public/*.png); the other tools are named in text. */
const PARTNERS = [
  { name: "ENS", logo: "/ens.png" },
  { name: "Tachi", logo: "/tachi.png" },
  { name: "Bloxchain", logo: "/bloxchain.png" },
];
const TOOLS = ["Ethereum Sepolia", "Bitcoin Signet", "Foundry", "Claude", "WebAuthn", "EIP-712"];

export function LogoStrip() {
  return (
    <section aria-label="Built on" className={styles.strip}>
      <p className={styles.stripLabel}>Built on</p>
      <ul className={styles.stripList}>
        {PARTNERS.map((p) => (
          <li key={p.name} className={styles.partner}>
            {/* decorative: the name is right beside it */}
            <img className={styles.logoTile} src={p.logo} alt="" width={32} height={32} />
            <span>{p.name}</span>
          </li>
        ))}
        {TOOLS.map((n) => <li key={n}>{n}</li>)}
      </ul>
    </section>
  );
}
