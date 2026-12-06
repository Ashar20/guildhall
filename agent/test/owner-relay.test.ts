import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as G, TxAction, TxStatus, type MetaTransaction } from "@bloxchain/sdk";
import { ownerTypedData, type OwnerAction, type PendingRecordLike } from "../src/blox.js";
import { PREPARE_PATH, RELAY_PATH, ownerRelay, ownerRelayRoute, type OwnerRelayChain } from "../src/owner-relay.js";

const ACCOUNT: Address = "0x20E5e5a149cB6cae7AC714a313ed16E1D70E264f";
const OTHER_ACCOUNT: Address = "0x00000000000000000000000000000000000000a9";
const RECIPIENT: Address = "0x00000000000000000000000000000000000000c1";
const BOT: Address = "0x00000000000000000000000000000000000000b0";
const CHAIN = 11155111;
const VERSION = "1.1.0";
const NOW_MS = 1_800_000_000_000;
const NOW_S = BigInt(NOW_MS / 1000);
const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const ZERO: Address = "0x0000000000000000000000000000000000000000";

const toWire = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));

function record(over: Partial<PendingRecordLike["params"]> & { status?: number } = {}): PendingRecordLike {
  const { status, ...params } = over;
  return {
    txId: 7n, status: (status ?? TxStatus.PENDING) as PendingRecordLike["status"], releaseTime: NOW_S + 86_400n,
    params: {
      requester: BOT, target: RECIPIENT, value: 2_000_000_000_000_000n, operationType: toHex("NATIVE_TRANSFER", { size: 32 }),
      executionSelector: EngineBlox.NATIVE_TRANSFER_SELECTOR as Hex, executionParams: "0x", ...params,
    },
  };
}

/** The unsigned meta-tx the account's views would return for (txId 7, action). */
function unsigned(action: OwnerAction, over: { signer?: Address; deadline?: bigint; handlerContract?: Address; chainId?: bigint; handlerSelector?: Hex; act?: number; txId?: bigint } = {}): MetaTransaction {
  const r = record();
  return {
    txRecord: {
      txId: over.txId ?? r.txId, releaseTime: r.releaseTime, status: r.status, message: `0x${"00".repeat(32)}`, resultHash: `0x${"00".repeat(32)}`,
      params: { ...r.params, gasLimit: 100_000n },
      payment: { recipient: ZERO, nativeTokenAmount: 0n, erc20TokenAddress: ZERO, erc20TokenAmount: 0n },
    },
    params: {
      chainId: over.chainId ?? BigInt(CHAIN), nonce: 3n, handlerContract: over.handlerContract ?? ACCOUNT,
      handlerSelector: over.handlerSelector ?? ((action === "approve" ? G.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR : G.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR) as Hex),
      action: (over.act ?? (action === "approve" ? TxAction.SIGN_META_APPROVE : TxAction.SIGN_META_CANCEL)) as MetaTransaction["params"]["action"],
      deadline: over.deadline ?? NOW_S + 600n, maxGasPrice: 0n, signer: over.signer ?? owner.address,
    },
    message: `0x${"11".repeat(32)}`, signature: "0x", data: "0x",
  };
}

async function sign(m: MetaTransaction, by = owner, verifying: Address = ACCOUNT): Promise<MetaTransaction> {
  const t = ownerTypedData(m, verifying, VERSION);
  return { ...m, signature: await by.signTypedData(t as Parameters<typeof by.signTypedData>[0]) };
}

function setup(o: { rec?: PendingRecordLike; send?: boolean; limits?: { perIpPerMinute?: number; relaysPerHour?: number } } = {}) {
  const sent: { action: OwnerAction; metaTx: MetaTransaction }[] = [];
  const chain: OwnerRelayChain = {
    owner: async () => owner.address,
    protocolVersion: async () => VERSION,
    record: async () => o.rec ?? record(),
    unsigned: async (_txId, action) => unsigned(action),
  };
  const relay = ownerRelay({
    account: ACCOUNT, chainId: CHAIN, chain, now: () => NOW_MS, limits: o.limits,
    send: o.send === false ? undefined : async (action, metaTx) => { sent.push({ action, metaTx }); return `0x${"ab".repeat(32)}`; },
  });
  const post = (path: string, body: unknown, ip = "1.2.3.4") => relay.handle(path, toWire(body), ip);
  return { relay, sent, post };
}

const err = (r: { body: unknown }) => (r.body as { error: string }).error;

test("a good owner-signed approve is relayed through the sender", async () => {
  const { post, sent } = setup();
  const m = await sign(unsigned("approve"));
  const r = await post(RELAY_PATH, { metaTx: m });
  assert.equal(r.status, 200, err(r));
  assert.deepEqual(r.body, { hash: `0x${"ab".repeat(32)}`, action: "approve", txId: 7n });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.action, "approve");
  assert.equal(sent[0]!.metaTx.signature, m.signature);
});

test("a good owner-signed cancel is relayed as a cancel", async () => {
  const { post, sent } = setup();
  const r = await post(RELAY_PATH, { metaTx: await sign(unsigned("cancel")) });
  assert.equal(r.status, 200, err(r));
  assert.equal(sent[0]!.action, "cancel");
});

test("a meta-tx signed by someone other than the owner is refused", async () => {
  const { post, sent } = setup();
  // Claims the owner as signer, signed by a stranger.
  let r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve"), stranger) });
  assert.equal(r.status, 403);
  assert.match(err(r), /not signed by the account's owner/);
  // Names the stranger as signer.
  r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { signer: stranger.address }), stranger) });
  assert.equal(r.status, 403);
  assert.match(err(r), /signer is not the account's owner/);
  // Signed for another verifying contract.
  r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve"), owner, OTHER_ACCOUNT) });
  assert.equal(r.status, 403);
  assert.equal(sent.length, 0);
});

test("a meta-tx for another account or chain is refused", async () => {
  const { post, sent } = setup();
  let r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { handlerContract: OTHER_ACCOUNT })) });
  assert.equal(r.status, 400);
  assert.match(err(r), /not for this account/);
  r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { chainId: 1n })) });
  assert.equal(r.status, 400);
  assert.match(err(r), /chain 1/);
  assert.equal(sent.length, 0);
});

test("anything but an owner approve/cancel of a time-locked request is refused", async () => {
  const { post, sent } = setup();
  // A request-and-approve (the bot's write path), even signed by the owner.
  let r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { handlerSelector: G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex, act: TxAction.SIGN_META_REQUEST_AND_APPROVE })) });
  assert.equal(r.status, 400);
  assert.match(err(r), /only the owner's approve or cancel/);
  // The approve handler with the cancel action: a mismatched pair.
  r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { act: TxAction.SIGN_META_CANCEL })) });
  assert.equal(r.status, 400);
  // A guard config batch.
  r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { handlerSelector: G.GUARD_CONFIG_BATCH_META_SELECTOR as Hex, act: TxAction.SIGN_META_REQUEST_AND_APPROVE })) });
  assert.equal(r.status, 400);
  assert.equal(sent.length, 0);
});

test("an expired meta-tx, a request no longer pending, or a record that differs is refused", async () => {
  let s = setup();
  let r = await s.post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { deadline: NOW_S + 10n })) });
  assert.equal(r.status, 400);
  assert.match(err(r), /expired/);
  s = setup({ rec: record({ status: TxStatus.COMPLETED }) });
  r = await s.post(RELAY_PATH, { metaTx: await sign(unsigned("approve")) });
  assert.equal(r.status, 409);
  s = setup({ rec: record({ target: "0x00000000000000000000000000000000000000ee" }) });
  r = await s.post(RELAY_PATH, { metaTx: await sign(unsigned("approve")) });
  assert.equal(r.status, 400);
  assert.match(err(r), /does not match request #7/);
  assert.equal(s.sent.length, 0);
});

test("malformed bodies are refused", async () => {
  const { relay, post } = setup();
  assert.equal((await relay.handle(RELAY_PATH, "{nope", "ip")).status, 400);
  assert.equal((await post(RELAY_PATH, { metaTx: { txRecord: {} } })).status, 400);
  const unsignedOnly = unsigned("approve"); // signature "0x"
  assert.equal((await post(RELAY_PATH, { metaTx: unsignedOnly })).status, 400);
});

test("prepare returns the unsigned meta-tx and the typed data that recovers to the owner once signed", async () => {
  const { post } = setup();
  const r = await post(PREPARE_PATH, { txId: 7n, action: "cancel" });
  assert.equal(r.status, 200, err(r));
  const { metaTx, typedData } = r.body as { metaTx: MetaTransaction; typedData: ReturnType<typeof ownerTypedData> };
  assert.equal(metaTx.params.handlerSelector, G.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR);
  assert.equal(typedData.domain.verifyingContract, ACCOUNT);
  assert.equal(typedData.domain.version, VERSION);
  assert.equal(typedData.domain.chainId, CHAIN);
  assert.equal(typedData.primaryType, "MetaTransaction");
  const signature = await owner.signTypedData(typedData as Parameters<typeof owner.signTypedData>[0]);
  assert.equal(await recoverTypedDataAddress({ ...typedData, signature } as Parameters<typeof recoverTypedDataAddress>[0]), owner.address);
  // What the wallet signed is what the relay accepts.
  assert.equal((await post(RELAY_PATH, { metaTx: { ...metaTx, signature } })).status, 200);
  assert.equal((await post(PREPARE_PATH, { txId: 7n, action: "steal" })).status, 400);
  assert.equal((await post(PREPARE_PATH, { txId: 0n, action: "approve" })).status, 400);
});

test("prepare refuses a request that is not pending", async () => {
  const { post } = setup({ rec: record({ status: TxStatus.CANCELLED }) });
  assert.equal((await post(PREPARE_PATH, { txId: 7n, action: "approve" })).status, 409);
});

test("without a broadcaster both routes answer 503 and say to use the CLI", async () => {
  const { post } = setup({ send: false });
  const r = await post(RELAY_PATH, { metaTx: await sign(unsigned("approve")) });
  assert.equal(r.status, 503);
  assert.match(err(r), /npm run fleet -- --approve/);
  assert.equal((await post(PREPARE_PATH, { txId: 7n, action: "approve" })).status, 503);
  assert.equal((await ownerRelayRoute(undefined, RELAY_PATH, "{}", "ip")).status, 503);
});

test("rate-limited per IP per minute, and the relay is capped per hour", async () => {
  let s = setup({ limits: { perIpPerMinute: 2 } });
  assert.equal((await s.post(PREPARE_PATH, { txId: 7n, action: "approve" })).status, 200);
  assert.equal((await s.post(PREPARE_PATH, { txId: 7n, action: "approve" })).status, 200);
  assert.equal((await s.post(PREPARE_PATH, { txId: 7n, action: "approve" })).status, 429);
  assert.equal((await s.post(PREPARE_PATH, { txId: 7n, action: "approve" }, "5.6.7.8")).status, 200, "another IP is not limited");
  s = setup({ limits: { relaysPerHour: 1 } });
  const m = await sign(unsigned("approve"));
  assert.equal((await s.post(RELAY_PATH, { metaTx: m })).status, 200);
  assert.equal((await s.post(RELAY_PATH, { metaTx: await sign(unsigned("approve", { txId: 8n })) })).status, 429);
});

test("a duplicate of an in-flight relay gets 409, never reaches the broadcaster, and does not use the hourly cap", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const sent: MetaTransaction[] = [];
  const chain: OwnerRelayChain = { owner: async () => owner.address, protocolVersion: async () => VERSION, record: async () => record(), unsigned: async (_t, a) => unsigned(a) };
  const relay = ownerRelay({
    account: ACCOUNT, chainId: CHAIN, chain, now: () => NOW_MS, limits: { relaysPerHour: 2, perIpPerMinute: 100 },
    send: async (_a, m) => { sent.push(m); await gate; return `0x${"ab".repeat(32)}`; },
  });
  const post = (body: unknown) => relay.handle(RELAY_PATH, toWire(body), "ip");
  const m = await sign(unsigned("approve"));
  // the first and four copies posted at once (the copies race through the async checks with it)
  const first = post({ metaTx: m });
  const copies = await Promise.all([post({ metaTx: m }), post({ metaTx: m }), post({ metaTx: m }), post({ metaTx: await sign(unsigned("cancel")) })]);
  for (const c of copies) {
    assert.equal(c.status, 409, err(c));
    assert.match(err(c), /request #7 already has an approval being relayed/);
  }
  release();
  assert.equal((await first).status, 200);
  assert.equal(sent.length, 1);
  // settled: a replay is still refused (the chain read may lag), and the copies used none of the cap
  const replay = await post({ metaTx: m });
  assert.equal(replay.status, 409);
  assert.match(err(replay), /already has an approval relayed/);
  assert.equal((await post({ metaTx: await sign(unsigned("approve", { txId: 8n })) })).status, 200, "the second relay of the hour is still free");
  assert.equal(sent.length, 2);
});

test("a relay that failed frees its request for a retry", async () => {
  let fail = true;
  const chain: OwnerRelayChain = { owner: async () => owner.address, protocolVersion: async () => VERSION, record: async () => record(), unsigned: async (_t, a) => unsigned(a) };
  const relay = ownerRelay({
    account: ACCOUNT, chainId: CHAIN, chain, now: () => NOW_MS,
    send: async () => { if (fail) throw new Error("rpc down"); return `0x${"ab".repeat(32)}`; },
  });
  const body = toWire({ metaTx: await sign(unsigned("approve")) });
  assert.equal((await relay.handle(RELAY_PATH, body, "ip")).status, 502);
  fail = false;
  assert.equal((await relay.handle(RELAY_PATH, body, "ip")).status, 200);
  assert.equal((await relay.handle(RELAY_PATH, body, "ip")).status, 409);
});

test("a failed submission answers 502 with the reason", async () => {
  const chain: OwnerRelayChain = { owner: async () => owner.address, protocolVersion: async () => VERSION, record: async () => record(), unsigned: async (_t, a) => unsigned(a) };
  const relay = ownerRelay({ account: ACCOUNT, chainId: CHAIN, chain, now: () => NOW_MS, send: async () => { throw new Error("approve #7 failed inside: NoPermission"); } });
  const r = await relay.handle(RELAY_PATH, toWire({ metaTx: await sign(unsigned("approve")) }), "ip");
  assert.equal(r.status, 502);
  assert.match(err(r), /NoPermission/);
});


test("the browser's typed-data rebuild (web/lib/owner-typed-data.ts) is the SDK's, byte for byte", async () => {
  const web = await import("../../web/lib/owner-typed-data.js");
  const { META_TX_TYPES, buildMetaTxTypedData } = await import("@bloxchain/sdk");
  const { hashTypedData } = await import("viem");
  assert.deepEqual(web.META_TX_TYPES, META_TX_TYPES);
  assert.equal(web.OWNER_META_ACTIONS.approve.handlerSelector, G.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR);
  assert.equal(web.OWNER_META_ACTIONS.cancel.handlerSelector, G.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR);
  assert.equal(web.OWNER_META_ACTIONS.approve.action, TxAction.SIGN_META_APPROVE);
  assert.equal(web.OWNER_META_ACTIONS.cancel.action, TxAction.SIGN_META_CANCEL);
  for (const action of ["approve", "cancel"] as const) {
    const m = unsigned(action);
    const ours = web.buildOwnerTypedData(m, ACCOUNT, VERSION);
    const sdk = ownerTypedData(m, ACCOUNT, VERSION);
    assert.equal(web.canonical(ours), web.canonical(sdk));
    assert.equal(hashTypedData(ours as Parameters<typeof hashTypedData>[0]), hashTypedData(sdk as Parameters<typeof hashTypedData>[0]));
    assert.equal(buildMetaTxTypedData(m, ACCOUNT, m.params.chainId, VERSION).primaryType, ours.primaryType);
    assert.equal(web.ownerActionOfMeta(m.params), action);
  }
});
