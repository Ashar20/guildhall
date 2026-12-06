import { decodeErrorResult, getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { VOUCH_TYPES, certRegisterCalldata, certRegistrarAbi, nameOwner, vouchDomain } from "@guildhall/ens";
import { config } from "./config";
import { postJson } from "./server";
import { SEPOLIA_CHAIN_ID } from "./wagmi";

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

/** Walk an error's cause chain for revert data, and decode it as a CertRegistrar custom error. */
function certError(e: unknown): { errorName: string; args: readonly unknown[] } | null {
  type Node = { data?: unknown; raw?: unknown; cause?: unknown };
  for (let cur = e as Node | undefined, i = 0; cur && i < 8; cur = cur.cause as Node | undefined, i++) {
    // viem's ContractFunctionRevertedError: data = the decoded error ({ errorName, args }), raw = the revert data
    const d = cur.data as { errorName?: unknown; args?: unknown } | undefined;
    if (d && typeof d === "object" && typeof d.errorName === "string") return { errorName: d.errorName, args: (d.args ?? []) as readonly unknown[] };
    for (const hex of [cur.data, cur.raw]) {
      if (typeof hex !== "string" || !hex.startsWith("0x")) continue;
      try {
        const r = decodeErrorResult({ abi: certRegistrarAbi, data: hex as Hex });
        return { errorName: r.errorName, args: (r.args ?? []) as readonly unknown[] };
      } catch { /* not ours */ }
    }
  }
  return null;
}

/** Readable text for each CertRegistrar revert (null for errors the register page never meets). */
function certErrorText(name: string, args: readonly unknown[]): string | null {
  const a = (i: number) => String(args[i] ?? "");
  switch (name) {
    case "WalletHasCert": return "This wallet already holds a certification name";
    case "InvalidLabel": return `"${a(0)}" is not a valid name: 3–32 characters, lowercase a–z, 0–9 and -`;
    case "LabelTaken": return `${a(0)}.${config.certParent} is taken`;
    case "VouchExpired": return "This vouch has expired; ask your voucher for a new link";
    case "BadVouchSig": return "The vouch signature is invalid; ask your voucher for a new link";
    case "VouchUsed": return "This vouch has already been used";
    case "VoucherHasNoCert": return "The voucher holds no certification name, so they can't vouch";
    case "VoucherNotHolder": return `The voucher no longer holds ${a(1)}.${config.certParent}, so they can't vouch`;
    case "VoucherInactive": return `The voucher's certification is not active (status "${a(1)}"), so they can't vouch`;
    case "VoucherScoreTooLow": return `The voucher's score is ${a(1)}; vouching needs a score of at least ${a(2)}`;
    case "VoucherScoreInvalid": return `The voucher's score record ("${a(1)}") is not a number, so they can't vouch`;
    case "VoucherLimitReached": return `The voucher has already used all ${a(1)} of their vouches`;
    default: return null;
  }
}

/** Readable text for a failed register tx or voucher check: CertRegistrar's custom errors are decoded (revert data or name in the message). */
export function registerErrorMessage(e: unknown): string {
  const decoded = certError(e);
  if (decoded) {
    const text = certErrorText(decoded.errorName, decoded.args);
    if (text) return text;
  }
  const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
  const all = `${msg} ${(e as Error).message}`;
  for (const name of ["WalletHasCert", "VouchExpired", "BadVouchSig", "VouchUsed", "VoucherHasNoCert", "VoucherLimitReached"]) {
    if (new RegExp(`\\b${name}\\b`).test(all)) return certErrorText(name, [])!;
  }
  return msg;
}

// ---- vouches -------------------------------------------------------------------------------------

/** A signed Vouch(label, owner, expiry) and who signed it (checked by recovering the signature on decode). */
export type Vouch = { label: string; owner: Address; expiry: bigint; voucher: Address; signature: Hex };

/** How long a vouch link stays usable. */
export const VOUCH_TTL_S = 7 * 24 * 3600;

const domain = () => vouchDomain(config.certRegistrar, SEPOLIA_CHAIN_ID);

/** The voucher signs Vouch(label, owner, now + ttl) with their wallet (EIP-712, CertRegistrar's domain). */
export async function signVouch(wallet: WalletClient, label: string, owner: Address, ttlS = VOUCH_TTL_S, nowMs = Date.now()): Promise<Vouch> {
  if (!wallet.account) throw new Error("Wallet not connected");
  const bad = labelError(label);
  if (bad) throw new Error(bad);
  if (!isAddress(owner)) throw new Error("Enter the applicant's wallet address (0x…)");
  const expiry = BigInt(Math.floor(nowMs / 1000) + ttlS);
  const message = { label, owner: getAddress(owner), expiry };
  const signature = await wallet.signTypedData({ account: wallet.account, domain: domain(), types: VOUCH_TYPES, primaryType: "Vouch", message });
  return { ...message, voucher: wallet.account.address, signature };
}

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));

/** URL-safe code for a vouch (base64url of a small JSON). */
export function encodeVouch(v: Vouch): string {
  return b64url(JSON.stringify({ l: v.label, o: v.owner, e: v.expiry.toString(), v: v.voucher, s: v.signature }));
}

/** The shareable register link for a vouch. */
export function vouchLink(v: Vouch, origin = ""): string {
  return `${origin}/register?vouch=${encodeVouch(v)}`;
}

/**
 * Parse a vouch from its code or a pasted link (`…/register?vouch=<code>`), and check that the signature
 * recovers to the voucher it names. Throws an Error with readable text otherwise.
 */
export async function decodeVouch(input: string): Promise<Vouch> {
  let code = input.trim();
  const m = code.match(/[?&]vouch=([^&#\s]+)/);
  if (m) code = decodeURIComponent(m[1]!);
  if (!code) throw new Error("Paste the vouch link your voucher sent you");
  let raw: { l?: unknown; o?: unknown; e?: unknown; v?: unknown; s?: unknown };
  try {
    raw = JSON.parse(unb64url(code));
  } catch {
    throw new Error("That is not a vouch link (could not read it)");
  }
  const { l, o, e, v, s } = raw ?? {};
  if (typeof l !== "string" || typeof o !== "string" || !isAddress(o) || typeof e !== "string" || !/^\d+$/.test(e) || typeof v !== "string" || !isAddress(v) || typeof s !== "string" || !isHex(s) || s.length !== 132) {
    throw new Error("That vouch link is incomplete or damaged");
  }
  const vouch: Vouch = { label: l, owner: getAddress(o), expiry: BigInt(e), voucher: getAddress(v), signature: s as Hex };
  const signer = await recoverTypedDataAddress({
    domain: domain(),
    types: VOUCH_TYPES,
    primaryType: "Vouch",
    message: { label: vouch.label, owner: vouch.owner, expiry: vouch.expiry },
    signature: vouch.signature,
  }).catch(() => null);
  if (!signer || !isAddressEqual(signer, vouch.voucher)) throw new Error("The vouch signature does not match its voucher (wrong link, or for another registrar)");
  return vouch;
}

/** Why `vouch` can't be used by `wallet` right now (checked again on chain), or null. */
export function vouchProblem(vouch: Vouch, wallet: Address, nowMs = Date.now()): string | null {
  if (!isAddressEqual(vouch.owner, wallet)) return `This vouch is for wallet ${vouch.owner}; connect that wallet to use it`;
  if (labelError(vouch.label)) return `This vouch is for "${vouch.label}", which is not a valid name`;
  if (BigInt(Math.floor(nowMs / 1000)) > vouch.expiry) return certErrorText("VouchExpired", [])!;
  return null;
}

/** Whether `voucher` may vouch now (CertRegistrar.checkVoucher): their cert label, or the readable reason they can't. */
export async function voucherStanding(c: PublicClient, voucher: Address): Promise<{ ok: true; label: string } | { ok: false; error: string }> {
  try {
    const label = await c.readContract({ address: config.certRegistrar, abi: certRegistrarAbi, functionName: "checkVoucher", args: [voucher] });
    return { ok: true, label };
  } catch (e) {
    return { ok: false, error: registerErrorMessage(e) };
  }
}

/** The registrar's vouch rules (MIN_VOUCH_SCORE, MAX_VOUCHES) and how many vouches `voucher` has spent. */
export async function vouchRules(c: PublicClient, voucher?: Address): Promise<{ minScore: bigint; maxVouches: bigint; used: bigint | null }> {
  const read = (functionName: "MIN_VOUCH_SCORE" | "MAX_VOUCHES") => c.readContract({ address: config.certRegistrar, abi: certRegistrarAbi, functionName });
  const [minScore, maxVouches, used] = await Promise.all([
    read("MIN_VOUCH_SCORE"),
    read("MAX_VOUCHES"),
    voucher ? c.readContract({ address: config.certRegistrar, abi: certRegistrarAbi, functionName: "vouchesBy", args: [voucher] }) : null,
  ]);
  return { minScore, maxVouches, used };
}

/**
 * One CertRegistrar.register call: it checks the vouch, mints the name to the sender and writes addr,
 * guild.skills, guild.score=0, guild.status=active and guild.vouchedBy. `wallet` is the sender (the
 * contract mints to msg.sender), so it must be the vouch's owner, and `label` its label.
 */
export function registerTxs(label: string, wallet: Address, skills: string[], vouch: Pick<Vouch, "label" | "owner" | "expiry" | "signature">): { to: Address; data: Hex }[] {
  if (vouch.label !== label) throw new Error(`The vouch is for "${vouch.label}", not "${label}"`);
  if (!isAddressEqual(vouch.owner, wallet)) throw new Error(`The vouch is for wallet ${vouch.owner}, not ${wallet}`);
  return [certRegisterCalldata(config.certRegistrar, label, skills.join(","), vouch.expiry, vouch.signature)];
}

/** Tell the room server about the new cert; it verifies it in ENS before storing. Retries while its RPC catches up. */
export async function postCert(certName: string, address: Address, tries = 3, delayMs = 2000): Promise<void> {
  await postJson("/certs", { certName, address }, { tries, delayMs });
}
