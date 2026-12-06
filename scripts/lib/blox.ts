/**
 * Chain-bound operations on the fleet's Bloxchain BasicAccount (Sepolia). The pure pieces (grants, catalog addresses,
 * held-payment classification) live in agent/src/blox.ts; the exact calls follow
 * docs/superpowers/research/2026-12-05-bloxchain-account.md.
 *
 * Parties: owner = DEPLOYER_KEY (signs config batches and payment reviews; optional here, since the owner can approve or
 * cancel held requests from their browser wallet on /fleet through the room server's relay), broadcaster = BLOX_BROADCASTER_KEY
 * (submits every meta-tx and pays its gas), bot = FLEET_BOT_KEY (the FLEET_BOT role: signs ENS writes, requests
 * held payments). Every config batch and meta-tx submission is checked for inner success (a batch that fails inside
 * still mines as success). Meta-txs are signed with EIP-712 (`signMetaTransactionWithWallet`), each one built only
 * after the previous one from the same signer was mined (the nonce is read from the chain). Never prints keys.
 */
import { createPublicClient, createWalletClient, encodeAbiParameters, formatEther, getAddress, http, keccak256, parseAbiParameters, toBytes, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  ALL_ERROR_ABI, EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as G, GUARD_CONTROLLER_OPERATION_TYPES, GuardConfigActionType,
  GuardController, InnerTransactionFailedError, MetaTransactionSigner, RUNTIME_RBAC_FUNCTION_SELECTORS as RB,
  RUNTIME_RBAC_OPERATION_TYPES, RoleConfigActionType, RuntimeRBAC, SecureOwnable, TxAction, TxStatus, encodeAddFunctionToRole,
  encodeAddTargetToWhitelist, encodeAddWallet, encodeCreateRole, encodeRegisterFunction, guardConfigBatchExecutionParams,
  metaTxDeadlineFor, roleConfigBatchExecutionParams, txIdFromReceipt, txStatusName,
  type GuardConfigAction, type MetaTransaction, type RoleConfigAction, type TransactionResult,
} from "@bloxchain/sdk";
import { FLEET_BOT_ROLE, SET_TEXT_SELECTOR, SET_TEXT_SIGNATURE, fleetGrants, unsignedOwnerMetaTx, type Grant, type OwnerAction, type TxRecordLike } from "../../agent/src/blox.js";
import { approvalGas } from "../../agent/src/blox-ens.js";
import { AGENT_KEYS } from "../../packages/ens/src/index.js";
import { canSetText, dnsEncode, grantTextSetterCalldata, resolverAbi } from "../../packages/ens/src/v2.js";
import { deployer, type Deployer } from "./registrar-deploy.js";
import { exists } from "./log.js";

/** Operation name of the registered `setText` schema (its operationType is keccak256 of it). */
export const SET_TEXT_OPERATION = "ENS_SET_TEXT";
const META_TTL_SEC = 600n;
// Fixed gas limits, from live Sepolia measurements on the fleet account (0x20E5…264f):
// - guard batch (register setText + 2 whitelist adds): the outer tx at 6M used 4.4M, but the inner batch FAILED with
//   no revert data. The inner executeGuardConfigBatch alone needs ~1.87M (eth_call). About 3.9M goes on the meta-tx
//   path before the inner call (signature, record storage, params copy), so by the 63/64 rule the inner call starved.
//   At 12M it succeeded with 5.80M used.
// - role batch (9 actions) at 12M: the whole tx reverted out of gas with 11.63M used.
// eth_estimateGas can't size these: an inner failure doesn't revert the outer tx, so the estimate can settle on a
// starved inner call. Sepolia gas is ~0.002 gwei and the per-tx cap is 100M, so generous limits cost next to nothing.
const GUARD_BATCH_BASE_GAS = 12_000_000n;
const GUARD_BATCH_PER_TARGET_GAS = 2_000_000n;
const GUARD_BATCH_MAX_GAS = 30_000_000n;
const ROLE_BATCH_BASE_GAS = 4_000_000n;
const ROLE_BATCH_PER_ACTION_GAS = 4_000_000n;
const ROLE_BATCH_MAX_GAS = 60_000_000n;
// botSetText and payment approve/cancel: the same meta-tx overhead sits in front of the inner call.
const META_SUBMIT_GAS = 3_000_000n;
const SET_TEXT_INNER_GAS = 400_000n; // caps the resolver call inside requestAndApprove
const NATIVE_INNER_GAS = 100_000n; // caps the ETH send to the recipient
const HISTORY_PAGE = 1000n; // getTransactionHistory's widest range

export type Party = { address: Address; wallet: WalletClient };

export type FleetAccount = {
  address: Address;
  pub: PublicClient;
  owner: Party;
  broadcaster: Party;
  bot: Party;
  /** Reader wrappers (no wallet); their role-gated views run as `readAs`. */
  read: { secureOwnable: SecureOwnable; rbac: RuntimeRBAC; guard: GuardController };
  readAs: Address;
  asBroadcaster: { guard: GuardController; rbac: RuntimeRBAC };
  asBot: GuardController;
};

const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;

/** A wallet for a testnet key held in `.env` under `name`. */
export function partyFromKey(name: string): Party {
  const key = process.env[name]?.trim();
  if (!key) throw new Error(`missing ${name} in .env (run npm run blox:setup)`);
  if (!KEY_RE.test(key)) throw new Error(`${name} must be a 32-byte hex key`);
  const account = privateKeyToAccount(`0x${key.replace(/^0x/, "")}`);
  return { address: account.address, wallet: createWalletClient({ account, chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) }) };
}

/** Wrappers bound to `address`. `readAs` is the role holder the views run as (the bot once setup is done). */
export function bindFleetAccount(o: { address: Address; pub: PublicClient; owner: Party; broadcaster: Party; bot: Party; readAs: Address }): FleetAccount {
  const { address, pub, readAs } = o;
  return {
    ...o,
    read: {
      secureOwnable: new SecureOwnable(pub, undefined, address, sepolia, readAs),
      rbac: new RuntimeRBAC(pub, undefined, address, sepolia, readAs),
      guard: new GuardController(pub, undefined, address, sepolia, readAs),
    },
    asBroadcaster: {
      guard: new GuardController(pub, o.broadcaster.wallet, address, sepolia),
      rbac: new RuntimeRBAC(pub, o.broadcaster.wallet, address, sepolia),
    },
    asBot: new GuardController(pub, o.bot.wallet, address, sepolia),
  };
}

/**
 * A stand-in owner for a machine without DEPLOYER_KEY: bot and broadcaster work (retires, payment requests, --held),
 * and anything the owner must sign throws, pointing at the browser approval on /fleet.
 */
const NO_OWNER: Address = "0x0000000000000000000000000000000000000000";
const NO_OWNER_MSG = "this needs the account owner's signature and DEPLOYER_KEY is not set here: approve or cancel from the owner's wallet on /fleet, or run where the owner key is";
function absentOwner(): Party {
  return { address: NO_OWNER, wallet: new Proxy({}, { get: () => { throw new Error(NO_OWNER_MSG); } }) as WalletClient };
}
/** Throws before any owner-signed step when the owner key is absent. */
function requireOwner(b: FleetAccount): void {
  if (b.owner.address === NO_OWNER) throw new Error(NO_OWNER_MSG);
}

/**
 * The configured fleet account (broadcaster and bot keys from `.env`, plus the owner's DEPLOYER_KEY when present);
 * reads run as the bot. Without DEPLOYER_KEY the owner's actions (config batches, approve, cancel) throw.
 */
export function fleetAccount(): FleetAccount {
  const needed = ["FLEET_ACCOUNT_ADDRESS", "BLOX_BROADCASTER_KEY", "FLEET_BOT_KEY"];
  const missing = needed.filter((k) => !process.env[k]?.trim());
  if (missing.length) throw new Error(`fleet account not configured: missing ${missing.join(", ")} in .env (run npm run blox:setup)`);
  const d = process.env.DEPLOYER_KEY?.trim() ? deployer() : undefined;
  const bot = partyFromKey("FLEET_BOT_KEY");
  return bindFleetAccount({
    address: getAddress(process.env.FLEET_ACCOUNT_ADDRESS!.trim()),
    pub: d?.pub ?? (createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) }) as PublicClient),
    owner: d ? { address: d.account.address, wallet: d.wallet } : absentOwner(),
    broadcaster: partyFromKey("BLOX_BROADCASTER_KEY"),
    bot,
    readAs: bot.address,
  });
}

// ── meta-tx plumbing ─────────────────────────────────────────────────────────

const sign = (b: FleetAccount, signer: Party, unsigned: MetaTransaction) =>
  new MetaTransactionSigner(b.pub, signer.wallet, b.address, sepolia).signMetaTransactionWithWallet(unsigned);

const metaParams = async (b: FleetAccount, reader: GuardController | RuntimeRBAC, handler: Hex, action: TxAction, signer: Address) =>
  reader.createMetaTxParams(b.address, handler, action, await metaTxDeadlineFor(b.pub, META_TTL_SEC), 0n, signer);

/**
 * Wait for `res`, require outer success, no FAILED inner record, and a record ending in `expect`. Otherwise throws
 * "<what> failed: <decoded reason> (tx <hash>)".
 */
async function settle(w: GuardController | RuntimeRBAC, res: TransactionResult, what: string, expect: number, abi?: readonly unknown[]) {
  let receipt;
  try {
    receipt = await w.waitForTransactionAndAssertInner(res, abi ? { abi } : {});
  } catch (e) {
    if (e instanceof InnerTransactionFailedError) throw new Error(`${what} failed: ${reason(e)} (tx ${res.hash})`);
    throw e;
  }
  const outcomes = w.readInnerOutcomes(receipt);
  if (!outcomes.some((o) => o.status === expect)) {
    const seen = outcomes.map((o) => `#${o.txId} ${o.statusName}`).join(", ") || "none";
    throw new Error(`${what} failed: no ${txStatusName(expect)} record (tx ${res.hash}; records: ${seen})`);
  }
  return receipt;
}

const reason = (e: InnerTransactionFailedError) => {
  // An inner call that ran out of gas reverts with empty data.
  if (e.failures.some((f) => !f.result || f.result === "0x")) return "inner call failed with no revert data — likely starved of gas (outer gas limit too low)";
  const args = Object.entries(e.args ?? {}).map(([k, v]) => `${k}=${String(v)}`).join(", ");
  return args ? `${e.errorName}(${args})` : e.errorName;
};

// ── guard: setText schema and resolver whitelist ─────────────────────────────

/** Whether the account has the `setText(bytes,string,string)` schema registered. */
export async function setTextRegistered(b: FleetAccount): Promise<boolean> {
  const fns = await b.read.guard.getSupportedFunctions();
  return fns.some((s) => s.toLowerCase() === SET_TEXT_SELECTOR);
}

export async function whitelistedResolvers(b: FleetAccount): Promise<Address[]> {
  return (await b.read.guard.getFunctionWhitelistTargets(SET_TEXT_SELECTOR)).map((a) => getAddress(a));
}

/** The guard-batch actions still missing: REGISTER_FUNCTION setText (if unregistered), then one whitelist add per unlisted resolver. */
export async function missingGuardActions(b: FleetAccount, resolvers: Address[]): Promise<{ what: string; action: GuardConfigAction }[]> {
  const out: { what: string; action: GuardConfigAction }[] = [];
  const registered = await setTextRegistered(b);
  if (!registered) {
    out.push({
      what: `register ${SET_TEXT_SIGNATURE} (${SET_TEXT_OPERATION})`,
      action: {
        actionType: GuardConfigActionType.REGISTER_FUNCTION,
        data: encodeRegisterFunction(b.pub, b.address, SET_TEXT_SIGNATURE, SET_TEXT_OPERATION, [
          TxAction.SIGN_META_REQUEST_AND_APPROVE,
          TxAction.EXECUTE_META_REQUEST_AND_APPROVE,
        ]),
      },
    });
  }
  const listed = new Set((registered ? await whitelistedResolvers(b) : []).map((a) => a.toLowerCase()));
  for (const r of new Set(resolvers.map((a) => getAddress(a)))) {
    if (listed.has(r.toLowerCase())) continue;
    out.push({
      what: `whitelist resolver ${r} for setText`,
      action: { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(b.pub, b.address, SET_TEXT_SELECTOR, r) },
    });
  }
  return out;
}

/** Guard-batch gas limit: 12M + 2M per whitelist add and per REGISTER_FUNCTION after the first, at most 30M. */
export function guardBatchGas(actions: GuardConfigAction[]): bigint {
  const count = (t: number) => actions.filter((a) => a.actionType === t).length;
  // the base covers one REGISTER_FUNCTION (measured with setText); each further one is priced like a whitelist add
  const targets = BigInt(count(GuardConfigActionType.ADD_TARGET_TO_WHITELIST) + Math.max(0, count(GuardConfigActionType.REGISTER_FUNCTION) - 1));
  const gas = GUARD_BATCH_BASE_GAS + GUARD_BATCH_PER_TARGET_GAS * targets;
  return gas > GUARD_BATCH_MAX_GAS ? GUARD_BATCH_MAX_GAS : gas;
}

/** Role-batch gas limit: 4M + 4M per action, at most 60M (nine actions: 40M). */
export function roleBatchGas(actions: RoleConfigAction[]): bigint {
  const gas = ROLE_BATCH_BASE_GAS + ROLE_BATCH_PER_ACTION_GAS * BigInt(actions.length);
  return gas > ROLE_BATCH_MAX_GAS ? ROLE_BATCH_MAX_GAS : gas;
}

/** Stops before signing when the broadcaster can't pay `gas` at the current max fee. */
async function assertBroadcasterCovers(b: FleetAccount, what: string, gas: bigint) {
  const [{ maxFeePerGas }, balance] = await Promise.all([b.pub.estimateFeesPerGas(), b.pub.getBalance({ address: b.broadcaster.address })]);
  const need = gas * maxFeePerGas;
  if (balance < need) {
    throw new Error(`${what}: broadcaster ${b.broadcaster.address} holds ${formatEther(balance)} ETH, needs ${formatEther(need)} ETH (${gas} gas at ${maxFeePerGas} wei); top it up (nothing sent)`);
  }
}

/** One owner-signed guard batch; the broadcaster submits. Throws if it fails inside. */
export async function guardBatch(b: FleetAccount, actions: GuardConfigAction[]): Promise<string> {
  requireOwner(b);
  const gas = guardBatchGas(actions);
  await assertBroadcasterCovers(b, "guard batch", gas);
  const p = await metaParams(b, b.read.guard, G.GUARD_CONFIG_BATCH_META_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, b.owner.address);
  const unsigned = await b.read.guard.generateUnsignedMetaTransactionForNew(
    b.owner.address, b.address, 0n, 0n, GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH,
    G.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR, guardConfigBatchExecutionParams(b.pub, b.address, actions), p,
  );
  const signed = await sign(b, b.owner, unsigned);
  const g = b.asBroadcaster.guard;
  const res = await g.guardConfigBatchRequestAndApprove(signed, { from: b.broadcaster.address, gas });
  await settle(g, res, "guard batch", TxStatus.COMPLETED);
  return res.hash;
}

/**
 * Whitelist the resolvers not yet listed for setText (registering the setText schema first when it is missing), in
 * one guard batch. Returns the tx hash, or undefined when nothing was missing.
 */
export async function addResolvers(b: FleetAccount, resolvers: Address[]): Promise<string | undefined> {
  const missing = await missingGuardActions(b, resolvers);
  return missing.length ? guardBatch(b, missing.map((m) => m.action)) : undefined;
}

// ── roles: FLEET_BOT and the grants ──────────────────────────────────────────

const ROLE_NAMES: Record<string, string> = {
  [FLEET_BOT_ROLE.toLowerCase()]: "FLEET_BOT",
  [EngineBlox.BROADCASTER_ROLE.toLowerCase()]: "BROADCASTER",
  [EngineBlox.OWNER_ROLE.toLowerCase()]: "OWNER",
};
export const roleName = (role: Hex) => ROLE_NAMES[role.toLowerCase()] ?? role;

type Permission = { functionSelector: Hex; grantedActionsBitmap: number | bigint };

const grantAction = (b: FleetAccount, g: Grant): RoleConfigAction => ({
  actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
  data: encodeAddFunctionToRole(b.pub, b.address, g.role, { functionSelector: g.selector, grantedActionsBitmap: g.bitmap }),
});

/**
 * The role-batch actions still missing. No FLEET_BOT role: create it, add the bot and every grant. Otherwise only the
 * bot wallet and the grants not yet present. A grant present with other bits, or another wallet in the role, needs a
 * manual fix and throws. `grants` defaults to the seven fleet grants (blox:setup adds the ENS setup grants).
 */
export async function missingRoleActions(b: FleetAccount, grants: Grant[] = fleetGrants()): Promise<{ what: string; action: RoleConfigAction }[]> {
  const out: { what: string; action: RoleConfigAction }[] = [];
  const roles = await b.read.rbac.getSupportedRoles();
  const roleExists = roles.some((r) => r.toLowerCase() === FLEET_BOT_ROLE.toLowerCase());
  if (!roleExists) {
    out.push({ what: "create role FLEET_BOT (max 1 wallet)", action: { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(b.pub, b.address, "FLEET_BOT", 1n) } });
  }
  const wallets = roleExists ? await b.read.rbac.getAuthorizedWallets(FLEET_BOT_ROLE) : [];
  if (!wallets.some((w) => w.toLowerCase() === b.bot.address.toLowerCase())) {
    if (wallets.length > 0) throw new Error(`FLEET_BOT already holds ${wallets.join(", ")}, not FLEET_BOT_KEY's ${b.bot.address}: fix by hand (REVOKE_WALLET first)`);
    out.push({ what: `add the bot ${b.bot.address} to FLEET_BOT`, action: { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(b.pub, b.address, FLEET_BOT_ROLE, b.bot.address) } });
  }
  const held = new Map<string, Permission[]>();
  for (const g of grants) {
    const what = `grant ${roleName(g.role)} ${g.selector} bitmap ${g.bitmap}`;
    if (!roleExists && g.role === FLEET_BOT_ROLE) {
      out.push({ what, action: grantAction(b, g) });
      continue;
    }
    const key = g.role.toLowerCase();
    if (!held.has(key)) held.set(key, (await b.read.rbac.getActiveRolePermissions(g.role)) as Permission[]);
    const p = held.get(key)!.find((x) => x.functionSelector.toLowerCase() === g.selector.toLowerCase());
    if (!p) out.push({ what, action: grantAction(b, g) });
    else if ((Number(p.grantedActionsBitmap) & g.bitmap) !== g.bitmap) {
      throw new Error(`${roleName(g.role)} holds ${g.selector} with bitmap ${p.grantedActionsBitmap}, needs ${g.bitmap}: fix by hand (REMOVE_FUNCTION_FROM_ROLE first)`);
    }
  }
  return out;
}

/** One owner-signed role batch; the broadcaster submits. Throws if it fails inside. */
export async function roleBatch(b: FleetAccount, actions: RoleConfigAction[]): Promise<string> {
  requireOwner(b);
  const gas = roleBatchGas(actions);
  await assertBroadcasterCovers(b, "role batch", gas);
  const p = await metaParams(b, b.read.rbac, RB.ROLE_CONFIG_BATCH_META_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, b.owner.address);
  const unsigned = await b.read.rbac.generateUnsignedMetaTransactionForNew(
    b.owner.address, b.address, 0n, 0n, RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
    RB.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, roleConfigBatchExecutionParams(b.pub, b.address, actions), p,
  );
  const signed = await sign(b, b.owner, unsigned);
  const r = b.asBroadcaster.rbac;
  const res = await r.roleConfigBatchRequestAndApprove(signed, { from: b.broadcaster.address, gas });
  await settle(r, res, "role batch", TxStatus.COMPLETED);
  return res.hash;
}

// ── bot actions ──────────────────────────────────────────────────────────────

/** The bot signs `setText(name, key, value)` on `resolver`; the broadcaster submits it. Returns the tx hash. */
export async function botSetText(b: FleetAccount, resolver: Address, name: string, key: string, value: string): Promise<string> {
  await assertBroadcasterCovers(b, `set ${name} ${key}`, META_SUBMIT_GAS);
  const p = await metaParams(b, b.read.guard, G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, b.bot.address);
  const unsigned = await b.read.guard.generateUnsignedMetaTransactionForNew(
    b.bot.address, resolver, 0n, SET_TEXT_INNER_GAS, keccak256(toBytes(SET_TEXT_OPERATION)), SET_TEXT_SELECTOR,
    encodeAbiParameters(parseAbiParameters("bytes, string, string"), [dnsEncode(name), key, value]), p,
  );
  const signed = await sign(b, b.bot, unsigned);
  const g = b.asBroadcaster.guard;
  const res = await g.requestAndApproveExecution(signed, { from: b.broadcaster.address, gas: META_SUBMIT_GAS });
  await settle(g, res, `set ${name} ${key}`, TxStatus.COMPLETED, [...ALL_ERROR_ABI, ...resolverAbi]);
  return res.hash;
}

/** The bot requests a held ETH transfer (`executeWithTimeLock`, NATIVE_TRANSFER); it waits for the owner's review. */
export async function requestPayment(b: FleetAccount, to: Address, value: bigint): Promise<{ hash: string; txId: bigint }> {
  const res = await b.asBot.executeWithTimeLock(
    to, value, EngineBlox.NATIVE_TRANSFER_SELECTOR, "0x", NATIVE_INNER_GAS, GUARD_CONTROLLER_OPERATION_TYPES.NATIVE_TRANSFER,
    { from: b.bot.address, gas: META_SUBMIT_GAS },
  );
  const receipt = await b.asBot.waitForTransactionAndAssertInner(res);
  const txId = txIdFromReceipt(receipt, { address: b.address });
  if (txId === undefined) throw new Error(`payment request ${res.hash}: no TransactionEvent with a txId`);
  return { hash: res.hash, txId };
}

/** Every record in the account's ledger, oldest first. */
export async function accountRecords(b: FleetAccount): Promise<TxRecordLike[]> {
  const all: TxRecordLike[] = [];
  for (let from = 1n; ; from += HISTORY_PAGE) {
    const page = await b.read.guard.getTransactionHistory(from, from + HISTORY_PAGE - 1n);
    all.push(...page);
    if (BigInt(page.length) < HISTORY_PAGE) return all;
  }
}

/**
 * The owner signs the approve/cancel meta-tx for request `txId` (built by unsignedOwnerMetaTx, the same builder the
 * room server's owner relay uses for the browser wallet) and the broadcaster submits it.
 */
async function ownerReview(b: FleetAccount, txId: bigint, action: OwnerAction, what: string): Promise<string> {
  requireOwner(b);
  const unsigned = await unsignedOwnerMetaTx({ guard: b.read.guard, pub: b.pub, account: b.address, owner: b.owner.address, txId, action });
  // sized from the request itself: an ENS setup approval runs a multi-million-gas inner call (approvalGas)
  const p = unsigned.txRecord.params;
  const gas = approvalGas({ gasLimit: action === "approve" ? p.gasLimit : 0n, executionParams: p.executionParams });
  await assertBroadcasterCovers(b, what, gas);
  const signed = await sign(b, b.owner, unsigned);
  const g = b.asBroadcaster.guard;
  const opts = { from: b.broadcaster.address, gas };
  const res = action === "approve" ? await g.approveTimeLockExecutionWithMetaTx(signed, opts) : await g.cancelTimeLockExecutionWithMetaTx(signed, opts);
  await settle(g, res, what, action === "approve" ? TxStatus.COMPLETED : TxStatus.CANCELLED);
  return res.hash;
}

/** Owner-signed instant approval of held payment `txId`; the broadcaster submits. A failed transfer throws. */
export const approvePayment = (b: FleetAccount, txId: bigint): Promise<string> => ownerReview(b, txId, "approve", `payment #${txId}`);

/** Owner-signed cancellation of held payment `txId`; the broadcaster submits. */
export const cancelPayment = (b: FleetAccount, txId: bigint): Promise<string> => ownerReview(b, txId, "cancel", `cancel payment #${txId}`);

/** Owner-signed approval / cancellation of any pending request (an ENS setup step, a payment, ...). */
export const approveRequest = (b: FleetAccount, txId: bigint, what = `request #${txId}`): Promise<string> => ownerReview(b, txId, "approve", what);
export const cancelRequest = (b: FleetAccount, txId: bigint, what = `cancel request #${txId}`): Promise<string> => ownerReview(b, txId, "cancel", what);

/** The deployer grants `account` the guild.status setter role (that key only) on `resolver` unless it holds it already. */
export async function grantStatusSetter(d: Deployer, resolver: Address, account: Address): Promise<void> {
  if (await canSetText(resolver, AGENT_KEYS.status, account, d.pub)) return exists(`account can set ${AGENT_KEYS.status} on ${resolver}`);
  await d.send(`grant the account ${AGENT_KEYS.status} on ${resolver}`, grantTextSetterCalldata(resolver, AGENT_KEYS.status, account));
  if (!(await canSetText(resolver, AGENT_KEYS.status, account, d.pub))) throw new Error(`grant ${AGENT_KEYS.status} on ${resolver}: canSetText still false`);
}

export const accountBalance = (b: FleetAccount): Promise<bigint> => b.pub.getBalance({ address: b.address });

/**
 * A signed request-and-approve meta-tx for any target and call, signed by `signer` and not sent. For the demo's
 * refused actions; botSetText is the real write path.
 */
export async function signRequestAndApprove(
  b: FleetAccount, signer: Party,
  call: { target: Address; value: bigint; gasLimit: bigint; operationType: Hex; selector: Hex; params: Hex },
): Promise<MetaTransaction> {
  const p = await metaParams(b, b.read.guard, G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, signer.address);
  const unsigned = await b.read.guard.generateUnsignedMetaTransactionForNew(
    signer.address, call.target, call.value, call.gasLimit, call.operationType, call.selector, call.params, p,
  );
  return sign(b, signer, unsigned);
}
