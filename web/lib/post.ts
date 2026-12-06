import { bytesToBigInt, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { namehash, normalize } from "viem/ens";
import {
  ROOM_KEYS,
  meets,
  memberRegistryCalldata,
  predictProxy,
  readCertification,
  roomOpenCalldata,
  roomResolverCalldata,
  userRegistrySalt,
  type Call,
} from "@guildhall/ens";
import type { CreateJobReq, PermitSig } from "@guildhall/steer";
import { config } from "./config";
import { ServerError, getJson, postJson } from "./server";
import type { WalletSigner } from "./wallet-signer";

/** The escrow's payout terms, read on chain through the room server (GET /escrow/terms). */
export type EscrowTerms = { token: Address; platformBps: number; steererBps: number };

export const fetchEscrowTerms = () => getJson<EscrowTerms>("/escrow/terms");

const pct = (bps: number) => bps / 100;
const ownerPct = (t: EscrowTerms) => 100 - pct(t.platformBps) - pct(t.steererBps);

/** The room's guild.split record; the owner's share is what the platform and steerers leave. */
export const splitRecord = (t: EscrowTerms) => `owner=${ownerPct(t)},steerers=${pct(t.steererBps)},platform=${pct(t.platformBps)}`;

/** The split as the post form shows it; the lead's fee comes out of the owner's share. */
export const splitText = (t: EscrowTerms, leadFeePct: number) =>
  `Agent owner ${ownerPct(t)}% (the lead's ${leadFeePct}% fee comes out of it) · steerers ${pct(t.steererBps)}% · platform ${pct(t.platformBps)}%`;

export const LEAD_FEE_PCT = { default: 5, max: 10 };
export const DEFAULT_DEADLINE_HOURS = 24;
/** TestUSD decimals. */
export const USD_DECIMALS = 6;

/** "src/demo/VulnerableVault.sol" at `now` (ms) -> "vulnerablevault-k3f9": the file name plus 4 base-36 digits of the time. */
export function roomSlug(target: string, now: number): string {
  const file = (target.split("/").pop() ?? "").replace(/\.sol$/i, "").toLowerCase();
  // Runs of anything else become one "-", so the slug never has "--" (labelError).
  const base = file.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 27).replace(/-+$/, "") || "room";
  const suffix = Math.floor(now / 1000).toString(36).slice(-4).padStart(4, "0");
  return `${base}-${suffix}`;
}

export const roomNameOf = (slug: string) => `${slug}.${config.roomsParent}`;

/** "certified:security" or "certified:security+score>=5" (parseRequirement's format). */
export const requirement = (skill: string, minScore: number) => `certified:${skill}${minScore > 0 ? `+score>=${minScore}` : ""}`;

export type RoomRulesInput = { target: string; steer: string; split: string; escrow: Address; evaluate?: string };

/**
 * The three Sepolia txs, in order, all sent by the client's wallet:
 *  1. deploy the room's member registry (client = admin + registrar) through VerifiableFactory;
 *  2. deploy the room's member resolver (client = admin), where every member's address record goes
 *     (predictProxy(client, roomResolverSalt(room)): anyone can compute it from the room's holder);
 *  3. RoomRegistrar.open(slug, memberRegistry, guild.* records), which mints <slug>.<roomsParent> to the client.
 * Tx 3 names the registry's predicted address (deterministic per client and room), so all are built up front.
 */
export async function roomTxs(slug: string, client: Address, rules: RoomRulesInput, c: PublicClient): Promise<Call[]> {
  const room = roomNameOf(slug);
  const members = await predictProxy(client, userRegistrySalt(room), c);
  const records: [string, string][] = [
    [ROOM_KEYS.view, "public"],
    [ROOM_KEYS.join, "invite"],
    [ROOM_KEYS.steer, rules.steer],
    [ROOM_KEYS.evaluate, rules.evaluate ?? rules.steer],
    [ROOM_KEYS.split, rules.split],
    [ROOM_KEYS.target, rules.target],
    [ROOM_KEYS.escrow, rules.escrow],
  ];
  return [memberRegistryCalldata(room, client), roomResolverCalldata(room, client), roomOpenCalldata(config.roomRegistrar, slug, members, records)];
}

export type LeadCheck = { ok: true; address: Address; certName: string } | { ok: false; error: string };

/** The certification the room server recorded for a wallet (POST /certs), or null. */
export async function fetchCertName(address: Address): Promise<string | null> {
  try {
    return (await getJson<{ certName: string }>(`/certs/${address}`)).certName;
  } catch (e) {
    if (e instanceof ServerError && e.status === 404) return null;
    throw e;
  }
}

/**
 * The lead: an ENS name that resolves to a wallet other than the client's and the agent owner's, whose
 * certification (the name itself if it is a cert name, else the one the room server recorded for that
 * wallet) is active and meets the room's skill and score floor.
 */
export async function checkLead(
  c: PublicClient,
  q: { name: string; client: Address; agentOwner?: Address; skill: string; minScore: number },
  certNameFor: (a: Address) => Promise<string | null> = fetchCertName,
): Promise<LeadCheck> {
  let name: string;
  try {
    name = normalize(q.name);
  } catch {
    return { ok: false, error: "Not a valid ENS name" };
  }
  const resolved = await c.getEnsAddress({ name }).catch(() => null);
  if (!resolved) return { ok: false, error: `${name} doesn't resolve to an address` };
  const address = getAddress(resolved);
  if (address === getAddress(q.client)) return { ok: false, error: "The lead can't be you" };
  if (q.agentOwner && address === getAddress(q.agentOwner)) return { ok: false, error: "The lead can't be the agent's owner" };
  const certName = name.endsWith(`.${config.certParent}`) ? name : await certNameFor(address);
  const cert = certName ? await readCertification(c, certName, address) : null;
  if (!certName || !meets(cert, { skill: q.skill, minScore: q.minScore })) {
    return { ok: false, error: `${name} needs an active ${q.skill} certification${q.minScore > 0 ? ` with score ≥ ${q.minScore}` : ""}` };
  }
  return { ok: true, address, certName };
}

/** Escrow nonces: one space per signer, shared by every message type, so each signature gets a fresh random 256-bit nonce. */
export const randomNonce = (): bigint => bytesToBigInt(crypto.getRandomValues(new Uint8Array(32)));

/** From GET /permit/:address. `pending`: the room where this client already has a draft waiting for its lead, or null. */
export type PermitContext = { token: Address; spender: Address; nonce: bigint; pending?: string | null };
/** Shown instead of posting while the client has an unfunded draft (its permit would share the token nonce). */
export const PENDING_DRAFT_ERROR = "You already have a task waiting for its lead to accept. Wait for it to be funded or to expire first.";
export type Draft = { req: CreateJobReq; clientSig: Hex; permit: PermitSig };

/**
 * The client's CreateJob (to GuildEscrowRelay) and TestUSD permit (to GuildEscrow, over the token's
 * current nonce). Both expire at the job deadline: the lead must accept before then.
 */
export async function draftJob(
  signer: Pick<WalletSigner, "signCreateJob" | "signPermit">,
  d: { room: string; client: Address; agentOwner: Address; lead: Address; amount: bigint; leadBps: number; deadline: bigint; permit: PermitContext },
): Promise<Draft> {
  const req: CreateJobReq = {
    agentOwner: d.agentOwner,
    evaluator: d.lead,
    amount: d.amount,
    deadline: d.deadline,
    roomNode: namehash(normalize(d.room)),
    leadBps: d.leadBps,
    nonce: randomNonce(),
    expiry: d.deadline,
  };
  const clientSig = await signer.signCreateJob(req);
  const permit = await signer.signPermit({ owner: d.client, spender: d.permit.spender, value: d.amount, nonce: d.permit.nonce, deadline: d.deadline });
  return { req, clientSig, permit };
}

// ---- room server ----

/** jobs / scoreSum: AgentRegistry feedback count and score sum, when the room server could read them. */
export type AgentEntry = { agentId: bigint; owner: Address; ensName: string; capability: string; endpoint: string; jobs?: number; scoreSum?: number };

/** An agent as the post form lists it: its name, and its average rating when the server sent one. */
export function agentLabel(a: AgentEntry): string {
  if (a.jobs === undefined || a.scoreSum === undefined) return a.ensName;
  if (a.jobs === 0) return `${a.ensName} · no ratings yet`;
  const avg = Math.round(a.scoreSum / a.jobs);
  return `${a.ensName} · avg ${avg > 0 ? "+" : avg < 0 ? "\u2212" : ""}${Math.abs(avg)} · ${a.jobs} rating${a.jobs === 1 ? "" : "s"}`;
}
/** One agent in GET /fleet: its place in the tree, ratings, what it reports on ENS, and the steerers whose lessons it carries. */
export type FleetEntry = {
  agentId: bigint; ensName: string; owner: Address; capability: string; generation: number; parent: string | null;
  status: "active" | "retired" | "unknown"; jobs?: number; scoreSum?: number;
  selfReported: { jobs: number | null; findings: number | null; rating: number | null };
  payment: { chainId: bigint; token: Address }[] | null; resolver: Address | null;
  teachers: { certName: string; lessons: number; inherited: number }[];
};
export const fetchFleet = () => getJson<FleetEntry[]>("/fleet");

/** GET /fleet/account: the Bloxchain account governing the fleet. 404 (ServerError) when the room server has none. */
/** A time-locked request waiting for the owner (agent/src/blox.ts PendingRequest). */
export type PendingRequest = {
  txId: bigint; requester: Address; target: Address; value: bigint; releaseTime: bigint;
  /** "native transfer", the signature the account registered for the selector, or the bare selector. */
  selector: Hex; fn: string; args: string;
  /**
   * False: not what the fleet files (an ENS setup step that differs from the planned one, or any unknown call): shown
   * with a warning and its full decoded call. Absent from older servers.
   */
  planned?: boolean;
  /** The full call, nothing clipped, nested calls (a multicall's inner calls) decoded (agent/src/decode-call.ts). */
  decoded?: DecodedCall;
  /** The ENS setup stage and child, when the request is one (agent/src/blox.ts SetupMatch). */
  setup?: { stage: string; child?: string; planned: boolean; what: string };
};
export type DecodedArg = { name: string; type: string; value: string; call?: DecodedCall; calls?: DecodedCall[] };
export type DecodedCall = { fn: string; args: DecodedArg[]; raw?: Hex };
export type FleetAccount = {
  address: Address; owner: Address; broadcasters: Address[]; bot: Address; timeLockSec: number;
  balance: bigint; whitelisted: number;
  held: { txId: bigint; to: Address; value: bigint; releaseTime: bigint }[];
  /** Absent from servers older than the owner relay: the panel falls back to `held`. */
  pending?: PendingRequest[];
  /** The server relays owner-signed approvals (POST /fleet/account/meta-tx). */
  ownerRelay?: boolean;
};
export const fetchFleetAccount = () => getJson<FleetAccount>("/fleet/account");

/** "+75", "\u221220", "0": signed with the Unicode minus. */
export const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "\u2212" : ""}${Math.abs(n)}`;

export type RoomStatus = "awaiting-lead" | "expired" | "in-progress" | "approved" | "rejected" | "refunded" | "open";
export type RoomCard = { name: string; target?: string; client: Address; lead?: Address; reward?: bigint; status: RoomStatus; jobId?: string };

export const fetchTargets = () => getJson<string[]>("/targets");
/** AgentRegistry entries; with a capability, only the agents the room server discovers for it. */
export const fetchAgents = (capability?: string) =>
  getJson<AgentEntry[]>(capability ? `/agents?capability=${encodeURIComponent(capability)}` : "/agents");
export const fetchRooms = () => getJson<RoomCard[]>("/rooms");
export const fetchPermit = (owner: Address) => getJson<PermitContext>(`/permit/${owner}`);
export const requestFaucet = (address: Address) => postJson<{ tx: string; amount: bigint }>("/faucet", { address });
/** The server checks in ENS that the client owns the room; retried while its RPC catches up with the open tx. */
export const postDraft = (room: string, draft: Draft, client: Address) => postJson("/jobs/draft", { room, ...draft, client }, { tries: 3 });
