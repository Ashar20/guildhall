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
 * 7. the deployer grants the account the guild.status setter role on every agent resolver lacking it.
 * Prints the account, roles, time-lock and balance at the end. A config batch that fails inside stops the script
 * with the decoded reason; a re-run redoes only what is still missing.
 */
import { formatEther, getAddress, isAddressEqual, parseEther, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { BasicFactory, EngineBlox, assertNetworkIsOfficial, assertOwnedAccount } from "@bloxchain/sdk";
import { readAgentProfile } from "../packages/ens/src/index.js";
import { agentDirectory, tachiLogSource } from "../agent/src/agents.js";
import { loadAgentKeys } from "../agent/src/agent-keys.js";
import { FLEET_BOT_ROLE, FLEET_TIMELOCK_SEC, officialSepolia } from "../agent/src/blox.js";
import { selectMembers } from "./fleet.js";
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
    if (!value) {
      value = generatePrivateKey();
      writeEnv({ [key]: value });
      process.env[key] = value;
    }
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(value)) throw new Error(`${key} must be a 32-byte hex key`);
    const addr = privateKeyToAccount(`0x${value.replace(/^0x/, "")}`).address;
    if (process.env[address]?.trim() !== addr) {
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
  console.log(`== fleet account setup (owner ${d.account.address}) ==`);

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
  if (process.env.FLEET_ACCOUNT_ADDRESS?.trim() !== address) {
    writeEnv({ FLEET_ACCOUNT_ADDRESS: address });
    process.env.FLEET_ACCOUNT_ADDRESS = address;
    done(`FLEET_ACCOUNT_ADDRESS=${address} written to .env`);
  } else exists(`FLEET_ACCOUNT_ADDRESS=${address} in .env`);
  const b = bindAccount(address);
  if (!existing) await checkParties(b, keys.BLOX_RECOVERY_KEY);

  // 4. guard batch (mined before the role batch: the setText grants need the schema)
  const guard = await missingGuardActions(b, resolvers);
  if (guard.length === 0) exists(`setText schema and ${resolvers.length} resolver(s) whitelisted`);
  else {
    for (const g of guard) console.log(`        + ${g.what}`);
    done(`guard batch (${guard.length} action(s)): ${await guardBatch(b, guard.map((g) => g.action))}`);
  }

  // 5. role batch
  const roles = await missingRoleActions(b);
  if (roles.length === 0) exists("FLEET_BOT role, bot wallet and all seven grants");
  else {
    for (const r of roles) console.log(`        + ${r.what}`);
    done(`role batch (${roles.length} action(s)): ${await roleBatch(b, roles.map((r) => r.action))}`);
  }

  // 6. treasury
  await fund(d, "account treasury", address, TREASURY_FUND);

  // 7. the account may write guild.status (only) on each agent resolver
  for (const r of resolvers) await grantStatusSetter(d, r, address);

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
