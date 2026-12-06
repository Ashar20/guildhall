/**
 * Signed room messages (same "Guildhall" v1 domain as steers, Sepolia chain id) and the
 * room server's WebSocket protocol.
 *
 *   Apply(string room,string certName,uint256 nonce,uint64 expiry)        a certified steerer asks to join
 *   RoomControl(string room,string action,uint256 nonce,uint64 expiry)    "pause" | "resume", client or lead only
 *   Decline(string room,string certName,uint256 nonce,uint64 expiry)      a holder of the room's registrar role turns down
 *                                                                         an applicant's pending request (the approver's no)
 *
 * Presence: `hello` may carry an EIP-191 personal_sign by the wallet over helloText(room, address, at) (at = unix s);
 * the server lists the address only when that signature verifies and `at` is within HELLO_MAX_AGE_SECONDS (24 h).
 * Only EOA signatures (ECDSA) verify: smart-contract wallets (ERC-1271/6492) stay anonymous, like the EIP-712 messages.
 *
 * On the wire, bigints are strings like "123n" (the server revives them and sends them the same way).
 */
import { getAddress, isAddress, isHex, recoverTypedDataAddress, verifyMessage, type Address, type Hex, type LocalAccount, type WalletClient } from "viem";
import { MAX_EXPIRY_SECONDS, STEER_DOMAIN, type SignedSteer } from "./index.js";
import type { AcceptLead, Credit, Feedback, Release, SetEvaluator } from "./escrow.js";
import type { DevicePass, PasskeyAssertion, SessionSteer } from "./device.js";

export const ROOM_TYPES = {
  Apply: [
    { name: "room", type: "string" },
    { name: "certName", type: "string" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  RoomControl: [
    { name: "room", type: "string" },
    { name: "action", type: "string" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  Decline: [
    { name: "room", type: "string" },
    { name: "certName", type: "string" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
} as const;

export type ApplyMessage = { room: string; certName: string; nonce: bigint; expiry: bigint };
export type RoomAction = "pause" | "resume";
export type RoomControlMessage = { room: string; action: RoomAction; nonce: bigint; expiry: bigint };
export type SignedApply = { message: ApplyMessage; signature: Hex };
export type DeclineMessage = { room: string; certName: string; nonce: bigint; expiry: bigint };
export type SignedDecline = { message: DeclineMessage; signature: Hex };
export type SignedControl = { message: RoomControlMessage; signature: Hex };

type Signer = WalletClient | LocalAccount;
type Primary = keyof typeof ROOM_TYPES;

function sign(signer: Signer, chainId: number, primaryType: Primary, message: Record<string, unknown>): Promise<Hex> {
  const args = { domain: STEER_DOMAIN(chainId), types: { [primaryType]: ROOM_TYPES[primaryType] }, primaryType, message } as never;
  if (signer.type === "local") return (signer as LocalAccount).signTypedData(args);
  const client = signer as WalletClient;
  if (!client.account) throw new Error("wallet client has no account");
  return client.signTypedData({ ...(args as object), account: client.account } as never);
}

export const signApply = (s: Signer, chainId: number, m: ApplyMessage) => sign(s, chainId, "Apply", m);
export const signControl = (s: Signer, chainId: number, m: RoomControlMessage) => sign(s, chainId, "RoomControl", m);
export const signDecline = (s: Signer, chainId: number, m: DeclineMessage) => sign(s, chainId, "Decline", m);

export type RoomMsgCheck =
  | { ok: true; signer: Address }
  | { ok: false; reason: "wrong-room" | "expired" | "expiry too far" | "replayed" | "bad-signature" | "bad-action" };

type VerifyOpts = { chainId: number; room: string; seenNonce: (signer: Address, nonce: bigint) => boolean; now?: number };

async function verify(primaryType: Primary, m: { room: string; nonce: bigint; expiry: bigint }, signature: Hex, o: VerifyOpts): Promise<RoomMsgCheck> {
  const now = BigInt(Math.floor(o.now ?? Date.now() / 1000));
  if (m.room !== o.room) return { ok: false, reason: "wrong-room" };
  if (typeof m.expiry !== "bigint" || typeof m.nonce !== "bigint") return { ok: false, reason: "bad-signature" };
  if (m.expiry < now) return { ok: false, reason: "expired" };
  if (m.expiry > now + MAX_EXPIRY_SECONDS) return { ok: false, reason: "expiry too far" };
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({
      domain: STEER_DOMAIN(o.chainId),
      types: { [primaryType]: ROOM_TYPES[primaryType] },
      primaryType,
      message: m,
      signature,
    } as never);
  } catch {
    return { ok: false, reason: "bad-signature" };
  }
  if (o.seenNonce(signer, m.nonce)) return { ok: false, reason: "replayed" };
  return { ok: true, signer };
}

/** Checks room, expiry, signature and nonce; returns the signer (the applicant's wallet). */
export const verifyApply = (s: SignedApply, o: VerifyOpts) => verify("Apply", s.message, s.signature, o);

/** Checks room, expiry, signature and nonce; returns the signer. Whether the signer holds the registrar role is the caller's check. */
export const verifyDecline = (s: SignedDecline, o: VerifyOpts) => verify("Decline", s.message, s.signature, o);

/**
 * A signed hello stays good this long (24 h), so the browser signs once (on the user's click) and reuses it on
 * reloads and reconnects. Older, or more than a minute in the future, and the socket is an anonymous viewer.
 */
export const HELLO_MAX_AGE_SECONDS = 86_400;

/** The text a wallet personal_signs (EIP-191) to be listed as present in a room. */
export const helloText = (room: string, address: Address, at: number) =>
  `Guildhall presence\nroom: ${room}\naddress: ${getAddress(address)}\nat: ${at}`;

export type SignedHello = { address: Address; at: number; signature: Hex };

/** True when `signature` is `address`'s personal_sign over helloText(room, address, at) and `at` is fresh. */
export async function verifyHello(h: { address?: unknown; at?: unknown; signature?: unknown }, o: { room: string; now?: number }): Promise<boolean> {
  const now = Math.floor(o.now ?? Date.now() / 1000);
  const { address, at, signature } = h;
  if (typeof address !== "string" || !isAddress(address) || typeof signature !== "string" || !isHex(signature)) return false;
  if (typeof at !== "number" || !Number.isInteger(at) || at < now - HELLO_MAX_AGE_SECONDS || at > now + 60) return false;
  try {
    return await verifyMessage({ address, message: helloText(o.room, address, at), signature });
  } catch {
    return false;
  }
}

/** As verifyApply, and the action must be "pause" or "resume". Who may control is the caller's check. */
export function verifyControl(s: SignedControl, o: VerifyOpts): Promise<RoomMsgCheck> {
  if (s.message.action !== "pause" && s.message.action !== "resume") return Promise.resolve({ ok: false, reason: "bad-action" });
  return verify("RoomControl", s.message, s.signature, o);
}

/**
 * Every message a browser sends on WS /rooms/<name>. Escrow messages are signed with `escrowDomain`
 * (GuildEscrowRelay address, TACHI_SALT, Sepolia chain id); the server relays them.
 *   lead.accept  the invited lead's AcceptLead for the pending job (roomNode, client, leadBps from the draft)
 *   credit       the lead's Credit for one proven steer (findingId = that finding.proven's id, from the steerer's
 *                steer in this job, not already found by the agent, credited at most once); the steerer must be
 *                an approved member (their certName gets the points)
 *   release      the lead's Release (approve or reject)
 *   lead.change  the client's SetEvaluator plus the new lead's AcceptLead
 *   lead.offer   a candidate lead's AcceptLead for the funded job (the room's leadBps), kept in state
 *                as `leadOffers` until the client sends lead.change with it
 *   feedback     the client's or the lead's Feedback for the agent of the room's finished (approved or
 *                rejected) job, signed with `registryDomain` (AgentRegistry address); `uri` is the note whose
 *                keccak256 is feedback.uriHash. Once per party per job; relayed to giveFeedbackBySig.
 *   hello        presence: the wallet's address, listed only with a fresh personal_sign over helloText (at, signature);
 *                without one the socket is an anonymous viewer
 *   decline      a registrar-role holder's signed Decline of a pending application
 *   device.pass  a device's passkey assertion over a DevicePass: starts (or replaces) the steerer's session
 *                in this room; steers then carry `session` (a SessionSteer) signed by the pass's session key
 */
export type ClientMsg =
  | { type: "hello"; address: Address; at?: number; signature?: Hex }
  | { type: "steer"; steer: SignedSteer | SessionSteer }
  | { type: "device.pass"; pass: DevicePass; assertion: PasskeyAssertion }
  | { type: "apply"; apply: SignedApply }
  | { type: "member.added"; certName: string }
  | { type: "decline"; decline: SignedDecline }
  | { type: "control"; control: SignedControl }
  | { type: "lead.accept"; leadSig: Hex; leadNonce: bigint; leadExpiry: bigint }
  | { type: "credit"; credit: Credit; sig: Hex; findingId: string }
  | { type: "release"; release: Release; sig: Hex }
  | { type: "lead.change"; setEvaluator: SetEvaluator; sig: Hex; accept: AcceptLead; leadSig: Hex }
  | { type: "lead.offer"; accept: AcceptLead; leadSig: Hex }
  | { type: "feedback"; feedback: Feedback; uri: string; sig: Hex };

type E<T extends string, P = {}> = { type: T; at: number } & P;

/** Every event the room server sends (and stores in history). */
export type ServerEvent =
  | E<"presence", { viewers: number; addresses: Address[] }>
  /** action: the message it answers, when the server knows (e.g. "feedback"). */
  | E<"error", { message: string; action?: string }>
  | E<"job.started", { jobId: string; target: string }>
  | E<"agent.thinking", { text: string }>
  | E<"agent.testing", { title: string; fn: string }>
  /**
   * id: the room's finding id (credits name it). via: proven through that cert's steer (creditable);
   * absent: the agent found it on its own. duplicateOf: a steer finding the agent had already proven in
   * this job (that finding's id): shown as "already found by the agent", not creditable.
   */
  | E<"finding.proven", { id?: string; title: string; severity: string; fn?: string; lessonId?: number; via?: string; duplicateOf?: string }>
  | E<"finding.unproven", { title: string; severity: string; lessonId?: number }>
  | E<"agent.verdict", { proven: number; critical: number }>
  | E<"agent.error", { message: string }>
  | E<"agent.paused", { by: Address }>
  | E<"agent.resumed", { by: Address }>
  | E<"control.rejected", { by?: Address; reason: string }>
  | E<"steer.blocked", { by?: Address; reason: string }>
  /** device, synced: the steer came through a device session (the device's ENS name; its passkey is synced). */
  | E<"steer.received", { by: string; text: string; device?: string; synced?: boolean }>
  /** A device session started (or replaced the steerer's previous one): "alice is now steering from laptop.alice…". */
  | E<"device.active", { by: string; device: string; synced: boolean }>
  /** A refused pass; sent to the sender only. */
  | E<"device.blocked", { reason: string }>
  | E<"steer.confirmed" | "steer.contradicted" | "steer.unverified", { by: string; claim: string; explanation: string }>
  /** agent: the agent whose playbook learned it (ids are per book); absent: the legacy playbook. */
  | E<"playbook.lesson", { id: number; rule: string; from: string; agent?: string }>
  | E<"apply.received", { certName: string; wallet: Address }>
  | E<"member.approved", { certName: string; wallet: Address; member: string }>
  /** A holder of the room's registrar role declined the application (signed Decline). */
  | E<"apply.declined", { certName: string; wallet: Address; by: Address }>
  /** A device's session ended because DeviceKeeper removed the device (or the re-check found it gone). */
  | E<"device.revoked", { by: string; device: string; reason: string }>
  /** DeviceKeeper added a device to the cert name (ms: addedAt = block time; activeFrom = when it can start a session, absent: no delay). */
  | E<"device.added", { by: string; device: string; addedAt: number; activeFrom?: number }>
  /** DeviceKeeper removed a device from the cert name (ms: removedAt = block time). */
  | E<"device.removed", { by: string; device: string; removedAt: number }>
  // Escrow (relayed). relay.failed changes no state: the same signed message can be retried.
  | E<"lead.invited", { lead: Address; client: Address }>
  /** reconciled: our tx reverted but the job exists (someone submitted the signed call first). */
  | E<"job.funded", { jobId: string; tx: string; reconciled?: true }>
  | E<"steer.credited", { certName: string; steerer: Address; points: number; findingId?: string; tx: string }>
  | E<"score.updated", { certName: string; score: number }>
  /** The on-chain credit stands; only the guild.score write failed. */
  | E<"score.failed", { certName: string; points: number; reason: string }>
  | E<"job.approved" | "job.rejected", { jobId: string; tx: string }>
  /** GuildEscrow.refundExpired after the deadline (POST /jobs/<room>/refund): the fee went back to the client. */
  | E<"job.refunded", { jobId: string; tx: string }>
  | E<"lead.changed", { lead: Address; tx: string }>
  /** Sent live only (the offer itself is in state.leadOffers for catch-up). */
  | E<"lead.offered", { lead: Address; accept: AcceptLead; leadSig: Hex }>
  /** After a job closes, the agent wrote its own ENS records (guild.jobs/findings/rating) with its own key. */
  | E<"agent.records", { agent: string; records: Record<string, string>; txs: string[] }>
  | E<"agent.records.failed", { agent: string; reason: string }>
  /** AgentRegistry.giveFeedbackBySig landed: `from` (the job's client or lead) rated agent `agentId` for `jobId`. */
  /** alreadyRated: the relay failed but the registry already records this party's rating (tx ""; score/uri are this message's). */
  | E<"agent.feedback", { agentId: string; jobId: string; from: Address; score: number; uri: string; tx: string; alreadyRated?: true }>
  /** reason "unavailable" (no relay configured) goes to the sender only. */
  /** from: the signer, on feedback failures (so each party's form knows its own). */
  | E<"relay.failed", { action: "createJob" | "credit" | "release" | "setEvaluator" | "feedback"; reason: "rpc" | "reverted" | "timeout" | "unavailable"; tx?: string; from?: Address }>;
