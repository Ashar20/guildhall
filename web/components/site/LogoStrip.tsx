import styles from "./Landing.module.css";

/**
 * "Built on": logos only. ENS, Tachi and Bloxchain use the files in public/ (full-bleed tiles); the single-colour marks
 * (public/logos, from the open Simple Icons set) sit on a pastel tile. The name is the image's alt text and tooltip.
 */
const LOGOS: { name: string; src: string; tone?: string }[] = [
  { name: "ENS", src: "/ens.png" },
  { name: "Tachi", src: "/tachi.png" },
  { name: "Bloxchain", src: "/bloxchain.png" },
  { name: "Ethereum Sepolia", src: "/logos/ethereum.svg", tone: "sky" },
  { name: "Bitcoin Signet", src: "/logos/bitcoin.svg", tone: "peach" },
  { name: "Claude", src: "/logos/claude.svg", tone: "butter" },
  { name: "WebAuthn", src: "/logos/webauthn.svg", tone: "lilac" },
];

export function LogoStrip() {
  return (
    <section aria-label="Built on" className={styles.strip}>
      <p className={styles.stripLabel}>Built on</p>
      <ul className={styles.stripList}>
        {LOGOS.map((l) => (
          <li key={l.name} className={styles.tile} data-tone={l.tone} data-mark={l.tone ? "" : undefined}>
            <img src={l.src} alt={l.name} title={l.name} width={56} height={56} />
          </li>
        ))}
      </ul>
    </section>
  );
}
