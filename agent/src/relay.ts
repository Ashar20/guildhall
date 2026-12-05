/**
 * EscrowRelay: delivers users' signed escrow decisions to GuildEscrowRelay (on Tachi).
 * The server checks each signature before relaying, but the contract re-checks everything:
 * the relayer delivers, it never decides.
 *
 * The real implementation is `tachiRelay` (./tachi-relay.ts: simulate → build → sign → send → poll
 * receipt); `fakeRelay` stands in for tests and local runs.
 */
import { keccak256, toHex, type Address, type Hex } from "viem";
import type { Credit, Release } from "@guildhall/steer";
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
  credit(c: Credit, sig: Hex): Promise<{ tx: string }>;
  release(r: Release, sig: Hex): Promise<{ tx: string }>;
  /** TestUSD faucet (platform key). */
  mint(to: Address, amount: bigint): Promise<{ tx: string }>;
}

export type FakeRelayCall =
  | { action: "createJob"; p: PendingJob; leadSig: Hex; leadNonce: bigint; leadExpiry: bigint }
  | { action: "setEvaluator"; c: SetEvaluatorCall }
  | { action: "credit"; c: Credit; sig: Hex }
  | { action: "release"; r: Release; sig: Hex }
  | { action: "mint"; to: Address; amount: bigint };

/**
 * In-memory relay. Set `fail` (at creation or later) to make every call throw that RelayError;
 * clear it to succeed again. `frontRun(p)` creates a job as if someone else had submitted the
 * client's signed request first.
 */
export function fakeRelay(opts: { fail?: RelayReason } = {}) {
  let jobCount = 0n;
  let txCount = 0;
  /** jobId -> the request that created it (stands in for JobCreated events + usedNonce). */
  const jobs = new Map<bigint, PendingJob>();
  const calls: FakeRelayCall[] = [];
  const tx = () => keccak256(toHex(`fake-tx-${++txCount}`));

  const relay = {
    fail: opts.fail as RelayReason | undefined,
    calls,
    jobs,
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
      calls.push({ action: "credit", c, sig });
      check();
      return { tx: tx() };
    },
    async release(r: Release, sig: Hex) {
      calls.push({ action: "release", r, sig });
      check();
      return { tx: tx() };
    },
    async mint(to: Address, amount: bigint) {
      calls.push({ action: "mint", to, amount });
      check();
      return { tx: tx() };
    },
  };
  function check() {
    // A reverted tx still has a hash; rpc and timeout failures may not.
    if (relay.fail) throw new RelayError(relay.fail, relay.fail === "reverted" ? tx() : undefined);
  }
  return relay satisfies EscrowRelay;
}

export type FakeRelay = ReturnType<typeof fakeRelay>;
