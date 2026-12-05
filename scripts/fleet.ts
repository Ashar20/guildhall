/**
 * The fleet job (operator-run): reads every registered agent's on-chain ratings and ENS fleet records, then
 *   - spawns one child for a well-rated parent (new key in the key store first, parent's lessons copied, a few sats
 *     from the relay key, the child registers itself on AgentRegistry, its ENS name under agents.guildhall.eth on its
 *     own resolver with the ENSIP-25 record), and finishes any child a crash left half-made;
 *   - retires a badly rated agent (deployer writes guild.status = retired on the agent's resolver).
 *
 *   node --env-file=.env --import tsx scripts/fleet.ts [--dry-run]        (npm run fleet)
 *
 * Idempotent and resumable: every step already done on chain (or on disk) is reported as "exists" and costs nothing.
 * --dry-run prints the plan and sends nothing. With nothing to do it exits 0 without sending. Before any spawn it
 * refuses when the deployer or the relay is short of funds. Never prints keys.
 */
import { pathToFileURL } from "node:url";
import { encodeFunctionData, formatEther, getAddress, isAddressEqual, namehash, parseAbi, parseEther, parseEventLogs, zeroAddress, type Address, type PublicClient } from "viem";
import { AGENT_KEYS, ENS_V2, TACHI_CHAIN_ID, agentRegistrationKey, readAgentProfile, readTextFrom, registryAbi, setTextCalldata, type AgentProfile } from "../packages/ens/src/index.js";
import { agentDirectory, agentRegistryAbi, tachiLogSource, type AgentEntry } from "../agent/src/agents.js";
import { agentAddress, loadAgentKeys, newAgentKey, saveAgentKey, type AgentKeyStore } from "../agent/src/agent-keys.js";
import { FLEET, planFleet, type FleetAction, type FleetMember, type PendingChild } from "../agent/src/fleet.js";
import { copyPlaybook } from "../agent/src/playbook.js";
import { deployer, type Deployer } from "./lib/registrar-deploy.js";
import { AGENT_ETH_MIN, agentTexts, ownedAccountRecords, paymentPreferenceRecord, provisionAgentName, publicUrl } from "./lib/agent-name.js";
import { done, env, exists } from "./lib/log.js";
import { fundSats, sats, sendEvm, tachiKey, txs, view, type TachiKey } from "./lib/tachi-tx.js";

const AGENTS_PARENT = "agents.guildhall.eth";
const MIN_DEPLOYER_ETH = parseEther("0.01");
const MIN_RELAY_SATS = 10_000n;
const CHILD_FUNDING_SATS = 2_000n; // the child's register costs ~100 sats
const CHILD_MIN_SATS = 500n;

const registryAbiExtras = parseAbi([
  "function agents(uint256) view returns (address owner, uint32 jobs, int64 scoreSum)",
  "function register(bytes32 node, string ensName, string capability, string endpoint) returns (uint256)",
]);

// ── pure pieces ──────────────────────────────────────────────────────────────

/**
 * One registry entry per fleet name (ends in .agents.guildhall.eth). A name registered more than once keeps the
 * newest agentId whose owner is the key store's key for that name, else the newest.
 */
export function selectMembers(entries: AgentEntry[], store: AgentKeyStore): AgentEntry[] {
  const byName = new Map<string, AgentEntry[]>();
  for (const e of entries) {
    if (!e.ensName.endsWith(`.${AGENTS_PARENT}`)) continue;
    byName.set(e.ensName, [...(byName.get(e.ensName) ?? []), e]);
  }
  const newestFirst = (a: AgentEntry, b: AgentEntry) => (a.agentId > b.agentId ? -1 : a.agentId < b.agentId ? 1 : 0);
  const picked = [...byName].map(([name, list]) => {
    const sorted = [...list].sort(newestFirst);
    const stored = store[name];
    const owned = stored ? sorted.find((e) => isAddressEqual(e.owner, agentAddress(stored.key))) : undefined;
    return owned ?? sorted[0]!;
  });
  return picked.sort((a, b) => (a.agentId < b.agentId ? -1 : 1));
}

/**
 * Key-store entries with a parent whose name is not yet complete (`complete` holds the names of members with an
 * ENSIP-25 record whose agent key, for children, holds its Sepolia gas or has already sent a transaction).
 */
export function pendingChildren(store: AgentKeyStore, complete: Set<string>): PendingChild[] {
  return Object.entries(store)
    .filter(([name, e]) => e.parent && !complete.has(name))
    .map(([ensName, e]) => ({ ensName, parent: e.parent!, generation: e.generation }));
}

/** Spawns (resumes first, as planned) before retires. */
export const orderActions = (actions: FleetAction[]): FleetAction[] => [
  ...actions.filter((a) => a.kind === "spawn"),
  ...actions.filter((a) => a.kind === "retire"),
];

/** "avg +75 over 2 ratings". */
export function ratingReason(m: Pick<FleetMember, "jobs" | "scoreSum">): string {
  if (m.jobs === 0) return "no ratings yet";
  const avg = m.scoreSum / m.jobs;
  const shown = Number.isInteger(avg) ? String(avg) : avg.toFixed(1);
  return `avg ${avg > 0 ? "+" : ""}${shown} over ${m.jobs} rating${m.jobs === 1 ? "" : "s"}`;
}

export function describe(a: FleetAction): string {
  if (a.kind === "retire") return `retire ${a.agent.ensName}: ${ratingReason(a.agent)}`;
  const what = `spawn ${a.child} (gen ${a.generation}) from ${a.parent.ensName}: ${ratingReason(a.parent)}`;
  return a.resume ? `${what} (resume)` : what;
}

// ── chain reads ──────────────────────────────────────────────────────────────

type Member = FleetMember & { profile: AgentProfile };

async function subregistryOf(pub: PublicClient, name: string): Promise<Address> {
  const read = <T>(address: Address, functionName: string, args: readonly unknown[]) =>
    pub.readContract({ address, abi: registryAbi, functionName, args } as never) as Promise<T>;
  const [label, ...rest] = name.split(".");
  const holder = await read<Address>(await ENS_V2.rootRegistryOf(rest.join("."), pub), "getSubregistry", [rest[0]]);
  return isAddressEqual(holder, zeroAddress) ? zeroAddress : read<Address>(holder, "getSubregistry", [label]);
}

/** funded = nonce > 0 || balance >= AGENT_ETH_MIN, on Sepolia. */
async function childFunded(pub: PublicClient, address: Address): Promise<boolean> {
  if ((await pub.getTransactionCount({ address })) > 0) return true;
  return (await pub.getBalance({ address })) >= AGENT_ETH_MIN;
}

async function readFleet(d: Deployer, registry: Address, entries: AgentEntry[], store: AgentKeyStore) {
  const members: Member[] = [];
  const complete = new Set<string>();
  for (const e of selectMembers(entries, store)) {
    let profile: AgentProfile;
    try {
      profile = await readAgentProfile(d.pub, e.ensName);
    } catch (err) {
      throw new Error(`cannot read the ENS profile of ${e.ensName} (nothing sent): ${(err as Error).message.split("\n")[0]}`);
    }
    const [, jobs, scoreSum] = await view<readonly [Address, number, bigint]>(registry, registryAbiExtras, "agents", [e.agentId]);
    const key = agentRegistrationKey(TACHI_CHAIN_ID, registry, e.agentId);
    const recorded = !!profile.resolver && (await readTextFrom(profile.resolver, e.ensName, key, d.pub)) !== "";
    members.push({
      agentId: e.agentId,
      ensName: e.ensName,
      owner: e.owner,
      capability: profile.capability ?? e.capability,
      generation: profile.generation,
      parent: profile.parent,
      status: profile.status,
      jobs: Number(jobs),
      scoreSum: Number(scoreSum),
      recorded, // only a member whose ENS records name this entry can be a spawn parent (or be retired)
      profile,
    });
    // A child is complete only once its key has held gas (a crash between the mint and the top-up resumes it).
    // A key that has already sent a Sepolia transaction was funded: its own record writes drain the top-up, which
    // must not make every later run resume (and top it up) again. A retired child needs no gas.
    const entry = store[e.ensName];
    const funded = !entry?.parent || profile.status === "retired" || (await childFunded(d.pub, agentAddress(entry.key)));
    if (recorded && funded) complete.add(e.ensName);
  }
  return { members, complete };
}

// ── actions ──────────────────────────────────────────────────────────────────

type Ctx = {
  d: Deployer;
  relay: TachiKey;
  registry: Address;
  agentsRegistry: Address;
  usd: Address;
  findRegistration: (owner: Address, name: string) => Promise<bigint | undefined>;
};

async function spawn(c: Ctx, byName: Map<string, Member>, a: Extract<FleetAction, { kind: "spawn" }>) {
  const { child, generation, parent } = a;
  console.log(`\n== ${describe(a)} ==`);

  // 1. key, saved before anything is spent
  const stored = (await loadAgentKeys())[child];
  const key = stored?.key ?? newAgentKey();
  if (stored) exists(`key store holds ${child} (${agentAddress(key)})`);
  else {
    await saveAgentKey(child, { key, parent: parent.ensName, generation });
    done(`key store holds ${child} (${agentAddress(key)})`);
  }

  // 2. the parent's lessons (never overwrites a playbook the child already has)
  const copied = await copyPlaybook(parent.ensName, child);
  if (copied > 0) done(`playbook: ${copied} lesson(s) copied from ${parent.ensName}`);
  else exists(`playbook for ${child} (or none to inherit from ${parent.ensName})`);

  // 3. registration on Tachi by the child's own key
  const k = tachiKey(key, child);
  let agentId = await c.findRegistration(k.address, child);
  if (agentId !== undefined) exists(`agent #${agentId} ${child} (owner ${k.address})`);
  else {
    if ((await sats(k)) < CHILD_MIN_SATS) await fundSats(c.relay, k, CHILD_FUNDING_SATS, c.usd);
    else exists(`${child} Tachi key holds sats`);
    const receipt = await sendEvm(k, `register ${child}`, {
      to: c.registry,
      data: encodeFunctionData({ abi: registryAbiExtras, functionName: "register", args: [namehash(child), child, parent.capability, publicUrl() ?? ""] }),
    });
    const ev = parseEventLogs({ abi: agentRegistryAbi, eventName: "AgentRegistered", logs: receipt.logs as never })[0];
    agentId = ev?.args.agentId ?? (await c.findRegistration(k.address, child));
    if (agentId === undefined) throw new Error(`register ${child}: no AgentRegistered event`);
  }

  // 4. the ENS name on its own resolver, records first; a resume never un-retires a child
  const retired = byName.get(child)?.profile.status === "retired";
  await provisionAgentName(c.d, {
    name: child,
    agentKey: key,
    agentsRegistry: c.agentsRegistry,
    texts: agentTexts({
      name: child,
      capability: parent.capability,
      generation,
      parent: parent.ensName,
      status: "active",
      registration: [agentRegistrationKey(TACHI_CHAIN_ID, c.registry, agentId), "1"],
    }).map(([k, v]): [string, string] => (k === AGENT_KEYS.status && retired ? [k, "retired"] : [k, v])),
    datas: [...(await ownedAccountRecords(child, key)), paymentPreferenceRecord(c.usd)],
  });
}

async function retire(d: Deployer, byName: Map<string, Member>, a: Extract<FleetAction, { kind: "retire" }>) {
  const { ensName } = a.agent;
  const profile = byName.get(ensName)!.profile;
  console.log(`\n== ${describe(a)} ==`);
  if (!profile.resolver) throw new Error(`${ensName} has no resolver: cannot write ${AGENT_KEYS.status}`);
  if ((await readTextFrom(profile.resolver, ensName, AGENT_KEYS.status, d.pub)) === "retired") exists(`${ensName} ${AGENT_KEYS.status} = retired`);
  else await d.send(`set ${ensName} ${AGENT_KEYS.status} = retired`, setTextCalldata(profile.resolver, ensName, AGENT_KEYS.status, "retired"));
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const registry = getAddress(env("AGENT_REGISTRY_ADDRESS"));
  const dir = agentDirectory({ source: tachiLogSource(env("TACHI_RPC_URL")), registry, fromHeight: Number(env("AGENT_REGISTRY_FROM_HEIGHT")) });
  const d = deployer();
  const store = await loadAgentKeys();

  console.log(`== fleet (AgentRegistry ${registry}; spawn at avg >= +${FLEET.spawnAvg}, retire below ${FLEET.retireBelow}, min ${FLEET.minRatings} ratings) ==`);
  const { members, complete } = await readFleet(d, registry, await dir.list(), store);
  for (const m of members) console.log(`member #${m.agentId} ${m.ensName} gen ${m.generation} ${m.status}: ${ratingReason(m)}${m.recorded ? "" : " (no ENSIP-25 record: no action)"}`);
  const pending = pendingChildren(store, complete);
  const names = new Set(members.map((m) => m.ensName));
  for (const p of pending) if (!names.has(p.parent)) console.warn(`warn:   pending child ${p.ensName}: parent ${p.parent} is not a member, skipped`);

  const actions = orderActions(planFleet(members, pending));
  if (actions.length === 0) {
    console.log("nothing to do");
    return;
  }
  console.log("\nplan:");
  for (const a of actions) console.log(`  ${describe(a)}`);
  if (dryRun) {
    console.log("\n--dry-run: nothing sent");
    return;
  }

  const relay = tachiKey("TACHI_RELAY_KEY");
  const startEth = await d.pub.getBalance({ address: d.account.address });
  const startSats = await sats(relay);
  const spawns = actions.filter((a) => a.kind === "spawn");
  let ctx: Ctx | undefined;
  if (spawns.length > 0) {
    const short: string[] = [];
    if (startEth < MIN_DEPLOYER_ETH) short.push(`deployer ${d.account.address} has ${formatEther(startEth)} ETH, needs ${formatEther(MIN_DEPLOYER_ETH)}`);
    if (startSats < MIN_RELAY_SATS) short.push(`relay ${relay.address} has ${startSats} sats, needs ${MIN_RELAY_SATS}`);
    if (short.length) throw new Error(`refusing to spawn, top up first: ${short.join("; ")}`);
    const agentsRegistry = await subregistryOf(d.pub, AGENTS_PARENT);
    if (isAddressEqual(agentsRegistry, zeroAddress)) throw new Error(`${AGENTS_PARENT} has no registry: run npm run seed first`);
    ctx = {
      d,
      relay,
      registry,
      agentsRegistry,
      usd: getAddress(env("USD_ADDRESS")),
      findRegistration: async (owner, name) =>
        (await dir.list()).find((e) => isAddressEqual(e.owner, owner) && e.node === namehash(name))?.agentId,
    };
  }

  const byName = new Map(members.map((m) => [m.ensName, m] as const));
  try {
    for (const a of actions) {
      if (a.kind === "spawn") await spawn(ctx!, byName, a);
      else await retire(d, byName, a);
    }
  } finally {
    // printed even after a throw, so a partial run still shows what it sent and spent
    console.log(`\n== spent ==`);
    for (const t of txs) console.log(`Tachi  ${t.what}: ${t.hash}`);
    const [endEth, endSats] = await Promise.all([d.pub.getBalance({ address: d.account.address }), sats(relay)]).catch(() => [undefined, undefined] as const);
    if (endEth === undefined || endSats === undefined) console.log("balances: could not be read");
    else {
      console.log(`deployer ${formatEther(endEth)} ETH (spent ${formatEther(startEth - endEth)} this run; Sepolia tx hashes above)`);
      console.log(`relay    ${endSats} sats (spent ${startSats - endSats} this run)`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
