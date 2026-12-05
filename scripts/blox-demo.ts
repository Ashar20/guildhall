/**
 * Records the fleet account's allowed and refused actions on Sepolia:
 *
 *   node --env-file=.env --import tsx scripts/blox-demo.ts      (npm run blox:demo)
 *
 * 1. allowed: the bot rewrites generation 1's guild.status through the account (inner success).
 * 2. refused: a bot-signed setText on the platform's shared resolver (not whitelisted), broadcaster submits:
 *    mined revert TargetNotWhitelisted.
 * 3. refused: the bot itself submits a request-and-approve native transfer of 1 wei to itself:
 *    mined revert NoPermission.
 * 4. held: the bot requests 1 wei to itself (pending payment #N); the owner's direct approval is refused with
 *    BeforeReleaseTime (mined revert); the owner then cancels it with a signed meta-tx. No ETH moves.
 * 5. approved: the bot requests 1 wei to itself; the owner's signed approval (approveTimeLockExecutionWithMetaTx via
 *    the broadcaster) completes it before the release time (COMPLETED).
 * A revert is named by simulating the same call first (a receipt carries no revert data), then sent with explicit
 * gas so it mines as a revert. Ends with a RECORD JSON. Each step prints OK/FAIL with tx links.
 */
import { decodeErrorResult, encodeFunctionData, encodeAbiParameters, keccak256, parseAbiParameters, toBytes, type Address, type Hex } from "viem";
import { ABIS, ALL_ERROR_ABI, EngineBlox, GUARD_CONTROLLER_OPERATION_TYPES, TxStatus, explainError, txStatusName, type MetaTransaction } from "@bloxchain/sdk";
import { AGENT_KEYS, readAgentProfile, readTextFrom } from "../packages/ens/src/index.js";
import { dnsEncode } from "../packages/ens/src/v2.js";
import { SET_TEXT_SELECTOR } from "../agent/src/blox.js";
import {
  SET_TEXT_OPERATION, accountRecords, approvePayment, botSetText, cancelPayment, fleetAccount, requestPayment, signRequestAndApprove, whitelistedResolvers,
  type FleetAccount, type Party,
} from "./lib/blox.js";
import { deployerResolver } from "./lib/registrar-deploy.js";

const TX = (h: string) => `https://sepolia.etherscan.io/tx/${h}`;
const ADDR = (a: string) => `https://sepolia.etherscan.io/address/${a}`;
const DEMO_GAS = 3_000_000n; // the meta-tx path burns ~3.9M of overhead before the inner call; never send less than 3M
const GEN1 = "audit.agents.guildhall.eth";

const record: Record<string, unknown> = {};
const txs: { what: string; hash: string; status: string; error?: string }[] = [];
let failed = 0;
let n = 0;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function step(title: string, fn: (log: (s: string) => void) => Promise<void>) {
  n += 1;
  console.log(`\n== ${n}. ${title} ==`);
  try {
    await fn((s) => console.log(`   ${s}`));
    console.log(`OK   ${n}. ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${n}. ${title}: ${(e as Error).message}`);
  }
}

/** The error a simulated call reverts with, decoded against every Bloxchain error. */
async function simulateRevert(b: FleetAccount, from: Address, to: Address, data: Hex): Promise<string> {
  let err: unknown;
  try {
    await b.pub.call({ account: from, to, data, gas: DEMO_GAS });
  } catch (e) {
    err = e;
  }
  assert(err, "the simulation succeeded; the call is not refused");
  const why = explainError(err, { abi: ALL_ERROR_ABI });
  const args = Object.entries(why.args ?? {}).map(([k, v]) => `${k}=${String(v)}`).join(", ");
  return args ? `${why.errorName}(${args})` : why.errorName;
}

/**
 * Names the revert by simulation, requires `expected`, then sends the same calldata with explicit gas (no
 * estimate, so it is sent and mined as a revert) and requires receipt.status "reverted".
 */
async function refused(b: FleetAccount, sender: Party, to: Address, data: Hex, expected: string, what: string, log: (s: string) => void) {
  const decoded = await simulateRevert(b, sender.address, to, data);
  assert(decoded.startsWith(expected), `${what}: simulation failed with ${decoded}, expected ${expected}`);
  log(`simulation from ${sender.address} reverts with ${decoded}`);
  const hash = await sender.wallet.sendTransaction({ account: sender.wallet.account!, chain: sender.wallet.chain, to, data, gas: DEMO_GAS });
  const receipt = await b.pub.waitForTransactionReceipt({ hash });
  assert(receipt.status === "reverted", `${what}: mined with status ${receipt.status}, expected reverted`);
  log(`mined as a revert: ${TX(hash)}`);
  txs.push({ what: `refused: ${what}`, hash, status: receipt.status, error: decoded });
  return { tx: hash, status: receipt.status, error: decoded };
}

const guardCall = (functionName: string, args: unknown[]) =>
  encodeFunctionData({ abi: ABIS.GuardController, functionName, args } as never);

async function main() {
  const b = fleetAccount();
  const { pub, owner, bot, broadcaster } = b;
  console.log(`fleet account ${b.address} (${ADDR(b.address)})`);
  console.log(`owner ${owner.address}, broadcaster ${broadcaster.address}, bot ${bot.address}`);
  record.account = b.address;
  record.parties = { owner: owner.address, broadcaster: broadcaster.address, bot: bot.address };

  // 1. allowed
  await step(`allowed: the bot rewrites ${GEN1} ${AGENT_KEYS.status} through the account`, async (log) => {
    const profile = await readAgentProfile(pub, GEN1);
    assert(profile.resolver, `${GEN1} has no resolver`);
    const resolver = profile.resolver;
    const listed = await whitelistedResolvers(b);
    assert(listed.some((r) => r.toLowerCase() === resolver.toLowerCase()), `${resolver} is not whitelisted for setText (run npm run blox:setup)`);
    const value = await readTextFrom(resolver, GEN1, AGENT_KEYS.status, pub);
    assert(value, `${GEN1} has no ${AGENT_KEYS.status} to rewrite`);
    log(`resolver ${resolver}, current ${AGENT_KEYS.status} = "${value}"`);
    const hash = await botSetText(b, resolver, GEN1, AGENT_KEYS.status, value);
    const after = await readTextFrom(resolver, GEN1, AGENT_KEYS.status, pub);
    assert(after === value, `${AGENT_KEYS.status} reads "${after}" after the write, expected "${value}"`);
    log(`bot-signed, broadcaster-submitted, inner COMPLETED: ${TX(hash)}`);
    txs.push({ what: `allowed: bot sets ${GEN1} ${AGENT_KEYS.status} = ${value}`, hash, status: "success" });
    record.allowed = { tx: hash, name: GEN1, resolver, key: AGENT_KEYS.status, value };
  });

  // 2. refused: setText on a resolver that is not whitelisted
  await step("refused: bot-signed setText on the platform's shared resolver (not whitelisted) mines as TargetNotWhitelisted", async (log) => {
    const shared = await deployerResolver(pub, owner.address);
    assert(!(await whitelistedResolvers(b)).some((r) => r.toLowerCase() === shared.toLowerCase()), `${shared} is whitelisted; nothing to refuse`);
    const signed = await signRequestAndApprove(b, bot, {
      target: shared, value: 0n, gasLimit: 400_000n, operationType: keccak256(toBytes(SET_TEXT_OPERATION)), selector: SET_TEXT_SELECTOR,
      params: encodeAbiParameters(parseAbiParameters("bytes, string, string"), [dnsEncode(GEN1), AGENT_KEYS.status, "hijacked"]),
    });
    log(`target ${shared} (the platform's shared resolver)`);
    const r = await refused(b, broadcaster, b.address, guardCall("requestAndApproveExecution", [signed]), "TargetNotWhitelisted", `setText on ${shared}`, log);
    record.refusedTarget = { target: shared, ...r };
  });

  // 3. refused: the bot submits an immediate native transfer itself
  await step("refused: the bot itself submits a request-and-approve transfer of 1 wei to itself and mines as NoPermission", async (log) => {
    const signed: MetaTransaction = await signRequestAndApprove(b, bot, {
      target: bot.address, value: 1n, gasLimit: 100_000n, operationType: GUARD_CONTROLLER_OPERATION_TYPES.NATIVE_TRANSFER,
      selector: EngineBlox.NATIVE_TRANSFER_SELECTOR, params: "0x",
    });
    const r = await refused(b, bot, b.address, guardCall("requestAndApproveExecution", [signed]), "NoPermission", "bot submits an immediate native transfer", log);
    assert(r.error.includes(bot.address), `NoPermission names ${r.error}, expected the bot ${bot.address}`);
    record.refusedTransfer = r;
  });

  // 4. held, then refused early approval, then cancelled
  await step("held: the bot requests 1 wei to itself; the owner's direct approval mines as BeforeReleaseTime; the owner cancels it", async (log) => {
    const req = await requestPayment(b, bot.address, 1n);
    log(`payment #${req.txId} requested by the bot, PENDING: ${TX(req.hash)}`);
    txs.push({ what: `held: bot requests 1 wei to itself (payment #${req.txId})`, hash: req.hash, status: "success" });
    const rec = (await accountRecords(b)).find((x) => x.txId === req.txId);
    assert(rec && rec.status === TxStatus.PENDING, `payment #${req.txId} is ${rec ? txStatusName(rec.status) : "missing"}, expected PENDING`);
    log(`releaseTime ${new Date(Number(rec.releaseTime) * 1000).toISOString()}`);
    const early = await refused(b, owner, b.address, guardCall("approveTimeLockExecution", [req.txId]), "BeforeReleaseTime", `owner approves payment #${req.txId} before its release time`, log);
    const cancelHash = await cancelPayment(b, req.txId);
    const after = (await accountRecords(b)).find((x) => x.txId === req.txId);
    assert(after?.status === TxStatus.CANCELLED, `payment #${req.txId} is ${after ? txStatusName(after.status) : "missing"}, expected CANCELLED`);
    log(`owner-signed cancel, broadcaster-submitted, CANCELLED: ${TX(cancelHash)}`);
    txs.push({ what: `cancelled: owner cancels payment #${req.txId} (no ETH moved)`, hash: cancelHash, status: "success" });
    record.held = {
      txId: req.txId.toString(), request: req.hash, releaseTime: rec.releaseTime.toString(),
      refusedApproval: early, cancel: cancelHash, finalStatus: txStatusName(after.status),
    };
  });

  // 5. approved: the owner's signed approval completes a held payment before its release time
  await step("approved: the bot requests 1 wei to itself; the owner's signed approval (approveTimeLockExecutionWithMetaTx via the broadcaster) completes it before the release time", async (log) => {
    const req = await requestPayment(b, bot.address, 1n);
    log(`payment #${req.txId} requested by the bot, PENDING: ${TX(req.hash)}`);
    txs.push({ what: `approved: bot requests 1 wei to itself (payment #${req.txId})`, hash: req.hash, status: "success" });
    const rec = (await accountRecords(b)).find((x) => x.txId === req.txId);
    assert(rec && rec.status === TxStatus.PENDING, `payment #${req.txId} is ${rec ? txStatusName(rec.status) : "missing"}, expected PENDING`);
    const releaseTime = rec.releaseTime;
    assert(BigInt(Math.floor(Date.now() / 1000)) < releaseTime, `payment #${req.txId} is already past its release time ${releaseTime}`);
    const approveHash = await approvePayment(b, req.txId);
    const after = (await accountRecords(b)).find((x) => x.txId === req.txId);
    assert(after?.status === TxStatus.COMPLETED, `payment #${req.txId} is ${after ? txStatusName(after.status) : "missing"}, expected COMPLETED`);
    log(`owner-signed approval, broadcaster-submitted, COMPLETED before ${new Date(Number(releaseTime) * 1000).toISOString()}: ${TX(approveHash)}`);
    txs.push({ what: `approved: owner approves payment #${req.txId} (1 wei sent to the bot)`, hash: approveHash, status: "success" });
    record.approved = {
      txId: req.txId.toString(), request: req.hash, releaseTime: releaseTime.toString(), approval: approveHash, finalStatus: txStatusName(after.status),
    };
  });

  record.txs = txs.map((t) => ({ ...t, url: TX(t.hash) }));
  console.log(`\n${failed === 0 ? "all steps OK" : `${failed} step(s) FAILED`}`);
  console.log(`RECORD ${JSON.stringify(record, null, 2)}`);
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`FAIL ${(e as Error).message}`);
  process.exit(1);
});
