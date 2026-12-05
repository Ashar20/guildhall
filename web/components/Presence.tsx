import type { Address } from "viem";
import { Identity } from "./Identity";

/** Who is in the room now (wallets that said hello), each by primary name. */
export function Presence({ addresses }: { addresses: Address[] }) {
  return (
    <p aria-label="Here now">
      Here now: {addresses.length === 0 ? "nobody signed in" : addresses.map((a, i) => <span key={a}>{i > 0 && ", "}<Identity address={a} /></span>)}
    </p>
  );
}
