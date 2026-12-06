import { decodeErrorResult, type Address, type Hex, type PublicClient } from "viem";
import { certRegisterCalldata, certRegistrarAbi, nameOwner } from "@guildhall/ens";
import { config } from "./config";
import { postJson } from "./server";

/** Skills a steerer can declare (written comma-separated to guild.skills). */
export const SKILLS = ["security", "defi", "gas"] as const;

const LABEL = /^[a-z0-9-]{3,32}$/;

/** Same rule as SubnameLabels.valid (CertRegistrar, RoomRegistrar). ENSIP-15 rejects "--" at positions 3–4. */
export function labelError(label: string): string | null {
  if (!LABEL.test(label)) return "Use 3–32 characters: lowercase a–z, 0–9 and -";
  return label.slice(2, 4) === "--" ? "The 3rd and 4th characters can't both be -" : null;
}

export const certNameOf = (label: string) => `${label}.${config.certParent}`;

/** The cert name is free when its registry entry has no owner. */
export async function checkAvailable(c: PublicClient, label: string): Promise<boolean> {
  return (await nameOwner(certNameOf(label), c)) === null;
}

/** The cert label `wallet` already holds (CertRegistrar allows one per wallet), or null. */
export async function certOfWallet(c: PublicClient, wallet: Address): Promise<string | null> {
  const label = await c.readContract({ address: config.certRegistrar, abi: certRegistrarAbi, functionName: "certOf", args: [wallet] });
  return label ? label : null;
}

export const walletHasCertMessage = (label: string) => `This wallet already holds ${certNameOf(label)}`;

/** Readable text for a failed register tx; WalletHasCert (revert data or name in the message) says the wallet already has a cert. */
export function registerErrorMessage(e: unknown): string {
  for (let cur = e as { data?: unknown; cause?: unknown } | undefined, i = 0; cur && i < 8; cur = cur.cause as typeof cur, i++) {
    if (typeof cur.data === "string" && cur.data.startsWith("0x")) {
      try {
        if (decodeErrorResult({ abi: certRegistrarAbi, data: cur.data as Hex }).errorName === "WalletHasCert") return "This wallet already holds a certification name";
      } catch { /* not ours */ }
    }
  }
  const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
  return /WalletHasCert/.test(`${msg} ${(e as Error).message}`) ? "This wallet already holds a certification name" : msg;
}

/**
 * One CertRegistrar.register call: it mints the name to the sender and writes addr, guild.skills,
 * guild.score=0 and guild.status=active. `wallet` is the sender (the contract mints to msg.sender).
 */
export function registerTxs(label: string, _wallet: Address, skills: string[]): { to: Address; data: Hex }[] {
  return [certRegisterCalldata(config.certRegistrar, label, skills.join(","))];
}

/** Tell the room server about the new cert; it verifies it in ENS before storing. Retries while its RPC catches up. */
export async function postCert(certName: string, address: Address, tries = 3, delayMs = 2000): Promise<void> {
  await postJson("/certs", { certName, address }, { tries, delayMs });
}
