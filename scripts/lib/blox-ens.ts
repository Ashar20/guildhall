/**
 * Chain-bound side of a spawn's ENS setup executed by the fleet account (pure pieces: agent/src/blox-ens.ts):
 * the account's guard config for the three setup functions, reading a child's setup state, and the bot filing
 * time-locked requests. Never prints keys. Every request is checked for inner success (a request whose record
 * could not be created reverts; one created mines with a TransactionEvent carrying the txId).
 */
import { createWalletClient, encodeFunctionData, formatEther, getAddress, http, isAddressEqual, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { GuardConfigActionType, encodeAddTargetToWhitelist, encodeRegisterFunction, txIdFromReceipt, type GuardConfigAction } from "@bloxchain/sdk";
import {
  CHILD_TEXT_KEYS, ENS_SETUP_FUNCTIONS, ENS_STAGES, ENS_TIMELOCK_ACTIONS, childTextsOf, requestGas, setterGrants,
  type ChildSetup, type EnsChainState, type EnsRecordLike, type EnsRequest, type EnsStage,
} from "../../agent/src/blox-ens.js";
import { ENS_V2, ROLE_REGISTRAR, canSetText, predictProxy, readTextFrom, registryAbi, resolverSalt, setTextCalldata } from "../../packages/ens/src/v2.js";
import { done, exists } from "./log.js";
import { accountRecords, missingGuardActions, type FleetAccount } from "./blox.js";

type Missing = { what: string; action: GuardConfigAction };

/** The account's resolver for `agent`: its own factory proxy with the agent's resolver salt (deployed or not). */
export const accountResolverAddress = (pub: PublicClient, account: Address, agent: Address): Promise<Address> =>
  predictProxy(account, resolverSalt(agent), pub);

const lower = (xs: readonly string[]) => new Set(xs.map((x) => x.toLowerCase()));

/** Selectors the account has a schema for. */
export async function registeredSelectors(b: FleetAccount): Promise<Set<string>> {
  return lower(await b.read.guard.getSupportedFunctions());
}

async function whitelist(b: FleetAccount, stage: EnsStage, registered: Set<string>): Promise<Set<string>> {
  const sel = ENS_SETUP_FUNCTIONS[stage].selector;
  return registered.has(sel) ? lower(await b.read.guard.getFunctionWhitelistTargets(sel)) : new Set();
}

/**
 * The guard-batch actions blox:setup still needs for the account path's ENS setup: REGISTER_FUNCTION for each setup
 * function (time-locked actions only), then the static targets: the ENS factory for deployProxy and the
 * agents.guildhall.eth registry for register. Per-child resolvers are whitelisted for multicall at spawn.
 */
export async function missingEnsGuardActions(b: FleetAccount, agentsRegistry: Address): Promise<Missing[]> {
  const out: Missing[] = [];
  const registered = await registeredSelectors(b);
  for (const s of ENS_STAGES) {
    const f = ENS_SETUP_FUNCTIONS[s];
    if (registered.has(f.selector)) continue;
    out.push({
      what: `register ${f.signature} (${f.operation}, time-locked)`,
      action: { actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(b.pub, b.address, f.signature, f.operation, ENS_TIMELOCK_ACTIONS as never) },
    });
  }
  const targets: [EnsStage, Address][] = [["deploy", getAddress(ENS_V2.factory)], ["register", getAddress(agentsRegistry)]];
  for (const [s, target] of targets) {
    if ((await whitelist(b, s, registered)).has(target.toLowerCase())) continue;
    const f = ENS_SETUP_FUNCTIONS[s];
    out.push({ what: `whitelist ${target} for ${f.signature}`, action: { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(b.pub, b.address, f.selector, target) } });
  }
  return out;
}

/**
 * The owner's guard actions for one child resolver (immediate, owner-signed, broadcaster-submitted): setText (the
 * bot's retire path) and multicall (the grants request; the whitelist is checked when the request is filed).
 */
export async function childGuardActions(b: FleetAccount, resolver: Address): Promise<Missing[]> {
  const out = await missingGuardActions(b, [resolver]);
  const registered = await registeredSelectors(b);
  if (!(await whitelist(b, "grants", registered)).has(resolver.toLowerCase())) {
    const f = ENS_SETUP_FUNCTIONS.grants;
    out.push({ what: `whitelist resolver ${resolver} for ${f.signature}`, action: { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(b.pub, b.address, f.selector, resolver) } });
  }
  return out;
}

/** Whether `account` holds ROLE_REGISTRAR on `registry`'s root. */
export const isRegistrar = (pub: PublicClient, registry: Address, account: Address): Promise<boolean> =>
  pub.readContract({ address: registry, abi: registryAbi, functionName: "hasRootRoles", args: [ROLE_REGISTRAR, account] });

/**
 * What the account path needs before it can file a child's ENS setup (each set up by npm run blox:setup): the three
 * schemas, the factory and registry whitelisted, the role grants, and ROLE_REGISTRAR for the account. Empty when ready.
 */
export async function ensSetupGaps(b: FleetAccount, agentsRegistry: Address): Promise<string[]> {
  const gaps = (await missingEnsGuardActions(b, agentsRegistry)).map((m) => m.what);
  if (!(await isRegistrar(b.pub, agentsRegistry, b.address))) gaps.push(`the account lacks ROLE_REGISTRAR on ${agentsRegistry}`);
  return gaps;
}

/** The profile texts of `c` (CHILD_TEXT_KEYS) whose value on its resolver differs from the planned one. */
export async function missingChildTexts(pub: PublicClient, c: ChildSetup): Promise<[string, string][]> {
  const planned = childTextsOf(c);
  if (planned.length !== CHILD_TEXT_KEYS.length) throw new Error(`${c.name}: the setup needs every profile text (${CHILD_TEXT_KEYS.join(", ")})`);
  const now = await Promise.all(planned.map(([k]) => readTextFrom(c.resolver, c.name, k, pub)));
  return planned.filter(([, v], i) => now[i] !== v);
}

/**
 * The chain's view of `c`'s setup: resolver code, the grants stage's setters, the name's owner and resolver, and the
 * profile texts still to write. `funded`: whether the child's key holds gas (the caller's funding check).
 */
export async function childEnsState(pub: PublicClient, c: ChildSetup, funded: boolean): Promise<EnsChainState> {
  const label = c.name.split(".")[0]!;
  const read = <T>(functionName: string) => pub.readContract({ address: c.registry, abi: registryAbi, functionName, args: [label] } as never) as Promise<T>;
  const [code, owner, resolver] = await Promise.all([pub.getCode({ address: c.resolver }), read<Address>("findOwner"), read<Address>("getResolver")]);
  const resolverCode = !!code && code !== "0x";
  let grantsDone = false;
  let textsMissing: string[] = [...CHILD_TEXT_KEYS];
  if (resolverCode) {
    const held = await Promise.all(setterGrants(c).map((g) => canSetText(c.resolver, g.key, g.account, pub)));
    grantsDone = held.every(Boolean);
    textsMissing = (await missingChildTexts(pub, c)).map(([k]) => k);
  } else if (childTextsOf(c).length !== CHILD_TEXT_KEYS.length) throw new Error(`${c.name}: the setup needs every profile text (${CHILD_TEXT_KEYS.join(", ")})`);
  return {
    resolverCode,
    grantsDone,
    textsMissing,
    funded,
    nameOwner: isAddressEqual(owner, zeroAddress) ? null : owner,
    nameResolver: isAddressEqual(resolver, zeroAddress) ? null : resolver,
  };
}

/** The account's ledger with the fields setup requests are matched by (getTransactionHistory returns full records). */
export const ensRecords = async (b: FleetAccount): Promise<EnsRecordLike[]> => (await accountRecords(b)) as unknown as EnsRecordLike[];

const executeWithTimeLockAbi = parseAbi([
  "function executeWithTimeLock(address target, uint256 value, bytes4 functionSelector, bytes params, uint256 gasLimit, bytes32 operationType) returns (uint256)",
]);

/** eth_estimateGas of the bot's executeWithTimeLock for `req` (read-only; the request runs no inner call). */
export const estimateRequest = (b: Pick<FleetAccount, "pub" | "address" | "bot">, req: EnsRequest): Promise<bigint> =>
  b.pub.estimateGas({
    account: b.bot.address,
    to: b.address,
    data: encodeFunctionData({ abi: executeWithTimeLockAbi, functionName: "executeWithTimeLock", args: [req.target, 0n, req.selector, req.params, req.gasLimit, req.operationType] }),
  });

/**
 * The bot's gas limit for `req`: its estimate + 20%, else the per-byte formula (with a warning). Throws, sending
 * nothing, when that is over Sepolia's per-transaction cap.
 */
export async function requestGasFor(b: Pick<FleetAccount, "pub" | "address" | "bot">, req: EnsRequest): Promise<{ gas: bigint; estimate?: bigint }> {
  let estimate: bigint | undefined;
  try {
    estimate = await estimateRequest(b, req);
  } catch (e) {
    console.warn(`warn:   ${req.what}: eth_estimateGas failed (${(e as Error).message.split("\n")[0]}); using the per-byte formula`);
  }
  try {
    return { gas: requestGas(req.params, estimate), estimate };
  } catch (e) {
    throw new Error(`${req.what}: ${(e as Error).message}`);
  }
}

/** The bot files `req` as a time-locked request (executeWithTimeLock, the bot pays its gas). Returns the request's id. */
export async function requestEnsStep(b: FleetAccount, req: EnsRequest): Promise<{ hash: string; txId: bigint }> {
  const { gas } = await requestGasFor(b, req);
  const [{ maxFeePerGas }, balance] = await Promise.all([b.pub.estimateFeesPerGas(), b.pub.getBalance({ address: b.bot.address })]);
  if (balance < gas * maxFeePerGas) {
    throw new Error(`${req.what}: bot ${b.bot.address} holds ${formatEther(balance)} ETH, needs ${formatEther(gas * maxFeePerGas)} ETH (${gas} gas); top it up (nothing sent)`);
  }
  const res = await b.asBot.executeWithTimeLock(req.target, 0n, req.selector, req.params, req.gasLimit, req.operationType, { from: b.bot.address, gas });
  const receipt = await b.asBot.waitForTransactionAndAssertInner(res);
  const txId = txIdFromReceipt(receipt, { address: b.address });
  if (txId === undefined) throw new Error(`${req.what}: request ${res.hash} has no TransactionEvent with a txId`);
  return { hash: res.hash, txId };
}

/** Multicall whitelist adds for `resolvers` not yet listed (the grants request's targets). Put after the ENS registrations. */
export async function missingMulticallWhitelist(b: FleetAccount, resolvers: Address[]): Promise<Missing[]> {
  const listed = await whitelist(b, "grants", await registeredSelectors(b));
  const f = ENS_SETUP_FUNCTIONS.grants;
  return [...new Set(resolvers.map((r) => getAddress(r)))]
    .filter((r) => !listed.has(r.toLowerCase()))
    .map((r) => ({ what: `whitelist resolver ${r} for ${f.signature}`, action: { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(b.pub, b.address, f.selector, r) } }));
}

/**
 * The child's own key writes its missing profile texts (CHILD_TEXT_KEYS; the grants stage gave it exactly those
 * setters) on its resolver; the child pays the gas. Idempotent: a text already equal is skipped. Never prints the key.
 */
export async function writeChildTexts(pub: PublicClient, key: Hex, c: ChildSetup): Promise<string[]> {
  const signer = privateKeyToAccount(key);
  if (!isAddressEqual(signer.address, c.agent)) throw new Error(`${c.name}: the key store's key is not the agent ${c.agent} (nothing sent)`);
  const wallet = createWalletClient({ account: signer, chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
  const missing = await missingChildTexts(pub, c);
  for (const [k] of childTextsOf(c)) if (!missing.some(([m]) => m === k)) exists(`${c.name} text ${k}`);
  const hashes: string[] = [];
  for (const [k, v] of missing) {
    const call = setTextCalldata(c.resolver, c.name, k, v);
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${c.name} text ${k} by the child's key reverted (${hash})`);
    done(`${c.name} text ${k} (child's key): ${hash}`);
    hashes.push(hash);
  }
  return hashes;
}
