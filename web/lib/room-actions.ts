/**
 * What the room page's buttons send: Sepolia wallet txs (member mint, hand-off) and the signed
 * escrow messages for the room server. Every escrow message gets a fresh random 256-bit nonce
 * (the relay's timeout reconciliation depends on it).
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { namehash, normalize } from "viem/ens";
import {
  ROLE_SET_ADDRESS,
  deployResolverCalldata,
  grantRegistrarCalldata,
  grantResolverRolesCalldata,
  memberName,
  memberRegistryOf,
  predictProxy,
  registerSubnameCalldata,
  resolverSalt,
  revokeRegistrarCalldata,
  resolverAbi,
  revokeResolverRolesCalldata,
  roomResolverOf,
  setAddrCalldata,
  type Call,
} from "@guildhall/ens";
import { buildFeedback, findingIdHash, type AcceptLead, type Credit, type Feedback, type Release, type ServerEvent, type SetEvaluator } from "@guildhall/steer";
import { randomNonce, type AgentEntry } from "./post";
import { WrongChain } from "./wallet-signer";
import { SEPOLIA_CHAIN_ID } from "./wagmi";
import type { FinishedJob, RoomSnapshot } from "./room-client";

/** How long a signed room or escrow message stays valid (the server caps room messages at 600 s). */
export const MESSAGE_TTL_S = 300;
/** A candidate lead's offer waits for the client; the server accepts up to a day. */
export const OFFER_TTL_S = 3600;

const nowS = () => Math.floor(Date.now() / 1000);
export const expiryIn = (s: number) => BigInt(nowS() + s);

/** Credit points from a finding's severity: low 1, medium 2, high/critical 3. */
export function pointsFor(severity: string): 1 | 2 | 3 {
  const s = severity.toLowerCase();
  if (s === "high" || s === "critical") return 3;
  if (s === "medium") return 2;
  return 1;
}

/** A pending draft whose request or permit has expired can never be funded. */
export const draftExpired = (p: NonNullable<RoomSnapshot["pending"]>, at = nowS()) =>
  p.req.expiry <= BigInt(at) || p.permit.deadline <= BigInt(at);

async function registryOf(room: string, c: PublicClient): Promise<Address> {
  const registry = await memberRegistryOf(room, c);
  if (!registry) throw new Error(`${room} has no member registry`);
  return registry;
}

/**
 * Approve = mint `<label>.<room>` (label = the applicant's cert label) to the applicant in the room's
 * member registry, with its address record pointing at the applicant (membership = the name resolves
 * to the wallet). Records go in the room's member resolver (deployed by the client at room creation;
 * the approver holds ROLE_SET_ADDRESS there: the client as admin, a lead from the hand-off):
 *   register, setAddress
 * Rooms opened before room resolvers existed keep the old path: the approver's own PermissionedResolver,
 * one per account, deployed by the first approval:
 *   [deploy resolver (first time only)], register, setAddress
 */
export async function memberMintTxs(room: string, certName: string, applicant: Address, approver: Address, c: PublicClient): Promise<Call[]> {
  const registry = await registryOf(room, c);
  const label = normalize(certName).split(".")[0]!;
  const member = memberName(room, certName);
  const shared = await roomResolverOf(room, c);
  // No token roles for the holder (registerSubnameCalldata's default roles = 0): nobody can repoint the
  // name's resolver away from the room's, where only the client and the current lead write addresses.
  if (shared) return [registerSubnameCalldata(registry, label, applicant, shared, { roles: 0n }), setAddrCalldata(shared, member, applicant)];
  const resolver = await predictProxy(approver, resolverSalt(approver), c);
  const code = await c.getCode({ address: resolver }).catch(() => undefined);
  return [
    ...(code && code !== "0x" ? [] : [deployResolverCalldata(approver)]),
    registerSubnameCalldata(registry, label, applicant, resolver),
    setAddrCalldata(resolver, member, applicant),
  ];
}

/**
 * Hand decisions to the lead: ROLE_SET_ADDRESS on the room's member resolver, then ROLE_REGISTRAR on the
 * member registry (registrar last, so holding it implies both). Take back: revoke the resolver role first,
 * then the registrar (until the second lands the lead still shows as holding, so [Take back] stays to
 * retry). Rooms without a room resolver: the registrar role only, as before.
 */
export async function handOffTxs(room: string, lead: Address, c: PublicClient): Promise<Call[]> {
  const [registry, resolver] = await Promise.all([registryOf(room, c), roomResolverOf(room, c)]);
  return [...(resolver ? [grantResolverRolesCalldata(resolver, ROLE_SET_ADDRESS, lead)] : []), grantRegistrarCalldata(registry, lead)];
}
/**
 * Whether `lead` holds any decision role to take back: ROLE_REGISTRAR (`approves`, cached), or, in a room
 * with its own member resolver, ROLE_SET_ADDRESS there (left over by a half-done hand-off or take-back).
 */
export async function holdsLeadRoles(room: string, lead: Address, approves: boolean, c: PublicClient): Promise<boolean> {
  if (approves) return true;
  const resolver = await roomResolverOf(room, c);
  if (!resolver) return false;
  return c.readContract({ address: resolver, abi: resolverAbi, functionName: "hasRootRoles", args: [ROLE_SET_ADDRESS, lead] });
}
export async function takeBackTxs(room: string, lead: Address, c: PublicClient): Promise<Call[]> {
  const [registry, resolver] = await Promise.all([registryOf(room, c), roomResolverOf(room, c)]);
  return [...(resolver ? [revokeResolverRolesCalldata(resolver, ROLE_SET_ADDRESS, lead)] : []), revokeRegistrarCalldata(registry, lead)];
}

/**
 * Sends txs one by one from the wallet, waiting for each receipt; resolves with their hashes. Off
 * Sepolia it throws WrongChain before sending.
 */
export async function sendTxs(wallet: WalletClient | undefined, chainId: number | undefined, txs: Call[], c: PublicClient, onStep?: (i: number) => void): Promise<Hex[]> {
  if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
  if (!wallet?.account) throw new Error("Wallet not connected");
  const hashes: Hex[] = [];
  for (const [i, tx] of txs.entries()) {
    onStep?.(i);
    const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: tx.to, data: tx.data });
    const receipt = await c.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Transaction reverted (${hash})`);
    hashes.push(hash);
  }
  return hashes;
}

// ---- escrow messages ----

/** The invited lead's AcceptLead for the pending draft. */
export const leadAccept = (room: RoomSnapshot): AcceptLead => {
  const p = room.pending!;
  return { roomNode: p.roomNode, client: room.client!, leadBps: p.req.leadBps, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) };
};

/** A replacement lead's AcceptLead for the funded job (the room's lead fee). */
export const leadOffer = (room: RoomSnapshot): AcceptLead => ({
  roomNode: namehash(normalize(room.name)), client: room.client!, leadBps: room.leadBps!, nonce: randomNonce(), expiry: expiryIn(OFFER_TTL_S),
});

export const setEvaluatorMsg = (jobId: string, evaluator: Address): SetEvaluator => ({ jobId: BigInt(jobId), evaluator, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) });
/** The lead's Credit for one proven finding (`findingId`: the server's id, e.g. "J12-1"; signed as its keccak256). */
export const creditMsg = (jobId: string, steerer: Address, points: number, findingId: string): Credit => ({
  jobId: BigInt(jobId), steerer, points, findingId: findingIdHash(findingId), nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S),
});
export const releaseMsg = (jobId: string, approve: boolean): Release => ({ jobId: BigInt(jobId), approve, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) });

// ---- agent feedback (AgentRegistry.giveFeedbackBySig, relayed by the room server) ----

/** The rating form's 1–5 stars on AgentRegistry's -100..100 scale: 3 stars is neutral (0). */
export const STAR_SCORES = [-100, -50, 0, 50, 100] as const;
export function scoreForStars(stars: number): number {
  const s = STAR_SCORES[stars - 1];
  if (s === undefined || !Number.isInteger(stars)) throw new Error(`stars must be 1..5 (got ${stars})`);
  return s;
}
/** The nearest star count for a registry score (any -100..100 value, e.g. one given outside this app). */
export const starsForScore = (score: number) => Math.min(5, Math.max(1, Math.round(score / 50) + 3));

/** A Feedback for the agent of a finished job; the trimmed note is the uri (its keccak256 is signed). */
export function feedbackMsg(agentId: bigint, jobId: string, score: number, note: string): { feedback: Feedback; uri: string } {
  const uri = note.trim();
  return { feedback: buildFeedback({ agentId, jobId: BigInt(jobId), score, uri, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) }), uri };
}

/**
 * The room's latest approved/rejected job and its lead at release: the server's `finished`, or for rooms
 * released before it recorded one, the last job.approved/job.rejected in the feed and the current lead
 * (the server applies the same fallback). A refund after it means there is nothing to rate.
 */
export function finishedJob(live: RoomSnapshot, feed: ServerEvent[]): FinishedJob | null {
  if (live.finished) return live.finished;
  type Closed = Extract<ServerEvent, { type: "job.approved" | "job.rejected" | "job.refunded" }>;
  const e = [...feed].reverse().find((x): x is Closed => x.type === "job.approved" || x.type === "job.rejected" || x.type === "job.refunded");
  if (!e || e.type === "job.refunded" || !live.evaluator) return null;
  return { jobId: e.jobId, lead: live.evaluator, outcome: e.type === "job.approved" ? "approved" : "rejected", ...(live.agentOwner ? { agentOwner: live.agentOwner } : {}) };
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The job `me` may still rate: the room's finished job, when no job runs, me is its client or lead and hasn't
 * rated it; with the agent owner whose agent it rates (the finished job's, else the room's, as the server does).
 */
export function rateable(live: RoomSnapshot, feed: ServerEvent[], me: Address | undefined): { jobId: string; agentOwner?: Address } | null {
  if (!me || live.jobId) return null;
  const done = finishedJob(live, feed);
  if (!done || (!same(me, live.client) && !same(me, done.lead))) return null;
  if ((live.feedback ?? []).some((f) => f.jobId === done.jobId && same(f.from, me))) return null;
  const agentOwner = done.agentOwner ?? live.agentOwner;
  return { jobId: done.jobId, ...(agentOwner ? { agentOwner } : {}) };
}

/** The registry entry the job hired: owned by the job's agent owner. */
export const agentFor = (agents: AgentEntry[], owner: string | undefined) => (owner ? agents.find((a) => same(a.owner, owner)) : undefined);
