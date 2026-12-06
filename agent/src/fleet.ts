import type { Address } from "viem";

/**
 * An agent may spawn or retire only when its ratings come from at least `minJobs` distinct finished jobs AND at least
 * `minClients` distinct escrow clients, so faking either outcome takes two real, fee-paying jobs from two wallets.
 */
export const FLEET = { minJobs: 2, minClients: 2, spawnAvg: 50, retireBelow: 0 } as const;

/** The ratings given for one finished job of an agent (client's and/or lead's), with that job's escrow client. */
export type JobRating = { jobId: bigint; client: Address; scores: number[] };

export type Standing = { jobs: number; clients: number; avg: number };

/** Each job counts once (the mean of its ratings); the average is the mean over jobs; clients are distinct addresses. */
export function standing(ratings: JobRating[]): Standing {
  const rated = ratings.filter((r) => r.scores.length > 0);
  if (rated.length === 0) return { jobs: 0, clients: 0, avg: 0 };
  const perJob = rated.map((r) => r.scores.reduce((a, b) => a + b, 0) / r.scores.length);
  return {
    jobs: rated.length,
    clients: new Set(rated.map((r) => r.client.toLowerCase())).size,
    avg: perJob.reduce((a, b) => a + b, 0) / rated.length,
  };
}

/** Why the agent may not spawn or retire yet; undefined when it is eligible. */
export function ineligibleReason(m: Pick<FleetMember, "ratings">): string | undefined {
  const s = standing(m.ratings);
  if (s.jobs === 0) return "no ratings yet";
  if (s.jobs < FLEET.minJobs) return `needs ratings from ${FLEET.minJobs} jobs (has ${s.jobs})`;
  if (s.clients < FLEET.minClients) return `needs ratings from ${FLEET.minClients} clients (has ${s.clients})`;
  return undefined;
}

export type FleetMember = {
  agentId: bigint;
  ensName: string;
  owner: Address;
  capability: string;
  generation: number;
  parent: string | null;
  status: "active" | "retired";
  /** One entry per finished job that has at least one rating (FeedbackGiven), with the job's escrow client. */
  ratings: JobRating[];
  /**
   * Its name's ENSIP-25 agent-registration record for this registry entry is readable. AgentRegistry.register is
   * permissionless, so without it the entry may be an impostor's: it is neither a spawn parent nor retired.
   */
  recorded: boolean;
};

// A child whose key exists in the key store but which is not yet a registered, fully named member.
export type PendingChild = { ensName: string; parent: string; generation: number };

export type FleetAction =
  | { kind: "spawn"; parent: FleetMember; child: string; generation: number; resume: boolean }
  | { kind: "retire"; agent: FleetMember };

/** The generation-1 agent `npm run seed` creates (scripts/seed.ts AGENT_NAME); never a founder. */
export const SEEDED_AGENT = "audit.agents.guildhall.eth";

/**
 * Names `npm run fleet -- --found` must not use: every fleet member and every key-store name, except a half-made
 * founder (a parent-less generation-1 key-store entry that is not yet a recorded member), which resumes. The seeded
 * agent is always taken.
 */
export function founderTaken(
  members: { ensName: string; recorded: boolean }[],
  store: Record<string, { parent?: string; generation: number }>,
): Set<string> {
  const resumable = (n: string) =>
    n !== SEEDED_AGENT && !!store[n] && !store[n]!.parent && store[n]!.generation === 1 && !members.some((m) => m.ensName === n && m.recorded);
  return new Set([...members.map((m) => m.ensName), ...Object.keys(store), SEEDED_AGENT].filter((n) => !resumable(n)));
}

/**
 * The name of a new generation-1 agent (an operator founds it; it has no parent): `<label>.agents.guildhall.eth`.
 * The label is lowercase a-z0-9 words joined by single hyphens, and never ends in -g<digits>, which childName reads as
 * a generation suffix.
 */
export function founderName(label: string, taken: Set<string>): string {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(label) || /-g\d+$/.test(label)) {
    throw new Error(`founder label "${label}": use lowercase a-z0-9 words joined by single hyphens, not ending in -g<digits>`);
  }
  const name = `${label}.agents.guildhall.eth`;
  if (taken.has(name)) throw new Error(`${name} is already a fleet member`);
  return name;
}

// `<base>-g<generation><rest of parent name>`, where base is the parent's first label without a trailing -g<digits>.
// Taken names get a numeric suffix: `<base>-g<generation>-2`, `-3`, ...
export function childName(parentName: string, generation: number, taken: Set<string>): string {
  const dot = parentName.indexOf(".");
  const first = dot < 0 ? parentName : parentName.slice(0, dot);
  const rest = dot < 0 ? "" : parentName.slice(dot);
  const root = `${first.replace(/-g\d+$/, "")}-g${generation}`;
  let name = `${root}${rest}`;
  for (let n = 2; taken.has(name); n++) name = `${root}-${n}${rest}`;
  return name;
}

const byAgentId = (a: FleetMember, b: FleetMember) => (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);

// Resumes of pending children come first, then one decision per active, recorded member in agentId order.
export function planFleet(members: FleetMember[], pending: PendingChild[]): FleetAction[] {
  const byName = new Map(members.map((m) => [m.ensName, m] as const));
  const taken = new Set<string>([...members.map((m) => m.ensName), ...pending.map((p) => p.ensName)]);
  const hasChild = new Set<string>(
    [...members.map((m) => m.parent), ...pending.map((p) => p.parent)].filter((p): p is string => p !== null),
  );

  const actions: FleetAction[] = [];
  for (const p of pending) {
    const parent = byName.get(p.parent);
    if (!parent) continue;
    actions.push({ kind: "spawn", parent, child: p.ensName, generation: p.generation, resume: true });
  }

  for (const m of members.filter((m) => m.status === "active" && m.recorded).sort(byAgentId)) {
    if (ineligibleReason(m)) continue;
    const { avg } = standing(m.ratings);
    if (avg < FLEET.retireBelow) {
      actions.push({ kind: "retire", agent: m });
      continue;
    }
    if (avg >= FLEET.spawnAvg && !hasChild.has(m.ensName)) {
      const generation = m.generation + 1;
      const child = childName(m.ensName, generation, taken);
      taken.add(child);
      actions.push({ kind: "spawn", parent: m, child, generation, resume: false });
    }
  }
  return actions;
}
