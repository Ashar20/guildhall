/**
 * The owner approves or cancels the fleet account's held requests from their own browser wallet; this server only
 * relays. Two routes, mounted by room-server.ts:
 *
 *   POST /fleet/account/meta-tx/prepare  { txId, action: "approve" | "cancel" } -> { metaTx, typedData }: the unsigned
 *        owner meta-tx built from the account's own views (unsignedOwnerMetaTx, the builder the CLI uses) and the
 *        EIP-712 payload the owner's wallet signs. No key involved.
 *   POST /fleet/account/meta-tx          { metaTx } (metaTx.signature set) -> { hash, action, txId }: the broadcaster
 *        (BLOX_BROADCASTER_KEY) submits approveTimeLockExecutionWithMetaTx / cancelTimeLockExecutionWithMetaTx, only
 *        after checking that the meta-tx is for this account and chain, is an owner approve or cancel of an existing
 *        PENDING request whose record it matches, has not expired, names the account's current owner as signer, and
 *        carries that owner's EIP-712 signature. The broadcaster decides nothing; the account re-checks all of it.
 *
 * One relay per request: while a meta-tx for request #N is in flight, and after one settled, any other meta-tx for #N
 * (a replay of the same signed approve copied from the mempool, or a cancel racing it) gets 409 without touching the
 * broadcaster or the hourly cap; a relay that failed frees #N for a retry. The record is re-read as PENDING last,
 * right before the slot is taken, with no await between the two.
 *
 * Without a broadcaster both routes answer 503 (approvals then go through `npm run fleet -- --approve <id>`). Both are
 * rate-limited per IP; the relay also has an hourly cap. Bigints travel as "123n", like the rest of the room server.
 */
import { getAddress, isAddress, isHex, recoverTypedDataAddress, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { sepolia } from "viem/chains";
import { GuardController, InnerTransactionFailedError, SecureOwnable, TxStatus, resolveProtocolVersion, type MetaTransaction } from "@bloxchain/sdk";
import { OWNER_ACTIONS, ownerActionOf, ownerTypedData, unsignedOwnerMetaTx, type OwnerAction, type PendingRecordLike } from "./blox.js";
import { approvalGas } from "./blox-ens.js";

export const PREPARE_PATH = "/fleet/account/meta-tx/prepare";
export const RELAY_PATH = "/fleet/account/meta-tx";
export const isOwnerRelayPath = (p: string) => p === PREPARE_PATH || p === RELAY_PATH;

/** The account reads the relay needs; tests inject fakes. */
export type OwnerRelayChain = {
  owner(): Promise<Address>;
  /** The account's EIP-712 domain version. */
  protocolVersion(): Promise<string>;
  record(txId: bigint): Promise<PendingRecordLike>;
  unsigned(txId: bigint, action: OwnerAction, owner: Address): Promise<MetaTransaction>;
};

/** Submits a checked owner meta-tx with the broadcaster key; resolves with the tx hash once it settled as expected. */
export type OwnerRelaySend = (action: OwnerAction, metaTx: MetaTransaction) => Promise<Hex>;

export type OwnerRelayDeps = {
  account: Address;
  chainId: number;
  chain: OwnerRelayChain;
  /** Absent (no BLOX_BROADCASTER_KEY): both routes answer 503. */
  send?: OwnerRelaySend;
  /** Milliseconds, like Date.now. */
  now?: () => number;
  /** Defaults: 20 requests per IP per minute; 30 relayed meta-txs per hour overall. */
  limits?: { perIpPerMinute?: number; relaysPerHour?: number };
};

export type Reply = { status: number; body: unknown };

/** A meta-tx must have at least this long left when it is relayed, so it does not expire in the mempool. */
const DEADLINE_MARGIN_SEC = 30n;
const NO_BROADCASTER = "this server has no broadcaster key: approve with `npm run fleet -- --approve <id>` (or --cancel)";

const fromWire = (s: string): unknown =>
  JSON.parse(s, (_k, x) => (typeof x === "string" && /^-?\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x));

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const big = (v: unknown): v is bigint => typeof v === "bigint" && v >= 0n;
const addr = (v: unknown): v is Address => typeof v === "string" && isAddress(v, { strict: false });
const hex = (v: unknown): v is Hex => typeof v === "string" && isHex(v);
const sameAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : typeof v === "bigint" ? Number(v) : NaN);

/** The posted meta-tx with every field the account reads, or an error message. */
export function parseMetaTx(v: unknown): MetaTransaction | string {
  if (!isObj(v) || !isObj(v.txRecord) || !isObj(v.params) || !isObj(v.txRecord.params) || !isObj(v.txRecord.payment)) return "metaTx must have txRecord{params,payment} and params";
  const r = v.txRecord, tp = r.params as Record<string, unknown>, pay = r.payment as Record<string, unknown>, p = v.params;
  const ok =
    big(r.txId) && big(r.releaseTime) && Number.isInteger(num(r.status)) && hex(r.message) && hex(r.resultHash) &&
    addr(tp.requester) && addr(tp.target) && big(tp.value) && big(tp.gasLimit) && hex(tp.operationType) && hex(tp.executionSelector) && hex(tp.executionParams) &&
    addr(pay.recipient) && big(pay.nativeTokenAmount) && addr(pay.erc20TokenAddress) && big(pay.erc20TokenAmount) &&
    big(p.chainId) && big(p.nonce) && addr(p.handlerContract) && hex(p.handlerSelector) && Number.isInteger(num(p.action)) &&
    big(p.deadline) && big(p.maxGasPrice) && addr(p.signer) &&
    hex(v.message) && hex(v.signature) && v.signature !== "0x" && (v.data === undefined || hex(v.data));
  if (!ok) return "metaTx has a missing or malformed field";
  return {
    txRecord: { ...r, status: num(r.status), params: tp, payment: pay } as unknown as MetaTransaction["txRecord"],
    params: { ...p, action: num(p.action) } as unknown as MetaTransaction["params"],
    message: v.message as Hex, signature: v.signature as Hex, data: (v.data ?? "0x") as Hex,
  };
}

/** The relay's two routes; `handle` answers a POST to `path` with raw body `raw` from `ip`. */
export function ownerRelay(deps: OwnerRelayDeps) {
  const now = deps.now ?? Date.now;
  const perIp = deps.limits?.perIpPerMinute ?? 20;
  const perHour = deps.limits?.relaysPerHour ?? 30;
  const hits = new Map<string, number[]>();
  let relays: number[] = [];
  let version: Promise<string> | undefined;
  /** txId -> the relay in flight for it, or the one that settled (kept so a replay after settling is refused too). */
  const relayed = new Map<bigint, { action: OwnerAction; state: "in flight" | "settled" }>();
  const MAX_SETTLED = 10_000;

  /** Sliding one-minute window per IP; false when the IP is over its limit. */
  function admit(ip: string): boolean {
    const t = now();
    const recent = (hits.get(ip) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= perIp) {
      hits.set(ip, recent);
      return false;
    }
    recent.push(t);
    hits.set(ip, recent);
    if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((x) => t - x < 60_000)) hits.delete(k);
    return true;
  }

  const protocolVersion = () => (version ??= deps.chain.protocolVersion().catch((e) => { version = undefined; throw e; }));

  async function prepare(body: Record<string, unknown>): Promise<Reply> {
    const { txId, action } = body;
    if (!big(txId) || txId === 0n) return { status: 400, body: { error: "txId must be a positive integer (as 123n)" } };
    if (action !== "approve" && action !== "cancel") return { status: 400, body: { error: 'action must be "approve" or "cancel"' } };
    const record = await deps.chain.record(txId);
    if (record.status !== TxStatus.PENDING) return { status: 409, body: { error: `request #${txId} is not pending` } };
    const owner = await deps.chain.owner();
    const metaTx = await deps.chain.unsigned(txId, action, owner);
    return { status: 200, body: { metaTx, typedData: ownerTypedData(metaTx, deps.account, await protocolVersion()) } };
  }

  async function relay(body: Record<string, unknown>): Promise<Reply> {
    const m = parseMetaTx(body.metaTx);
    if (typeof m === "string") return { status: 400, body: { error: m } };
    if (m.params.chainId !== BigInt(deps.chainId)) return { status: 400, body: { error: `meta-tx is for chain ${m.params.chainId}, not ${deps.chainId}` } };
    if (!sameAddr(m.params.handlerContract, deps.account)) return { status: 400, body: { error: "meta-tx is not for this account" } };
    const action = ownerActionOf(m.params);
    if (!action) return { status: 400, body: { error: "only the owner's approve or cancel of a time-locked request is relayed" } };
    if (m.txRecord.txId === 0n) return { status: 400, body: { error: "meta-tx names no request" } };
    if (m.params.deadline < BigInt(Math.floor(now() / 1000)) + DEADLINE_MARGIN_SEC) return { status: 400, body: { error: "meta-tx has expired; sign again" } };
    const owner = await deps.chain.owner();
    if (!sameAddr(m.params.signer, owner)) return { status: 403, body: { error: "the meta-tx signer is not the account's owner" } };
    let recovered: Address;
    try {
      recovered = await recoverTypedDataAddress({ ...ownerTypedData(m, deps.account, await protocolVersion()), signature: m.signature } as Parameters<typeof recoverTypedDataAddress>[0]);
    } catch {
      return { status: 403, body: { error: "bad signature" } };
    }
    if (!sameAddr(recovered, owner)) return { status: 403, body: { error: "not signed by the account's owner" } };
    const txId = m.txRecord.txId;
    const busy = () => {
      const r = relayed.get(txId);
      return r && { status: 409, body: { error: `request #${txId} already has ${r.action === "approve" ? "an approval" : "a cancel"} ${r.state === "in flight" ? "being relayed" : "relayed"}` } };
    };
    const early = busy();
    if (early) return early;
    const record = await deps.chain.record(txId);
    if (record.status !== TxStatus.PENDING) return { status: 409, body: { error: `request #${txId} is not pending` } };
    // checked again after the last await: a duplicate that raced through the reads above stops here
    const dup = busy();
    if (dup) return dup;
    const a = m.txRecord.params, b = record.params;
    const same = sameAddr(a.requester, b.requester) && sameAddr(a.target, b.target) && a.value === b.value &&
      a.operationType.toLowerCase() === b.operationType.toLowerCase() && a.executionSelector.toLowerCase() === b.executionSelector.toLowerCase() &&
      a.executionParams.toLowerCase() === b.executionParams.toLowerCase();
    if (!same) return { status: 400, body: { error: `meta-tx does not match request #${m.txRecord.txId} on chain` } };
    const t = now();
    relays = relays.filter((x) => t - x < 3_600_000);
    if (relays.length >= perHour) return { status: 429, body: { error: "the relay's hourly limit is reached; try again later or use the CLI" } };
    relays.push(t);
    relayed.set(txId, { action, state: "in flight" });
    try {
      const hash = await deps.send!(action, m);
      relayed.set(txId, { action, state: "settled" });
      if (relayed.size > MAX_SETTLED) for (const [k, v] of relayed) if (v.state === "settled" && relayed.size > MAX_SETTLED) relayed.delete(k);
      return { status: 200, body: { hash, action, txId } };
    } catch (e) {
      relayed.delete(txId); // failed: the owner may retry (the record is re-read as PENDING first)
      console.error("owner relay failed:", e);
      return { status: 502, body: { error: `relay failed: ${(e as Error).message}` } };
    }
  }

  return {
    async handle(path: string, raw: string, ip: string): Promise<Reply> {
      if (!deps.send) return { status: 503, body: { error: NO_BROADCASTER } };
      if (!admit(ip)) return { status: 429, body: { error: "too many requests; wait a minute" } };
      let body: unknown;
      try {
        body = fromWire(raw || "{}");
      } catch {
        return { status: 400, body: { error: "bad json" } };
      }
      if (!isObj(body)) return { status: 400, body: { error: "body must be an object" } };
      try {
        if (path === PREPARE_PATH) return await prepare(body);
        if (path === RELAY_PATH) return await relay(body);
      } catch (e) {
        console.error("owner relay read failed:", e);
        return { status: 502, body: { error: "could not read the fleet account" } };
      }
      return { status: 404, body: { error: "not found" } };
    },
  };
}

export type OwnerRelay = ReturnType<typeof ownerRelay>;

/** The route for room-server.ts: 503 when no relay is configured at all. */
export async function ownerRelayRoute(relay: OwnerRelay | undefined, path: string, raw: string, ip: string): Promise<Reply> {
  return relay ? relay.handle(path, raw, ip) : { status: 503, body: { error: NO_BROADCASTER } };
}

// ── chain-bound pieces (server.ts) ───────────────────────────────────────────

/** Reads on the account, run as the fleet bot (role-gated views refuse a sender without a role). */
export function ownerRelayChain(o: { client: PublicClient; address: Address; bot: Address }): OwnerRelayChain {
  const so = new SecureOwnable(o.client, undefined, o.address, sepolia, o.bot);
  const guard = new GuardController(o.client, undefined, o.address, sepolia, o.bot);
  return {
    owner: async () => getAddress(await so.owner()),
    protocolVersion: () => resolveProtocolVersion(o.client, o.address),
    record: (txId) => guard.getTransaction(txId),
    unsigned: (txId, action, owner) => unsignedOwnerMetaTx({ guard, pub: o.client, account: o.address, owner, txId, action }),
  };
}


/** The broadcaster submits and waits; throws unless the record ends COMPLETED (approve) or CANCELLED (cancel). */
export function broadcasterSender(o: { client: PublicClient; wallet: WalletClient; address: Address }): OwnerRelaySend {
  const g = new GuardController(o.client, o.wallet, o.address, sepolia);
  const from = o.wallet.account!.address;
  return async (action, metaTx) => {
    // Explicit limit from the request's own inner cap and params (an inner failure doesn't revert, so an estimate can starve
    // it): ~3.1M for a native transfer, ~14.4M for an ENS deploy. A cancel runs no inner call. Same sizing as the CLI's ownerReview.
    const p = metaTx.txRecord.params;
    const gas = approvalGas({ gasLimit: action === "approve" ? p.gasLimit : 0n, executionParams: p.executionParams });
    const opts = { from, gas };
    const res = action === "approve" ? await g.approveTimeLockExecutionWithMetaTx(metaTx, opts) : await g.cancelTimeLockExecutionWithMetaTx(metaTx, opts);
    let receipt;
    try {
      receipt = await g.waitForTransactionAndAssertInner(res);
    } catch (e) {
      if (e instanceof InnerTransactionFailedError) throw new Error(`${action} #${metaTx.txRecord.txId} failed inside: ${e.errorName} (tx ${res.hash})`);
      throw e;
    }
    if (!g.readInnerOutcomes(receipt).some((x) => x.status === OWNER_ACTIONS[action].expect)) {
      throw new Error(`${action} #${metaTx.txRecord.txId}: the record did not settle (tx ${res.hash})`);
    }
    return res.hash;
  };
}
