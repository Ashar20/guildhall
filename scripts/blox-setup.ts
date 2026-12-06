/**
 * Creates and configures the fleet's Bloxchain BasicAccount on Sepolia, idempotently:
 *
 *   node --env-file=.env --import tsx scripts/blox-setup.ts      (npm run blox:setup)
 *
 * 1. keys: BLOX_BROADCASTER_KEY, BLOX_RECOVERY_KEY, FLEET_BOT_KEY generated into .env if absent (never printed),
 *    with their *_ADDRESS lines.
 * 2. funds the broadcaster and the bot (0.003 ETH each, only when below half that) from DEPLOYER_KEY.
 * 3. mints the account from the deployer (BasicFactory.cloneBloxDeterministic, index 0, time-lock 1 day) unless the
 *    predicted address already has code; writes FLEET_ACCOUNT_ADDRESS.
 * 4. guard batch: registers setText(bytes,string,string) if its schema is missing and whitelists every fleet agent's
 *    resolver not yet listed (fleet members from AgentRegistry, as scripts/fleet.ts reads them).
 * 5. role batch: the FLEET_BOT role, the bot wallet and the seven grants, or just the missing ones.
 * 6. funds the account treasury (0.005 ETH, only when below half that).
 * 7. the deployer grants the account the guild.status setter role on every agent resolver it administers (the
 *    deployer-made ones) lacking it.
 * ENS setup by the account (fleet path, agent/src/blox-ens.ts): step 4's batch also registers the three time-locked
 * setup functions (deployProxy, multicall, register), whitelists the ENS factory and the agents.guildhall.eth registry,
 * and whitelists the resolver of every key-store agent on the account path for setText and multicall; step 5 adds
 * their nine grants (FLEET_BOT requests, BROADCASTER submits the owner's signed approve/cancel, OWNER approves or
 * cancels); 8. the deployer grants the account ROLE_REGISTRAR on the agents.guildhall.eth registry; 9. then revokes
 * its own ROLE_REGISTRAR there (it keeps the admin role, so `provisionAgentName` can take it back for the deployer
 * path).
 *
 *   ... --dry-run   reads everything and prints what would be sent; writes nothing (not even .env), sends nothing.
 *
 * Prints the account, roles, time-lock and balance at the end. A config batch that fails inside stops the script
 * with the decoded reason; a re-run redoes only what is still missing.
 */
import { formatEther, getAddress, isAddressEqual, parseEther, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { BasicFactory, EngineBlox, assertNetworkIsOfficial, assertOwnedAccount } from "@bloxchain/sdk";
import {
  AGENT_KEYS, ROLE_REGISTRAR, ROLE_SET_TEXT, admin, canSetText, grantRegistrarCalldata, predictProxy, readAgentProfile, registryAbi, resolverAbi,
  resolverSalt, revokeRegistrarCalldata,
} from "../packages/ens/src/index.js";
import { agentAddress, type AgentKeyStore } from "../agent/src/agent-keys.js";
import { ensSetupGrants } from "../agent/src/blox-ens.js";
import { accountResolverAddress, isRegistrar, missingEnsGuardActions, missingMulticallWhitelist } from "./lib/blox-ens.js";
import { agentDirectory, tachiLogSource } from "../agent/src/agents.js";
import { loadAgentKeys } from "../agent/src/agent-keys.js";
import { FLEET_BOT_ROLE, FLEET_TIMELOCK_SEC, fleetGrants, officialSepolia } from "../agent/src/blox.js";
import { selectMembers, subregistryOf } from "./fleet.js";
import {
  accountBalance, bindFleetAccount, grantStatusSetter, guardBatch, missingGuardActions, missingRoleActions, partyFromKey, roleBatch, roleName,
  whitelistedResolvers, type FleetAccount,
} from "./lib/blox.js";
import { deployer, writeEnv, type Deployer } from "./lib/registrar-deploy.js";
import { done, env, exists } from "./lib/log.js";

const BROADCASTER_FUND = parseEther("0.003");
const BOT_FUND = parseEther("0.003");
const TREASURY_FUND = parseEther("0.005");
const DEPLOYER_FLOOR = parseEther("0.01"); // never fund below this
const DRY = process.argv.includes("--dry-run");
const AGENTS_PARENT = "agents.guildhall.eth";
const would = (what: string) => console.log(`would:  ${what}`);

const KEYS = [
  { key: "BLOX_BROADCASTER_KEY", address: "BLOX_BROADCASTER_ADDRESS" },
  { key: "BLOX_RECOVERY_KEY", address: "BLOX_RECOVERY_ADDRESS" },
  { key: "FLEET_BOT_KEY", address: "FLEET_BOT_ADDRESS" },
] as const;

/** 1. Generates any missing key into .env (never printed) and keeps the *_ADDRESS lines in step. */
function ensureKeys(d: Deployer): Record<(typeof KEYS)[number]["key"], Address> {
  const out = {} as Record<(typeof KEYS)[number]["key"], Address>;
  for (const { key, address } of KEYS) {
    let value = process.env[key]?.trim();
    const generated = !value;
    if (!value && DRY) throw new Error(`dry run: ${key} is not in .env yet; a real run generates it (nothing written)`);
    if (!value) {
      value = generatePrivateKey();
      writeEnv({ [key]: value });
      process.env[key] = value;
    }
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(value)) throw new Error(`${key} must be a 32-byte hex key`);
    const addr = privateKeyToAccount(`0x${value.replace(/^0x/, "")}`).address;
    if (process.env[address]?.trim() !== addr && DRY) would(`write ${address}=${addr} to .env`);
    else if (process.env[address]?.trim() !== addr) {
      writeEnv({ [address]: addr });
      process.env[address] = addr;
    }
    if (generated) done(`generated ${key} (written to .env, not printed), ${address}=${addr}`);
    else exists(`${key} in .env, ${address}=${addr}`);
    out[key] = addr;
  }
  const all = [d.account.address, ...Object.values(out)];
  if (new Set(all.map((a) => a.toLowerCase())).size !== all.length) throw new Error("deployer, broadcaster, recovery and bot keys must all differ");
  return out;
}

/** Tops `to` up to `amount` from the deployer, only when it holds less than half of it. */
async function fund(d: Deployer, label: string, to: Address, amount: bigint) {
  const bal = await d.pub.getBalance({ address: to });
  if (bal >= amount / 2n) return exists(`${label} ${to} holds ${formatEther(bal)} ETH`);
  const value = amount - bal;
  if (DRY) return would(`fund ${label} ${to} with ${formatEther(value)} ETH`);
  const mine = await d.pub.getBalance({ address: d.account.address });
  if (mine - value < DEPLOYER_FLOOR) throw new Error(`deployer would drop below ${formatEther(DEPLOYER_FLOOR)} ETH (${formatEther(mine)}); not funding ${label}`);
  const hash = await d.wallet.sendTransaction({ to, value });
  const r = await d.pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`funding ${label} reverted (${hash})`);
  done(`fund ${label} ${to} with ${formatEther(value)} ETH: ${hash}`);
}

/** Every fleet member's resolver (members as scripts/fleet.ts selects them from AgentRegistry). Read-only. */
async function fleetResolvers(d: Deployer): Promise<{ name: string; resolver: Address }[]> {
  const registry = getAddress(env("AGENT_REGISTRY_ADDRESS"));
  const dir = agentDirectory({ source: tachiLogSource(env("TACHI_RPC_URL")), registry, fromHeight: Number(env("AGENT_REGISTRY_FROM_HEIGHT")) });
  const out: { name: string; resolver: Address }[] = [];
  for (const m of selectMembers(await dir.list(), await loadAgentKeys())) {
    const { resolver } = await readAgentProfile(d.pub, m.ensName);
    if (!resolver) console.warn(`warn:   ${m.ensName} has no resolver, skipped`);
    else out.push({ name: m.ensName, resolver: getAddress(resolver) });
  }
  return out;
}

/**
 * Key-store fleet agents on the account path: those whose resolver the deployer did NOT deploy (the account
 * deploys it, or has). Their account resolvers are whitelisted ahead for setText and multicall. Read-only.
 */
async function accountPathResolvers(d: Deployer, account: Address, store: AgentKeyStore): Promise<{ name: string; resolver: Address; deployed: boolean }[]> {
  const out: { name: string; resolver: Address; deployed: boolean }[] = [];
  for (const [name, e] of Object.entries(store)) {
    if (!name.endsWith(`.${AGENTS_PARENT}`)) continue;
    const agent = agentAddress(e.key);
    if (await d.pub.getCode({ address: await predictProxy(d.account.address, resolverSalt(agent), d.pub) })) continue; // the deployer's
    const resolver = await accountResolverAddress(d.pub, account, agent);
    out.push({ name, resolver, deployed: !!(await d.pub.getCode({ address: resolver })) });
  }
  return out;
}

/** Whether the deployer holds the admin of ROLE_SET_TEXT on `resolver` (it deployed it), so it may grant setters. */
const deployerAdministers = (d: Deployer, resolver: Address): Promise<boolean> =>
  d.pub.readContract({ address: resolver, abi: resolverAbi, functionName: "hasRootRoles", args: [admin(ROLE_SET_TEXT), d.account.address] });

/** The official factory, and the address the deployer's account would have (read-only). */
async function predictAccount(d: Deployer) {
  const { factory: factoryAddress, network, sendGasLimit } = officialSepolia();
  assertNetworkIsOfficial(network);
  const owner = d.account.address;
  const factory = new BasicFactory(d.pub, d.wallet, factoryAddress, sepolia, sendGasLimit);
  const predicted = getAddress(await factory.predictClone({ deployer: owner, initialOwner: owner, index: 0n }));
  return { factory, predicted, sendGasLimit };
}

/** 3. Mints the account unless the predicted address has code. */
async function mint(d: Deployer, account: Awaited<ReturnType<typeof predictAccount>>, broadcaster: Address, recovery: Address): Promise<Address> {
  const { factory, predicted, sendGasLimit } = account;
  const owner = d.account.address;
  if (await d.pub.getCode({ address: predicted })) exists(`account ${predicted}`);
  else if (DRY) throw new Error(`dry run: the account ${predicted} is not minted yet; a real run mints it first (nothing sent)`);
  else {
    const res = await factory.cloneBloxDeterministic(
      { initialOwner: owner, broadcaster, recovery, timeLockPeriodSec: FLEET_TIMELOCK_SEC, index: 0n },
      { from: owner, gas: sendGasLimit },
    );
    const receipt = await res.wait();
    if (receipt.status !== "success") throw new Error(`mint reverted (${res.hash})`);
    const minted = factory.cloneAddressFromReceipt(receipt);
    if (!minted || !isAddressEqual(minted, predicted)) throw new Error(`mint ${res.hash}: cloned ${minted ?? "nothing"}, predicted ${predicted}`);
    done(`mint account ${predicted} (gas used ${receipt.gasUsed}): ${res.hash}`);
  }
  return predicted;
}

/** The minted account must have the deployer as owner and this .env's broadcaster, recovery and time-lock. */
async function checkParties(b: FleetAccount, recovery: Address) {
  await assertOwnedAccount(b.pub, b.address, b.owner.address);
  const so = b.read.secureOwnable;
  const [broadcasters, rec, lock] = await Promise.all([so.getBroadcasters(), so.getRecovery(), so.getTimeLockPeriodSec()]);
  const problems: string[] = [];
  if (!broadcasters.some((a) => isAddressEqual(a, b.broadcaster.address))) problems.push(`broadcasters ${broadcasters.join(", ")} lack BLOX_BROADCASTER_ADDRESS ${b.broadcaster.address}`);
  if (!isAddressEqual(rec, recovery)) problems.push(`recovery is ${rec}, BLOX_RECOVERY_ADDRESS is ${recovery}`);
  if (lock !== FLEET_TIMELOCK_SEC) problems.push(`time-lock is ${lock} s, expected ${FLEET_TIMELOCK_SEC}`);
  if (problems.length) throw new Error(`account ${b.address} does not match .env: ${problems.join("; ")}`);
}

async function main() {
  const d = deployer();
  console.log(`== fleet account setup (owner ${d.account.address})${DRY ? " — dry run: nothing written or sent" : ""} ==`);

  // read-only first: nothing is sent if the fleet can't be read
  const agents = await fleetResolvers(d);
  const resolvers = [...new Set(agents.map((a) => a.resolver))];
  for (const a of agents) console.log(`agent   ${a.name} resolver ${a.resolver}`);

  // 1. keys
  const keys = ensureKeys(d);

  // an account that already exists must match this .env BEFORE anything is funded
  const account = await predictAccount(d);
  const bindAccount = (address: Address) =>
    bindFleetAccount({
      address,
      pub: d.pub,
      owner: { address: d.account.address, wallet: d.wallet },
      broadcaster: partyFromKey("BLOX_BROADCASTER_KEY"),
      bot: partyFromKey("FLEET_BOT_KEY"),
      readAs: d.account.address, // setup reads as the owner: the bot holds no role until the role batch
    });
  const existing = Boolean(await d.pub.getCode({ address: account.predicted }));
  if (existing) await checkParties(bindAccount(account.predicted), keys.BLOX_RECOVERY_KEY);

  // 2. gas for the broadcaster and the bot
  await fund(d, "broadcaster", keys.BLOX_BROADCASTER_KEY, BROADCASTER_FUND);
  await fund(d, "bot", keys.FLEET_BOT_KEY, BOT_FUND);

  // 3. mint
  const address = await mint(d, account, keys.BLOX_BROADCASTER_KEY, keys.BLOX_RECOVERY_KEY);
  if (process.env.FLEET_ACCOUNT_ADDRESS?.trim() !== address && DRY) would(`write FLEET_ACCOUNT_ADDRESS=${address} to .env`);
  else if (process.env.FLEET_ACCOUNT_ADDRESS?.trim() !== address) {
    writeEnv({ FLEET_ACCOUNT_ADDRESS: address });
    process.env.FLEET_ACCOUNT_ADDRESS = address;
    done(`FLEET_ACCOUNT_ADDRESS=${address} written to .env`);
  } else exists(`FLEET_ACCOUNT_ADDRESS=${address} in .env`);
  const b = bindAccount(address);
  if (!existing) await checkParties(b, keys.BLOX_RECOVERY_KEY);

  // 4. guard batch (mined before the role batch: the grants need the schemas). Order inside: setText schema and its
  // resolvers, the ENS setup schemas and their static targets, then the account-path resolvers for multicall.
  const agentsRegistry = await subregistryOf(d.pub, AGENTS_PARENT);
  if (isAddressEqual(agentsRegistry, "0x0000000000000000000000000000000000000000")) throw new Error(`${AGENTS_PARENT} has no registry: run npm run seed first`);
  const accountPath = await accountPathResolvers(d, address, await loadAgentKeys());
  for (const a of accountPath) console.log(`account ${a.name} resolver ${a.resolver} (deployed by the account${a.deployed ? "" : ", not yet"})`);
  const guard = [
    ...(await missingGuardActions(b, [...resolvers, ...accountPath.map((a) => a.resolver)])),
    ...(await missingEnsGuardActions(b, agentsRegistry)),
    ...(await missingMulticallWhitelist(b, accountPath.map((a) => a.resolver))),
  ];
  if (guard.length === 0) exists(`setText and ENS setup schemas, ${resolvers.length + accountPath.length} resolver(s), the factory and ${agentsRegistry} whitelisted`);
  else {
    for (const g of guard) console.log(`        + ${g.what}`);
    if (DRY) would(`guard batch (${guard.length} action(s)), owner-signed, broadcaster-submitted`);
    else done(`guard batch (${guard.length} action(s)): ${await guardBatch(b, guard.map((g) => g.action))}`);
  }

  // 5. role batch: the fleet grants and the ENS setup grants
  const roles = await missingRoleActions(b, [...fleetGrants(), ...ensSetupGrants()]);
  if (roles.length === 0) exists("FLEET_BOT role, bot wallet, the seven fleet grants and the nine ENS setup grants");
  else {
    for (const r of roles) console.log(`        + ${r.what}`);
    if (DRY) would(`role batch (${roles.length} action(s)), owner-signed, broadcaster-submitted${guard.length ? " (after the guard batch)" : ""}`);
    else done(`role batch (${roles.length} action(s)): ${await roleBatch(b, roles.map((r) => r.action))}`);
  }

  // 6. treasury
  await fund(d, "account treasury", address, TREASURY_FUND);

  // 7. the account may write guild.status (only) on each agent resolver the deployer administers (account-made
  // resolvers get it from the account's own grants request)
  for (const r of resolvers) {
    if (!(await deployerAdministers(d, r))) exists(`${r} is not the deployer's to grant on (the account's own resolver)`);
    else if (DRY) {
      if (await canSetText(r, AGENT_KEYS.status, address, d.pub)) exists(`account can set ${AGENT_KEYS.status} on ${r}`);
      else would(`grant the account ${AGENT_KEYS.status} on ${r}`);
    } else await grantStatusSetter(d, r, address);
  }

  // 8. the account mints children's names: ROLE_REGISTRAR on the agents registry
  if (await isRegistrar(d.pub, agentsRegistry, address)) exists(`account holds ROLE_REGISTRAR on ${agentsRegistry}`);
  else if (DRY) would(`grant the account ROLE_REGISTRAR on ${agentsRegistry}`);
  else {
    await d.send(`grant the account ROLE_REGISTRAR on ${agentsRegistry}`, grantRegistrarCalldata(agentsRegistry, address));
    if (!(await isRegistrar(d.pub, agentsRegistry, address))) throw new Error(`grant ROLE_REGISTRAR: the account still lacks it on ${agentsRegistry}`);
  }

  // 9. the deployer no longer mints fleet names: drop its ROLE_REGISTRAR there, only while it keeps the admin role
  // (reversible: provisionAgentName re-grants it for the deployer path) and once the account holds the role
  const accountRegistrar = DRY || (await isRegistrar(d.pub, agentsRegistry, address));
  const deployerAdmin = await d.pub.readContract({ address: agentsRegistry, abi: registryAbi, functionName: "hasRootRoles", args: [admin(ROLE_REGISTRAR), d.account.address] });
  if (!(await isRegistrar(d.pub, agentsRegistry, d.account.address))) exists(`deployer holds no ROLE_REGISTRAR on ${agentsRegistry}`);
  else if (!deployerAdmin) console.warn(`warn:   deployer lacks admin(ROLE_REGISTRAR) on ${agentsRegistry}: keeping its ROLE_REGISTRAR (revoking could not be undone)`);
  else if (!accountRegistrar) console.warn(`warn:   the account lacks ROLE_REGISTRAR: keeping the deployer's`);
  else if (DRY) would(`revoke the deployer's own ROLE_REGISTRAR on ${agentsRegistry} (it keeps the admin role)`);
  else await d.send(`revoke the deployer's ROLE_REGISTRAR on ${agentsRegistry} (admin kept)`, revokeRegistrarCalldata(agentsRegistry, d.account.address));

  if (DRY) {
    console.log("\n--dry-run: nothing written or sent");
    return;
  }

  // summary (reads as the bot now that it holds FLEET_BOT)
  const so = b.read.secureOwnable;
  const [owner, broadcasters, recovery, lock, botWallets, listed, balance] = await Promise.all([
    so.owner(), so.getBroadcasters(), so.getRecovery(), so.getTimeLockPeriodSec(),
    b.read.rbac.getAuthorizedWallets(FLEET_BOT_ROLE, b.bot.address), whitelistedResolvers(b), accountBalance(b),
  ]);
  console.log(`\n== fleet account ${address} ==`);
  console.log(`${roleName(EngineBlox.OWNER_ROLE).padEnd(12)}${owner}`);
  console.log(`${roleName(EngineBlox.BROADCASTER_ROLE).padEnd(12)}${broadcasters.join(", ")}`);
  console.log(`${"RECOVERY".padEnd(12)}${recovery}`);
  console.log(`${roleName(FLEET_BOT_ROLE).padEnd(12)}${botWallets.join(", ")}`);
  console.log(`time-lock   ${lock} s (${Number(lock) / 3600} h)`);
  console.log(`setText on  ${listed.join(", ") || "(none)"}`);
  console.log(`balance     ${formatEther(balance)} ETH`);
  console.log(`deployer    ${formatEther(await d.pub.getBalance({ address: d.account.address }))} ETH left`);
}

await main();
