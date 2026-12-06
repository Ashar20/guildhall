import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bytesToHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { namehash } from "viem/ens";
import { privateKeyToAccount } from "viem/accounts";
import type { EVMReceipt, EVMTx } from "@tachibtc/tachi-sdk-ts";
import {
  TACHI_SALT,
  buildFeedback,
  escrowDomain,
  registryDomain,
  signCreateJob,
  findingIdHash,
  recoverCredit,
  recoverCreditAttest,
  signCredit,
  signFeedback,
  signRelease,
  signSetEvaluator,
  type CreateJobReq,
} from "@guildhall/steer";
import { RelayError } from "../src/relay.js";
import { escrowAbi, gasLimitFor, registryAbi, relayAbi, tachiRelay, tokenAbi, type TachiLike } from "../src/tachi-relay.js";
import type { PendingJob } from "../src/store.js";

const RELAY: Address = "0x00000000000000000000000000000000000beef1";
const ESCROW: Address = "0x00000000000000000000000000000000000beef3";
const TOKEN: Address = "0x00000000000000000000000000000000000beef2";
const REGISTRY: Address = "0x00000000000000000000000000000000000beef4";
const KEY = `0x${"11".repeat(32)}` as Hex;
const ATTESTOR_KEY = `0x${"a7".repeat(32)}` as Hex;
const attestor = privateKeyToAccount(ATTESTOR_KEY);
const D = escrowDomain(RELAY, TACHI_SALT);
const ROOM = "demo.rooms.guildhall.eth";
const NODE = namehash(ROOM);
const client = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const lead = privateKeyToAccount(`0x${"0b".repeat(32)}`);
const alice = privateKeyToAccount(`0x${"0a".repeat(32)}`);
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const SIG = `0x${"ab".repeat(65)}` as Hex;

const abi = [...relayAbi, ...escrowAbi, ...tokenAbi, ...registryAbi];
const WRITES = new Set(["createJobBySig", "setEvaluatorBySig", "creditBySig", "releaseBySig", "mint", "refundExpired", "giveFeedbackBySig"]);
const PENDING = () => { throw new Error("tachi_evmReceipt: no evm receipt for tx"); };

type Job = { id: bigint; client: Address; room: Hex; evaluator?: Address; status?: number; points?: Record<string, number> };

/**
 * A stub Tachi node: views answered from `state`, writes simulated with `simGas` / `simStatus`,
 * receipts from `receipt` (throw = still pending). `log` records sends and receipts in order.
 */
function stubTachi(o: {
  simGas?: number;
  simStatus?: 0 | 1;
  checkCode?: number;
  receipt?: (hash: string, tx: EVMTx) => EVMReceipt;
  receiptDelayMs?: number;
} = {}) {
  /** used: the escrow relay's nonces; regUsed / given / agents: the AgentRegistry's. */
  const state = {
    used: new Set<string>(), jobs: [] as Job[],
    regUsed: new Set<string>(), given: new Set<string>(), agents: new Map<bigint, { jobs: number; scoreSum: bigint }>(),
    /** "<jobId>|<findingId>" the relay's creditedFinding. */
    credited: new Set<string>(),
  };
  const sent: EVMTx[] = [];
  const log: string[] = [];
  let inflight = 0;
  let maxInflight = 0;
  const vtxos = [
    { id: "aa".repeat(32), amount: 50, spent: false, locked: false },
    { id: "bb".repeat(32), amount: 5000, spent: true, locked: false },
    { id: "cc".repeat(32), amount: 100, spent: false, locked: false },
    { id: "dd".repeat(32), amount: 9000, spent: false, locked: true },
  ];
  const view = (fn: string, args: readonly unknown[], to: string): unknown => {
    switch (fn) {
      case "usedNonce": return (to.toLowerCase() === REGISTRY.toLowerCase() ? state.regUsed : state.used).has(`${String(args[0]).toLowerCase()}|${args[1]}`);
      case "feedbackGiven": return state.given.has(`${args[0]}|${String(args[1]).toLowerCase()}`);
      case "agents": {
        const a = state.agents.get(args[0] as bigint);
        return [ZERO, a?.jobs ?? 0, a?.scoreSum ?? 0n];
      }
      case "escrow": return ESCROW;
      case "attestor": return attestor.address;
      case "creditedFinding": return state.credited.has(`${args[0]}|${args[1]}`);
      case "token": return TOKEN;
      case "platformBps": return 1000;
      case "steererBps": return 3000;
      case "nonces": return 7n;
      case "balanceOf": return 5n;
      case "jobCount": return BigInt(state.jobs.length);
      case "roomOf": return state.jobs.find((j) => j.id === args[0])?.room ?? `0x${"00".repeat(32)}`;
      case "jobs": {
        const j = state.jobs.find((x) => x.id === args[0]);
        return [j?.client ?? ZERO, ZERO, j?.evaluator ?? ZERO, 0n, 0n, j?.status ?? 0, 0, 0];
      }
      case "pointsOf": return state.jobs.find((x) => x.id === args[0])?.points?.[String(args[1]).toLowerCase()] ?? 0;
    }
    throw new Error(`stub: unexpected view ${fn}`);
  };
  const t = {
    async evmCall({ data, to }: { data: string; to?: string }) {
      const { functionName, args } = decodeFunctionData({ abi, data: data as Hex });
      if (WRITES.has(functionName)) {
        const status = o.simStatus ?? 1;
        return { status, gas_used: o.simGas ?? 100_000, logs: [], return_data: "0x", ...(status ? {} : { error: "execution reverted" }) };
      }
      const result = view(functionName, args ?? [], to ?? "");
      return { status: 1 as const, gas_used: 30_000, logs: [], return_data: encodeFunctionResult({ abi, functionName, result } as never) };
    },
    async getEvmNonce() { return BigInt(sent.length); },
    async getAddressVtxos() { return { pubkey: "", count: vtxos.length, vtxos }; },
    async sendEvmTx(tx: EVMTx) {
      sent.push(tx);
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      log.push(`send ${sent.length}`);
      return { id: 1, jsonrpc: "2.0", result: { code: o.checkCode ?? 0, log: o.checkCode ? "insufficient funds" : "" } };
    },
    async getEvmReceipt(hash: string) {
      if (o.receiptDelayMs) await new Promise((r) => setTimeout(r, o.receiptDelayMs));
      const r = (o.receipt ?? (() => ({ status: 1, gas_used: 90_000, logs: [] })) as (h: string, tx: EVMTx) => EVMReceipt)(hash, sent.at(-1)!);
      inflight--;
      log.push(`receipt ${sent.length}`);
      return r;
    },
  };
  return { t: t as unknown as TachiLike, state, sent, log, max: () => maxInflight };
}

const fast = { pollMs: 1, timeoutMs: 25 };

const jobCreatedLog = (jobId: bigint) => ({
  address: ESCROW,
  topics: encodeEventTopics({ abi: escrowAbi, eventName: "JobCreated", args: { jobId, client: client.address, agentOwner: alice.address } }) as string[],
  data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [lead.address, 100n, NODE]),
});

let n = 0n;
async function pending(): Promise<PendingJob> {
  const req: CreateJobReq = {
    agentOwner: alice.address, evaluator: lead.address, amount: 100n, deadline: 2n ** 40n,
    roomNode: NODE, leadBps: 500, nonce: ++n, expiry: 2n ** 40n,
  };
  const clientSig = await signCreateJob(client, D, req);
  return { roomNode: NODE, room: ROOM, req, clientSig, permit: { value: 100n, deadline: 2n ** 40n, v: 27, r: `0x${"01".repeat(32)}`, s: `0x${"02".repeat(32)}` }, leadAddress: lead.address, createdAt: 0 };
}

test("gasLimitFor: +20% rounded up, clamped to Tachi's 1,000,000 cap", () => {
  assert.equal(gasLimitFor(100_000n), 120_000n);
  assert.equal(gasLimitFor(100_001n), 120_002n); // ceil(120001.2)
  assert.equal(gasLimitFor(900_000n), 1_000_000n);
  assert.equal(gasLimitFor(1_000_000n), 1_000_000n);
});

test("createJob: simulates, picks VTXOs to cover the fee with change to self, sends, and decodes jobId from JobCreated", async () => {
  const s = stubTachi({ receipt: () => ({ status: 1, gas_used: 90_000, logs: [jobCreatedLog(7n)] }) });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const out = await relay.createJob(await pending(), SIG, 1n, 2n ** 40n);
  assert.equal(out.jobId, 7n);
  assert.match(out.tx, /^[0-9a-f]{64}$/i);
  const tx = s.sent[0]!;
  assert.equal(tx.gasLimit, 120_000n); // fee 120 sats at the minimum price
  // largest spendable first (100 + 50 = 150), skipping spent and locked ones; change 30 back to self
  assert.equal(tx.inputs.length, 2);
  assert.equal(tx.outputs.length, 1);
  assert.equal(tx.outputs[0]!.amount, 30n);
  assert.equal(tx.nonce, 0n);
});

test("near-cap simulation clamps the gas limit to 1,000,000; over-cap is refused without sending", async () => {
  const s = stubTachi({ simGas: 900_000 });
  s.sent.length = 0;
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  // 900k gas → fee 1000 sats: more than the stub's spendable VTXOs (150) → refused before send
  await assert.rejects(relay.mint(alice.address, 1n), (e: unknown) => e instanceof RelayError && e.reason === "rpc" && /sats/.test(e.message));
  assert.equal(s.sent.length, 0);

  const big = stubTachi({ simGas: 1_000_001 });
  const r2 = tachiRelay({ client: big.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(r2.mint(alice.address, 1n), (e: unknown) => e instanceof RelayError && e.reason === "reverted");
  assert.equal(big.sent.length, 0);
});

test("receipt status 0 → RelayError('reverted') carrying the tx hash", async () => {
  const s = stubTachi({ receipt: () => ({ status: 0, gas_used: 50_000, logs: [], error: "execution reverted" }) });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(relay.createJob(await pending(), SIG, 1n, 2n ** 40n), (e: unknown) =>
    e instanceof RelayError && e.reason === "reverted" && /^[0-9a-f]{64}$/i.test(e.tx ?? ""));
});

test("a failing simulation → RelayError('reverted') with no tx, nothing sent", async () => {
  const s = stubTachi({ simStatus: 0 });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(relay.mint(alice.address, 1n), (e: unknown) => e instanceof RelayError && e.reason === "reverted" && e.tx === undefined);
  assert.equal(s.sent.length, 0);
});

test("CheckTx code ≠ 0 → RelayError('rpc'); an unreachable node → RelayError('rpc')", async () => {
  const s = stubTachi({ checkCode: 5 });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(relay.mint(alice.address, 1n), (e: unknown) => e instanceof RelayError && e.reason === "rpc" && /code 5/.test(e.message));

  const down = { evmCall: async () => { throw new TypeError("fetch failed"); } } as unknown as TachiLike;
  const r2 = tachiRelay({ client: down, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(r2.mint(alice.address, 1n), (e: unknown) => e instanceof RelayError && e.reason === "rpc" && /fetch failed/.test(e.message));
});

test("no receipt in time → RelayError('timeout') with the tx hash (mint: nothing to reconcile)", async () => {
  const s = stubTachi({ receipt: PENDING });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(relay.mint(alice.address, 1n), (e: unknown) =>
    e instanceof RelayError && e.reason === "timeout" && /^[0-9a-f]{64}$/i.test(e.tx ?? ""));
});

test("credit sends creditBySig with the finding id, the lead's Credit and the attestor's CreditAttest", async () => {
  const c = { jobId: 1n, steerer: alice.address, points: 2, findingId: findingIdHash("J1-1"), nonce: 41n, expiry: 2n ** 40n };
  const sig = await signCredit(lead, D, c);
  const s = stubTachi();
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  assert.equal(relay.attestor, attestor.address);
  assert.equal(await relay.attestorOnChain(), attestor.address);
  await relay.credit(c, sig);
  assert.equal(getAddress(bytesToHex(s.sent[0]!.to)), getAddress(RELAY));
  const call = decodeFunctionData({ abi, data: bytesToHex(s.sent[0]!.data) });
  assert.equal(call.functionName, "creditBySig");
  const [jobId, steerer, points, findingId, nonce, expiry, leadSig, attestorSig] = call.args as readonly [bigint, Address, number, Hex, bigint, bigint, Hex, Hex];
  assert.deepEqual({ jobId, steerer, points, findingId, nonce, expiry }, c);
  assert.equal(leadSig, sig);
  assert.equal(await recoverCredit(D, c, leadSig), lead.address);
  assert.equal(await recoverCreditAttest(D, c, attestorSig), attestor.address);
});

test("credit timeout reconciliation: the lead's nonce burned on chain → success; not burned → timeout", async () => {
  const c = { jobId: 1n, steerer: alice.address, points: 3, findingId: findingIdHash("J1-1"), nonce: 42n, expiry: 2n ** 40n };
  const sig = await signCredit(lead, D, c);

  const s = stubTachi({ receipt: PENDING });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(relay.credit(c, sig), (e: unknown) => e instanceof RelayError && e.reason === "timeout");

  // the nonce is burned but the finding is not credited (another message used it): still a timeout
  s.state.used.add(`${lead.address.toLowerCase()}|42`);
  s.state.jobs.push({ id: 1n, client: client.address, room: NODE, evaluator: lead.address, status: 1, points: { [alice.address.toLowerCase()]: 3 } });
  await assert.rejects(relay.credit(c, sig), (e: unknown) => e instanceof RelayError && e.reason === "timeout");

  // the tx landed after our poll gave up: usedNonce(lead, 42) is now true and the relay marks J1-1 credited
  s.state.credited.add(`1|${c.findingId}`);
  const out = await relay.credit(c, sig);
  assert.match(out.tx, /^[0-9a-f]{64}$/i);
});

test("credit retry after a late-landing first submit: AlreadyCredited reconciles on creditedFinding though the retry's nonce never burned", async () => {
  // attempt 1 (nonce 60) timed out and landed later; the lead's retry (nonce 61, same points) reverts AlreadyCredited
  const retry = { jobId: 1n, steerer: alice.address, points: 2, findingId: findingIdHash("J1-4"), nonce: 61n, expiry: 2n ** 40n };
  const sig = await signCredit(lead, D, retry);
  const s = stubTachi({ simStatus: 0 });
  s.state.used.add(`${lead.address.toLowerCase()}|60`); // only attempt 1's nonce is burned
  s.state.jobs.push({ id: 1n, client: client.address, room: NODE, evaluator: lead.address, status: 1, points: { [alice.address.toLowerCase()]: 1 } });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const isRevert = (e: unknown) => e instanceof RelayError && e.reason === "reverted";
  // finding credited on chain but the steerer holds fewer points than this credit: not this credit
  s.state.credited.add(`1|${retry.findingId}`);
  await assert.rejects(relay.credit(retry, sig), isRevert);
  // with the points there, the finding's attested credit landed: success, nothing sent
  s.state.jobs[0]!.points = { [alice.address.toLowerCase()]: 2 };
  const out = await relay.credit(retry, sig);
  assert.equal(out.tx, "");
  assert.equal(s.sent.length, 0);
});

test("release reconciliation: a retry that reverts (NonceUsed, it already landed) counts as released", async () => {
  const r = { jobId: 1n, approve: true, nonce: 43n, expiry: 2n ** 40n };
  const sig = await signRelease(lead, D, r);
  const s = stubTachi({ simStatus: 0 }); // the retry's simulation reverts: the nonce is already burned
  s.state.used.add(`${lead.address.toLowerCase()}|43`);
  s.state.jobs.push({ id: 1n, client: client.address, room: NODE, evaluator: lead.address, status: 2 }); // Approved
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const out = await relay.release(r, sig);
  assert.equal(out.tx, "");
  assert.equal(s.sent.length, 0);

  // and when it truly reverted (nonce not burned) the revert is reported
  const s2 = stubTachi({ receipt: () => ({ status: 0, gas_used: 1, logs: [] }) });
  const r2 = tachiRelay({ client: s2.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(r2.release(r, sig), (e: unknown) => e instanceof RelayError && e.reason === "reverted");
});

test("a nonce burned by a DIFFERENT message is not reconciled as this release/credit/lead change", async () => {
  // the lead's earlier credit used nonce 50; a release signed with nonce 50 then reverts NonceUsed
  const s = stubTachi({ simStatus: 0 });
  s.state.used.add(`${lead.address.toLowerCase()}|50`);
  s.state.used.add(`${client.address.toLowerCase()}|51`);
  s.state.jobs.push({ id: 1n, client: client.address, room: NODE, evaluator: lead.address, status: 1, points: { [alice.address.toLowerCase()]: 3 } });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const isRevert = (e: unknown) => e instanceof RelayError && e.reason === "reverted";

  const r = { jobId: 1n, approve: true, nonce: 50n, expiry: 2n ** 40n };
  await assert.rejects(relay.release(r, await signRelease(lead, D, r)), isRevert); // job still Open

  const c = { jobId: 1n, steerer: lead.address, points: 2, findingId: findingIdHash("J1-9"), nonce: 50n, expiry: 2n ** 40n }; // nobody credited this finding
  await assert.rejects(relay.credit(c, await signCredit(lead, D, c)), isRevert);

  const set = { jobId: 1n, evaluator: alice.address, nonce: 51n, expiry: 2n ** 40n };
  const call = { ...set, clientSig: await signSetEvaluator(client, D, set), leadNonce: 1n, leadExpiry: 2n ** 40n, leadSig: SIG };
  await assert.rejects(relay.setEvaluator(call), isRevert); // evaluator is still the old lead

  // once the escrow shows the lead change, the same burned nonce reconciles
  s.state.jobs[0]!.evaluator = alice.address;
  assert.equal((await relay.setEvaluator(call)).tx, "");
  // and a reject message is not reconciled by an Approved job
  s.state.jobs[0]!.status = 2;
  const rej = { jobId: 1n, approve: false, nonce: 50n, expiry: 2n ** 40n };
  await assert.rejects(relay.release(rej, await signRelease(lead, D, rej)), isRevert);
});

test("a getEvmReceipt error other than 'pending' surfaces at once as RelayError('rpc') with the tx", async () => {
  const s = stubTachi({ receipt: () => { throw new Error("502 Bad Gateway"); } });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, pollMs: 1, timeoutMs: 10_000 });
  const t0 = Date.now();
  await assert.rejects(relay.mint(alice.address, 1n), (e: unknown) =>
    e instanceof RelayError && e.reason === "rpc" && /502/.test(e.message) && /^[0-9a-f]{64}$/i.test(e.tx ?? ""));
  assert.ok(Date.now() - t0 < 1000, "must not wait for the timeout");
});

test("findJob: null until the client's request nonce is burned; then the newest job for (room, client)", async () => {
  const p = await pending();
  const s = stubTachi();
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  s.state.jobs.push(
    { id: 1n, client: client.address, room: NODE },
    { id: 2n, client: client.address, room: NODE },
    { id: 3n, client: lead.address, room: NODE }, // someone else's job naming this room
    { id: 4n, client: client.address, room: namehash("other.rooms.guildhall.eth") },
  );
  assert.equal(await relay.findJob(p), null);
  s.state.used.add(`${client.address.toLowerCase()}|${p.req.nonce}`);
  assert.equal(await relay.findJob(p), 2n);
});

test("sends are serialized: the second tx is built only after the first one's receipt", async () => {
  const s = stubTachi({ receiptDelayMs: 5 });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const [a, b] = await Promise.all([relay.mint(alice.address, 1n), relay.mint(lead.address, 2n)]);
  assert.notEqual(a.tx, b.tx);
  assert.equal(s.max(), 1);
  assert.deepEqual(s.log, ["send 1", "receipt 1", "send 2", "receipt 2"]);
  assert.equal(s.sent[1]!.nonce, 1n);
});

test("a failed send does not block the queue", async () => {
  let first = true;
  const s = stubTachi({ receipt: () => { if (first) { first = false; return { status: 0, gas_used: 1, logs: [] }; } return { status: 1, gas_used: 1, logs: [] }; } });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const [a, b] = await Promise.allSettled([relay.mint(alice.address, 1n), relay.mint(lead.address, 2n)]);
  assert.equal(a.status, "rejected");
  assert.equal(b.status, "fulfilled");
});

test("permitContext: token and spender (the escrow) from the relay, nonce from TestUSD.nonces(owner)", async () => {
  const { t } = stubTachi();
  const r = tachiRelay({ client: t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  assert.deepEqual(await r.permitContext(client.address), { token: getAddress(TOKEN), spender: getAddress(ESCROW), nonce: 7n });
  assert.equal(await r.tokenBalance(client.address), 5n);
});

test("refundExpired: calls GuildEscrow.refundExpired(jobId) directly; a reverted retry of a landed refund counts as refunded", async () => {
  const s = stubTachi();
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  const out = await relay.refundExpired(5n);
  assert.match(out.tx, /^[0-9a-f]{64}$/i);
  const call = decodeFunctionData({ abi, data: bytesToHex(s.sent[0]!.data) });
  assert.equal(call.functionName, "refundExpired");
  assert.deepEqual(call.args, [5n]);
  assert.equal(getAddress(bytesToHex(s.sent[0]!.to)), getAddress(ESCROW));

  const s2 = stubTachi({ simStatus: 0 });
  s2.state.jobs.push({ id: 5n, client: client.address, room: NODE, status: 4 }); // Refunded already
  assert.equal((await tachiRelay({ client: s2.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast }).refundExpired(5n)).tx, "");
  const s3 = stubTachi({ simStatus: 0 });
  s3.state.jobs.push({ id: 5n, client: client.address, room: NODE, status: 1 }); // still open: a real revert
  await assert.rejects(tachiRelay({ client: s3.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast }).refundExpired(5n), (e: unknown) => e instanceof RelayError && e.reason === "reverted");
});

// ---- agent feedback (AgentRegistry.giveFeedbackBySig) ----

const RD = registryDomain(REGISTRY, TACHI_SALT);
async function signedFeedback(nonce: bigint, by = client) {
  const feedback = buildFeedback({ agentId: 1n, jobId: 3n, score: 80, uri: "guildhall:good", nonce, expiry: 2n ** 40n });
  return { feedback, uri: "guildhall:good", sig: await signFeedback(by, RD, feedback) };
}

test("feedback: sends giveFeedbackBySig(agentId, jobId, score, uri, nonce, expiry, sig) to the AgentRegistry", async () => {
  const s = stubTachi();
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, registry: REGISTRY, ...fast });
  const c = await signedFeedback(60n);
  const out = await relay.feedback(c);
  assert.match(out.tx, /^[0-9a-f]{64}$/i);
  assert.equal(getAddress(bytesToHex(s.sent[0]!.to)), getAddress(REGISTRY));
  const call = decodeFunctionData({ abi, data: bytesToHex(s.sent[0]!.data) });
  assert.equal(call.functionName, "giveFeedbackBySig");
  assert.deepEqual(call.args, [1n, 3n, 80, "guildhall:good", 60n, 2n ** 40n, c.sig]);
});

test("feedback without a configured registry → RelayError('rpc'), nothing sent", async () => {
  const s = stubTachi();
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  await assert.rejects(relay.feedback(await signedFeedback(61n)), (e: unknown) => e instanceof RelayError && e.reason === "rpc" && /registry/i.test(e.message));
  await assert.rejects(relay.reputation(1n), (e: unknown) => e instanceof RelayError && e.reason === "rpc");
  assert.equal(s.sent.length, 0);
});

test("feedback reconciliation: timeout counts only when the registry burned the signer's nonce AND records the feedback", async () => {
  const s = stubTachi({ receipt: PENDING });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, registry: REGISTRY, ...fast });
  const c = await signedFeedback(62n);
  const isTimeout = (e: unknown) => e instanceof RelayError && e.reason === "timeout";
  await assert.rejects(relay.feedback(c), isTimeout);

  // the same nonce burned on the ESCROW relay (another contract's nonce space) proves nothing here
  s.state.used.add(`${client.address.toLowerCase()}|62`);
  s.state.given.add(`3|${client.address.toLowerCase()}`);
  await assert.rejects(relay.feedback(c), isTimeout);

  // burned on the registry but no feedback recorded for (job, client): not this message
  s.state.given.clear();
  s.state.regUsed.add(`${client.address.toLowerCase()}|62`);
  await assert.rejects(relay.feedback(c), isTimeout);

  // both: it landed after our poll gave up
  s.state.given.add(`3|${client.address.toLowerCase()}`);
  assert.match((await relay.feedback(c)).tx, /^[0-9a-f]{64}$/i);
});

test("feedback: a retry that reverts because the first copy landed counts as given", async () => {
  const s = stubTachi({ simStatus: 0 });
  s.state.regUsed.add(`${lead.address.toLowerCase()}|63`);
  s.state.given.add(`3|${lead.address.toLowerCase()}`);
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, registry: REGISTRY, ...fast });
  const out = await relay.feedback(await signedFeedback(63n, lead));
  assert.equal(out.tx, "");
  assert.equal(s.sent.length, 0);
});

test("reputation: AgentRegistry.agents(agentId) → { jobs, scoreSum }", async () => {
  const s = stubTachi();
  s.state.agents.set(1n, { jobs: 2, scoreSum: -15n });
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, registry: REGISTRY, ...fast });
  assert.deepEqual(await relay.reputation(1n), { jobs: 2, scoreSum: -15n });
  assert.deepEqual(await relay.reputation(9n), { jobs: 0, scoreSum: 0n });
});

test("feedbackGiven: AgentRegistry.feedbackGiven(jobId, party)", async () => {
  const s = stubTachi();
  s.state.given.add(`3|${client.address.toLowerCase()}`);
  const relay = tachiRelay({ client: s.t, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, registry: REGISTRY, ...fast });
  assert.equal(await relay.feedbackGiven(3n, client.address), true);
  assert.equal(await relay.feedbackGiven(3n, lead.address), false);
});

test("terms: token, platformBps, steererBps read once and cached", async () => {
  const { t } = stubTachi();
  let calls = 0;
  const counting = { ...t, evmCall: (a: Parameters<TachiLike["evmCall"]>[0]) => { calls++; return t.evmCall(a); } } as unknown as TachiLike;
  const r = tachiRelay({ client: counting, key: KEY, attestorKey: ATTESTOR_KEY, relay: RELAY, ...fast });
  assert.deepEqual(await r.terms(), { token: getAddress(TOKEN), platformBps: 1000, steererBps: 3000 });
  const after = calls;
  assert.ok(after >= 3);
  await r.terms();
  assert.equal(calls, after);
});
