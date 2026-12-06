/**
 * The fleet job (operator-run): reads every registered agent's on-chain ratings (FeedbackGiven logs, one score per job,
 * each job's escrow client) and ENS fleet records. An agent is eligible only with ratings from >= 2 distinct finished
 * jobs and >= 2 distinct clients; its average is the mean over jobs (+50 spawns, below 0 retires). Then
 *   - spawns one child for a well-rated parent (new key in the key store first, parent's lessons copied, a few sats
 *     from the relay key, the child registers itself on AgentRegistry, its ENS name under agents.guildhall.eth on its
 *     own resolver with the ENSIP-25 record), and finishes any child a crash left half-made;
 *   - retires a badly rated agent (deployer writes guild.status = retired on the agent's resolver).
 *
 * With FLEET_ACCOUNT_ADDRESS set (npm run blox:setup), the Sepolia authority is the fleet's Bloxchain account: the
 * bot retires through it (bot-signed setText, broadcaster-submitted), and a child's ETH is a held payment from the
 * account treasury that waits for the owner's review instead of a deployer top-up. Spawn also grants the account the
 * child's guild.status and whitelists the child's resolver. A child whose funding is held or cancelled is reported,
 * neither finished nor requested again.
 *
 *   node --env-file=.env --import tsx scripts/fleet.ts [--dry-run]        (npm run fleet)
 *   ... --held | --approve <id> | --cancel <id> | --fund <child or founder name>   (fleet account only; acts and exits)
 *   ... --found <label>   found a new generation-1 agent <label>.agents.guildhall.eth (no parent, nothing inherited),
 *                         made like a child: own key, Tachi registration, own resolver; on the account path its ETH is
 *                         a held payment too. It then earns ratings like any agent and spawns by the fleet rules.
 *
 *   ... --migrate [--old-registry <addr>] [--old-from <height>] [--dry-run]
 *                         after AgentRegistry is redeployed (npm run seed re-registers only generation 1): every key-store
 *                         agent with fleet records on ENS that is not registered on the CURRENT registry is funded with
 *                         sats if short, registers itself, gets the new ENSIP-25 record on its own resolver, and has the
 *                         old registry's record cleared (the old registry is AGENT_REGISTRATION_PREVIOUS's, or
 *                         --old-registry / OLD_AGENT_REGISTRY_ADDRESS; its entries are scanned from --old-from /
 *                         OLD_AGENT_REGISTRY_FROM_HEIGHT, default 1). Retired agents too; parent/generation/status untouched.
 *
 * Idempotent and resumable: every step already done on chain (or on disk) is reported as "exists" and costs nothing.
 * --dry-run prints the plan and sends nothing. With nothing to do it exits 0 without sending. Before any spawn it
 * refuses when the deployer or the relay (or, with the account, its treasury) is short of funds. Never prints keys.
 */
import { pathToFileURL } from "node:url";
import { decodeEventLog, encodeEventTopics, encodeFunctionData, formatEther, getAddress, isAddressEqual, namehash, parseAbi, isAddress, parseEther, parseEventLogs, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { txStatusName } from "@bloxchain/sdk";
import { AGENT_KEYS, ENS_V2, TACHI_CHAIN_ID, agentRegistrationKey, canSetText, nameResolver, readAgentProfile, readTextFrom, registryAbi, setTextCalldata, type AgentProfile } from "../packages/ens/src/index.js";
import { MAX_LOG_RANGE, agentDirectory, agentRegistryAbi, tachiLogSource, type AgentEntry, type LogSource } from "../agent/src/agents.js";
import { agentAddress, loadAgentKeys, newAgentKey, saveAgentKey, type AgentKeyStore } from "../agent/src/agent-keys.js";
import { FLEET, SEEDED_AGENT, founderName, founderTaken, ineligibleReason, namesToMigrate, planFleet, splitUnmigrated, staleRegistrationKeys, standing, type FleetAction, type FleetMember, type JobRating, type MigrationProbe, type PendingChild } from "../agent/src/fleet.js";
import { copyPlaybook } from "../agent/src/playbook.js";
import { childFundingState, heldPayments, type FundingState } from "../agent/src/blox.js";
import {
  accountBalance, accountRecords, addResolvers, approvePayment, botSetText, cancelPayment, fleetAccount, grantStatusSetter, requestPayment,
  whitelistedResolvers, type FleetAccount,
} from "./lib/blox.js";
import { deployer, type Deployer } from "./lib/registrar-deploy.js";
import { AGENT_ETH_MIN, AGENT_ETH_TOPUP, agentResolverAddress, agentTexts, ownedAccountRecords, paymentPreferenceRecord, provisionAgentName, publicUrl } from "./lib/agent-name.js";
import { done, env, exists } from "./lib/log.js";
import { fundSats, sats, sendEvm, tachiKey, txs, view, type TachiKey } from "./lib/tachi-tx.js";

const AGENTS_PARENT = "agents.guildhall.eth";
const MIN_DEPLOYER_ETH = parseEther("0.01");
const MIN_RELAY_SATS = 10_000n;
const CHILD_FUNDING_SATS = 2_000n; // the child's register costs ~100 sats
const CHILD_MIN_SATS = 500n;

const registryAbiExtras = parseAbi([
  "function register(bytes32 node, string ensName, string capability, string endpoint) returns (uint256)",
]);

const feedbackAbi = parseAbi([
  "event FeedbackGiven(uint256 indexed agentId, uint256 indexed jobId, address indexed from, int8 score, string uri)",
]);
const FEEDBACK_TOPIC = encodeEventTopics({ abi: feedbackAbi, eventName: "FeedbackGiven" })[0] as Hex;
const escrowJobsAbi = parseAbi([
  "function jobs(uint256 jobId) view returns (address client, address agentOwner, address evaluator, uint96 amount, uint64 deadline, uint8 status, uint32 totalPoints, uint16 leadBps)",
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

/** "avg +75 over 3 jobs (2 clients)", plus "; needs ratings from 2 clients (has 1)" while not yet eligible. */
export function ratingReason(m: Pick<FleetMember, "ratings">): string {
  const s = standing(m.ratings);
  if (s.jobs === 0) return "no ratings yet";
  const shown = Number.isInteger(s.avg) ? String(s.avg) : s.avg.toFixed(1);
  const what = `avg ${s.avg > 0 ? "+" : ""}${shown} over ${s.jobs} job${s.jobs === 1 ? "" : "s"} (${s.clients} client${s.clients === 1 ? "" : "s"})`;
  const why = ineligibleReason(m);
  return why ? `${what}; ${why}` : what;
}

/**
 * Every FeedbackGiven for `registry`, grouped by agent then by job: a job's ratings (the client's and the lead's) are
 * its scores. Scans from `fromHeight` to the tip, like the agent directory.
 */
export async function readFeedback(source: LogSource, registry: Address, fromHeight: number): Promise<Map<bigint, Map<bigint, number[]>>> {
  const out = new Map<bigint, Map<bigint, number[]>>();
  const tip = await source.latestHeight();
  for (let next = Math.max(1, fromHeight); next <= tip; ) {
    const toHeight = Math.min(tip, next + MAX_LOG_RANGE - 1);
    const r = await source.logs({ address: registry, topic0: FEEDBACK_TOPIC, fromHeight: next, toHeight });
    for (const log of r.logs) {
      const { args } = decodeEventLog({ abi: feedbackAbi, eventName: "FeedbackGiven", topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex });
      const jobs = out.get(args.agentId) ?? new Map<bigint, number[]>();
      jobs.set(args.jobId, [...(jobs.get(args.jobId) ?? []), Number(args.score)]);
      out.set(args.agentId, jobs);
    }
    if (r.scannedTo < next) throw new Error(`tachi_evmLogs made no progress at height ${next}`);
    next = Math.min(r.scannedTo, toHeight) + 1;
  }
  return out;
}

/** Pairs each rated job with its escrow client (GuildEscrow.jobs(jobId).client), read once per job. */
export async function jobRatings(
  feedback: Map<bigint, number[]> | undefined,
  clientOf: (jobId: bigint) => Promise<Address>,
): Promise<JobRating[]> {
  return Promise.all([...(feedback ?? [])].map(async ([jobId, scores]) => ({ jobId, client: await clientOf(jobId), scores })));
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

type Funding = { state: FundingState; txId?: bigint };

/** A child's funding on the account path: its own nonce and balance first, the account's records only when needed. */
async function fundingOf(b: FleetAccount, child: Address): Promise<Funding> {
  const [nonce, balance] = await Promise.all([b.pub.getTransactionCount({ address: child }), b.pub.getBalance({ address: child })]);
  const records = nonce > 0 || balance >= AGENT_ETH_MIN ? [] : await accountRecords(b);
  return childFundingState({ nonce, balance, min: AGENT_ETH_MIN, records, child });
}

/** What the owner has to do for a child whose funding waits on them; undefined otherwise. */
function fundingNote(child: string, f: Funding): string | undefined {
  if (f.state === "held") return `${child} funding held (payment #${f.txId}): npm run fleet -- --approve ${f.txId}`;
  if (f.state === "cancelled") return `${child} funding cancelled by the owner; npm run fleet -- --fund ${child} to request again`;
  return undefined;
}

/**
 * `waiting` (account path only): recorded children whose funding is held or cancelled, with the owner's next step.
 * They are neither complete nor resumed.
 */
async function readFleet(d: Deployer, registry: Address, entries: AgentEntry[], store: AgentKeyStore, feedback: Map<bigint, Map<bigint, number[]>>, escrow: Address, b?: FleetAccount) {
  const clients = new Map<bigint, Promise<Address>>();
  const clientOf = (jobId: bigint) => {
    if (!clients.has(jobId)) clients.set(jobId, view<readonly [Address, ...unknown[]]>(escrow, escrowJobsAbi, "jobs", [jobId]).then((j) => j[0]));
    return clients.get(jobId)!;
  };
  const members: Member[] = [];
  const complete = new Set<string>();
  const waiting = new Map<string, string>();
  for (const e of selectMembers(entries, store)) {
    let profile: AgentProfile;
    try {
      profile = await readAgentProfile(d.pub, e.ensName);
    } catch (err) {
      throw new Error(`cannot read the ENS profile of ${e.ensName} (nothing sent): ${(err as Error).message.split("\n")[0]}`);
    }
    const ratings = await jobRatings(feedback.get(e.agentId), clientOf);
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
      ratings,
      recorded, // only a member whose ENS records name this entry can be a spawn parent (or be retired)
      profile,
    });
    // A child is complete only once its key has held gas (a crash between the mint and the top-up resumes it).
    // A key that has already sent a Sepolia transaction was funded: its own record writes drain the top-up, which
    // must not make every later run resume (and top it up) again. A retired child needs no gas.
    // On the account path a payment the account completed also counts, and a held or cancelled one waits for the owner.
    const entry = store[e.ensName];
    let funded: boolean;
    if (!entry?.parent || profile.status === "retired") funded = true;
    else if (!b) funded = await childFunded(d.pub, agentAddress(entry.key));
    else {
      const f = await fundingOf(b, agentAddress(entry.key));
      funded = f.state === "funded";
      const note = fundingNote(e.ensName, f);
      if (recorded && note) waiting.set(e.ensName, note);
    }
    if (recorded && funded) complete.add(e.ensName);
  }
  return { members, complete, waiting };
}

// ── actions ──────────────────────────────────────────────────────────────────

type Ctx = {
  d: Deployer;
  relay: TachiKey;
  registry: Address;
  agentsRegistry: Address;
  usd: Address;
  /** The fleet account, when configured. */
  b?: FleetAccount;
  findRegistration: (owner: Address, name: string) => Promise<bigint | undefined>;
};

async function spawn(c: Ctx, byName: Map<string, Member>, a: Extract<FleetAction, { kind: "spawn" }>) {
  console.log(`\n== ${describe(a)} ==`);
  await makeAgent(c, byName, { child: a.child, generation: a.generation, parent: a.parent.ensName, capability: a.parent.capability });
}

type Registrar = Pick<Ctx, "relay" | "registry" | "usd" | "findRegistration">;

/** Registration on the current AgentRegistry by the agent's own key (sats from the relay when short); returns its id. */
async function registerAgent(c: Registrar, name: string, key: Hex, capability: string): Promise<bigint> {
  const k = tachiKey(key, name);
  let agentId = await c.findRegistration(k.address, name);
  if (agentId !== undefined) {
    exists(`agent #${agentId} ${name} (owner ${k.address})`);
    return agentId;
  }
  if ((await sats(k)) < CHILD_MIN_SATS) await fundSats(c.relay, k, CHILD_FUNDING_SATS, c.usd);
  else exists(`${name} Tachi key holds sats`);
  const receipt = await sendEvm(k, `register ${name}`, {
    to: c.registry,
    data: encodeFunctionData({ abi: registryAbiExtras, functionName: "register", args: [namehash(name), name, capability, publicUrl() ?? ""] }),
  });
  const ev = parseEventLogs({ abi: agentRegistryAbi, eventName: "AgentRegistered", logs: receipt.logs as never })[0];
  agentId = ev?.args.agentId ?? (await c.findRegistration(k.address, name));
  if (agentId === undefined) throw new Error(`register ${name}: no AgentRegistered event`);
  return agentId;
}

/** A new agent: a spawned child (parent set, inherits the parent's lessons) or an operator-founded generation 1 (none). */
type NewAgent = { child: string; generation: number; parent: string | null; capability: string };

async function makeAgent(c: Ctx, byName: Map<string, Member>, { child, generation, parent, capability }: NewAgent) {

  // 1. key, saved before anything is spent
  const stored = (await loadAgentKeys())[child];
  const key = stored?.key ?? newAgentKey();
  if (stored) exists(`key store holds ${child} (${agentAddress(key)})`);
  else {
    await saveAgentKey(child, parent ? { key, parent, generation } : { key, generation });
    done(`key store holds ${child} (${agentAddress(key)})`);
  }

  // 2. the parent's lessons (never overwrites a playbook the child already has); a founder starts empty
  if (parent) {
    const copied = await copyPlaybook(parent, child);
    if (copied > 0) done(`playbook: ${copied} lesson(s) copied from ${parent}`);
    else exists(`playbook for ${child} (or none to inherit from ${parent})`);
  } else console.log(`note:   ${child} is a founder: no parent, starts with an empty playbook`);

  // 3. registration on Tachi by the child's own key
  const agentId = await registerAgent(c, child, key, capability);

  // 4. the ENS name on its own resolver, records first; a resume never un-retires a child
  const retired = byName.get(child)?.profile.status === "retired";
  await provisionAgentName(c.d, {
    name: child,
    agentKey: key,
    agentsRegistry: c.agentsRegistry,
    texts: agentTexts({
      name: child,
      capability,
      generation,
      parent,
      status: "active",
      registration: [agentRegistrationKey(TACHI_CHAIN_ID, c.registry, agentId), "1"],
    }).map(([k, v]): [string, string] => (k === AGENT_KEYS.status && retired ? [k, "retired"] : [k, v])),
    datas: [...(await ownedAccountRecords(child, key)), paymentPreferenceRecord(c.usd)],
    topUp: !c.b, // the account path funds the child by a held payment (step 5)
  });

  if (c.b) await governChild(c.d, c.b, child, agentAddress(key));
}

/**
 * Account path, after the name: (5a) the deployer grants the account the child's guild.status; (5b) the owner
 * whitelists the child's resolver for setText; (5c) the child's ETH as a held payment, requested once.
 */
async function governChild(d: Deployer, b: FleetAccount, child: string, agent: Address) {
  const resolver = await agentResolverAddress(d, agent);
  await grantStatusSetter(d, resolver, b.address);
  const hash = await addResolvers(b, [resolver]);
  if (hash) done(`fleet account: whitelist ${resolver} for setText: ${hash}`);
  else exists(`fleet account: ${resolver} whitelisted for setText`);

  const f = await fundingOf(b, agent);
  if (f.state === "funded") exists(`${child} agent ${agent} funded`);
  else if (f.state === "unfunded") await requestFunding(b, child, agent);
  else console.log(fundingNote(child, f));
}

/** The bot requests AGENT_ETH_TOPUP for `child` from the account treasury, held for the owner's review. */
async function requestFunding(b: FleetAccount, child: string, agent: Address) {
  const balance = await accountBalance(b);
  if (balance < AGENT_ETH_TOPUP) {
    throw new Error(`refusing to request funding for ${child}: fleet account ${b.address} has ${formatEther(balance)} ETH, needs ${formatEther(AGENT_ETH_TOPUP)}; top it up (nothing sent)`);
  }
  const { hash, txId } = await requestPayment(b, agent, AGENT_ETH_TOPUP);
  done(`${child} funding requested: payment #${txId} of ${formatEther(AGENT_ETH_TOPUP)} ETH to ${agent}, held for the owner's review: ${hash}`);
  console.log(fundingNote(child, { state: "held", txId }));
}

async function retire(d: Deployer, b: FleetAccount | undefined, byName: Map<string, Member>, a: Extract<FleetAction, { kind: "retire" }>) {
  const { ensName } = a.agent;
  const profile = byName.get(ensName)!.profile;
  console.log(`\n== ${describe(a)} ==`);
  if (!profile.resolver) throw new Error(`${ensName} has no resolver: cannot write ${AGENT_KEYS.status}`);
  if ((await readTextFrom(profile.resolver, ensName, AGENT_KEYS.status, d.pub)) === "retired") exists(`${ensName} ${AGENT_KEYS.status} = retired`);
  else if (!b) await d.send(`set ${ensName} ${AGENT_KEYS.status} = retired`, setTextCalldata(profile.resolver, ensName, AGENT_KEYS.status, "retired"));
  else {
    // the bot signs, the broadcaster submits; the account must already be allowed on this resolver (npm run blox:setup)
    const resolver = getAddress(profile.resolver);
    const missing: string[] = [];
    if (!(await canSetText(resolver, AGENT_KEYS.status, b.address, d.pub))) missing.push(`the account lacks ${AGENT_KEYS.status} on ${resolver}`);
    if (!(await whitelistedResolvers(b)).some((r) => isAddressEqual(r, resolver))) missing.push(`${resolver} is not whitelisted for setText`);
    if (missing.length) throw new Error(`cannot retire ${ensName} through the fleet account: ${missing.join("; ")}; run npm run blox:setup (nothing sent)`);
    const hash = await botSetText(b, resolver, ensName, AGENT_KEYS.status, "retired");
    done(`set ${ensName} ${AGENT_KEYS.status} = retired through the fleet account (bot-signed, broadcaster-submitted): ${hash}`);
  }
}

// ── review commands (fleet account only) ─────────────────────────────────────

const REVIEW_FLAGS = ["--held", "--approve", "--cancel", "--fund"] as const;

/**
 * Runs --held / --approve <id> / --cancel <id> / --fund <child name> and returns true; false when none is given.
 * With --dry-run the acting commands print what they would do and send nothing.
 */
async function review(argv: string[]): Promise<boolean> {
  const dryRun = argv.includes("--dry-run");
  const flags = REVIEW_FLAGS.filter((f) => argv.includes(f));
  if (flags.length === 0) return false;
  if (flags.length > 1) throw new Error(`use one of ${flags.join(", ")} at a time`);
  const flag = flags[0]!;
  if (!process.env.FLEET_ACCOUNT_ADDRESS?.trim()) throw new Error(`${flag} needs the fleet account: FLEET_ACCOUNT_ADDRESS is not set (run npm run blox:setup)`);
  const arg = argv[argv.indexOf(flag) + 1];
  const b = fleetAccount();
  const store = await loadAgentKeys();
  const nameOf = new Map(Object.entries(store).map(([name, e]) => [agentAddress(e.key).toLowerCase(), name] as const));
  const who = (to: Address) => (nameOf.has(to.toLowerCase()) ? `${to} (${nameOf.get(to.toLowerCase())})` : to);

  if (flag === "--held") {
    const held = heldPayments(await accountRecords(b));
    console.log(`== held payments on the fleet account ${b.address} (treasury ${formatEther(await accountBalance(b))} ETH) ==`);
    if (held.length === 0) console.log("none");
    for (const p of held) {
      const name = nameOf.get(p.to.toLowerCase());
      // a held payment to a child that was retired since: the owner should cancel it, not approve it
      const retired = name && (await readAgentProfile(b.pub, name).then((x) => x.status === "retired", () => false)) ? "  (retired)" : "";
      console.log(`#${p.txId}  to ${who(p.to)}${retired}  ${formatEther(p.value)} ETH  release ${new Date(Number(p.releaseTime) * 1000).toISOString()}`);
    }
    if (held.length > 0) console.log("approve: npm run fleet -- --approve <id>; cancel: npm run fleet -- --cancel <id>");
    return true;
  }

  if (flag === "--fund") {
    if (!arg || arg.startsWith("--")) throw new Error("usage: npm run fleet -- --fund <child or founder name>");
    const entry = store[arg];
    if (!entry || arg === SEEDED_AGENT) throw new Error(`${arg} is not a fleet child or founder in the key store`);
    const agent = agentAddress(entry.key);
    const f = await fundingOf(b, agent);
    if (f.state !== "cancelled" && f.state !== "unfunded") {
      throw new Error(`${arg} funding is ${f.state}${f.txId !== undefined ? ` (payment #${f.txId})` : ""}: nothing to request`);
    }
    if (dryRun) {
      console.log(`dry run: would request ${formatEther(AGENT_ETH_TOPUP)} ETH of funding for ${arg} (${agent}) as a held payment; nothing sent`);
      return true;
    }
    await requestFunding(b, arg, agent);
    return true;
  }

  // --approve <id> / --cancel <id>: only a payment that is still held
  if (!arg || !/^\d+$/.test(arg)) throw new Error(`usage: npm run fleet -- ${flag} <payment id> (see --held)`);
  const txId = BigInt(arg);
  const record = (await accountRecords(b)).find((r) => r.txId === txId);
  if (!record) throw new Error(`no payment #${txId} on the fleet account ${b.address}`);
  const held = heldPayments([record])[0];
  if (!held) throw new Error(`#${txId} is not a held payment (status ${txStatusName(record.status)})`);
  if (dryRun) {
    console.log(`dry run: would ${flag === "--cancel" ? "cancel" : "approve"} payment #${txId} of ${formatEther(held.value)} ETH to ${who(held.to)}; nothing sent`);
    return true;
  }
  if (flag === "--cancel") {
    const hash = await cancelPayment(b, txId);
    done(`cancelled payment #${txId} of ${formatEther(held.value)} ETH to ${who(held.to)}: ${hash}`);
    const name = nameOf.get(held.to.toLowerCase());
    if (name) console.log(fundingNote(name, { state: "cancelled" }));
    return true;
  }
  try {
    const hash = await approvePayment(b, txId);
    done(`approved payment #${txId}: ${formatEther(held.value)} ETH sent to ${who(held.to)}: ${hash}`);
  } catch (e) {
    const balance = await accountBalance(b).catch(() => undefined);
    const short = balance !== undefined && balance < held.value ? `; the account holds ${formatEther(balance)} ETH, less than the payment` : "";
    throw new Error(`${(e as Error).message}${short}; ${who(held.to)} may stay unfunded; check --held`);
  }
  return true;
}

// ── --migrate ────────────────────────────────────────────────────────────────

type MigrationItem = { name: string; key: Hex; resolver: Address; capability: string; oldKeys: string[] };

/** True when `name` has fleet records on ENS (guild.generation set on its resolver). */
async function hasFleetRecords(pub: PublicClient, name: string): Promise<boolean> {
  const resolver = await nameResolver(name, pub);
  return !!resolver && (await readTextFrom(resolver, name, AGENT_KEYS.generation, pub)) !== "";
}

async function migrate(argv: string[]) {
  const dryRun = argv.includes("--dry-run");
  const flag = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  const registry = getAddress(env("AGENT_REGISTRY_ADDRESS"));
  const fromHeight = Number(env("AGENT_REGISTRY_FROM_HEIGHT"));
  const source = tachiLogSource(env("TACHI_RPC_URL"));
  const dir = agentDirectory({ source, registry, fromHeight });
  const d = deployer();
  const store = await loadAgentKeys();
  const entries = await dir.list();
  const registeredNow = (name: string) => {
    const owner = agentAddress(store[name]!.key);
    return entries.some((e) => isAddressEqual(e.owner, owner) && e.node === namehash(name));
  };

  console.log(`== fleet --migrate (current AgentRegistry ${registry}) ==`);
  const probes: MigrationProbe[] = [];
  for (const name of Object.keys(store).filter((n) => n.endsWith(`.${AGENTS_PARENT}`))) {
    const records = await hasFleetRecords(d.pub, name).catch((e) => {
      throw new Error(`cannot read the ENS records of ${name} (nothing sent): ${(e as Error).message.split("\n")[0]}`);
    });
    const registered = registeredNow(name);
    if (registered) exists(`${name} registered on the current registry`);
    else if (!records) console.log(`note:   ${name} has no fleet records on ENS: not a migration candidate`);
    probes.push({ ensName: name, generation: store[name]!.generation, hasFleetRecords: records, registeredNow: registered });
  }
  const names = namesToMigrate(Object.keys(store), probes);
  if (names.length === 0) {
    console.log("nothing to migrate");
    return;
  }

  // the old registry's entries give each agent's old ids, hence the old ENSIP-25 keys to clear
  const prevPair = (process.env.AGENT_REGISTRATION_PREVIOUS ?? "").split(":");
  const oldRaw = flag("--old-registry") ?? process.env.OLD_AGENT_REGISTRY_ADDRESS?.trim() ?? (isAddress(prevPair[0] ?? "") ? prevPair[0] : undefined);
  const oldRegistry = oldRaw ? getAddress(oldRaw) : undefined;
  let oldEntries: AgentEntry[] = [];
  if (oldRegistry && !isAddressEqual(oldRegistry, registry)) {
    const oldFrom = Number(flag("--old-from") ?? process.env.OLD_AGENT_REGISTRY_FROM_HEIGHT ?? 1);
    console.log(`old registry ${oldRegistry} (scanning from height ${oldFrom})`);
    oldEntries = await agentDirectory({ source, registry: oldRegistry, fromHeight: oldFrom }).list();
  } else console.warn("warn:   no old registry known (AGENT_REGISTRATION_PREVIOUS, --old-registry, OLD_AGENT_REGISTRY_ADDRESS): old ENSIP-25 records will not be cleared");

  const items: MigrationItem[] = [];
  for (const name of names) {
    const profile = await readAgentProfile(d.pub, name);
    if (!profile.resolver) throw new Error(`${name} has no resolver (nothing sent)`);
    if (!profile.capability) throw new Error(`${name} has no ${AGENT_KEYS.capability} record (nothing sent)`);
    const key = store[name]!.key;
    const owner = agentAddress(key);
    const candidates = oldRegistry
      ? [
          ...oldEntries.filter((e) => isAddressEqual(e.owner, owner) && e.node === namehash(name)).map((e) => agentRegistrationKey(TACHI_CHAIN_ID, oldRegistry, e.agentId)),
          ...(prevPair[0] && prevPair[1] && isAddress(prevPair[0]) && isAddressEqual(prevPair[0], oldRegistry) && /^\d+$/.test(prevPair[1]) && name === SEEDED_AGENT
            ? [agentRegistrationKey(TACHI_CHAIN_ID, oldRegistry, BigInt(prevPair[1]))] : []),
        ]
      : [];
    items.push({ name, key, resolver: profile.resolver, capability: profile.capability, oldKeys: staleRegistrationKeys("", candidates) });
  }

  console.log("\nplan:");
  let fundCount = 0;
  const short = (k: string) => (k.length > 60 ? `${k.slice(0, 60)}…` : k);
  for (const it of items) {
    const k = tachiKey(it.key, it.name);
    const needsFunds = (await sats(k)) < CHILD_MIN_SATS;
    if (needsFunds) fundCount++;
    const stale: string[] = [];
    for (const old of it.oldKeys) if ((await readTextFrom(it.resolver, it.name, old, d.pub)) !== "") stale.push(old);
    it.oldKeys = stale;
    console.log(`  migrate ${it.name} (gen ${store[it.name]!.generation}, ${it.capability}): ${needsFunds ? `fund ${CHILD_FUNDING_SATS} sats, ` : ""}register, set the new ENSIP-25 record${stale.length ? `, clear ${stale.length} old record(s): ${stale.map(short).join(", ")}` : ""}`);
  }
  if (dryRun) {
    console.log("\n--dry-run: nothing sent");
    return;
  }

  const relay = tachiKey("TACHI_RELAY_KEY");
  const startEth = await d.pub.getBalance({ address: d.account.address });
  const startSats = await sats(relay);
  const needSats = MIN_RELAY_SATS + CHILD_FUNDING_SATS * BigInt(fundCount);
  const lacking: string[] = [];
  if (startEth < MIN_DEPLOYER_ETH) lacking.push(`deployer ${d.account.address} has ${formatEther(startEth)} ETH, needs ${formatEther(MIN_DEPLOYER_ETH)}`);
  if (startSats < needSats) lacking.push(`relay ${relay.address} has ${startSats} sats, needs ${needSats} (${fundCount} agent(s) to fund)`);
  if (lacking.length) throw new Error(`refusing to migrate, top up first: ${lacking.join("; ")}`);

  const ctx: Registrar = {
    relay,
    registry,
    usd: getAddress(env("USD_ADDRESS")),
    findRegistration: async (owner, name) => (await dir.list()).find((e) => isAddressEqual(e.owner, owner) && e.node === namehash(name))?.agentId,
  };
  try {
    for (const it of items) {
      console.log(`\n== migrate ${it.name} ==`);
      const agentId = await registerAgent(ctx, it.name, it.key, it.capability);
      const newKey = agentRegistrationKey(TACHI_CHAIN_ID, registry, agentId);
      if ((await readTextFrom(it.resolver, it.name, newKey, d.pub)) === "1") exists(`${it.name} text ${short(newKey)}`);
      else await d.send(`set ${it.name} text ${short(newKey)}`, setTextCalldata(it.resolver, it.name, newKey, "1"));
      for (const old of staleRegistrationKeys(newKey, it.oldKeys)) {
        if ((await readTextFrom(it.resolver, it.name, old, d.pub)) === "") exists(`${it.name} old record ${short(old)} cleared`);
        else {
          await d.send(`clear ${it.name} old text ${short(old)}`, setTextCalldata(it.resolver, it.name, old, ""));
          done(`${it.name} old record cleared`);
        }
      }
      done(`${it.name} migrated to agent #${agentId}`);
    }
  } finally {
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

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (await review(process.argv)) return;
  if (process.argv.includes("--migrate")) return migrate(process.argv);
  const dryRun = process.argv.includes("--dry-run");
  const registry = getAddress(env("AGENT_REGISTRY_ADDRESS"));
  const dir = agentDirectory({ source: tachiLogSource(env("TACHI_RPC_URL")), registry, fromHeight: Number(env("AGENT_REGISTRY_FROM_HEIGHT")) });
  const d = deployer();
  const store = await loadAgentKeys();
  const b = process.env.FLEET_ACCOUNT_ADDRESS?.trim() ? fleetAccount() : undefined;

  console.log(`== fleet (AgentRegistry ${registry}; spawn at avg >= +${FLEET.spawnAvg}, retire below ${FLEET.retireBelow}, ratings from >= ${FLEET.minJobs} jobs and >= ${FLEET.minClients} clients) ==`);
  if (b) console.log(`fleet account ${b.address} (treasury ${formatEther(await accountBalance(b))} ETH): retires and child funding go through it`);
  const { members, complete, waiting } = await readFleet(
    d, registry, await dir.list(), store,
    await readFeedback(tachiLogSource(env("TACHI_RPC_URL")), registry, Number(env("AGENT_REGISTRY_FROM_HEIGHT"))),
    getAddress(env("ESCROW_ADDRESS")), b,
  );
  for (const m of members) console.log(`member #${m.agentId} ${m.ensName} gen ${m.generation} ${m.status}: ${ratingReason(m)}${m.recorded ? "" : " (no ENSIP-25 record: no action)"}`);
  for (const note of waiting.values()) console.log(note);
  const names = new Set(members.map((m) => m.ensName));
  // Key-store children missing from the current registry that still have fleet records on ENS predate a registry
  // redeploy: --migrate re-registers them; a plain run must not resume them as half-made spawns.
  const maybePending = pendingChildren(store, new Set([...complete, ...waiting.keys()]));
  const withRecords = new Set<string>();
  for (const p of maybePending) if (!names.has(p.ensName) && (await hasFleetRecords(d.pub, p.ensName).catch(() => false))) withRecords.add(p.ensName);
  const { resume: pending, unmigrated } = splitUnmigrated(maybePending, names, withRecords);
  for (const p of unmigrated) console.log(`note:   ${p.ensName} is not on the current registry (older registry): ignored until npm run fleet -- --migrate`);
  for (const p of pending) if (!names.has(p.parent)) console.warn(`warn:   pending child ${p.ensName}: parent ${p.parent} is not a member, skipped`);

  // --found <label>: one new generation-1 agent instead of the rule-based plan. A founder this command left half-made
  // (in the key store, not yet a recorded member) resumes; the seeded agent, members and other key-store names are refused.
  const foundAt = process.argv.indexOf("--found");
  let founder: NewAgent | undefined;
  if (foundAt >= 0) {
    const child = founderName(process.argv[foundAt + 1] ?? "", founderTaken(members, store));
    const seeded = members.find((m) => m.ensName === SEEDED_AGENT);
    founder = { child, generation: 1, parent: null, capability: seeded?.capability ?? "security-review" };
    if (store[child]) console.log(`note:   ${child} is a half-made founder in the key store: resuming it`);
    if (pending.length > 0) console.log(`note:   --found runs only the founding; ${pending.length} pending child(ren) wait for a plain npm run fleet`);
  }

  const actions = founder ? [] : orderActions(planFleet(members, pending));
  if (founder) {
    console.log(`\nplan:\n  found ${founder.child} (gen 1, capability ${founder.capability}, no parent)`);
  } else if (actions.length === 0) {
    console.log("nothing to do");
    return;
  }
  if (!founder) {
    console.log("\nplan:");
    for (const a of actions) console.log(`  ${describe(a)}`);
  }
  if (dryRun) {
    console.log("\n--dry-run: nothing sent");
    return;
  }

  const relay = tachiKey("TACHI_RELAY_KEY");
  const startEth = await d.pub.getBalance({ address: d.account.address });
  const startSats = await sats(relay);
  const spawns = actions.filter((a) => a.kind === "spawn");
  let ctx: Ctx | undefined;
  if (spawns.length > 0 || founder) {
    const short: string[] = [];
    if (startEth < MIN_DEPLOYER_ETH) short.push(`deployer ${d.account.address} has ${formatEther(startEth)} ETH, needs ${formatEther(MIN_DEPLOYER_ETH)}`);
    if (startSats < MIN_RELAY_SATS) short.push(`relay ${relay.address} has ${startSats} sats, needs ${MIN_RELAY_SATS}`);
    if (b) {
      // the account treasury funds the children (held payments), not the deployer
      const treasury = await accountBalance(b);
      if (treasury < AGENT_ETH_TOPUP) short.push(`fleet account ${b.address} has ${formatEther(treasury)} ETH, needs ${formatEther(AGENT_ETH_TOPUP)} per child`);
    }
    if (short.length) throw new Error(`refusing to spawn, top up first: ${short.join("; ")}`);
    const agentsRegistry = await subregistryOf(d.pub, AGENTS_PARENT);
    if (isAddressEqual(agentsRegistry, zeroAddress)) throw new Error(`${AGENTS_PARENT} has no registry: run npm run seed first`);
    ctx = {
      d,
      relay,
      registry,
      agentsRegistry,
      usd: getAddress(env("USD_ADDRESS")),
      b,
      findRegistration: async (owner, name) =>
        (await dir.list()).find((e) => isAddressEqual(e.owner, owner) && e.node === namehash(name))?.agentId,
    };
  }

  const byName = new Map(members.map((m) => [m.ensName, m] as const));
  try {
    if (founder) {
      console.log(`\n== found ${founder.child} (gen 1) ==`);
      await makeAgent(ctx!, byName, founder);
    }
    for (const a of actions) {
      if (a.kind === "spawn") await spawn(ctx!, byName, a);
      else await retire(d, b, byName, a);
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
    if (b) console.log(`account  ${await accountBalance(b).then(formatEther, () => "(could not be read)")} ETH (held payments leave it only once the owner approves)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
