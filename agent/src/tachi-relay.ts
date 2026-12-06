/**
 * tachiRelay: the real EscrowRelay. Submits users' signed escrow decisions to GuildEscrowRelay on
 * Tachi Signet, paying gas from TACHI_RELAY_KEY's VTXOs. Sequence per tx (docs/superpowers/spikes/tachi.md):
 *
 *   evmCall (simulate) → gasLimit = min(ceil(gas_used × 1.2), 1,000,000) → pick VTXOs covering
 *   maxGasFeeSats, change to self → buildCallTx → signEVMTx (BIP-340 Schnorr) → sendEvmTx (CheckTx
 *   code 0) → poll getEvmReceipt until it lands or `timeoutMs` passes → status must be 1.
 *
 * Sends are serialized through one queue: two txs from one key race on nonce and VTXO selection.
 * Reads (usedNonce, jobs, roomOf…) are evmCall views and skip the queue.
 *
 * Reconciliation: every *BySig call burns the signer's nonce on the relay in the same tx, and a
 * revert undoes that. The nonce space is shared by all of a signer's messages, so a burned nonce
 * alone only proves that SOME message with that nonce landed. A release or lead change that
 * times out or reverts is reported as success only when the nonce is burned AND the escrow shows
 * this message's effect (release: job status Approved/Rejected as asked; lead change: the job's
 * evaluator is the new lead). A credit is the exception: it is reconciled by creditedFinding(jobId, findingId)
 * plus the steerer's points alone, whatever nonce landed (see `credit`). So a
 * landed-but-timed-out tx, or a copy someone else submitted first, never wedges the room.
 * createJob is reconciled by the server through findJob.
 *
 * Credits: the relay signs each credit's CreditAttest with `attestorKey` (CREDIT_ATTESTOR_KEY; its address
 * is GuildEscrowRelay.attestor) and submits it beside the lead's Credit. The room server calls `credit`
 * only after its finding checks. The key is never logged.
 *
 * Agent feedback goes to the AgentRegistry (`registry`), which keeps its own per-signer nonces: a
 * feedback is reconciled when the registry burned the signer's nonce AND records feedbackGiven(job, signer).
 */
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  MAX_GAS_PER_EVM_CALL,
  MIN_GAS_PRICE,
  buildCallTx,
  evmAddressFromPubKey,
  evmTxHash,
  maxGasFeeSats,
  signEVMTx,
  type EVMReceipt,
  type TachiClient,
} from "@tachibtc/tachi-sdk-ts";
import { privateKeyToAccount } from "viem/accounts";
import {
  bytesToHex,
  decodeFunctionResult,
  encodeFunctionData,
  hexToBytes,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
} from "viem";
import {
  SEPOLIA_CHAIN_ID,
  TACHI_SALT,
  escrowDomain,
  recoverCreateJob,
  recoverFeedback,
  registryDomain,
  recoverCredit,
  recoverRelease,
  signCreditAttest,
  recoverSetEvaluator,
  type Credit,
  type Release,
} from "@guildhall/steer";
import { RelayError, type EscrowRelay, type EscrowTerms, type FeedbackCall, type Reputation, type SetEvaluatorCall } from "./relay.js";
import type { PendingJob } from "./store.js";

/** The TachiClient calls the relay uses (tests pass a stub). */
export type TachiLike = Pick<TachiClient, "evmCall" | "getEvmNonce" | "getAddressVtxos" | "sendEvmTx" | "getEvmReceipt">;

// Hand-written to match contracts/src/GuildEscrowRelay.sol, GuildEscrow.sol and TestUSD.sol.
export const relayAbi = parseAbi([
  "struct CreateJobReq { address agentOwner; address evaluator; uint96 amount; uint64 deadline; bytes32 roomNode; uint16 leadBps; uint256 nonce; uint64 expiry; }",
  "struct PermitSig { uint256 value; uint256 deadline; uint8 v; bytes32 r; bytes32 s; }",
  "function createJobBySig(CreateJobReq req, bytes clientSig, PermitSig permit, bytes leadSig, uint256 leadNonce, uint64 leadExpiry) returns (uint256 jobId)",
  "function setEvaluatorBySig(uint256 jobId, address evaluator, uint256 nonce, uint64 expiry, bytes clientSig, uint256 leadNonce, uint64 leadExpiry, bytes leadSig)",
  "function creditBySig(uint256 jobId, address steerer, uint32 points, bytes32 findingId, uint256 nonce, uint64 expiry, bytes leadSig, bytes attestorSig)",
  "function creditedFinding(uint256 jobId, bytes32 findingId) view returns (bool)",
  "function attestor() view returns (address)",
  "function releaseBySig(uint256 jobId, bool approve, uint256 nonce, uint64 expiry, bytes sig)",
  "function usedNonce(address signer, uint256 nonce) view returns (bool)",
  "function roomOf(uint256 jobId) view returns (bytes32)",
  "function escrow() view returns (address)",
  "function token() view returns (address)",
]);
export const escrowAbi = parseAbi([
  "function jobCount() view returns (uint256)",
  "function pointsOf(uint256 jobId, address steerer) view returns (uint32)",
  "function jobs(uint256 jobId) view returns (address client, address agentOwner, address evaluator, uint96 amount, uint64 deadline, uint8 status, uint32 totalPoints, uint16 leadBps)",
  "function refundExpired(uint256 jobId)",
  "function token() view returns (address)",
  "function platformBps() view returns (uint16)",
  "function steererBps() view returns (uint16)",
  "event JobCreated(uint256 indexed jobId, address indexed client, address indexed agentOwner, address evaluator, uint256 amount, bytes32 roomNode)",
]);
export const registryAbi = parseAbi([
  "function giveFeedbackBySig(uint256 agentId, uint256 jobId, int8 score, string uri, uint256 nonce, uint64 expiry, bytes sig)",
  "function usedNonce(address signer, uint256 nonce) view returns (bool)",
  "function feedbackGiven(uint256 jobId, address party) view returns (bool)",
  "function agents(uint256 agentId) view returns (address owner, uint32 jobs, int64 scoreSum)",
  "event FeedbackGiven(uint256 indexed agentId, uint256 indexed jobId, address indexed from, int8 score, string uri)",
]);
export const tokenAbi = parseAbi(["function mint(address to, uint256 amount)", "function nonces(address owner) view returns (uint256)", "function balanceOf(address owner) view returns (uint256)"]);

/** min(ceil(gasUsed × 1.2), Tachi's per-tx cap). */
export const gasLimitFor = (gasUsed: bigint): bigint => {
  const g = (gasUsed * 12n + 9n) / 10n;
  return g < MAX_GAS_PER_EVM_CALL ? g : MAX_GAS_PER_EVM_CALL;
};

export type TachiRelayOptions = {
  client: TachiLike;
  /** TACHI_RELAY_KEY: 32-byte secp256k1 secret (hex, 0x optional). Pays gas; never logged. */
  key: string;
  /** CREDIT_ATTESTOR_KEY: 32-byte secp256k1 secret (hex, 0x optional), GuildEscrowRelay.attestor's key. Signs CreditAttest; never logged. */
  attestorKey: string;
  /** GuildEscrowRelay on Tachi (also the EIP-712 verifyingContract). */
  relay: Address;
  /** AgentRegistry on Tachi (verifyingContract of feedback). Absent: feedback and reputation throw RelayError("rpc"). */
  registry?: Address;
  salt?: Hex;
  sigChainId?: number;
  /** Receipt polling. Defaults: every 2 s for 60 s. */
  pollMs?: number;
  timeoutMs?: number;
  /** How many of the newest jobs findJob scans (Tachi has no log index). Default 256. */
  scanLimit?: number;
};

/** Any non-RelayError from the node (network, HTTP, bad JSON) is an rpc failure. */
async function rpc<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof RelayError) throw e;
    throw new RelayError("rpc", undefined, `${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function tachiRelay(opts: TachiRelayOptions) {
  const { client, relay } = opts;
  const pollMs = opts.pollMs ?? 2_000;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const scanLimit = BigInt(opts.scanLimit ?? 256);
  const domain = escrowDomain(relay, opts.salt ?? TACHI_SALT, opts.sigChainId ?? SEPOLIA_CHAIN_ID);

  const sk = hexToBytes(`0x${opts.key.replace(/^0x/, "")}`);
  const pubKey = bytesToHex(schnorr.getPublicKey(sk)).slice(2); // x-only, no 0x
  const sender = evmAddressFromPubKey(pubKey) as Address;
  const signer = (h: Uint8Array) => schnorr.sign(h, sk);
  const attestor = privateKeyToAccount(`0x${opts.attestorKey.replace(/^0x/, "")}`);

  // ---- reads ----

  async function view<T>(to: Address, abi: typeof relayAbi | typeof escrowAbi | typeof tokenAbi | typeof registryAbi, functionName: string, args: readonly unknown[] = []): Promise<T> {
    const data = encodeFunctionData({ abi, functionName, args } as never);
    const r = await rpc(`evmCall ${functionName}`, () => client.evmCall({ from: sender, to, data }));
    if (r.status !== 1) throw new RelayError("rpc", undefined, `${functionName} view failed: ${r.error ?? r.return_data}`);
    return decodeFunctionResult({ abi, functionName, data: r.return_data as Hex } as never) as T;
  }
  const usedNonce = (who: Address, nonce: bigint) => view<boolean>(relay, relayAbi, "usedNonce", [who, nonce]);
  const registry = () => {
    if (!opts.registry) throw new RelayError("rpc", undefined, "no AgentRegistry configured (AGENT_REGISTRY_ADDRESS)");
    return opts.registry;
  };
  const feedbackDomain = () => registryDomain(registry(), opts.salt ?? TACHI_SALT, opts.sigChainId ?? SEPOLIA_CHAIN_ID);
  let escrowAddr: Address | undefined;
  const escrow = async () => (escrowAddr ??= await view<Address>(relay, relayAbi, "escrow"));
  let termsCache: EscrowTerms | undefined;
  let tokenAddr: Address | undefined;
  const token = async () => (tokenAddr ??= await view<Address>(relay, relayAbi, "token"));

  // ---- writes ----

  let tail: Promise<unknown> = Promise.resolve();
  /** Runs sends one at a time; a failure is returned to its caller and does not stop the queue. */
  function queued<T>(f: () => Promise<T>): Promise<T> {
    const run = tail.then(f, f);
    tail = run.catch(() => undefined);
    return run;
  }

  async function pickInputs(fee: bigint) {
    const { vtxos } = await rpc("getAddressVtxos", () => client.getAddressVtxos(pubKey));
    const spendable = vtxos.filter((v) => !v.spent && !v.locked).sort((a, b) => b.amount - a.amount);
    const inputs: string[] = [];
    let total = 0n;
    for (const v of spendable) {
      if (total >= fee) break;
      inputs.push(v.id);
      total += BigInt(v.amount);
    }
    if (total < fee) throw new RelayError("rpc", undefined, `relay key has ${total} spendable sats, needs ${fee} for gas`);
    return { inputs, change: total - fee };
  }

  async function waitReceipt(hash: string): Promise<EVMReceipt> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      try {
        return await client.getEvmReceipt(hash);
      } catch (e) {
        // Only "no evm receipt for tx" means pending; anything else is the node failing.
        const msg = e instanceof Error ? e.message : String(e);
        if (!/no evm receipt/i.test(msg)) throw new RelayError("rpc", hash, `getEvmReceipt ${hash}: ${msg}`);
      }
    }
    throw new RelayError("timeout", hash, `no receipt for ${hash} after ${timeoutMs} ms`);
  }

  /** Simulate, build, sign, send and wait; resolves only for a status-1 receipt. */
  const send = (what: string, to: Address, data: Hex) =>
    queued(async () => {
      const sim = await rpc(`evmCall ${what}`, () => client.evmCall({ from: sender, to, data }));
      if (sim.status !== 1) throw new RelayError("reverted", undefined, `${what} simulation reverted: ${sim.error ?? sim.return_data}`);
      const gasUsed = BigInt(sim.gas_used);
      if (gasUsed > MAX_GAS_PER_EVM_CALL) throw new RelayError("reverted", undefined, `${what} needs ${gasUsed} gas, over Tachi's cap`);
      const gasLimit = gasLimitFor(gasUsed);
      const gasPrice = MIN_GAS_PRICE;
      const { inputs, change } = await pickInputs(maxGasFeeSats({ gasLimit, gasPrice }));
      const nonce = await rpc("getEvmNonce", () => client.getEvmNonce(pubKey));
      const unsigned = buildCallTx({
        inputs,
        outputs: change > 0n ? [{ owner: pubKey, amount: change }] : [],
        pubKey,
        nonce,
        gasLimit,
        gasPrice,
        to,
        data,
      });
      const signed = await signEVMTx(unsigned, signer);
      const hash = await evmTxHash(signed);
      const res = await rpc(`sendEvmTx ${what}`, () => client.sendEvmTx(signed));
      const check = res.result as { code?: number; log?: string } | undefined;
      if (check?.code !== 0) throw new RelayError("rpc", undefined, `${what} CheckTx code ${check?.code}: ${check?.log ?? ""}`);
      const receipt = await waitReceipt(hash);
      if (receipt.status !== 1) throw new RelayError("reverted", hash, `${what} reverted: ${receipt.error ?? receipt.return_data ?? ""}`);
      return { tx: hash, receipt };
    });

  type JobRow = readonly [Address, Address, Address, bigint, bigint, number, number, number];
  const jobRow = async (jobId: bigint) => view<JobRow>(await escrow(), escrowAbi, "jobs", [jobId]);
  const APPROVED = 2; // GuildEscrow.Status { None, Open, Approved, Rejected, Refunded }
  const REJECTED = 3;
  const REFUNDED = 4;

  /**
   * Runs a signed call; on timeout or revert, succeeds only if the signer's nonce is burned on chain
   * AND `effect()` shows this message's change on the escrow (through this tx or someone's copy).
   */
  async function reconciled(
    what: string,
    run: () => Promise<{ tx: string }>,
    who: () => Promise<Address>,
    nonce: bigint,
    effect: () => Promise<boolean>,
    burned: (who: Address, nonce: bigint) => Promise<boolean> = usedNonce,
  ) {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof RelayError) || e.reason === "rpc") throw e;
      let landed: boolean;
      try {
        landed = (await burned(await who(), nonce)) && (await effect());
      } catch (le) {
        throw new RelayError(e.reason, e.tx, `${e.message}; ${what} reconciliation failed: ${le instanceof Error ? le.message : String(le)}`);
      }
      if (landed) return { tx: e.tx ?? "", reconciled: true as const };
      throw e;
    }
  }

  const impl = {
    sender,
    /** The credit-attestor's address (must equal GuildEscrowRelay.attestor, see `attestorOnChain`). */
    attestor: attestor.address,
    /** GuildEscrowRelay.attestor(): if it is not `attestor`, every credit reverts BadSig. */
    attestorOnChain: () => view<Address>(relay, relayAbi, "attestor"),
    async createJob(p: PendingJob, leadSig: Hex, leadNonce: bigint, leadExpiry: bigint) {
      const data = encodeFunctionData({
        abi: relayAbi,
        functionName: "createJobBySig",
        args: [p.req, p.clientSig, p.permit, leadSig, leadNonce, leadExpiry],
      });
      const { tx, receipt } = await send("createJobBySig", relay, data);
      const logs = parseEventLogs({ abi: escrowAbi, eventName: "JobCreated", logs: receipt.logs as never });
      const created = logs[0];
      if (!created) throw new RelayError("reverted", tx, "createJobBySig receipt has no JobCreated event");
      return { jobId: created.args.jobId, tx };
    },
    async findJob(p: PendingJob) {
      const client_ = await recoverCreateJob(domain, p.req, p.clientSig);
      if (!(await usedNonce(client_, p.req.nonce))) return null;
      const esc = await escrow();
      const count = await view<bigint>(esc, escrowAbi, "jobCount");
      const stop = count > scanLimit ? count - scanLimit : 0n;
      for (let id = count; id > stop; id--) {
        const job = await view<readonly [Address, ...unknown[]]>(esc, escrowAbi, "jobs", [id]);
        if (!same(job[0], client_)) continue;
        const room = await view<Hex>(relay, relayAbi, "roomOf", [id]);
        if (same(room, p.roomNode)) return id;
      }
      return null;
    },
    setEvaluator(c: SetEvaluatorCall) {
      const data = encodeFunctionData({
        abi: relayAbi,
        functionName: "setEvaluatorBySig",
        args: [c.jobId, c.evaluator, c.nonce, c.expiry, c.clientSig, c.leadNonce, c.leadExpiry, c.leadSig],
      });
      return reconciled(
        "setEvaluator",
        () => send("setEvaluatorBySig", relay, data),
        () => recoverSetEvaluator(domain, { jobId: c.jobId, evaluator: c.evaluator, nonce: c.nonce, expiry: c.expiry }, c.clientSig),
        c.nonce,
        async () => same((await jobRow(c.jobId))[2], c.evaluator),
      );
    },
    async credit(c: Credit, sig: Hex) {
      const attestorSig = await signCreditAttest(attestor, domain, c);
      const data = encodeFunctionData({
        abi: relayAbi,
        functionName: "creditBySig",
        args: [c.jobId, c.steerer, c.points, c.findingId, c.nonce, c.expiry, sig, attestorSig],
      });
      // Every on-chain credit of (job, finding) carries this server's attestation, and the relay credits a finding
      // once. So creditedFinding (with the steerer holding at least these points) proves an attested credit for this
      // finding landed, whichever attempt it was: a timed-out first submit that lands late makes the retry revert
      // AlreadyCredited, and that retry must reconcile even though its own nonce was never burned. The room server
      // keeps a finding's points fixed across attempts (ProvenFinding.attested), so the recorded points match.
      const effect = async () =>
        (await view<boolean>(relay, relayAbi, "creditedFinding", [c.jobId, c.findingId])) &&
        BigInt(await view<number>(await escrow(), escrowAbi, "pointsOf", [c.jobId, c.steerer])) >= BigInt(c.points);
      const anyAttempt = async () => true; // the finding, not this nonce, is what must have landed
      return reconciled("credit", () => send("creditBySig", relay, data), () => recoverCredit(domain, c, sig), c.nonce, effect, anyAttempt);
    },
    release(r: Release, sig: Hex) {
      const data = encodeFunctionData({ abi: relayAbi, functionName: "releaseBySig", args: [r.jobId, r.approve, r.nonce, r.expiry, sig] });
      const effect = async () => (await jobRow(r.jobId))[5] === (r.approve ? APPROVED : REJECTED);
      return reconciled("release", () => send("releaseBySig", relay, data), () => recoverRelease(domain, r, sig), r.nonce, effect);
    },
    /** Not signed by anyone: the relay key calls the escrow directly (permissionless after the deadline). */
    async refundExpired(jobId: bigint) {
      const esc = await escrow();
      const data = encodeFunctionData({ abi: escrowAbi, functionName: "refundExpired", args: [jobId] });
      try {
        const { tx } = await send("refundExpired", esc, data);
        return { tx };
      } catch (e) {
        // A timed-out or raced refund still counts if the job shows Refunded.
        if (e instanceof RelayError && e.reason !== "rpc" && (await jobRow(jobId).catch(() => null))?.[5] === REFUNDED) return { tx: e.tx ?? "" };
        throw e;
      }
    },
    async mint(to: Address, amount: bigint) {
      const { tx } = await send("mint", await token(), encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [to, amount] }));
      return { tx };
    },
    async permitContext(owner: Address) {
      const [t, spender] = await Promise.all([token(), escrow()]);
      return { token: t, spender, nonce: await view<bigint>(t, tokenAbi, "nonces", [owner]) };
    },
    async terms() {
      if (!termsCache) {
        const esc = await escrow();
        const [t, platformBps, steererBps] = await Promise.all([
          view<Address>(esc, escrowAbi, "token"),
          view<number>(esc, escrowAbi, "platformBps"),
          view<number>(esc, escrowAbi, "steererBps"),
        ]);
        termsCache = { token: t, platformBps: Number(platformBps), steererBps: Number(steererBps) };
      }
      return termsCache;
    },
    async tokenBalance(owner: Address) {
      return view<bigint>(await token(), tokenAbi, "balanceOf", [owner]);
    },
    async feedback(c: FeedbackCall) {
      const reg = registry();
      const f = c.feedback;
      const data = encodeFunctionData({ abi: registryAbi, functionName: "giveFeedbackBySig", args: [f.agentId, f.jobId, f.score, c.uri, f.nonce, f.expiry, c.sig] });
      let signer: Address | undefined;
      const who = async () => (signer ??= await recoverFeedback(feedbackDomain(), f, c.sig));
      return reconciled(
        "feedback",
        () => send("giveFeedbackBySig", reg, data),
        who,
        f.nonce,
        // one feedback per (job, party): with the nonce burned on the registry, this is the one
        async () => view<boolean>(reg, registryAbi, "feedbackGiven", [f.jobId, await who()]),
        (s, n) => view<boolean>(reg, registryAbi, "usedNonce", [s, n]),
      );
    },
    feedbackGiven(jobId: bigint, party: Address) {
      return view<boolean>(registry(), registryAbi, "feedbackGiven", [jobId, party]);
    },
    async reputation(agentId: bigint): Promise<Reputation> {
      const [, jobs, scoreSum] = await view<readonly [Address, number, bigint]>(registry(), registryAbi, "agents", [agentId]);
      return { jobs: Number(jobs), scoreSum: BigInt(scoreSum) };
    },
  };
  return impl satisfies EscrowRelay;
}
