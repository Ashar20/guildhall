/**
 * EscrowRelay: delivers users' signed escrow decisions to GuildEscrowRelay (on Tachi).
 * The server checks each signature before relaying, but the contract re-checks everything:
 * the relayer delivers, it never decides.
 *
 * The real implementation is `tachiRelay` (./tachi-relay.ts: simulate → build → sign → send → poll
 * receipt); `fakeRelay` stands in for tests and local runs.
 *
 * Credits carry two signatures: the lead's Credit (from the web) and the relay's CreditAttest, signed
 * here with the credit-attestor key (CREDIT_ATTESTOR_KEY, GuildEscrowRelay.attestor). The room server
 * calls `credit` only after its finding checks (proven, the steerer's, not yet credited), so on chain a
 * lead alone can't credit, and the relay credits each finding id once.
 */
import { keccak256, toHex, type Address, type Hex, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { escrowDomain, signCreditAttest, TACHI_SALT, type Credit, type Feedback, type Release } from "@guildhall/steer";
import type { PendingJob } from "./store.js";

export type RelayReason = "rpc" | "reverted" | "timeout";

/** rpc: the node could not be reached or refused the tx; reverted: receipt status 0; timeout: no receipt in time. */
export class RelayError extends Error {
  constructor(
    readonly reason: RelayReason,
    readonly tx?: string,
    message = `relay ${reason}`,
  ) {
    super(message);
    this.name = "RelayError";
  }
}

/** Arguments of GuildEscrowRelay.setEvaluatorBySig (same order). */
export type SetEvaluatorCall = {
  jobId: bigint;
  evaluator: Address;
  nonce: bigint;
  expiry: bigint;
  clientSig: Hex;
  leadNonce: bigint;
  leadExpiry: bigint;
  leadSig: Hex;
};

/**
 * Arguments of AgentRegistry.giveFeedbackBySig: the signed Feedback (it carries keccak256(uri)), the
 * uri itself and the party's signature (domain: registryDomain(AgentRegistry, salt)).
 */
export type FeedbackCall = { feedback: Feedback; uri: string; sig: Hex };

/** AgentRegistry.agents(agentId): how many feedbacks the agent has and their score sum (-100..100 each). */
export type Reputation = { jobs: number; scoreSum: bigint };

/**
 * Nonces: GuildEscrowRelay keeps ONE nonce space per signer, shared by every message type
 * (CreateJob, AcceptLead, SetEvaluator, Credit, Release) and every job. Signers must never reuse a
 * nonce across messages: generate a random 256-bit nonce per signature (web: crypto.getRandomValues).
 * Reconciliation after a timeout relies on this, plus a check of the message's on-chain effect.
 */
export interface EscrowRelay {
  /** createJobBySig(req, clientSig, permit, leadSig, leadNonce, leadExpiry); jobId from the JobCreated event. */
  createJob(p: PendingJob, leadSig: Hex, leadNonce: bigint, leadExpiry: bigint): Promise<{ jobId: bigint; tx: string }>;
  /**
   * The job that exactly this signed request created, or null. Anyone can copy a signed
   * createJobBySig call and submit it first; our tx then reverts with NonceUsed although the job
   * exists. The server asks this before declaring a createJob failed.
   *
   * Matching on roomNode alone is not enough: anyone can create a job naming any room with their
   * own signatures, and a room may hold older jobs. The real implementation must check that the
   * client's request nonce is burned (relay.usedNonce(client, req.nonce)) and return the newest
   * JobCreated(roomNode, client = the signer of p.clientSig).
   */
  findJob(p: PendingJob): Promise<bigint | null>;
  setEvaluator(c: SetEvaluatorCall): Promise<{ tx: string }>;
  /**
   * creditBySig(c..., leadSig, attestorSig): the relay signs the CreditAttest for `c` with its attestor key
   * and submits both. Call only after the server's credit checks. A timed-out or reverted call counts as
   * landed when creditedFinding(jobId, findingId) is set and the steerer holds at least these points (every
   * on-chain credit of a finding carries this server's attestation, so an earlier attempt that landed late counts).
   */
  credit(c: Credit, sig: Hex): Promise<{ tx: string }>;
  release(r: Release, sig: Hex): Promise<{ tx: string }>;
  /** GuildEscrow.refundExpired(jobId): permissionless after the deadline; the fee goes back to the job's client. */
  refundExpired(jobId: bigint): Promise<{ tx: string }>;
  /** TestUSD faucet (platform key). */
  mint(to: Address, amount: bigint): Promise<{ tx: string }>;
  /** What a client needs to sign a TestUSD permit for createJobBySig: the token, the spender (GuildEscrow) and token.nonces(owner). */
  permitContext(owner: Address): Promise<PermitContext>;
  /** TestUSD.balanceOf(owner) (a view; the faucet skips wallets that already hold FAUCET_CAP). */
  tokenBalance(owner: Address): Promise<bigint>;
  /**
   * AgentRegistry.giveFeedbackBySig. The registry keeps its own per-signer nonce space (feedback only);
   * a timed-out or reverted call counts as given when the nonce is burned there AND
   * feedbackGiven(jobId, signer) is set (one feedback per party per job).
   */
  feedback(c: FeedbackCall): Promise<{ tx: string }>;
  /** AgentRegistry.agents(agentId) (a view). */
  reputation(agentId: bigint): Promise<Reputation>;
  /** AgentRegistry.feedbackGiven(jobId, party) (a view): has this party rated this job on chain? */
  feedbackGiven(jobId: bigint, party: Address): Promise<boolean>;
  /** GuildEscrow.token(), platformBps(), steererBps() (immutable views). */
  terms(): Promise<EscrowTerms>;
}

/** The fake escrow's payment token (what a draft's agent must list in its ENS payment preference). */
export const FAKE_ESCROW_TOKEN: Address = "0x00000000000000000000000000000000000dEaD1";

/** GuildEscrow's immutable terms: the payment token and the platform / steerer fee shares (bps). */
export type EscrowTerms = { token: Address; platformBps: number; steererBps: number };

export type PermitContext = { token: Address; spender: Address; nonce: bigint };

/** TestUSD.FAUCET_CAP: 1,000 tUSD (6 decimals), the most one mint may give. */
export const FAUCET_CAP = 1_000_000_000n;

export type FakeRelayCall =
  | { action: "createJob"; p: PendingJob; leadSig: Hex; leadNonce: bigint; leadExpiry: bigint }
  | { action: "setEvaluator"; c: SetEvaluatorCall }
  | { action: "credit"; c: Credit; sig: Hex; attestorSig: Hex }
  | { action: "release"; r: Release; sig: Hex }
  | { action: "refund"; jobId: bigint }
  | { action: "mint"; to: Address; amount: bigint }
  | { action: "feedback"; c: FeedbackCall };

/**
 * In-memory relay. Set `fail` (at creation or later) to make every call throw that RelayError;
 * clear it to succeed again. `frontRun(p)` creates a job as if someone else had submitted the
 * client's signed request first. `attestor` (default: a fresh random key) signs each credit's
 * CreditAttest over `domain` (default: the fake relay address, TACHI_SALT), as the real relay does.
 */
export function fakeRelay(opts: { fail?: RelayReason; terms?: Partial<EscrowTerms>; attestor?: LocalAccount; domain?: ReturnType<typeof escrowDomain> } = {}) {
  let jobCount = 0n;
  let txCount = 0;
  /** jobId -> the request that created it (stands in for JobCreated events + usedNonce). */
  const jobs = new Map<bigint, PendingJob>();
  const calls: FakeRelayCall[] = [];
  const tx = () => keccak256(toHex(`fake-tx-${++txCount}`));
  const attestor = opts.attestor ?? privateKeyToAccount(generatePrivateKey());

  const relay = {
    fail: opts.fail as RelayReason | undefined,
    token: "0x00000000000000000000000000000000000fa4e2" as Address,
    escrow: "0x00000000000000000000000000000000000fa4e3" as Address,
    /** The credit-attestor's address (GuildEscrowRelay.attestor on the real relay). */
    attestor: attestor.address,
    /** EIP-712 domain the attestor signs under. */
    domain: opts.domain ?? escrowDomain("0x00000000000000000000000000000000000fa4e5", TACHI_SALT),
    /** owner (lowercase) -> TestUSD.nonces(owner) */
    permitNonces: new Map<string, bigint>(),
    /** owner (lowercase) -> TestUSD balance; mint adds to it */
    balances: new Map<string, bigint>(),
    /** agentId -> reputation; feedback adds to it */
    reputations: new Map<bigint, Reputation>(),
    /** "<jobId>|<party lowercase>" rated on chain (set by tests; feedback does not recover signers) */
    given: new Set<string>(),
    calls,
    jobs,
    /** What terms() returns; tests may change it. */
    termsValue: { token: FAKE_ESCROW_TOKEN, platformBps: 1000, steererBps: 3000, ...opts.terms } as EscrowTerms,
    /** Creates the job as if someone else had submitted p's signed call (or any other request) first. */
    frontRun(p: PendingJob): bigint {
      jobs.set(++jobCount, p);
      return jobCount;
    },
    async createJob(p: PendingJob, leadSig: Hex, leadNonce: bigint, leadExpiry: bigint) {
      calls.push({ action: "createJob", p, leadSig, leadNonce, leadExpiry });
      check();
      return { jobId: relay.frontRun(p), tx: tx() };
    },
    async findJob(p: PendingJob) {
      if (relay.fail === "rpc") throw new RelayError("rpc");
      const ids = [...jobs].filter(([, q]) => q.roomNode === p.roomNode && q.clientSig === p.clientSig).map(([id]) => id);
      return ids.length ? ids[ids.length - 1]! : null;
    },
    async setEvaluator(c: SetEvaluatorCall) {
      calls.push({ action: "setEvaluator", c });
      check();
      return { tx: tx() };
    },
    async credit(c: Credit, sig: Hex) {
      calls.push({ action: "credit", c, sig, attestorSig: await signCreditAttest(attestor, relay.domain, c) });
      check();
      return { tx: tx() };
    },
    async release(r: Release, sig: Hex) {
      calls.push({ action: "release", r, sig });
      check();
      return { tx: tx() };
    },
    async refundExpired(jobId: bigint) {
      calls.push({ action: "refund", jobId });
      check();
      return { tx: tx() };
    },
    async mint(to: Address, amount: bigint) {
      calls.push({ action: "mint", to, amount });
      check();
      relay.balances.set(to.toLowerCase(), (relay.balances.get(to.toLowerCase()) ?? 0n) + amount);
      return { tx: tx() };
    },
    async permitContext(owner: Address) {
      if (relay.fail === "rpc") throw new RelayError("rpc");
      return { token: relay.token, spender: relay.escrow, nonce: relay.permitNonces.get(owner.toLowerCase()) ?? 0n };
    },
    async tokenBalance(owner: Address) {
      if (relay.fail === "rpc") throw new RelayError("rpc");
      return relay.balances.get(owner.toLowerCase()) ?? 0n;
    },
    async feedback(c: FeedbackCall) {
      calls.push({ action: "feedback", c });
      check();
      const r = relay.reputations.get(c.feedback.agentId) ?? { jobs: 0, scoreSum: 0n };
      relay.reputations.set(c.feedback.agentId, { jobs: r.jobs + 1, scoreSum: r.scoreSum + BigInt(c.feedback.score) });
      return { tx: tx() };
    },
    async reputation(agentId: bigint) {
      if (relay.fail === "rpc") throw new RelayError("rpc");
      return relay.reputations.get(agentId) ?? { jobs: 0, scoreSum: 0n };
    },
    async feedbackGiven(jobId: bigint, party: Address) {
      if (relay.fail === "rpc") throw new RelayError("rpc");
      return relay.given.has(`${jobId}|${party.toLowerCase()}`);
    },
    async terms() {
      if (relay.fail === "rpc") throw new RelayError("rpc");
      return relay.termsValue;
    },
  };
  function check() {
    // A reverted tx still has a hash; rpc and timeout failures may not.
    if (relay.fail) throw new RelayError(relay.fail, relay.fail === "reverted" ? tx() : undefined);
  }
  return relay satisfies EscrowRelay;
}

export type FakeRelay = ReturnType<typeof fakeRelay>;
