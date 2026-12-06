import { isAddressEqual, zeroAddress, type Address } from "viem";

export type CertEvent = { owner: Address; label: string };

/**
 * One (owner, label) per historical Registered owner, to preload into the next CertRegistrar.
 * `currentOwner(label)` is registry.findOwner. A label still owned by the event's owner is kept; a label
 * that is now unowned (revoked by unregistering) is kept too, so a revoked wallet can't mint again; a label
 * now owned by someone else is skipped (the new holder has no cert). A wallet with several labels gets one,
 * preferring a label it still owns. Order of first appearance is kept.
 */
export function pickHolders(events: CertEvent[], currentOwner: Map<string, Address>): { owners: Address[]; labels: string[]; skipped: string[] } {
  const chosen = new Map<string, { owner: Address; label: string; live: boolean }>();
  const skipped: string[] = [];
  for (const e of events) {
    const now = currentOwner.get(e.label) ?? zeroAddress;
    const live = isAddressEqual(now, e.owner);
    if (!live && !isAddressEqual(now, zeroAddress)) {
      skipped.push(`${e.label}: now owned by ${now}, not ${e.owner}`);
      continue;
    }
    const key = e.owner.toLowerCase();
    const prev = chosen.get(key);
    if (!prev) chosen.set(key, { ...e, live });
    else if (live && !prev.live) chosen.set(key, { ...e, live });
  }
  const all = [...chosen.values()];
  return { owners: all.map((c) => c.owner), labels: all.map((c) => c.label), skipped };
}
