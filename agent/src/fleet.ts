import type { Address } from "viem";

export const FLEET = { minRatings: 2, spawnAvg: 50, retireBelow: 0 } as const;

export type FleetMember = {
  agentId: bigint;
  ensName: string;
  owner: Address;
  capability: string;
  generation: number;
  parent: string | null;
  status: "active" | "retired";
  jobs: number;
  scoreSum: number;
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
    if (m.jobs < FLEET.minRatings) continue;
    const avg = m.scoreSum / m.jobs;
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
