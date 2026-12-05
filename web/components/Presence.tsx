import type { Address } from "viem";
import { Identity } from "./Identity";
import styles from "./Presence.module.css";

/** Who is in the room now (wallets that said hello), each by primary name. */
export function Presence({ addresses }: { addresses: Address[] }) {
  return (
    <p aria-label="Here now" className={styles.presence}>
      <span className={styles.label}>Here now:</span>{" "}
      {addresses.length === 0 ? <span className={styles.none}>nobody signed in</span> : addresses.map((a, i) => (
        // The chips are visually apart; the comma keeps screen readers from running names together.
        <span key={a} className={styles.who}>{i > 0 && <span className="sr-only">, </span>}<Identity address={a} /></span>
      ))}
    </p>
  );
}
