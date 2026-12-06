/**
 * Guildhall room server (factory; `server.ts` is the entrypoint that wires real deps).
 *
 *   GET  /targets                 audit targets (contracts/src/demo/*.sol)
 *   GET  /rooms/<ens-name>/state  RoomState for catch-up: history, applications, pending, paused, presence
 *   POST /jobs { room, jobId, target }   admin only (Authorization: Bearer ADMIN_TOKEN; disabled without one):
 *                                 start an un-escrowed audit (target must be in GET /targets). Refused for a
 *                                 room with a client or a pending draft (escrowed rooms start jobs only by
 *                                 funding) and while an audit runs in the room.
 *   POST /jobs/<room>/refund      after the job's deadline, relays GuildEscrow.refundExpired(jobId) (anyone may
 *                                 call it on chain; the funds go only to the job's client). No signature.
 *   POST /jobs/draft { room, req, clientSig, permit, client? }   a client's signed CreateJob + permit;
 *                                 stored as `pending` until the named lead accepts (event lead.invited).
 *                                 The signer must own the room name in ENS (ENSv2 registry holder).
 *                                 With an agent registry configured the draft's agentOwner must be a registered agent
 *                                 (400 otherwise) whose name's ENS records carry the ENSIP-25 agent-registration record
 *                                 for that registry entry (400 "<name> is not verified by its ENS records"; anyone can
 *                                 register any name, only the name's records prove it); its ENS profile is read fresh: a retired agent takes no new jobs (400),
 *                                 an unreadable profile is 502, and (with a relay, for the escrow token) the agent must
 *                                 list that token on Tachi in its ENS payment preference (400). The room records the
 *                                 agent's name (RoomState.agentName); its audits and lessons use that agent's playbook.
 *   POST /certs { certName, address }   record a wallet's certification after checking in ENS that
 *                                 certName is <label>.CERT_PARENT and resolves to address (readCertification)
 *   GET  /certs/<address>         the certification recorded for a wallet, or 404
 *   GET  /rooms                   posted rooms for the home list: { name, target, client, lead, reward, status, jobId? }
 *   GET  /agents[?capability=]    AgentRegistry entries on Tachi, optionally only one capability ([] when no registry is configured).
 *                                 Each entry gains { jobs, scoreSum } (feedback count and score sum, AgentRegistry.agents)
 *                                 read through the relay, cached 30 s per agent; a read slower than 1 s or failing omits them.
 *                                 Agents whose ENS profile says status "retired" are omitted (profile read cached 30 s;
 *                                 a read that fails keeps the agent).
 *   GET  /fleet                   every registry agent joined with its ENS profile and reputation, for the fleet page:
 *                                 { agentId, ensName, owner, capability, generation, parent, status, jobs?, scoreSum?,
 *                                 selfReported: { jobs, findings, rating } (the agent's own ENS records), payment, resolver,
 *                                 teachers: [{ certName, lessons, inherited }] (steerers behind its playbook; inherited =
 *                                 lessons copied from its parent) }, sorted by generation then agentId. A profile read that
 *                                 fails or takes over 1 s gives status "unknown" with null fields; teachers come from disk.
 *                                 [] without a registry; 502 when the registry read fails.
 *   GET  /fleet/account           the Bloxchain account governing the fleet: { address, owner, broadcasters, bot, timeLockSec,
 *                                 balance, whitelisted, held[], pending[], ownerRelay }, cached 30 s; 404 without deps.fleetAccount, 502 when the read fails.
 *                                 Each pending[] entry has `planned` (exactly the setup step the fleet files for a known child, or
 *                                 a native transfer), `decoded` (the full call, inner calls decoded) and `setup` (ENS stage, child).
 *   POST /fleet/account/meta-tx[/prepare]  the owner's browser-signed approve/cancel, checked and relayed (agent/src/owner-relay.ts).
 *   GET  /escrow/terms           { token, platformBps, steererBps }: GuildEscrow's immutable terms (503 without a relay)
 *   GET  /stats                   read-only landing numbers over posted rooms: { rooms, open, paidOut, steerers,
 *                                 proven, credited, agents, lastRun? }; lastRun = the latest paid-out job with
 *                                 the tx hashes its history/findings recorded (fundTx, creditTx, releaseTx; each
 *                                 omitted when absent). agents: the registry count, cached 30 s; when the registry
 *                                 is absent, unreadable or slower than 1 s, the last known count (0 at first).
 *   POST /faucet { address }      relays TestUSD.mint(address, FAUCET_CAP). Guarded, since it spends the relay
 *                                 key and shares its send queue with escrow txs: one mint in flight at a time
 *                                 (an escrow tx waits behind at most one mint), at most `perHour` mints, a
 *                                 per-address cooldown kept in the store, and no mint to a wallet that already
 *                                 holds FAUCET_CAP.
 *   GET  /playbook[?agent=<ens>]  the agent's lessons: { id, rule, taughtBy (the steerer's cert name), jobId, status, hits };
 *                                 with ?agent= that agent's own playbook, without it the legacy one
 *   GET  /permit/<address>        { token, spender, nonce, pending } for signing the TestUSD permit of a draft;
 *                                 pending = the room where this client already has an unfunded draft, or null
 *   WS   /rooms/<ens-name>        live feed; ClientMsg in, ServerEvent out (see @guildhall/steer room.ts)
 *
 * Presence: `hello` lists the wallet's address only with its EIP-191 personal_sign over helloText(room, address, at),
 * `at` within HELLO_MAX_AGE_SECONDS (24 h, so the browser signs once on the user's click and reuses it), at most 60 s
 * ahead; an unsigned, stale or foreign hello (and a wallet-less socket) is an anonymous viewer, counted in
 * presence.viewers but not listed in addresses (a bad hello un-lists that socket and gets error { action: "hello" }).
 * Presence is broadcast only when the listing changes (and on connect/close).
 *
 * Applications: `apply` (signed Apply) adds a pending one (apply.received); `member.added` approves after the member
 * name resolves (member.approved); `decline` (signed Decline) from a holder of ROLE_REGISTRAR on the room's member
 * registry (the client, or a lead after the hand-off; canApproveMembers, read fresh) marks the latest pending
 * application for that cert name "declined" (one declined row per cert name), persists it and broadcasts
 * apply.declined { certName, wallet, by }. Refused when the cert's member name already resolves ("already a member").
 * A declined cert name can't apply again until the room starts a new job (declinedFor = the job id at the decline).
 *
 * Restarts: the store persists, besides rooms, certs and faucet cooldowns, the faucet's hourly window (recent mints),
 * the score writer's last-written floor (1 h, when server.ts wires it), live device sessions and retired session keys,
 * and the replay guards (nonces of steers, session steers, Apply, Decline, RoomControl) until their message expires;
 * expired or malformed entries are dropped on load, and at startup sessions whose job ended are dropped and every
 * restored session is re-read from ENS on its first steer (DeviceKeeper events missed while down).
 *
 * Escrow decisions (lead.accept, credit, release, lead.change) are signed by users and relayed to
 * GuildEscrowRelay; agent feedback (feedback) is signed by the finished job's client or lead and relayed
 * to AgentRegistry.giveFeedbackBySig. The server checks each signer's role first (so junk never reaches the chain),
 * but the contract re-checks everything: the server delivers, it never decides. A relay failure is
 * broadcast as relay.failed and changes no state, so the same signed message can be retried.
 *
 * A steer must pass: EIP-712 signature, text hash, expiry, nonce, room, live ENS role (certification
 * resolves to the signer and meets the room's skill/score), AND membership (alice.<room> resolves to the
 * signer). Role and membership reads are cached ≤ 30 s; `member.added` drops the cache for that member
 * so an approval counts on the very next steer. The client, the lead and the agent owner can't steer or
 * apply. Each member may steer once per `steerIntervalMs` (each steer is an LLM call and a forge run).
 * Rejections before the steer is accepted go to the sender only, never into history.
 *
 * Steer devices (deps.devices, DeviceKeeper on Sepolia). A device is a passkey registered as a subname of the
 * steerer's cert name (`laptop.alice.certified.guildhall.eth`). `device.pass` carries the passkey's WebAuthn
 * assertion over a pass (certName, room, jobId, device, session public key, expiry ≤ 4 h). The pass is refused
 * (device.blocked, sender only) unless: certName is directly under CERT_PARENT and the device is
 * `<label>.<certName>`; the room and the room's current job match; the device exists in the cert's device
 * registry and is held by the cert name's holder (its address); its rpId is the configured one; the assertion
 * verifies (challenge, origin, rpId, user presence, the device's key, expiry); and that address passes the
 * conflict, role and member checks. An accepted pass replaces the steerer's previous session in the room (one
 * live device per steerer per room; a replaced session key can't be started again) and the room sees
 * device.active. Steers carrying `session` are checked against the stored session for room|certName: same
 * session key, not expired, same job; the device is read again, fresh (never cached; see deviceDeps), once its last check is 60 s old and the
 * session is dropped ("device revoked") when it is gone or changed hands. The session's cert name and the cert
 * name's address are then the steerer for the conflict, role, member and rate checks and for credit
 * (`steerer` on findings); steer.received carries `device` and `synced`. Session keys sign steers only, never
 * escrow, apply or control messages, and a session steer never falls back to its wallet signature. Once a cert
 * name has any device, its wallet-signed steers are refused. Without deps.devices passes and session steers are
 * refused and wallet steers work as before.
 *
 * Device events (deps.deviceEvents: deviceKeeperWatcher, viem watchContractEvent polling ~4 s on Sepolia). The cert
 * name is `<certLabel>.CERT_PARENT`. DeviceAdded drops that cert's cached device list, so its wallet steers are refused
 * at once. DeviceRemoved drops the list too and ends every live session on that device held by the event's owner:
 * the session key is retired, the room sees device.revoked { by, device, reason }, and the session's next steer gets
 * "device revoked: <device> is no longer a device of <cert>". A revocation found by the 60 s re-check takes the same
 * path (also broadcasts device.revoked). The re-check stays as the fallback for missed events and RPC hiccups.
 *
 * Two delays shape who can steer, so a stolen wallet or an injected key can't switch devices quietly. Removal
 * cooldown: when a cert name's last device is removed (DeviceRemoved, else the re-check finding it gone) its wallet
 * steers stay refused until deps.deviceRemovalCooldownS (DEVICE_REMOVAL_COOLDOWN_S, default 86400) after the
 * removal; the removal time is persisted. Activation delay: a device can't start a session until
 * deps.deviceActivationDelayS (DEVICE_ACTIVATION_DELAY_S, default 900) after it was added: the DeviceAdded block
 * time, else the time the server first saw the device, per passkey (a re-added device with a new passkey starts over;
 * persisted). Both refusals name their times. DeviceAdded and
 * DeviceRemoved are also broadcast as device.added / device.removed to every room where the cert name is an
 * approved member or has steered (room history, so late joiners catch up).
 *
 * Credits: a credit names a `finding.proven` (its id) that came from that steerer's steer in the
 * current job, was not already proven by the agent on its own (findings.ts), and was not credited
 * before. Credited finding ids are persisted with the room. The lead's Credit signs findingIdHash(id);
 * only after these checks does the relay co-sign it (CreditAttest, CREDIT_ATTESTOR_KEY), and on chain
 * GuildEscrowRelay needs both signatures and credits each finding id once.
 *
 * Rooms: only POST /jobs/draft and POST /jobs create a persisted room. A socket to any other room name
 * gets an in-memory room (presence only) that is dropped when its last socket closes.
 *
 * Bigints travel as "123n" strings, both ways.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { getAddress, isAddress, isHex, type Address, type Hex, type PublicClient } from "viem";
import { namehash, normalize } from "viem/ens";
import type { FleetAccountView } from "./fleet-account.js";
import { isOwnerRelayPath, ownerRelayRoute, type OwnerRelay } from "./owner-relay.js";
import { CERT_PARENT, TACHI_CHAIN_ID, acceptsToken, canApproveMembers, deviceKeeperAbi, agentRegistrationKey, cached, readTextFrom, isMember, readAgentProfile, type AgentProfile, meets, memberName, nameOwner, readCertification, readRoom, roleIn, splitDeviceName, type DeviceRecord, type RoomRules } from "@guildhall/ens";
import {
  MAX_FEEDBACK_URI,
  escrowDomain,
  hashFeedbackUri,
  recoverAcceptLead,
  recoverCreateJob,
  recoverCredit,
  findingIdHash,
  recoverFeedback,
  recoverRelease,
  recoverSetEvaluator,
  registryDomain,
  type AcceptLead,
  type CreateJobReq,
  type Credit,
  type Feedback,
  type PermitSig,
  type Release,
  type SetEvaluator,
  flagsOf,
  verifyApply,
  verifyControl,
  verifyDecline,
  verifyHello,
  verifyPass,
  verifySessionSteer,
  verifySteer,
  type DevicePass,
  type PasskeyAssertion,
  type SessionSteer,
  type SignedApply,
  type SignedControl,
  type SignedDecline,
  type SignedSteer,
} from "@guildhall/steer";
import { audit, checkSteer, type Emit, type Finding, type SteerVerdict, type WaitIfPaused } from "./audit.js";
import { addLesson, loadPlaybook, teachersOf, type Lesson } from "./playbook.js";
import { isTarget, listTargets } from "./targets.js";
import type { DeviceSession, FinishedJob, LeadOffer, PendingJob, ProvenFinding, RoomEvent, RoomState, Store } from "./store.js";
import { findingKey } from "./findings.js";
import type { AgentRecordWriter } from "./agent-records.js";
import { FAUCET_CAP, RelayError, type EscrowRelay, type EscrowTerms, type Reputation } from "./relay.js";
import type { AgentDirectory } from "./agents.js";
import { isPoints, type ScoreWriter } from "./scores.js";

/** The server always passes waitIfPaused, so a runner can rely on it. */
export type AgentRunner = {
  audit: (jobId: string, target: string, emit: Emit, waitIfPaused: WaitIfPaused, agentName?: string) => Promise<Finding[]>;
  checkSteer: (jobId: string, target: string, text: string, n: number, emit: Emit, waitIfPaused: WaitIfPaused, agentName?: string) => Promise<SteerVerdict>;
  addLesson: typeof addLesson;
};

export type RoomServerDeps = {
  ens: PublicClient;
  store: Store;
  /** Relays signed escrow decisions. Absent: those flows reply relay.failed { reason: "unavailable" }. */
  relay?: EscrowRelay;
  /** Writes guild.score after a credit. Absent: credits still relay, then score.failed. */
  scores?: ScoreWriter;
  /** Writes an agent's own guild.jobs/findings/rating after a job closes. Absent: agent.records.failed { unavailable }. */
  agentRecords?: AgentRecordWriter;
  /** GuildEscrowRelay deployment, for the EIP-712 domain the escrow signatures use. Absent: drafts get 503. */
  escrow?: { relay: Address; salt: Hex; chainId: number };
  /** AgentRegistry deployment, for the EIP-712 domain of feedback. Absent: feedback replies relay.failed { unavailable }. */
  registry?: { address: Address; salt: Hex; chainId: number };
  /** Milliseconds, like Date.now. */
  now?: () => number;
  chainId?: number;
  /** The audit agent; tests inject a fake so no LLM or forge runs. */
  agent?: AgentRunner;
  /** AgentRegistry reader (Tachi logs). Absent: GET /agents is an empty list. */
  agents?: AgentDirectory;
  /** Faucet limits. Defaults: 24 h per address, 30 mints per hour overall. */
  faucet?: { cooldownMs?: number; perHour?: number };
  /** The agent's lessons. Default: playbook.json (agent/src/playbook.ts). */
  playbook?: () => Promise<Lesson[]>;
  /** An agent's ENS profile. Default: readAgentProfile(ens, name), cached 30 s (drafts without the cache). */
  profiles?: (ensName: string) => Promise<AgentProfile>;
  /**
   * An agent name's ENSIP-25 agent-registration[<registry>][<agentId>] record ("" if unset). Default: read from the
   * name's resolver, for deps.registry (no registry: "").
   */
  registrationRecord?: (ensName: string, agentId: bigint, resolver: Address | null) => Promise<string>;
  /** The fleet's Bloxchain account (agent/src/fleet-account.ts). Absent: GET /fleet/account is 404. Cached 30 s. */
  fleetAccount?: () => Promise<FleetAccountView>;
  /** POST /fleet/account/meta-tx[/prepare]: relays the owner's browser-signed approve/cancel (agent/src/owner-relay.ts). Absent: 503. */
  ownerRelay?: OwnerRelay;
  /** Bearer token for POST /jobs. Absent or empty: the route is disabled (404). */
  adminToken?: string;
  /** Minimum time between two steers of one member in one room. Default 30 s. */
  steerIntervalMs?: number;
  /**
   * Steer devices (DeviceKeeper on Sepolia): `list` gives a cert name's device names, `read` one device's
   * record (readDevice). rpId and origins are what passkey assertions must carry. Absent: device passes and
   * session steers are refused, and every steerer steers with their wallet as before.
   */
  devices?: {
    list(certName: string): Promise<string[]>;
    /** Drops a cached `list` for the cert name (called on an accepted pass, which proves it has a device). */
    invalidate?(certName: string): void;
    read(device: string, certName: string): Promise<DeviceRecord>;
    rpId: string;
    origins: string[];
  };
  /**
   * DeviceKeeper's DeviceAdded/DeviceRemoved events (deviceKeeperWatcher; tests fire fakes). Subscribed only with
   * deps.devices; unsubscribed on close. Absent: device changes are seen by the 60 s re-check and list cache only.
   */
  deviceEvents?: DeviceEventSource;
  /** Seconds after a device is added before it can start a session. Default 900 (DEVICE_ACTIVATION_DELAY_S); 0 = no delay. */
  deviceActivationDelayS?: number;
  /** Seconds after a cert name's last device is removed during which its wallet steers stay refused. Default 86400 (DEVICE_REMOVAL_COOLDOWN_S); 0 = none. */
  deviceRemovalCooldownS?: number;
};

export const DEVICE_ACTIVATION_DELAY_S = 900;
export const DEVICE_REMOVAL_COOLDOWN_S = 86_400;

/**
 * A DeviceKeeper event: `certLabel` is the cert name's label (`<certLabel>.CERT_PARENT`), `owner` the cert holder who
 * sent it, `at` the event's block time in ms (absent when the block couldn't be read).
 */
export type DeviceKeeperEvent = { kind: "added" | "removed"; certLabel: string; deviceLabel: string; owner: Address; at?: number };
/** Subscribes `on` to DeviceKeeper events; returns the unsubscribe. */
export type DeviceEventSource = (on: (e: DeviceKeeperEvent) => void) => () => void;

/** A DeviceKeeper log as viem's watchContractEvent delivers it (the fields used here). */
export type DeviceKeeperLog = {
  eventName?: string;
  args?: { certLabel?: string; deviceLabel?: string; owner?: Address };
  blockNumber?: bigint | null;
  logIndex?: number | null;
};

/**
 * Turns batches of DeviceKeeper logs into events, strictly in chain order: batches run one after another through one
 * queue (a slow block-time read for batch N holds batch N+1 back), logs are sorted by (block, logIndex) within a
 * batch, and a cursor of the last processed (block, logIndex) skips anything at or before it (a re-delivered or
 * out-of-order log). Returns `push` (feed a batch) and `idle` (resolves once every pushed batch is processed).
 */
export function deviceLogProcessor(blockTime: (blockNumber: bigint) => Promise<number>, on: (e: DeviceKeeperEvent) => void) {
  let queue: Promise<void> = Promise.resolve();
  let cursor: { block: bigint; index: number } | undefined;
  const after = (b: bigint, i: number) => !cursor || b > cursor.block || (b === cursor.block && i > cursor.index);
  async function run(logs: DeviceKeeperLog[]) {
    const sorted = [...logs].sort((x, y) => {
      const bx = x.blockNumber ?? -1n, by = y.blockNumber ?? -1n;
      return bx !== by ? (bx < by ? -1 : 1) : (x.logIndex ?? 0) - (y.logIndex ?? 0);
    });
    for (const log of sorted) {
      const { eventName, args, blockNumber, logIndex } = log;
      const positioned = blockNumber != null && logIndex != null;
      if (positioned && !after(blockNumber, logIndex)) continue;
      if (positioned) cursor = { block: blockNumber, index: logIndex };
      if (eventName !== "DeviceAdded" && eventName !== "DeviceRemoved") continue;
      if (!args?.certLabel || !args.deviceLabel || !args.owner) continue;
      let at: number | undefined;
      if (blockNumber != null) {
        try {
          at = await blockTime(blockNumber);
        } catch (e) {
          console.error("DeviceKeeper event block time unreadable:", e);
        }
      }
      try {
        on({ kind: eventName === "DeviceAdded" ? "added" : "removed", certLabel: args.certLabel, deviceLabel: args.deviceLabel, owner: args.owner, ...(at !== undefined ? { at } : {}) });
      } catch (e) {
        console.error("device event handler failed:", e);
      }
    }
  }
  return {
    push(logs: DeviceKeeperLog[]) {
      queue = queue.then(() => run(logs)).catch((e) => console.error("DeviceKeeper events failed:", e));
    },
    idle: () => queue,
  };
}

/** DeviceKeeper's events on Sepolia through viem's watchContractEvent (polling, every `pollingIntervalMs`), in chain order. */
export function deviceKeeperWatcher(client: PublicClient, keeper: Address, pollingIntervalMs = 4000): DeviceEventSource {
  return (on) => {
    const p = deviceLogProcessor(async (blockNumber) => Number((await client.getBlock({ blockNumber })).timestamp) * 1000, on);
    return client.watchContractEvent({
      address: keeper,
      abi: deviceKeeperAbi,
      poll: true,
      pollingInterval: pollingIntervalMs,
      onLogs: (logs) => p.push(logs as unknown as DeviceKeeperLog[]),
      // missed polls are covered by the 60 s re-check and the list cache's expiry
      onError: (e) => console.error("DeviceKeeper watch failed:", e),
    });
  };
}

const FAUCET_COOLDOWN_MS = 24 * 3600_000;
const FAUCET_PER_HOUR = 30;
const STEER_INTERVAL_MS = 30_000;
/** A live device session's device is read from ENS again once its last check is older than this. */
const DEVICE_RECHECK_MS = 60_000;
/** A draft's escrow deadline must be in the future and at most this far ahead. */
export const MAX_DEADLINE_SECONDS = 7n * 86_400n;

export type RoomStatus = "awaiting-lead" | "expired" | "in-progress" | "approved" | "rejected" | "refunded" | "open";
const CLOSED = { "job.approved": "approved", "job.rejected": "rejected", "job.refunded": "refunded" } as const;

/** A draft whose request or permit has expired can never be funded. */
const draftLive = (p: PendingJob, nowMs: number) => {
  const nowS = BigInt(Math.floor(nowMs / 1000));
  return p.req.expiry > nowS && p.permit.deadline > nowS;
};

function roomStatus(r: RoomState, nowMs: number): RoomStatus {
  if (r.pending) return draftLive(r.pending, nowMs) ? "awaiting-lead" : "expired";
  if (r.jobId) return "in-progress";
  const last = [...r.history].reverse().find((e) => e.type in CLOSED);
  return last ? CLOSED[last.type as keyof typeof CLOSED] : "open";
}

/** A room's card on the home list. Only rooms a client has posted (via /jobs/draft) are listed. */
function roomCard(r: RoomState, nowMs: number) {
  return {
    name: r.name, target: r.target, client: r.client, lead: r.evaluator, reward: r.reward, status: roomStatus(r, nowMs),
    ...(r.jobId ? { jobId: r.jobId } : {}),
  };
}

const CACHE_MS = 30_000;
const MAX_OFFERS = 15;
const MAX_OFFER_SECONDS = 86_400n;
/** lead.offer messages per socket per minute. */
const OFFER_RATE = 10;
const MAX_BODY = 1 << 20;

export const toWire = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
export const fromWire = (s: string) =>
  JSON.parse(s, (_k, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// ---- Wire-shape checks (bigints arrive revived from "123n") ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const isAddr = (v: unknown): v is Address => typeof v === "string" && isAddress(v);
const isBig = (v: unknown): v is bigint => typeof v === "bigint" && v >= 0n;
const isSig = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 132;
const isBytes32 = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;
const isUint = (v: unknown, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

function asCreateJobReq(v: unknown): CreateJobReq | null {
  if (!isObj(v)) return null;
  const { agentOwner, evaluator, amount, deadline, roomNode, leadBps, nonce, expiry } = v;
  if (!isAddr(agentOwner) || !isAddr(evaluator) || !isBig(amount) || !isBig(deadline) || !isBytes32(roomNode)) return null;
  if (!isUint(leadBps, 10_000) || !isBig(nonce) || !isBig(expiry)) return null;
  if (BigInt(evaluator) === 0n || amount === 0n) return null;
  return { agentOwner, evaluator, amount, deadline, roomNode, leadBps, nonce, expiry };
}
function asPermit(v: unknown): PermitSig | null {
  if (!isObj(v)) return null;
  const { value, deadline, v: pv, r, s } = v;
  if (!isBig(value) || !isBig(deadline) || !isUint(pv, 255) || !isBytes32(r) || !isBytes32(s)) return null;
  return { value, deadline, v: pv, r, s };
}
function asCredit(v: unknown): Credit | null {
  if (!isObj(v)) return null;
  const { jobId, steerer, points, findingId, nonce, expiry } = v;
  if (!isBig(jobId) || !isAddr(steerer) || typeof points !== "number" || !isBytes32(findingId) || !isBig(nonce) || !isBig(expiry)) return null;
  return { jobId, steerer, points, findingId, nonce, expiry };
}
function asRelease(v: unknown): Release | null {
  if (!isObj(v)) return null;
  const { jobId, approve, nonce, expiry } = v;
  if (!isBig(jobId) || typeof approve !== "boolean" || !isBig(nonce) || !isBig(expiry)) return null;
  return { jobId, approve, nonce, expiry };
}
function asSetEvaluator(v: unknown): SetEvaluator | null {
  if (!isObj(v)) return null;
  const { jobId, evaluator, nonce, expiry } = v;
  if (!isBig(jobId) || !isAddr(evaluator) || BigInt(evaluator) === 0n || !isBig(nonce) || !isBig(expiry)) return null;
  return { jobId, evaluator, nonce, expiry };
}
function asFeedback(v: unknown): Feedback | null {
  if (!isObj(v)) return null;
  const { agentId, jobId, score, uriHash, nonce, expiry } = v;
  if (!isBig(agentId) || !isBig(jobId) || !isBytes32(uriHash) || !isBig(nonce) || !isBig(expiry)) return null;
  if (typeof score !== "number" || !Number.isInteger(score) || score < -100 || score > 100) return null;
  return { agentId, jobId, score, uriHash, nonce, expiry };
}
function asAcceptLead(v: unknown): AcceptLead | null {
  if (!isObj(v)) return null;
  const { roomNode, client, leadBps, nonce, expiry } = v;
  if (!isBytes32(roomNode) || !isAddr(client) || !isUint(leadBps, 10_000) || !isBig(nonce) || !isBig(expiry)) return null;
  return { roomNode, client, leadBps, nonce, expiry };
}

function asPass(v: unknown): DevicePass | null {
  if (!isObj(v)) return null;
  const { certName, room, jobId, device, sessionKey, expiry } = v;
  if (typeof certName !== "string" || typeof room !== "string" || typeof device !== "string") return null;
  if (!isBig(jobId) || !isBig(expiry) || typeof sessionKey !== "string" || !isHex(sessionKey)) return null;
  return { certName, room, jobId, device, sessionKey, expiry };
}
function asAssertion(v: unknown): PasskeyAssertion | null {
  if (!isObj(v)) return null;
  const { authenticatorData, clientDataJSON, signature } = v;
  if (typeof authenticatorData !== "string" || !isHex(authenticatorData) || typeof clientDataJSON !== "string") return null;
  if (typeof signature !== "string" || !isHex(signature)) return null;
  return { authenticatorData, clientDataJSON, signature };
}

/**
 * The room server's `devices` dep from raw ENS reads (server.ts: listDevices / readDevice). `list` is cached
 * 60 s (it only gates wallet steers); `read` is never cached, so a pass and the 60 s re-check always see the
 * device as it is now and a deleted device stops steering within 60 s.
 */
export function deviceDeps(
  raw: { list(certName: string): Promise<string[]>; read(device: string, certName: string): Promise<DeviceRecord> },
  rpId: string,
  origins: string[],
): NonNullable<RoomServerDeps["devices"]> {
  const list = cached(60_000, (certName) => raw.list(certName));
  return { list, invalidate: list.invalidate, read: (device, certName) => raw.read(device, certName), rpId, origins };
}

/** Who a steer counts for, once its signature (wallet or session key) checks out. */
type Steerer = { signer: Address; certName: string; device?: string; synced?: boolean };

export function createRoomServer(deps: RoomServerDeps) {
  const { ens, store } = deps;
  const now = deps.now ?? Date.now;
  const chainId = deps.chainId ?? 11155111;
  const agent = deps.agent ?? { audit, checkSteer, addLesson };
  const freshProfile = deps.profiles ?? ((name: string) => readAgentProfile(ens, name));
  const profileOf = deps.profiles ?? cached(30_000, (name: string) => readAgentProfile(ens, name));
  const registrationRecord = deps.registrationRecord ?? (async (name: string, agentId: bigint, resolver: Address | null) =>
    resolver && deps.registry ? readTextFrom(resolver, name, agentRegistrationKey(TACHI_CHAIN_ID, deps.registry.address, agentId), ens) : "");

  /**
   * Replay guards, kept in the store (persisted, pruned once the message has expired): device sessions and
   * applications survive a restart, so a captured steer, Apply or Decline must not replay after one.
   */
  const nonces = (kind: string, expiry: unknown) => (signer: string, nonce: bigint) => {
    const exp = typeof expiry === "bigint" ? Number(expiry) : Math.floor(now() / 1000) + 600;
    const seen = store.seenNonce(kind, signer, nonce, exp, Math.floor(now() / 1000));
    if (!seen) persist();
    return seen;
  };

  // Caches. Role and membership share one key per (room, certName, wallet) so member.added can drop both.
  // certName is normalized by the callers, so "Alice.certified…" and "alice.certified…" share one entry.
  const rules = cached<RoomRules>(CACHE_MS, (room) => readRoom(ens, room));
  const memberKey = (room: string, certName: string, wallet: string) => [room, certName, wallet.toLowerCase()].join("\n");
  const normalized = (name: unknown): string | null => {
    if (typeof name !== "string" || !name) return null;
    try {
      return normalize(name);
    } catch {
      return null;
    }
  };
  const roles = cached(CACHE_MS, async (key) => {
    const [room, certName, wallet] = key.split("\n") as [string, string, Address];
    return roleIn(ens, await rules(room), wallet, certName);
  });
  const members = cached(CACHE_MS, (key) => {
    const [room, certName, wallet] = key.split("\n") as [string, string, Address];
    return isMember(ens, room, certName, wallet);
  });
  /**
   * Holds ROLE_REGISTRAR on the room's member registry (who may approve or decline applicants). Read fresh on
   * every decline (rare, and only after the signature checks out): a hand-off or take-back counts at once.
   */
  const isRegistrar = (room: string, wallet: Address) => canApproveMembers(room, wallet, ens);

  const sockets = new Map<string, Set<WebSocket>>();
  const socketsOf = (room: string) => sockets.get(room) ?? sockets.set(room, new Set()).get(room)!;
  const addressOf = new WeakMap<WebSocket, Address>();
  const resumeWaiters = new Map<string, (() => void)[]>();
  const steerCount = new Map<string, number>();
  /** room|wallet -> last accepted steer (ms), for the per-member rate limit. */
  const lastSteer = new Map<string, number>();
  const steerInterval = deps.steerIntervalMs ?? STEER_INTERVAL_MS;
  /** room|certName -> the steerer's live device session (a new pass replaces it). Kept in the store (persisted). */
  const sessions = store.deviceSessions();
  /**
   * room|sessionKey -> pass expiry (unix s) of sessions that were replaced, expired or revoked: their passes can't
   * start them again. Pruned once the pass has expired (verifyPass refuses it then anyway). Persisted with sessions.
   */
  const retiredKeys = store.retiredKeys();
  /**
   * cert name -> when (ms) its last device was removed. "<device name>|<passkey pubkey>" -> when (ms) that passkey was
   * added as that device (the DeviceAdded block time, else first seen). Keyed by the passkey, not the name alone, so a
   * device removed and re-added under the same label with another passkey (both events missed) starts its delay
   * afresh instead of inheriting the old time. Persisted.
   */
  const removedAtOf = store.deviceRemovedAt();
  const addedAtOf = store.deviceAddedAt();
  const addedKey = (device: string, pubkey: string) => `${device}|${pubkey.toLowerCase()}`;
  /** Forgets every passkey's add time for `device` (it was removed). */
  const forgetAdded = (device: string) => {
    for (const k of [...addedAtOf.keys()]) if (k.startsWith(`${device}|`) || k === device) addedAtOf.delete(k);
  };
  const activationDelayMs = (deps.deviceActivationDelayS ?? DEVICE_ACTIVATION_DELAY_S) * 1000;
  const removalCooldownMs = (deps.deviceRemovalCooldownS ?? DEVICE_REMOVAL_COOLDOWN_S) * 1000;
  /** Rooms whose audit() is running (POST /jobs refuses them). */
  const auditing = new Set<string>();
  /** Finding ids whose credit is being relayed. */
  const crediting = new Set<string>();

  /**
   * Rooms nobody has posted: sockets may watch them (presence), but nothing is persisted. Only the
   * draft and POST /jobs paths create a stored room (`posted`).
   */
  const ephemeral = new Map<string, RoomState>();
  const view = (room: string): RoomState => {
    if (store.has(room)) return store.room(room);
    let r = ephemeral.get(room);
    if (!r) ephemeral.set(room, (r = { name: room, paused: false, history: [], applications: [], presence: [] }));
    return r;
  };
  const posted = (room: string): RoomState => {
    const r = store.room(room);
    const e = ephemeral.get(room);
    if (e) {
      r.presence = e.presence;
      ephemeral.delete(room);
    }
    return r;
  };

  // Coalesce bursts of events into one save; store.save() is serialised and snapshots on run.
  let saveQueued = false;
  const persist = () => {
    if (saveQueued) return;
    saveQueued = true;
    setImmediate(() => {
      saveQueued = false;
      store.save().catch((e) => console.error("room store save failed:", e));
    });
  };

  /** Sends to everyone in the room. Everything except presence is also kept in history for catch-up. */
  function broadcast(room: string, event: { type: string; [k: string]: unknown }): RoomEvent {
    const e = { ...event, at: now() } as RoomEvent;
    if (e.type !== "presence") {
      store.push(room, e);
      persist();
    }
    const msg = toWire(e);
    for (const s of socketsOf(room)) if (s.readyState === WebSocket.OPEN) s.send(msg);
    return e;
  }

  /** Sends to one socket only; not stored (rejections and errors meant for the sender). */
  const reply = (ws: WebSocket, event: { type: string; [k: string]: unknown }) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(toWire({ ...event, at: now() }));
  };
  const replyTo = reply;

  const emitTo = (room: string): Emit => (e) => void broadcast(room, e);

  const waitIfPaused = (room: string) => async () => {
    while (store.room(room).paused) {
      await new Promise<void>((resolve) => {
        const list = resumeWaiters.get(room) ?? [];
        list.push(resolve);
        resumeWaiters.set(room, list);
      });
    }
  };

  const presence = (room: string) =>
    broadcast(room, { type: "presence", viewers: socketsOf(room).size, addresses: [...view(room).presence] });

  const nextSteer = (room: string) => {
    const n = (steerCount.get(room) ?? store.room(room).history.filter((e) => e.type === "steer.received").length) + 1;
    steerCount.set(room, n);
    return n;
  };

  /** What a decline holds for: the room's current job, or "" before its first job (the draft). */
  const jobKey = (r: RoomState) => r.jobId ?? "";

  /** Wallets that may never steer or apply in this room: the client, the lead (or invited lead) and the agent owner. */
  function conflictOf(r: RoomState, wallet: string): string | null {
    if (same(wallet, r.client)) return "the client can't steer";
    if (same(wallet, r.evaluator) || same(wallet, r.pending?.leadAddress)) return "the lead can't steer";
    if (same(wallet, r.agentOwner)) return "the agent owner can't steer";
    return null;
  }

  const START_DEVICE = "start steering on this device";

  /** A cert name sits directly under CERT_PARENT (readCertification's rule). */
  const isCertName = (name: string) => {
    const label = name.endsWith(`.${CERT_PARENT}`) ? name.slice(0, -CERT_PARENT.length - 1) : "";
    return !!label && !label.includes(".");
  };

  /** The device still exists, is held by the cert name's holder (the same one as at the pass) with the same passkey. */
  const deviceStillValid = (rec: DeviceRecord, s: DeviceSession, rpId: string) =>
    rec.exists && !!rec.certOwner && same(rec.owner ?? undefined, rec.certOwner) && same(rec.certOwner, s.steerer) &&
    !!rec.pubkey && rec.pubkey.toLowerCase() === s.pubkey && rec.rpId === rpId;

  /** room|certName -> why its session (that key) was ended by a DeviceKeeper event: told to its next steer, once. */
  const revokedNotes = new Map<string, { sessionKey: Hex; reason: string }>();
  /** certName -> when a DeviceAdded event for it arrived (ms): its wallet steers are refused for a minute regardless of the list. */
  const deviceAddedAt = new Map<string, number>();
  const iso = (ms: number) => new Date(ms).toISOString();
  /** The wallet-steer refusal while a cert name's last device removal is within the cooldown, else null. */
  const cooldownRefusal = (certName: string): string | null => {
    const at = removedAtOf.get(certName);
    if (at === undefined || removalCooldownMs <= 0 || now() >= at + removalCooldownMs) return null;
    return `devices were removed from ${certName} at ${iso(at)}; wallet steering resumes after ${iso(at + removalCooldownMs)}`;
  };
  const revokedReason = (s: DeviceSession) => `device revoked: ${s.device} is no longer a device of ${s.certName}`;

  /** Ends a session whose device is gone or changed hands: retired like any dropped session, and the room sees device.revoked. */
  function revokeSession(key: string, s: DeviceSession): string {
    const reason = revokedReason(s);
    dropSession(s.room, key, s);
    broadcast(s.room, { type: "device.revoked", by: s.certName, device: s.device, reason });
    return reason;
  }

  /**
   * DeviceKeeper events. Added: the cert's cached device list is dropped (its wallet steers are refused from now).
   * Removed: the list is dropped and every live session on that device (held by the remover, the cert's holder)
   * ends now instead of at the 60 s re-check.
   */
  function onDeviceEvent(e: DeviceKeeperEvent) {
    const d = deps.devices;
    if (!d) return;
    const certName = normalized(`${e.certLabel}.${CERT_PARENT}`);
    if (!certName || !isCertName(certName)) return;
    const device = normalized(`${e.deviceLabel}.${certName}`);
    d.invalidate?.(certName);
    const at = e.at ?? now();
    if (e.kind === "added") {
      deviceAddedAt.set(certName, now());
      // The event names no passkey: read the device now and stamp its passkey with the add time. The latest add wins (a
      // late read can't move a passkey's time back); a failed read leaves the delay to count from first sight at the pass.
      if (device) {
        void d.read(device, certName).then((rec) => {
          if (!rec.exists || !rec.pubkey) return;
          const k = addedKey(device, rec.pubkey);
          const prev = addedAtOf.get(k);
          if (prev === undefined || at > prev) {
            addedAtOf.set(k, at);
            persist();
          }
        }, (err) => console.error(`device ${device} unreadable after DeviceAdded:`, err));
      }
      persist();
      announceDevice(certName, { type: "device.added", by: certName, device: device ?? `${e.deviceLabel}.${certName}`, addedAt: at, ...(activationDelayMs > 0 ? { activeFrom: at + activationDelayMs } : {}) });
    } else {
      deviceAddedAt.delete(certName); // the list (read fresh now) decides whether a device is left
      // Recorded now; it only holds while the cert name has no device left (a wallet steer with any device is refused anyway).
      if (at > (removedAtOf.get(certName) ?? 0)) removedAtOf.set(certName, at);
      if (device) forgetAdded(device);
      persist();
      announceDevice(certName, { type: "device.removed", by: certName, device: device ?? `${e.deviceLabel}.${certName}`, removedAt: at });
    }
    if (e.kind !== "removed" || !device) return;
    for (const [key, s] of sessions) {
      if (s.certName !== certName || s.device !== device || !same(s.steerer, e.owner)) continue;
      revokedNotes.set(key, { sessionKey: s.sessionKey, reason: revokeSession(key, s) });
    }
  }

  /** Room event for a device change: every room where the cert name is an approved member or has steered. */
  function announceDevice(certName: string, event: { type: string; [k: string]: unknown }) {
    for (const r of store.list()) {
      const involved = r.applications.some((a) => a.certName === certName && a.status === "approved") ||
        r.history.some((h) => (h.type === "steer.received" || h.type === "device.active") && h.by === certName);
      if (involved) broadcast(r.name, event);
    }
  }

  function dropSession(room: string, key: string, s: DeviceSession) {
    if (sessions.get(key) === s) sessions.delete(key);
    retiredKeys.set(`${room}|${s.sessionKey}`, { expiry: s.expiry, certName: s.certName });
    persist();
  }

  /** Drops expired sessions and sessions for a job that is no longer the room's job; forgets expired retired keys. */
  function pruneSessions() {
    const nowS = BigInt(Math.floor(now() / 1000));
    for (const [key, s] of sessions) {
      if (s.expiry <= nowS || !store.has(s.room) || store.room(s.room).jobId !== s.jobId) dropSession(s.room, key, s);
    }
    for (const [k, v] of retiredKeys) if (v.expiry <= nowS && retiredKeys.delete(k)) persist();
  }

  /** A wallet-signed steer. A cert name with any device may not steer with its wallet. */
  async function walletSteerer(room: string, signed: SignedSteer): Promise<Steerer | string> {
    let check: Awaited<ReturnType<typeof verifySteer>>;
    try {
      check = await verifySteer(signed, { chainId, room, seenNonce: nonces("steer", signed.message?.expiry), now: now() / 1000 });
    } catch {
      return "malformed steer";
    }
    if (!check.ok) return check.reason;
    const certName = normalized(signed.certName);
    if (!certName) return "malformed steer";
    if (deps.devices) {
      let list: string[];
      try {
        list = await deps.devices.list(certName);
      } catch {
        return "couldn't read this steerer's devices from ENS; try again";
      }
      // A DeviceAdded seen in the last minute counts even if a lagging RPC still lists no device.
      const added = deviceAddedAt.get(certName);
      if (list.length || (added !== undefined && now() - added < DEVICE_RECHECK_MS)) return "this steerer steers from a device: start steering on a device";
      const cooling = cooldownRefusal(certName);
      if (cooling) return cooling;
    }
    return { signer: check.signer, certName };
  }

  /**
   * A steer signed by a device session's key. The session (stored for room|certName) decides who it counts
   * for: its cert name, its device and the cert name's address. Never falls back to the wallet signature.
   */
  async function sessionSteerer(room: string, s: SessionSteer): Promise<Steerer | string> {
    const d = deps.devices;
    if (!d) return "device steering is not enabled on this server";
    const sess = s.session as unknown;
    if (!isObj(sess) || typeof sess.sessionKey !== "string" || typeof sess.signature !== "string" || !isObj(s.message)) {
      return "malformed steer";
    }
    const certName = normalized(s.certName);
    if (!certName) return "malformed steer";
    const key = `${room}|${certName}`;
    const note = revokedNotes.get(key);
    if (note && note.sessionKey === sess.sessionKey.toLowerCase() && sessions.get(key)?.sessionKey !== note.sessionKey) {
      // Told only to a steer the revoked session key really signed: junk can't use the note up.
      let check: ReturnType<typeof verifySessionSteer>;
      try {
        check = verifySessionSteer(s, { chainId, room, seenNonce: nonces("session", s.message?.expiry), now: now() / 1000 });
      } catch {
        return "malformed steer";
      }
      if (!check.ok) return check.reason;
      revokedNotes.delete(key);
      return note.reason;
    }
    const live = sessions.get(key);
    if (!live) return START_DEVICE;
    if (live.sessionKey !== sess.sessionKey.toLowerCase()) return `this session was replaced: ${START_DEVICE}`;
    if (live.expiry <= BigInt(Math.floor(now() / 1000))) {
      dropSession(room, key, live);
      return `this pass expired: ${START_DEVICE}`;
    }
    if (live.jobId !== store.room(room).jobId) {
      dropSession(room, key, live);
      return `this pass is for another job: ${START_DEVICE}`;
    }
    if (now() - live.checkedAt >= DEVICE_RECHECK_MS) {
      let rec: DeviceRecord;
      try {
        rec = await d.read(live.device, live.certName);
      } catch {
        return "couldn't re-check this device in ENS; try again";
      }
      if (sessions.get(key) !== live) return `this session was replaced: ${START_DEVICE}`;
      if (!deviceStillValid(rec, live, d.rpId)) {
        if (!rec.exists) {
          // Found gone by the re-check, not by an event: the cooldown counts from now (the last removal wins).
          removedAtOf.set(live.certName, now());
          forgetAdded(live.device);
          persist();
        }
        return revokeSession(key, live);
      }
      live.checkedAt = now();
    }
    let check: ReturnType<typeof verifySessionSteer>;
    try {
      check = verifySessionSteer(s, { chainId, room, seenNonce: nonces("session", s.message?.expiry), now: now() / 1000 });
    } catch {
      return "malformed steer";
    }
    if (!check.ok) return check.reason;
    return { signer: live.steerer, certName: live.certName, device: live.device, synced: live.synced };
  }

  /**
   * A device's passkey assertion over a pass. On success the steerer's session in this room is replaced by
   * this one and the room sees device.active. Refusals go to the sender only.
   */
  async function onPass(room: string, ws: WebSocket, msg: Obj) {
    const refuse = (reason: string) => reply(ws, { type: "device.blocked", reason });
    const d = deps.devices;
    if (!d) return refuse("device steering is not enabled on this server");
    pruneSessions();
    const pass = asPass(msg.pass);
    const assertion = asAssertion(msg.assertion);
    if (!pass || !assertion) return refuse("malformed pass");
    const certName = normalized(pass.certName);
    const device = normalized(pass.device);
    if (!certName || !device) return refuse("malformed pass");
    if (!isCertName(certName)) return refuse(`${certName} is not a certification name`);
    if (!splitDeviceName(device, certName)) return refuse(`${device} is not a device of ${certName}`);
    if (pass.room !== room) return refuse("wrong room");
    const r = store.room(room);
    if (!r.jobId) return refuse("no active job");
    if (String(pass.jobId) !== r.jobId) return refuse("wrong job");
    const sessionKey = pass.sessionKey.toLowerCase() as Hex;
    // A session key belongs to one cert name: never live or retired under another one (in any room).
    for (const s of sessions.values()) if (s.sessionKey === sessionKey && s.certName !== certName) return refuse("this session key is already in use by another steerer");
    for (const [k, v] of retiredKeys) if (k.endsWith(`|${sessionKey}`) && v.certName !== certName) return refuse("this session key is already in use by another steerer");
    if (retiredKeys.has(`${room}|${sessionKey}`)) return refuse(`this session was replaced: ${START_DEVICE}`);

    let rec: DeviceRecord;
    try {
      rec = await d.read(device, certName);
    } catch {
      return refuse("couldn't read the device from ENS; try again");
    }
    if (!rec.exists || !rec.pubkey) return refuse(`no such device: ${device}`);
    if (!rec.certOwner || !same(rec.owner ?? undefined, rec.certOwner)) return refuse(`${device} isn't held by the cert name's owner`);
    if (rec.rpId !== d.rpId) return refuse(`${device} is registered for another site (${rec.rpId || "none"})`);
    if (activationDelayMs > 0) {
      const k = addedKey(device, rec.pubkey);
      let added = addedAtOf.get(k);
      if (added === undefined) {
        // No DeviceAdded seen for this passkey (it predates the watcher, was missed, or the device was re-added with another
        // passkey): the delay counts from the first time the server sees this passkey as this device.
        added = now();
        addedAtOf.set(k, added);
        persist();
      }
      if (now() < added + activationDelayMs) return refuse(`this device was added at ${iso(added)}; it can steer from ${iso(added + activationDelayMs)}`);
    }
    const check = verifyPass(pass, assertion, { devicePubkey: rec.pubkey, rpId: d.rpId, origins: d.origins, now: now() / 1000 });
    if (!check.ok) return refuse(check.reason);

    const steerer = getAddress(rec.certOwner);
    const conflict = conflictOf(r, steerer);
    if (conflict) return refuse(conflict);
    const mkey = memberKey(room, certName, steerer);
    const { role, missing } = await roles(mkey);
    if (role !== "steerer" && role !== "evaluator") return refuse(missing ?? "not allowed to steer");
    if (!(await members(mkey))) return refuse("not a member of this room");
    if (r.jobId !== String(pass.jobId)) return refuse("wrong job");

    // Synced if the device was registered as synced or the authenticator says the passkey is backed up.
    const synced = rec.synced || flagsOf(assertion.authenticatorData).backedUp;
    const key = `${room}|${certName}`;
    // A session never outlives the job: cap its expiry at the escrow deadline (both unix s). The pass itself is not refused.
    const expiry = r.deadline !== undefined && r.deadline < pass.expiry ? r.deadline : pass.expiry;
    const prev = sessions.get(key);
    if (prev && prev.sessionKey !== sessionKey) dropSession(room, key, prev);
    sessions.set(key, { room, certName, device, steerer, pubkey: rec.pubkey.toLowerCase() as Hex, sessionKey, jobId: r.jobId, expiry, synced, checkedAt: now() });
    persist();
    // The live session's own pass sent again (a reconnect): refreshed, but the room already knows.
    // The cert name now has a device: its wallet steers are refused from here, not after the list's 60 s cache.
    d.invalidate?.(certName);
    if (prev?.sessionKey !== sessionKey) broadcast(room, { type: "device.active", by: certName, device, synced });
  }

  async function onSteer(room: string, ws: WebSocket, signed: SignedSteer | SessionSteer) {
    // Until the steer is accepted, rejections go to the sender only: anyone could otherwise flood the
    // room's history with junk and evict real catch-up events.
    const blocked = (reason: string) => reply(ws, { type: "steer.blocked", reason });
    if (!isObj(signed)) return blocked("malformed steer");
    const who = (signed as Obj).session != null ? await sessionSteerer(room, signed as SessionSteer) : await walletSteerer(room, signed);
    if (typeof who === "string") return blocked(who);
    const { signer, certName, device, synced } = who;

    const r = store.room(room);
    const conflict = conflictOf(r, signer);
    if (conflict) return blocked(conflict);
    const key = memberKey(room, certName, signer);
    const { role, missing } = await roles(key);
    if (role !== "steerer" && role !== "evaluator") return blocked(missing ?? "not allowed to steer");
    if (!(await members(key))) return blocked("not a member of this room");
    if (!r.jobId || !r.target) return blocked("no active job");
    if (String(signed.message.jobId) !== r.jobId) return blocked("wrong job");
    const rateKey = `${room}|${signer.toLowerCase()}`;
    const t = now();
    const last = lastSteer.get(rateKey);
    if (last !== undefined && t - last < steerInterval) {
      return blocked(`one steer per ${Math.round(steerInterval / 1000)} s; wait ${Math.ceil((last + steerInterval - t) / 1000)} s`);
    }
    lastSteer.set(rateKey, t);
    const { jobId, target } = r;

    const received = broadcast(room, {
      type: "steer.received", by: certName, text: signed.text, ...(device ? { device, synced: !!synced } : {}),
    });
    const n = nextSteer(room);
    const v = await agent.checkSteer(jobId, target, signed.text, n, emitTo(room), waitIfPaused(room), r.agentName);
    broadcast(room, { type: `steer.${v.verdict}`, by: certName, claim: v.claim, explanation: v.explanation });

    if (v.verdict === "confirmed" && v.finding) {
      const fkey = findingKey(v.finding.title, v.finding.fn ?? "");
      // Already proven by the agent on its own in this job, before this steer arrived: not creditable.
      const dup = (r.findings ?? []).find((f) => f.jobId === jobId && !f.via && f.key === fkey && f.at <= received.at);
      const f = addFinding(r, {
        jobId, title: v.finding.title, severity: v.finding.severity, fn: v.finding.fn ?? "", key: fkey,
        via: certName, steerer: getAddress(signer), ...(dup ? { duplicateOf: dup.id } : {}),
      });
      broadcast(room, { type: "finding.proven", id: f.id, title: f.title, severity: f.severity, fn: f.fn, via: certName, ...(dup ? { duplicateOf: dup.id } : {}) });
      if (dup) return; // the agent already knew it: no lesson either
      const book = r.agentName;
      const lesson = await agent.addLesson({ rule: v.finding.hypothesis, learnedFrom: certName, jobId, pocFile: `J${jobId}_s${n}` }, book);
      broadcast(room, { type: "playbook.lesson", id: lesson.id, rule: lesson.rule, from: certName, ...(book ? { agent: book } : {}) });
    }
  }

  /** Records a proven finding with a room-unique id ("J<job>-<n>"). */
  function addFinding(r: RoomState, f: Omit<ProvenFinding, "id" | "at">): ProvenFinding {
    const list = (r.findings ??= []);
    const found: ProvenFinding = { ...f, id: `J${f.jobId}-${list.length + 1}`, at: now() };
    list.push(found);
    persist();
    return found;
  }

  async function onApply(room: string, ws: WebSocket, a: SignedApply) {
    const check = await verifyApply(a, { chainId, room, seenNonce: nonces("apply", a?.message?.expiry), now: now() / 1000 });
    if (!check.ok) return reply(ws, { type: "error", message: `apply rejected: ${check.reason}` });
    const certName = normalized(a.message.certName);
    if (!certName) return reply(ws, { type: "error", message: "apply rejected: bad certName" });
    const r = store.room(room);
    const conflict = conflictOf(r, check.signer);
    if (conflict) return reply(ws, { type: "error", message: `apply rejected: ${conflict}` });
    // A decline holds for the job (or draft) it was made in; a new job in the room lets the steerer apply again.
    const last = [...r.applications].reverse().find((x) => x.certName === certName);
    if (last?.status === "declined" && last.declinedFor === jobKey(r)) {
      return reply(ws, { type: "error", message: "apply rejected: your application to this room was declined" });
    }
    const cert = await readCertification(ens, certName, check.signer);
    if (!cert || !cert.active) {
      return reply(ws, { type: "error", message: `apply rejected: ${certName} is not an active certification for ${check.signer}` });
    }
    const rr = await rules(room);
    if (rr.steer && !meets(cert, rr.steer)) {
      return reply(ws, { type: "error", message: `apply rejected: needs a ${rr.steer.skill} certification (score ≥ ${rr.steer.minScore})` });
    }
    if (r.applications.some((x) => x.certName === certName && same(x.wallet, check.signer) && x.status === "approved")) {
      return reply(ws, { type: "error", message: "already a member" });
    }
    r.applications = r.applications.filter((x) => !(x.certName === certName && x.status === "pending"));
    r.applications.push({ certName, wallet: check.signer, at: now(), status: "pending" });
    broadcast(room, { type: "apply.received", certName, wallet: check.signer });
  }

  async function onMemberAdded(room: string, ws: WebSocket, certName: unknown) {
    if (typeof certName !== "string" || !certName) return reply(ws, { type: "error", message: "member.added needs certName" });
    // Same rule as readCertification: only names under the cert parent count.
    const name = normalized(certName);
    if (!name) return reply(ws, { type: "error", message: "member.added: bad certName" });
    if (!name.endsWith(`.${CERT_PARENT}`)) {
      return reply(ws, { type: "error", message: `member.added: ${certName} is not under ${CERT_PARENT}` });
    }
    const r = store.room(room);
    const app = [...r.applications].reverse().find((x) => x.certName === name);
    const wallet = app?.wallet ?? (await ens.getEnsAddress({ name }).catch(() => null));
    if (!wallet) return reply(ws, { type: "error", message: `no applicant or wallet for ${certName}` });

    const key = memberKey(room, name, wallet);
    members.invalidate(key);
    roles.invalidate(key);
    const member = memberName(room, name);
    if (!(await members(key))) return reply(ws, { type: "error", message: `${member} does not resolve to ${wallet} yet` });

    if (app && app.status !== "approved") app.status = "approved";
    broadcast(room, { type: "member.approved", certName: name, wallet, member });
  }

  /**
   * A signed Decline from a holder of the room's registrar role (the same people who may approve: the client,
   * and a lead after the hand-off; read from the member registry, cached ≤ 30 s). The latest pending application
   * for the cert name becomes "declined" (persisted) and the room sees apply.declined.
   */
  async function onDecline(room: string, ws: WebSocket, d: SignedDecline) {
    const fail = (message: string) => reply(ws, { type: "error", action: "decline", message });
    if (!isObj(d) || !isObj(d.message) || !isSig(d.signature)) return fail("decline needs { message: { room, certName, nonce, expiry }, signature }");
    const check = await verifyDecline(d, { chainId, room, seenNonce: nonces("decline", d.message.expiry), now: now() / 1000 });
    if (!check.ok) return fail(`decline rejected: ${check.reason}`);
    const certName = normalized(d.message.certName);
    if (!certName) return fail("decline rejected: bad certName");
    if (!(await isRegistrar(room, check.signer))) {
      return fail("decline rejected: only a holder of the room's registrar role can decline");
    }
    const r = store.room(room);
    const app = [...r.applications].reverse().find((x) => x.certName === certName && x.status === "pending");
    if (!app) return fail(`decline: no pending application from ${certName}`);
    // Membership is the member name in ENS: once it resolves, a decline would only hide a member who can steer.
    const mkey = memberKey(room, certName, app.wallet);
    members.invalidate(mkey);
    if (await members(mkey)) return fail("decline: already a member: remove the member name instead");
    if (app.status !== "pending") return fail(`decline: no pending application from ${certName}`); // changed meanwhile
    // One declined row per cert name: older ones are dropped.
    r.applications = r.applications.filter((x) => x === app || !(x.certName === certName && x.status === "declined"));
    app.status = "declined";
    app.declinedFor = jobKey(r);
    broadcast(room, { type: "apply.declined", certName, wallet: app.wallet, by: check.signer });
  }

  async function onControl(room: string, ws: WebSocket, c: SignedControl) {
    const check = await verifyControl(c, { chainId, room, seenNonce: nonces("control", c?.message?.expiry), now: now() / 1000 });
    if (!check.ok) return reply(ws, { type: "control.rejected", reason: check.reason });
    const r = store.room(room);
    if (!same(check.signer, r.client) && !same(check.signer, r.evaluator)) {
      return reply(ws, { type: "control.rejected", by: check.signer, reason: "only the client or the lead can pause or resume" });
    }
    const pause = c.message.action === "pause";
    r.paused = pause;
    if (!pause) {
      const waiters = resumeWaiters.get(room) ?? [];
      resumeWaiters.delete(room);
      for (const w of waiters) w();
    }
    broadcast(room, { type: pause ? "agent.paused" : "agent.resumed", by: check.signer });
  }

  /**
   * Presence. Only a hello with the wallet's fresh personal_sign over helloText(room, address, at) lists the
   * address; anything else (no wallet, unsigned, stale, another room, another signer) leaves the socket an
   * anonymous viewer (counted in `viewers`) and un-lists whatever this socket said before.
   */
  async function onHello(room: string, ws: WebSocket, msg: Obj) {
    const ok = await verifyHello(msg, { room, now: now() / 1000 });
    // The socket may have closed while the signature was checked: its close already cleaned up, add nothing.
    if (ws.readyState !== WebSocket.OPEN || !sockets.get(room)?.has(ws)) return;
    const prev = addressOf.get(ws);
    const r = view(room);
    const before = r.presence.join();
    if (!ok) {
      reply(ws, { type: "error", action: "hello", message: "hello not verified (needs a personal_sign over helloText from the last 24 h): you are an anonymous viewer" });
      if (prev) {
        addressOf.delete(ws);
        dropPresence(room, r, prev);
      }
    } else {
      const addr = getAddress(msg.address as string);
      addressOf.set(ws, addr);
      if (prev && prev !== addr) dropPresence(room, r, prev);
      if (!r.presence.includes(addr)) r.presence.push(addr);
    }
    if (r.presence.join() !== before) presence(room); // only a changed listing goes to the room
  }

  function dropPresence(room: string, r: RoomState, addr: Address) {
    const stillHere = [...socketsOf(room)].some((s) => addressOf.get(s) === addr);
    if (!stillHere) r.presence = r.presence.filter((a) => a !== addr);
  }

  // ---- Escrow decisions (relayed) ----

  const domain = () => escrowDomain(deps.escrow!.relay, deps.escrow!.salt, deps.escrow!.chainId);
  /** One relay per (room, action) at a time: a double click must not burn a second tx on NonceUsed. */
  const busy = new Set<string>();

  /** Relay unreachable or not configured: tell the sender only (nothing has been authenticated yet). */
  function unavailable(ws: WebSocket, action: string): boolean {
    if (deps.relay && deps.escrow) return false;
    reply(ws, { type: "relay.failed", action, reason: "unavailable" });
    return true;
  }

  /** Runs a relay call under the busy lock; on failure broadcasts relay.failed and returns undefined. */
  async function relayed<T>(
    room: string, ws: WebSocket, action: string, key: string, run: () => Promise<T>,
    recover?: (e: RelayError) => Promise<T | undefined>, extra: Record<string, unknown> = {},
  ): Promise<T | undefined> {
    const lock = `${room}|${key}`;
    if (busy.has(lock)) {
      reply(ws, { type: "error", action, message: `${action} is already being relayed` });
      return undefined;
    }
    busy.add(lock);
    try {
      try {
        return await run();
      } catch (e) {
        const err = e instanceof RelayError ? e : new RelayError("rpc", undefined, String(e));
        const found = recover ? await recover(err).catch(() => undefined) : undefined;
        if (found !== undefined) return found;
        broadcast(room, { type: "relay.failed", action, reason: err.reason, ...(err.tx ? { tx: err.tx } : {}), ...extra });
        return undefined;
      }
    } finally {
      busy.delete(lock);
    }
  }

  async function recovered(f: () => Promise<Address>): Promise<Address | null> {
    try {
      return await f();
    } catch {
      return null;
    }
  }

  /** A job this room already ran: never "reconcile" a failed createJob onto it. */
  const knownJob = (r: RoomState, jobId: string) =>
    r.jobId === jobId || r.history.some((e) => (e.type === "job.started" || e.type === "job.funded") && e.jobId === jobId);

  const expired = (expiry: bigint) => expiry <= BigInt(Math.floor(now() / 1000));

  function startJob(room: string, jobId: string, target: string) {
    const r = posted(room);
    Object.assign(r, { jobId, target });
    pruneSessions(); // sessions for the room's previous job end here
    steerCount.set(room, 0);
    broadcast(room, { type: "job.started", jobId, target });
    // The agent's own proven findings get an id and are recorded, so a steer can't be credited for them.
    const emit: Emit = (e) => {
      if (e.type !== "finding.proven") return void broadcast(room, e);
      const title = String(e.title ?? "");
      const fn = String(e.fn ?? "");
      const f = addFinding(r, { jobId, title, severity: String(e.severity ?? ""), fn, key: findingKey(title, fn) });
      broadcast(room, { ...e, id: f.id });
    };
    auditing.add(room);
    agent
      .audit(jobId, target, emit, waitIfPaused(room), r.agentName)
      .catch((e) => broadcast(room, { type: "agent.error", message: String(e) }))
      .finally(() => auditing.delete(room));
  }

  /**
   * The rule for a lead (invited or replacement): an active certification recorded via POST /certs
   * that meets the room's guild.evaluate rule (guild.steer if unset, as the post form does), read live.
   */
  async function leadProblem(room: string, lead: Address): Promise<string | null> {
    const rr = await rules(room);
    const rule = rr.evaluate ?? rr.steer;
    const certName = store.certOf(lead)?.certName;
    const cert = certName ? await readCertification(ens, certName, lead).catch(() => null) : null;
    if (rule && meets(cert, rule)) return null;
    const need = rule ? `${rule.skill}${rule.minScore ? ` (score ≥ ${rule.minScore})` : ""}` : "a";
    return `needs an active ${need} certification`;
  }

  async function onLeadAccept(room: string, ws: WebSocket, m: Obj) {
    if (unavailable(ws, "createJob")) return;
    const r = store.room(room);
    const p = r.pending;
    const target = r.target;
    if (!p || !r.client || !target) return reply(ws, { type: "error", message: "lead.accept: no job waiting for a lead" });
    if (!draftLive(p, now())) return reply(ws, { type: "error", message: "lead.accept: this task expired before the lead accepted" });
    const { leadSig, leadNonce, leadExpiry } = m;
    if (!isSig(leadSig) || typeof leadNonce !== "bigint" || typeof leadExpiry !== "bigint") {
      return reply(ws, { type: "error", message: "lead.accept needs { leadSig, leadNonce, leadExpiry }" });
    }
    if (expired(leadExpiry)) return reply(ws, { type: "error", message: "lead.accept: expired" });
    const accept: AcceptLead = { roomNode: p.roomNode, client: r.client, leadBps: p.req.leadBps, nonce: leadNonce, expiry: leadExpiry };
    const signer = await recovered(() => recoverAcceptLead(domain(), accept, leadSig));
    if (!same(signer ?? undefined, p.leadAddress)) {
      return reply(ws, { type: "error", message: "lead.accept rejected: only the invited lead can accept" });
    }
    // Re-checked live: the lead's certification may have been revoked since the draft.
    const problem = await leadProblem(room, p.leadAddress);
    if (problem) return reply(ws, { type: "error", message: `lead.accept rejected: the lead ${problem}` });

    const out = await relayed(room, ws, "createJob", "createJob", () => deps.relay!.createJob(p, leadSig, leadNonce, leadExpiry), async (e) => {
      // Someone may have submitted the same signed call first: our tx then reverts, but the job exists.
      if (e.reason === "rpc") return undefined;
      const jobId = await deps.relay!.findJob(p);
      if (jobId === null || knownJob(r, String(jobId))) return undefined;
      return { jobId, tx: e.tx ?? "", reconciled: true };
    });
    if (!out) return;
    delete r.pending; // drafts are refused while this relay runs, so this is still p
    broadcast(room, { type: "job.funded", jobId: String(out.jobId), tx: out.tx, ...("reconciled" in out ? { reconciled: true } : {}) });
    startJob(room, String(out.jobId), target);
  }

  async function onCredit(room: string, ws: WebSocket, c: unknown, sig: unknown, findingId: unknown) {
    if (unavailable(ws, "credit")) return;
    const credit = asCredit(c);
    if (!credit || !isSig(sig) || typeof findingId !== "string") {
      return reply(ws, { type: "error", message: "credit needs { credit: { jobId, steerer, points, findingId, nonce, expiry }, sig, findingId }" });
    }
    // The lead signs keccak256 of the finding id; the relay credits that hash once on chain.
    if (credit.findingId.toLowerCase() !== findingIdHash(findingId)) {
      return reply(ws, { type: "error", message: "credit: the signed findingId is not keccak256 of this finding id" });
    }
    if (!isPoints(credit.points)) return reply(ws, { type: "error", message: "credit: points must be 1, 2 or 3" });
    const r = store.room(room);
    if (!r.jobId || String(credit.jobId) !== r.jobId) return reply(ws, { type: "error", message: "credit: wrong job" });
    if (expired(credit.expiry)) return reply(ws, { type: "error", message: "credit: expired" });
    const signer = await recovered(() => recoverCredit(domain(), credit, sig));
    if (!signer || !same(signer, r.evaluator)) return reply(ws, { type: "error", message: "credit rejected: only the lead can credit" });

    // The credit must pay for one specific proven steer of this job, once.
    const f = (r.findings ?? []).find((x) => x.id === findingId && x.jobId === r.jobId);
    if (!f) return reply(ws, { type: "error", message: "credit: no such proven finding in this job" });
    if (!f.via || !f.steerer) return reply(ws, { type: "error", message: "credit: the agent found this on its own; only a proven steer earns credit" });
    if (f.duplicateOf) return reply(ws, { type: "error", message: `credit: already found by the agent (${f.duplicateOf}); not creditable` });
    if (f.credited) return reply(ws, { type: "error", message: "credit: this finding was already credited" });
    if (!same(credit.steerer, f.steerer)) return reply(ws, { type: "error", message: `credit: this finding was proven by ${f.via}, not ${credit.steerer}` });
    const app = [...r.applications].reverse().find((a) => a.status === "approved" && a.certName === f.via && same(a.wallet, credit.steerer));
    if (!app) return reply(ws, { type: "error", message: "credit: the steerer is not an approved member of this room" });
    if (crediting.has(f.id)) return reply(ws, { type: "error", message: "credit: this finding's credit is already being relayed" });
    // An earlier attested attempt may have timed out and still land: a retry must not change the points,
    // so that whichever attempt lands (the retry then reconciles on creditedFinding), the recorded points are right.
    if (f.attested && f.attested.points !== credit.points) {
      return reply(ws, { type: "error", message: `credit: an earlier credit of ${f.attested.points} points for this finding may still land; retry with ${f.attested.points} points` });
    }

    crediting.add(f.id);
    if (!f.attested) {
      f.attested = { points: credit.points }; // persisted before the relay signs and submits
      persist();
    }
    let out: { tx: string } | undefined;
    try {
      out = await relayed(room, ws, "credit", `credit|${f.id}`, () => deps.relay!.credit(credit, sig));
    } finally {
      crediting.delete(f.id);
    }
    if (!out) return;
    f.credited = { points: credit.points, tx: out.tx };
    persist();
    const { certName } = app;
    broadcast(room, { type: "steer.credited", certName, steerer: credit.steerer, points: credit.points, findingId: f.id, tx: out.tx });
    // The on-chain credit stands whatever happens to the score write.
    if (!deps.scores) return broadcast(room, { type: "score.failed", certName, points: credit.points, reason: "unavailable" });
    try {
      const score = await deps.scores.add(certName, credit.points);
      broadcast(room, { type: "score.updated", certName, score });
    } catch (e) {
      broadcast(room, { type: "score.failed", certName, points: credit.points, reason: String(e) });
    }
  }

  async function onRelease(room: string, ws: WebSocket, rel: unknown, sig: unknown) {
    if (unavailable(ws, "release")) return;
    const release = asRelease(rel);
    if (!release || !isSig(sig)) return reply(ws, { type: "error", message: "release needs { release: { jobId, approve, nonce, expiry }, sig }" });
    const r = store.room(room);
    if (!r.jobId || String(release.jobId) !== r.jobId) return reply(ws, { type: "error", message: "release: wrong job" });
    if (expired(release.expiry)) return reply(ws, { type: "error", message: "release: expired" });
    const signer = await recovered(() => recoverRelease(domain(), release, sig));
    if (!signer || !same(signer, r.evaluator)) return reply(ws, { type: "error", message: "release rejected: only the lead can approve or reject" });

    const out = await relayed(room, ws, "release", "release", () => deps.relay!.release(release, sig));
    if (!out) return;
    const jobId = r.jobId;
    delete r.jobId; // the escrow has paid out or refunded: the job is closed
    pruneSessions();
    r.leadOffers = [];
    r.finished = { jobId, lead: getAddress(signer), outcome: release.approve ? "approved" : "rejected", ...(r.agentOwner ? { agentOwner: r.agentOwner } : {}), ...(r.agentName ? { agentName: r.agentName } : {}) };
    broadcast(room, { type: release.approve ? "job.approved" : "job.rejected", jobId, tx: out.tx });
    const name = r.finished.agentName;
    if (name) {
      const proven = (r.findings ?? []).filter((f) => f.jobId === jobId && !f.duplicateOf).length;
      void agentRecords(room, name, r.finished.agentOwner, async () => {
        const jobs = (await num(name, "guild.jobs")) + 1;
        const findings = (await num(name, "guild.findings")) + proven;
        return [["guild.jobs", String(jobs)], ["guild.findings", String(findings)]];
      });
    }
  }

  /** Per-agent queue for record writes: a rating's reputation read and its write stay in order. */
  const recordTails = new Map<string, Promise<unknown>>();
  const num = async (name: string, key: string) => {
    const raw = await deps.agentRecords!.read(name, key);
    if (raw === "") return 0;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`${key} is not a number: ${raw}`);
    return Number(raw);
  };
  /**
   * Fire-and-forget: the agent writes its own records after the reply. Never throws and never delays
   * the release/feedback flow; failures are broadcast as agent.records.failed. Writes nothing unless the
   * name's key is the job's agent owner.
   */
  function agentRecords(room: string, name: string, owner: Address | undefined, compute: () => Promise<[string, string][]>): Promise<void> {
    const w = deps.agentRecords;
    if (!w) {
      broadcast(room, { type: "agent.records.failed", agent: name, reason: "unavailable" });
      return Promise.resolve();
    }
    const run = (recordTails.get(name) ?? Promise.resolve()).then(async () => {
      const keyAddr = await w.keyAddress(name);
      if (!keyAddr) throw new Error(`no key for ${name}`);
      // the key writes for the agent that did the job only (a name's registry entry can be an impostor's)
      if (!owner || !same(keyAddr, owner)) throw new Error(`key for ${name} does not own this job`);
      const records = await compute();
      const txs = await w.write(name, records);
      broadcast(room, { type: "agent.records", agent: name, records: Object.fromEntries(records), txs });
    }).catch((e) => {
      broadcast(room, { type: "agent.records.failed", agent: name, reason: e instanceof Error ? e.message : String(e) });
    });
    recordTails.set(name, run);
    return run;
  }

  /**
   * The room's latest approved/rejected job and its lead at release. Rooms released before `finished`
   * was recorded fall back to the last job.approved/job.rejected in history and the current lead.
   */
  function finishedJob(r: RoomState): FinishedJob | null {
    if (r.finished) return r.finished;
    const e = [...r.history].reverse().find((x) => x.type === "job.approved" || x.type === "job.rejected" || x.type === "job.refunded");
    if (!e || e.type === "job.refunded" || !r.evaluator) return null;
    return { jobId: String(e.jobId), lead: r.evaluator, outcome: e.type === "job.approved" ? "approved" : "rejected" };
  }

  /**
   * Agent feedback: the finished job's client or lead (at release) rates the agent that did it, once
   * each. Checked here (signature over the registry's domain, uri hash, expiry, job finished, signer is a
   * party, agentId is the job's agent in the registry, not rated yet), then relayed; AgentRegistry
   * re-checks everything on chain.
   */
  async function onFeedback(room: string, ws: WebSocket, m: Obj) {
    // every error reply names the action, so the sender's rating form can show it
    const reply = (ws_: WebSocket, e: { type: string; [k: string]: unknown }) => replyTo(ws_, e.type === "error" ? { ...e, action: "feedback" } : e);
    if (!deps.relay || !deps.registry) return reply(ws, { type: "relay.failed", action: "feedback", reason: "unavailable" });
    const f = asFeedback(m.feedback);
    const { uri, sig } = m;
    if (!f || typeof uri !== "string" || !isSig(sig)) {
      return reply(ws, { type: "error", message: "feedback needs { feedback: { agentId, jobId, score (-100..100), uriHash, nonce, expiry }, uri, sig }" });
    }
    if (uri.length > MAX_FEEDBACK_URI) return reply(ws, { type: "error", message: `feedback: the note is longer than ${MAX_FEEDBACK_URI} characters` });
    if (hashFeedbackUri(uri) !== f.uriHash.toLowerCase()) return reply(ws, { type: "error", message: "feedback: uri does not match the signed uriHash" });
    const r = store.room(room);
    const done = finishedJob(r);
    if (!done) return reply(ws, { type: "error", message: "feedback: this room has no finished (approved or rejected) job to rate" });
    if (String(f.jobId) !== done.jobId) return reply(ws, { type: "error", message: `feedback: wrong job (the finished job is ${done.jobId})` });
    if (expired(f.expiry)) return reply(ws, { type: "error", message: "feedback: expired" });
    const { address, salt, chainId: sigChain } = deps.registry;
    const signer = await recovered(() => recoverFeedback(registryDomain(address, salt, sigChain), f, sig));
    if (!signer || (!same(signer, r.client) && !same(signer, done.lead))) {
      return reply(ws, { type: "error", message: "feedback rejected: only the client or the lead of the job can rate the agent" });
    }
    if (deps.agents) {
      let owner: Address | undefined;
      try {
        owner = (await deps.agents.list()).find((a) => a.agentId === f.agentId)?.owner;
      } catch (e) {
        console.error("agent registry read failed:", e);
        return reply(ws, { type: "error", message: "feedback: could not read the agent registry from Tachi" });
      }
      // the finished job's agent owner; jobs finished before it was recorded: the room's (old behaviour)
      if (!same(owner, done.agentOwner ?? r.agentOwner)) return reply(ws, { type: "error", message: `feedback: agent #${f.agentId} is not the agent that did this job` });
    }
    const already = () => (r.feedback ?? []).some((x) => x.jobId === done.jobId && same(x.from, signer));
    if (already()) return reply(ws, { type: "error", message: "feedback: you already rated the agent for this job" });

    // A revert or a reconciliation miss while the registry already records this party's rating (another
    // copy or tab got there first): catch up with the chain instead of reporting a failure.
    const out = await relayed<{ tx: string; alreadyRated?: true }>(
      room, ws, "feedback", `feedback|${signer.toLowerCase()}`,
      () => deps.relay!.feedback({ feedback: f, uri, sig }),
      async (e) => (e.reason !== "rpc" && (await deps.relay!.feedbackGiven(f.jobId, signer)) ? { tx: "", alreadyRated: true as const } : undefined),
      { from: getAddress(signer) },
    );
    if (!out || already()) return;
    const agentId = String(f.agentId);
    const entry = { agentId, jobId: done.jobId, from: getAddress(signer), score: f.score, uri, tx: out.tx, ...(out.alreadyRated ? { alreadyRated: true as const } : {}) };
    (r.feedback ??= []).push({ ...entry, at: now() });
    invalidateReputation(agentId); // the next GET /agents reads the new totals
    broadcast(room, { type: "agent.feedback", ...entry });
    // Only the finished job's own agent name: a job finished before it was recorded never borrows the room's
    // current (possibly newer draft's) agent.
    const name = done.agentName;
    if (!name && r.agentName) {
      broadcast(room, { type: "agent.records.failed", agent: `agent #${agentId}`, reason: "the finished job has no recorded agent name" });
    } else if (name) {
      void agentRecords(room, name, done.agentOwner, async () => {
        const rep = await deps.relay!.reputation(f.agentId); // fresh, inside the agent's queue
        if (rep.jobs <= 0) throw new Error("no ratings to average");
        return [["guild.rating", String(Math.round(Number(rep.scoreSum) / rep.jobs))]];
      });
    }
  }

  async function onLeadChange(room: string, ws: WebSocket, m: Obj) {
    if (unavailable(ws, "setEvaluator")) return;
    const set = asSetEvaluator(m.setEvaluator);
    const accept = asAcceptLead(m.accept);
    const { sig, leadSig } = m;
    if (!set || !accept || !isSig(sig) || !isSig(leadSig)) {
      return reply(ws, { type: "error", message: "lead.change needs { setEvaluator, sig, accept, leadSig }" });
    }
    const r = store.room(room);
    if (!r.jobId || String(set.jobId) !== r.jobId) return reply(ws, { type: "error", message: "lead.change: wrong job" });
    if (expired(set.expiry) || expired(accept.expiry)) return reply(ws, { type: "error", message: "lead.change: expired" });
    if (accept.roomNode.toLowerCase() !== namehash(normalize(room)) || !same(accept.client, r.client)) {
      return reply(ws, { type: "error", message: "lead.change: the accept is for another room or client" });
    }
    const client = await recovered(() => recoverSetEvaluator(domain(), set, sig));
    if (!client || !same(client, r.client)) return reply(ws, { type: "error", message: "lead.change rejected: only the client can change the lead" });
    const newLead = await recovered(() => recoverAcceptLead(domain(), accept, leadSig));
    if (!newLead || !same(newLead, set.evaluator)) return reply(ws, { type: "error", message: "lead.change rejected: the new lead must sign the accept" });

    const out = await relayed(room, ws, "setEvaluator", "setEvaluator", () =>
      deps.relay!.setEvaluator({
        jobId: set.jobId, evaluator: set.evaluator, nonce: set.nonce, expiry: set.expiry, clientSig: sig,
        leadNonce: accept.nonce, leadExpiry: accept.expiry, leadSig,
      }),
    );
    if (!out) return;
    r.evaluator = getAddress(set.evaluator);
    r.leadOffers = [];
    broadcast(room, { type: "lead.changed", lead: r.evaluator, tx: out.tx });
  }

  /**
   * A candidate lead's signed AcceptLead for this room's job, kept until the client completes
   * lead.change with it. Only a qualified candidate may offer: an active certification (recorded via
   * POST /certs) meeting the room's guild.evaluate rule (guild.steer if unset, as the post form does),
   * and not the client, the current lead or the agent owner. Latest offer per signer wins; an
   * unexpired offer is never evicted, so when MAX_OFFERS are waiting a newcomer is refused. Rate-limited
   * per socket. Offers live in state, not history, so they can't evict catch-up events.
   */
  const offerTimes = new WeakMap<WebSocket, number[]>();

  async function onLeadOffer(room: string, ws: WebSocket, m: Obj) {
    const t = now();
    const times = (offerTimes.get(ws) ?? []).filter((x) => t - x < 60_000);
    if (times.length >= OFFER_RATE) return reply(ws, { type: "error", message: "lead.offer: too many offers; wait a minute" });
    offerTimes.set(ws, [...times, t]);

    const accept = asAcceptLead(m.accept);
    const { leadSig } = m;
    if (!accept || !isSig(leadSig)) return reply(ws, { type: "error", message: "lead.offer needs { accept, leadSig }" });
    const r = store.room(room);
    if (!r.jobId || !r.client || r.leadBps === undefined) return reply(ws, { type: "error", message: "lead.offer: no funded job in this room" });
    if (accept.roomNode.toLowerCase() !== namehash(normalize(room)) || !same(accept.client, r.client)) {
      return reply(ws, { type: "error", message: "lead.offer: the accept is for another room or client" });
    }
    if (accept.leadBps !== r.leadBps) return reply(ws, { type: "error", message: `lead.offer: the lead fee must be ${r.leadBps} bps` });
    const nowS = BigInt(Math.floor(t / 1000));
    if (accept.expiry <= nowS || accept.expiry > nowS + MAX_OFFER_SECONDS) {
      return reply(ws, { type: "error", message: "lead.offer: expiry must be within a day" });
    }
    const lead = await recovered(() => recoverAcceptLead(domain(), accept, leadSig));
    if (!lead) return reply(ws, { type: "error", message: "lead.offer: bad signature" });
    if (same(lead, r.client)) return reply(ws, { type: "error", message: "lead.offer: the client can't be the lead" });
    if (same(lead, r.evaluator)) return reply(ws, { type: "error", message: "lead.offer: already the lead" });
    if (same(lead, r.agentOwner)) return reply(ws, { type: "error", message: "lead.offer: the agent owner can't be the lead" });

    const problem = await leadProblem(room, lead);
    if (problem) return reply(ws, { type: "error", message: `lead.offer: ${problem}` });

    const others = (r.leadOffers ?? []).filter((o) => !same(o.lead, lead) && o.accept.expiry > nowS);
    if (others.length >= MAX_OFFERS) return reply(ws, { type: "error", message: "lead.offer: the room's offer list is full; try again later" });
    const offer: LeadOffer = { lead: getAddress(lead), accept, leadSig, at: t };
    r.leadOffers = [...others, offer];
    persist();
    const msg = toWire({ type: "lead.offered", ...offer });
    for (const s of socketsOf(room)) if (s.readyState === WebSocket.OPEN) s.send(msg);
  }

  // ---- HTTP ----

  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, authorization" };
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json", ...cors }).end(toWire(body));

  async function readBody(req: IncomingMessage): Promise<string> {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) throw new Error("body too large");
    }
    return body;
  }

  /** Constant-time check of "Authorization: Bearer <ADMIN_TOKEN>". */
  function isAdmin(req: IncomingMessage): boolean {
    const want = Buffer.from(`Bearer ${deps.adminToken}`);
    const got = Buffer.from(String(req.headers.authorization ?? ""));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  async function postJob(req: IncomingMessage, res: ServerResponse) {
    if (!deps.adminToken) return json(res, 404, { error: "not found" });
    if (!isAdmin(req)) return json(res, 401, { error: "admin token required" });
    let body: { room?: unknown; jobId?: unknown; target?: unknown };
    try {
      body = fromWire((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    const { room, jobId, target } = body;
    if (typeof room !== "string" || !room.endsWith(".eth")) return json(res, 400, { error: "room must be an ENS name" });
    if (jobId === undefined || jobId === null) return json(res, 400, { error: "jobId required" });
    if (typeof target !== "string" || !(await isTarget(target))) return json(res, 400, { error: "target must be one of GET /targets" });
    const r = store.has(room) ? store.room(room) : undefined;
    // Escrowed rooms start jobs only through funding: overwriting their jobId would wedge credit/release.
    if (r?.client || r?.pending) return json(res, 409, { error: "this room has a client; its jobs start only when the escrow is funded" });
    if (auditing.has(room)) return json(res, 409, { error: "an audit is already running in this room" });

    startJob(room, String(jobId), target);
    return json(res, 202, { ok: true });
  }

  /** After the deadline, relays GuildEscrow.refundExpired: the job's fee goes back to its client. */
  async function postRefund(res: ServerResponse, room: string) {
    if (!deps.relay || !deps.escrow) return json(res, 503, { error: "escrow relay unavailable" });
    const r = store.has(room) ? store.room(room) : undefined;
    if (!r?.jobId || !r.client) return json(res, 404, { error: "no funded job in this room" });
    if (r.deadline === undefined) return json(res, 409, { error: "this job's deadline is unknown to the server" });
    const nowS = BigInt(Math.floor(now() / 1000));
    if (nowS < r.deadline) return json(res, 409, { error: `the job's deadline has not passed (${r.deadline - nowS} s left)` });
    const lock = `${room}|refund`;
    if (busy.has(lock) || busy.has(`${room}|release`)) return json(res, 409, { error: "a release or refund is already being relayed" });
    busy.add(lock);
    try {
      const jobId = r.jobId;
      const { tx } = await deps.relay.refundExpired(BigInt(jobId));
      delete r.jobId; // refunded: the job is closed
      pruneSessions();
      r.leadOffers = [];
      broadcast(room, { type: "job.refunded", jobId, tx });
      return json(res, 200, { jobId, tx });
    } catch (e) {
      const reason = e instanceof RelayError ? e.reason : "rpc";
      console.error(`refund for ${room} failed:`, e);
      return json(res, 502, { error: `refund ${reason}` });
    } finally {
      busy.delete(lock);
    }
  }

  async function postDraft(req: IncomingMessage, res: ServerResponse) {
    if (!deps.escrow) return json(res, 503, { error: "escrow relay unavailable" });
    let body: { room?: unknown; req?: unknown; clientSig?: unknown; permit?: unknown; client?: unknown };
    try {
      body = fromWire((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    const { room, clientSig } = body;
    if (typeof room !== "string" || !room.endsWith(".eth")) return json(res, 400, { error: "room must be an ENS name" });
    const job = asCreateJobReq(body.req);
    if (!job) return json(res, 400, { error: "req must be a CreateJob request" });
    const permit = asPermit(body.permit);
    if (!permit) return json(res, 400, { error: "permit must be { value, deadline, v, r, s }" });
    if (!isSig(clientSig)) return json(res, 400, { error: "bad client signature" });
    if (body.client !== undefined && (typeof body.client !== "string" || !isAddress(body.client))) {
      return json(res, 400, { error: "client must be an address" });
    }
    let node: Hex;
    try {
      node = namehash(normalize(room));
    } catch {
      return json(res, 400, { error: "bad room name" });
    }
    if (job.roomNode.toLowerCase() !== node) return json(res, 400, { error: "req.roomNode is not this room's namehash" });
    const nowS = BigInt(Math.floor(now() / 1000));
    if (job.expiry <= nowS || permit.deadline <= nowS) return json(res, 400, { error: "request or permit expired" });
    if (job.deadline <= nowS || job.deadline > nowS + MAX_DEADLINE_SECONDS) {
      return json(res, 400, { error: `the job deadline must be in the future and at most ${MAX_DEADLINE_SECONDS / 86_400n} days ahead` });
    }
    if (permit.value < job.amount) return json(res, 400, { error: "permit value below the job amount" });

    let client: Address;
    try {
      client = await recoverCreateJob(domain(), job, clientSig);
    } catch {
      return json(res, 400, { error: "bad client signature" });
    }
    if (body.client !== undefined && !same(client, body.client as string)) return json(res, 400, { error: "bad client signature" });
    if (same(client, job.evaluator)) return json(res, 400, { error: "the client cannot be the lead" });
    // GuildEscrow.createJob reverts with RoleConflict for these; refuse before anyone signs an accept.
    if (same(job.agentOwner, client)) return json(res, 400, { error: "the client cannot be the agent owner" });
    if (same(job.agentOwner, job.evaluator)) return json(res, 400, { error: "the agent owner cannot be the lead" });
    // Every draft's permit is signed over the client's current TestUSD nonce: a second unfunded draft
    // would share it, and whichever is funded first invalidates the other's permit.
    const waitingElsewhere = () => {
      const waiting = pendingRoomOf(client);
      return waiting && waiting !== room
        ? json(res, 409, { error: `you already have a task waiting for its lead in ${waiting}; wait for it to be funded or to expire first` })
        : undefined;
    };
    if (waitingElsewhere()) return;

    // Only the room's ENS owner may post its job; otherwise anyone could claim an unclaimed room.
    // Read fresh (the client may have just minted the room), and refuse when ownership is unknown.
    let owner: Address | null;
    try {
      owner = await nameOwner(room, ens);
    } catch (e) {
      console.error(`owner lookup for ${room} failed:`, e);
      return json(res, 502, { error: "could not read the room's ENS owner" });
    }
    if (!owner || !same(owner, client)) return json(res, 403, { error: "the client does not own this room name" });

    rules.invalidate(room); // the client may have just set guild.target
    const target = (await rules(room)).target;
    if (!target || !(await isTarget(target))) return json(res, 400, { error: "the room's guild.target must be one of GET /targets" });
    // The same rule a replacement lead must meet (lead.offer), read live from ENS.
    const problem = await leadProblem(room, job.evaluator);
    if (problem) return json(res, 403, { error: `the lead ${problem} (recorded with POST /certs)` });

    // The agent the client picked: registered, not retired, and paid in the escrow's token (its ENS preference).
    let agentName: string | undefined;
    if (deps.agents) {
      let entry: Awaited<ReturnType<AgentDirectory["list"]>>[number] | undefined;
      try {
        entry = (await deps.agents.list()).find((a) => same(a.owner, job.agentOwner));
      } catch (e) {
        console.error("agent registry read failed:", e);
        return json(res, 502, { error: "could not read the agent registry from Tachi" });
      }
      if (!entry) return json(res, 400, { error: "agentOwner is not a registered agent" });
      agentName = entry.ensName;
      let profile: AgentProfile;
      try {
        profile = await freshProfile(agentName);
      } catch (e) {
        console.error(`profile read for ${agentName} failed:`, e);
        return json(res, 502, { error: "could not read the agent's ENS payment preferences" });
      }
      // AgentRegistry.register is permissionless: the name is the agent's only if its own records point at this entry.
      // Unverified, the job never runs under the claimed name (its playbook, its key-backed records).
      let registration: string;
      try {
        registration = await registrationRecord(agentName, entry.agentId, profile.resolver);
      } catch (e) {
        console.error(`agent-registration read for ${agentName} failed:`, e);
        return json(res, 502, { error: "could not read the agent's ENS records" });
      }
      if (!registration.trim()) return json(res, 400, { error: `${agentName} is not verified by its ENS records` });
      if (profile.status === "retired") return json(res, 400, { error: `${agentName} is retired and takes no new jobs` });
      if (deps.relay) {
        const terms = await termsOr502(res);
        if (!terms) return;
        if (!acceptsToken(profile.payment, TACHI_CHAIN_ID, terms.token)) {
          return json(res, 400, { error: `${agentName} does not list tUSD on Tachi in its ENS payment preferences` });
        }
      }
    }

    const r = posted(room);
    if (r.jobId) return json(res, 409, { error: `room already has job ${r.jobId}` });
    if (r.client && !same(r.client, client)) return json(res, 409, { error: "room belongs to another client" });
    if (busy.has(`${room}|createJob`)) return json(res, 409, { error: "the lead's accept is being relayed" });
    // Again, after the awaits above: a concurrent draft from this client for another room may have landed meanwhile.
    if (waitingElsewhere()) return;

    const pending: PendingJob = { roomNode: job.roomNode, room, req: job, clientSig, permit, leadAddress: job.evaluator, createdAt: now() };
    Object.assign(r, { pending, client, evaluator: job.evaluator, target, reward: job.amount, leadBps: job.leadBps, agentOwner: job.agentOwner, deadline: job.deadline });
    if (agentName) r.agentName = agentName;
    else delete r.agentName;
    broadcast(room, { type: "lead.invited", lead: job.evaluator, client });
    return json(res, 202, { ok: true, client });
  }

  async function postCert(req: IncomingMessage, res: ServerResponse) {
    let body: { certName?: unknown; address?: unknown };
    try {
      body = fromWire((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    const { certName, address } = body;
    if (!isAddr(address)) return json(res, 400, { error: "address must be an address" });
    if (typeof certName !== "string") return json(res, 400, { error: "certName required" });
    let name: string;
    try {
      name = normalize(certName);
    } catch {
      return json(res, 400, { error: "bad certName" });
    }
    const suffix = `.${CERT_PARENT}`;
    const label = name.endsWith(suffix) ? name.slice(0, -suffix.length) : "";
    if (!label || label.includes(".")) return json(res, 400, { error: `certName must be <label>.${CERT_PARENT}` });

    let cert: Awaited<ReturnType<typeof readCertification>>;
    try {
      cert = await readCertification(ens, name, address);
    } catch (e) {
      console.error(`certification lookup for ${name} failed:`, e);
      return json(res, 502, { error: "could not read the certification from ENS" });
    }
    if (!cert) return json(res, 403, { error: `${name} does not resolve to ${address}` });
    if (!cert.active) return json(res, 403, { error: `${name} is revoked` });

    store.setCert({ certName: name, address: getAddress(address), at: now() });
    persist();
    return json(res, 201, { certName: name, address: getAddress(address), skills: cert.skills, score: cert.score });
  }

  /**
   * The room where `client` has a live unfunded draft (waiting for its lead), if any. A draft whose
   * request or permit has expired can never be funded and its permit never consumes the token nonce,
   * so it doesn't count.
   */
  const pendingRoomOf = (client: string) =>
    store.list().find((r) => r.pending && draftLive(r.pending, now()) && same(r.client, client))?.name ?? null;

  const cooldownMs = deps.faucet?.cooldownMs ?? FAUCET_COOLDOWN_MS;
  const perHour = deps.faucet?.perHour ?? FAUCET_PER_HOUR;
  let mintInFlight = false;
  /** Attempt times (ms) in the last hour; kept in the store, so a restart doesn't reopen the hourly cap. */
  const recentMints = store.recentMints();

  async function postFaucet(req: IncomingMessage, res: ServerResponse) {
    if (!deps.relay) return json(res, 503, { error: "faucet unavailable" });
    let body: { address?: unknown };
    try {
      body = fromWire((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    if (!isAddr(body.address)) return json(res, 400, { error: "address must be an address" });
    const to = getAddress(body.address);
    const t = now();
    const last = store.faucetAt(to);
    if (last !== undefined && t - last < cooldownMs) {
      return json(res, 429, { error: `this address was funded recently; try again in ${Math.ceil((last + cooldownMs - t) / 60_000)} min` });
    }
    // One mint at a time, so escrow txs never queue behind more than one mint on the relay key.
    if (mintInFlight) return json(res, 429, { error: "the faucet is busy; try again in a minute" });
    while (recentMints.length && t - recentMints[0]! >= 3600_000) recentMints.shift();
    if (recentMints.length >= perHour) return json(res, 429, { error: "the faucet's hourly limit is reached; try again later" });

    mintInFlight = true;
    try {
      let balance: bigint;
      try {
        balance = await deps.relay.tokenBalance(to);
      } catch (e) {
        console.error(`faucet balance read for ${to} failed:`, e);
        return json(res, 502, { error: "could not read the balance from Tachi" });
      }
      if (balance >= FAUCET_CAP) return json(res, 409, { error: "this address already holds 1000 tUSD or more" });
      recentMints.push(t);
      persist();
      const { tx } = await deps.relay.mint(to, FAUCET_CAP);
      store.setFaucetAt(to, now());
      persist();
      return json(res, 200, { tx, amount: FAUCET_CAP });
    } catch (e) {
      const reason = e instanceof RelayError ? e.reason : "rpc";
      console.error(`faucet mint to ${to} failed:`, e);
      return json(res, 502, { error: `mint ${reason}` });
    } finally {
      mintInFlight = false;
    }
  }

  async function getPermit(res: ServerResponse, owner: string) {
    if (!deps.relay || !deps.escrow) return json(res, 503, { error: "escrow relay unavailable" });
    if (!isAddress(owner)) return json(res, 400, { error: "not an address" });
    try {
      return json(res, 200, { ...(await deps.relay.permitContext(getAddress(owner))), pending: pendingRoomOf(owner) });
    } catch (e) {
      console.error("permit context read failed:", e);
      return json(res, 502, { error: "could not read the token from Tachi" });
    }
  }

  /**
   * Reputation (AgentRegistry.agents) per agent for GET /agents: a read is reused for REP_TTL_MS; reads race
   * REP_WAIT_MS so the list never waits long. A failed read drops the agent's entry (its fields are omitted).
   */
  const REP_TTL_MS = 30_000;
  const REP_WAIT_MS = 1000;
  const reputations = new Map<string, { rep: Reputation; at: number }>();
  const repReads = new Map<string, Promise<void>>();
  /** Bumped on invalidate: a read that started before it never stores its (older) result. */
  const repGen = new Map<string, number>();
  function invalidateReputation(k: string) {
    repGen.set(k, (repGen.get(k) ?? 0) + 1);
    reputations.delete(k);
    repReads.delete(k);
  }
  function readReputation(agentId: bigint): Promise<void> {
    const k = String(agentId);
    const hit = reputations.get(k);
    if (hit && now() - hit.at < REP_TTL_MS) return Promise.resolve();
    let p = repReads.get(k);
    if (!p) {
      const gen = repGen.get(k) ?? 0;
      const current = () => (repGen.get(k) ?? 0) === gen;
      const read: Promise<void> = deps.relay!.reputation(agentId).then(
        (rep) => { if (current()) reputations.set(k, { rep, at: now() }); },
        (e) => { if (current()) reputations.delete(k); console.error(`reputation read for agent #${k} failed:`, e); },
      ).finally(() => { if (repReads.get(k) === read) repReads.delete(k); });
      p = read;
      repReads.set(k, p);
    }
    return p;
  }
  async function withReputation<T extends { agentId: bigint }>(list: T[]): Promise<(T & { jobs?: number; scoreSum?: number })[]> {
    if (!deps.relay || !deps.registry || list.length === 0) return list;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(list.map((a) => readReputation(a.agentId))),
      new Promise<void>((r) => { timer = setTimeout(r, REP_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    return list.map((a) => {
      const hit = reputations.get(String(a.agentId));
      return hit ? { ...a, jobs: hit.rep.jobs, scoreSum: Number(hit.rep.scoreSum) } : a;
    });
  }

  /** All registry entries, or with ?capability= only those whose capability matches (exact, case-insensitive). */
  async function getAgents(res: ServerResponse, capability: string | null) {
    if (!deps.agents) return json(res, 200, []);
    try {
      const all = await deps.agents.list();
      const want = capability?.trim().toLowerCase();
      const listed = want ? all.filter((a) => a.capability.trim().toLowerCase() === want) : all;
      // Retired agents take no new jobs: hide them. A profile read that fails keeps the agent.
      const live = (
        await Promise.all(listed.map(async (a) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            // a read slower than REP_WAIT_MS keeps the agent, like a failed one
            const p = await Promise.race([profileOf(a.ensName), new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), REP_WAIT_MS); })]);
            return p?.status === "retired" ? null : a;
          } catch (e) {
            console.error(`profile read for ${a.ensName} failed:`, e);
            return a;
          } finally {
            clearTimeout(timer);
          }
        }))
      ).filter((a): a is NonNullable<typeof a> => a !== null);
      return json(res, 200, await withReputation(live));
    } catch (e) {
      console.error("agent registry read failed:", e);
      return json(res, 502, { error: "could not read the agent registry from Tachi" });
    }
  }

  /**
   * How long GET /fleet waits for each agent's ENS profile. Longer than /agents' REP_WAIT_MS: the fleet page is not on
   * the posting path, and a cold profile read (several resolver calls) can take over a second; on timeout the agent
   * still shows, as status "unknown".
   */
  const FLEET_PROFILE_WAIT_MS = 5000;

  const fleetAccountCached = deps.fleetAccount ? cached(CACHE_MS, () => deps.fleetAccount!()) : undefined;

  async function getFleetAccount(res: ServerResponse) {
    if (!fleetAccountCached) return json(res, 404, { error: "no fleet account configured" });
    try {
      return json(res, 200, await fleetAccountCached("account"));
    } catch (e) {
      console.error("fleet account read failed:", e);
      return json(res, 502, { error: "could not read the fleet account" });
    }
  }

  /** The fleet page's feed: registry + ENS profile + reputation + teachers per agent, oldest generation first. */
  async function getFleet(res: ServerResponse) {
    if (!deps.agents) return json(res, 200, []);
    try {
      const listed = await deps.agents.list();
      const rows = await Promise.all(listed.map(async (a) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let profile: AgentProfile | undefined;
        try {
          profile = await Promise.race([profileOf(a.ensName), new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), FLEET_PROFILE_WAIT_MS); })]);
        } catch (e) {
          console.error(`profile read for ${a.ensName} failed:`, e);
        } finally {
          clearTimeout(timer);
        }
        const teachers = teachersOf(await loadPlaybook(a.ensName));
        return {
          agentId: a.agentId, ensName: a.ensName, owner: a.owner, capability: a.capability,
          generation: profile?.generation ?? 1, parent: profile?.parent ?? null, status: profile?.status ?? "unknown",
          selfReported: { jobs: profile?.jobs ?? null, findings: profile?.findings ?? null, rating: profile?.rating ?? null },
          payment: profile?.payment ?? null, resolver: profile?.resolver ?? null, teachers,
        };
      }));
      const withRep = await withReputation(rows);
      withRep.sort((x, y) => x.generation - y.generation || (x.agentId < y.agentId ? -1 : x.agentId > y.agentId ? 1 : 0));
      return json(res, 200, withRep);
    } catch (e) {
      console.error("agent registry read failed:", e);
      return json(res, 502, { error: "could not read the agent registry from Tachi" });
    }
  }

  async function getTerms(res: ServerResponse) {
    if (!deps.relay) return json(res, 503, { error: "escrow relay unavailable" });
    const terms = await termsOr502(res);
    if (terms) return json(res, 200, terms);
  }

  /** The escrow's terms, or undefined after replying 502 (needs deps.relay). */
  async function termsOr502(res: ServerResponse): Promise<EscrowTerms | undefined> {
    try {
      return await deps.relay!.terms();
    } catch (e) {
      console.error("escrow terms read failed:", e);
      json(res, 502, { error: "could not read the escrow terms from Tachi" });
      return undefined;
    }
  }

  async function getPlaybook(res: ServerResponse, agentName: string | null) {
    // the name picks a file in the playbook dir: only ENS-name characters
    if (agentName && !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(agentName)) return json(res, 400, { error: "bad agent name" });
    const book = await (agentName ? loadPlaybook(agentName) : (deps.playbook ?? loadPlaybook)());
    return json(res, 200, book.map((l) => ({ id: l.id, rule: l.rule, taughtBy: l.learnedFrom, jobId: l.jobId, status: l.status, hits: l.hits })));
  }

  const lastAt = (r: RoomState) => r.history.at(-1)?.at ?? 0;

  /**
   * The registry's agent count for /stats. agents.list() reads the Tachi RPC with no timeout (the first
   * call scans logs from AGENT_REGISTRY_FROM_HEIGHT), so it races AGENTS_WAIT_MS and falls back to the last
   * known count (0 until one succeeds); a successful count is reused for AGENTS_TTL_MS.
   */
  const AGENTS_WAIT_MS = 1000;
  const AGENTS_TTL_MS = 30_000;
  let agentCount = { n: 0, at: -Infinity };
  let agentRead: Promise<void> | undefined;
  async function countAgents(): Promise<number> {
    if (!deps.agents) return 0;
    if (now() - agentCount.at < AGENTS_TTL_MS) return agentCount.n;
    agentRead ??= deps.agents.list().then(
      (l) => { agentCount = { n: l.length, at: now() }; },
      (e) => { console.error("agent registry read failed:", e); },
    ).finally(() => { agentRead = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([agentRead, new Promise<void>((r) => { timer = setTimeout(r, AGENTS_WAIT_MS); })]);
    clearTimeout(timer);
    return agentCount.n;
  }

  async function getStats(res: ServerResponse) {
    const posted = store.list().filter((r) => r.client);
    const t = now();
    const OPEN: RoomStatus[] = ["awaiting-lead", "in-progress", "open"];
    const steerers = new Set<string>();
    let paidOut = 0, proven = 0, credited = 0;
    let last: { r: RoomState; e: RoomEvent } | undefined;
    for (const r of posted) {
      for (const e of r.history) {
        if (e.type === "steer.received" && typeof e.by === "string") steerers.add(e.by);
        if (e.type === "job.approved") {
          paidOut++;
          if (typeof e.at === "number" && (!last || e.at >= last.e.at)) last = { r, e };
        }
      }
      for (const f of r.findings ?? []) {
        if (f.via) steerers.add(f.via);
        if (f.duplicateOf) continue; // a steer re-proving the agent's own finding: not a new proof, not creditable
        proven++;
        if (f.credited) credited++;
      }
    }
    const agents = await countAgents();
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    let lastRun: Record<string, string> | undefined;
    if (last) {
      const jobId = String(last.e.jobId ?? "");
      const fundTx = str(last.r.history.find((e) => e.type === "job.funded" && String(e.jobId) === jobId)?.tx);
      const creditTx = str(last.r.findings?.find((f) => f.jobId === jobId && f.credited)?.credited?.tx);
      const releaseTx = str(last.e.tx);
      lastRun = { room: last.r.name, jobId, ...(fundTx ? { fundTx } : {}), ...(creditTx ? { creditTx } : {}), ...(releaseTx ? { releaseTx } : {}) };
    }
    return json(res, 200, {
      rooms: posted.length,
      open: posted.filter((r) => OPEN.includes(roomStatus(r, t))).length,
      paidOut, steerers: steerers.size, proven, credited, agents,
      ...(lastRun ? { lastRun } : {}),
    });
  }

  const http = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") return void res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST" }).end();
      if (req.method === "POST" && url.pathname === "/jobs") return await postJob(req, res);
      if (req.method === "POST" && url.pathname === "/jobs/draft") return await postDraft(req, res);
      const refund = /^\/jobs\/([^/]+)\/refund$/.exec(url.pathname);
      if (req.method === "POST" && refund) {
        let name: string;
        try {
          name = decodeURIComponent(refund[1]!);
        } catch {
          return json(res, 400, { error: "bad room name" });
        }
        return await postRefund(res, name);
      }
      if (req.method === "GET" && url.pathname === "/targets") return json(res, 200, await listTargets());
      if (req.method === "POST" && url.pathname === "/certs") return await postCert(req, res);
      if (req.method === "GET" && url.pathname === "/rooms") {
        return json(res, 200, store.list().filter((r) => r.client).sort((a, b) => lastAt(b) - lastAt(a)).map((r) => roomCard(r, now())));
      }
      if (req.method === "GET" && url.pathname === "/fleet") return await getFleet(res);
      if (req.method === "GET" && url.pathname === "/fleet/account") return await getFleetAccount(res);
      if (req.method === "POST" && isOwnerRelayPath(url.pathname)) {
        const r = await ownerRelayRoute(deps.ownerRelay, url.pathname, await readBody(req), req.socket.remoteAddress ?? "");
        return json(res, r.status, r.body);
      }
      if (req.method === "GET" && url.pathname === "/agents") return await getAgents(res, url.searchParams.get("capability"));
      if (req.method === "GET" && url.pathname === "/stats") return await getStats(res);
      if (req.method === "GET" && url.pathname === "/playbook") return await getPlaybook(res, url.searchParams.get("agent"));
      if (req.method === "GET" && url.pathname === "/escrow/terms") return await getTerms(res);
      if (req.method === "POST" && url.pathname === "/faucet") return await postFaucet(req, res);
      const p = /^\/permit\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && p) return await getPermit(res, p[1]!);
      const c = /^\/certs\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && c) {
        if (!isAddress(c[1]!)) return json(res, 400, { error: "not an address" });
        const cert = store.certOf(c[1]!);
        return cert ? json(res, 200, cert) : json(res, 404, { error: "no certification recorded for this address" });
      }
      const m = /^\/rooms\/([^/]+)\/state$/.exec(url.pathname);
      if (req.method === "GET" && m) {
        let name: string;
        try {
          name = decodeURIComponent(m[1]!);
        } catch {
          return json(res, 400, { error: "bad room name" });
        }
        if (!name.endsWith(".eth")) return json(res, 404, { error: "room must be an ENS name" });
        const empty: RoomState = { name, paused: false, history: [], applications: [], presence: [] };
        return json(res, 200, store.has(name) ? store.room(name) : (ephemeral.get(name) ?? empty));
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });

  // ---- WebSocket ----

  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws, req) => {
    // A throw here would escape the upgrade handler and kill the process: "//" breaks new URL,
    // "%E0%A4%A" breaks decodeURIComponent.
    let path: string;
    let room: string;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
      room = decodeURIComponent(path.replace(/^\/rooms\//, ""));
    } catch {
      return ws.close(1008, "bad room name");
    }
    if (!path.startsWith("/rooms/") || !room.endsWith(".eth")) return ws.close(1008, "room must be an ENS name");
    socketsOf(room).add(ws);
    presence(room);

    ws.on("message", (raw) => {
      let msg: { type?: unknown; [k: string]: unknown };
      try {
        msg = fromWire(String(raw));
      } catch {
        return reply(ws, { type: "error", message: "bad message" });
      }
      const toSender = (e: unknown) => reply(ws, { type: "error", message: String(e) });
      if (msg?.type === "hello") return void onHello(room, ws, msg).catch(toSender);
      // Everything else acts on a posted room; an unposted name keeps nothing (no disk, no history).
      if (!store.has(room)) return reply(ws, { type: "error", message: "this room has no posted task on this server" });
      switch (msg?.type) {
        case "steer":
          return void onSteer(room, ws, msg.steer as SignedSteer | SessionSteer).catch((e) => broadcast(room, { type: "agent.error", message: String(e) }));
        case "device.pass":
          return void onPass(room, ws, msg).catch((e) => {
            console.error("device.pass failed:", e);
            reply(ws, { type: "device.blocked", reason: "couldn't check this pass; try again" });
          });
        case "apply":
          return void onApply(room, ws, msg.apply as SignedApply).catch(toSender);
        case "member.added":
          return void onMemberAdded(room, ws, msg.certName).catch(toSender);
        case "decline":
          return void onDecline(room, ws, msg.decline as SignedDecline).catch(toSender);
        case "control":
          return void onControl(room, ws, msg.control as SignedControl).catch(toSender);
        case "lead.accept":
          return void onLeadAccept(room, ws, msg).catch(toSender);
        case "credit":
          return void onCredit(room, ws, msg.credit, msg.sig, msg.findingId).catch(toSender);
        case "release":
          return void onRelease(room, ws, msg.release, msg.sig).catch(toSender);
        case "lead.change":
          return void onLeadChange(room, ws, msg).catch(toSender);
        case "lead.offer":
          if (unavailable(ws, "setEvaluator")) return;
          return void onLeadOffer(room, ws, msg).catch(toSender);
        case "feedback":
          return void onFeedback(room, ws, msg).catch((e) => reply(ws, { type: "error", action: "feedback", message: String(e) }));
        default:
          return reply(ws, { type: "error", message: `unknown message type ${String(msg?.type)}` });
      }
    });
    ws.on("close", () => {
      socketsOf(room).delete(ws);
      const addr = addressOf.get(ws);
      if (addr) dropPresence(room, view(room), addr);
      if (socketsOf(room).size === 0) {
        sockets.delete(room);
        ephemeral.delete(room);
        return;
      }
      presence(room);
    });
  });

  // Sessions restored from the store: drop the ones that expired or whose job ended while the server was down, and
  // re-read every other one from ENS on its first steer (a DeviceRemoved while the server was down was never seen).
  for (const s of sessions.values()) s.checkedAt = 0;
  pruneSessions();
  const unwatchDevices = deps.devices && deps.deviceEvents ? deps.deviceEvents(onDeviceEvent) : undefined;

  return {
    http,
    wss,
    /** Starts listening; resolves with the bound port (pass 0 for a random one). */
    listen: (port: number) =>
      new Promise<number>((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, () => resolve((http.address() as AddressInfo).port));
      }),
    close: async () => {
      unwatchDevices?.();
      for (const s of wss.clients) s.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await store.save().catch((e) => console.error("room store save failed:", e));
    },
  };
}
