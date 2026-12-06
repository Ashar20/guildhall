/**
 * ENS layer for Guildhall: rooms, certifications and agents are all ENS names (ENSv2 on Sepolia).
 *
 * - Room:          demo.guildhall.eth            rules in text records (guild.*)
 * - Member:        alice.demo.rooms.guildhall.eth  alice.<room>, minted on approval (membership = the name resolves to the wallet)
 * - Certification: alice.certified.guildhall.eth skills + score in text records, revocable
 * - Agent:         audit.agents.guildhall.eth    ENSIP-26 agent-context / agent-endpoint[...]
 *                                               ENSIP-25 agent-registration[...][...] = "1"
 * Reads go through viem's ENS helpers (Universal Resolver), so they work for ENSv2 names.
 * Writes (subnames, records) are produced as calldata by `ens-cli` (see scripts/).
 */
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { nameOwner, nameResolver, roomResolverOf } from "./v2.js";

export const CERT_PARENT = process.env.CERT_PARENT ?? "certified.guildhall.eth";

export const ROOM_KEYS = {
  view: "guild.view",         // public | members
  join: "guild.join",         // open | invite | stake:<amount>
  steer: "guild.steer",       // certified:<skill>
  evaluate: "guild.evaluate", // certified:<skill>+score>=<n>
  split: "guild.split",       // e.g. "owner=60,steerers=30,platform=10"
  vault: "guild.vault",       // Bloxchain account address (Sepolia)
  escrow: "guild.escrow",     // GuildEscrow address (Tachi Signet)
  sync: "guild.sync",         // live channel id (never put private data in records)
  target: "guild.target",     // audit target, e.g. src/demo/VulnerableVault.sol
} as const;

export const CERT_KEYS = { skills: "guild.skills", score: "guild.score", status: "guild.status" } as const;
export const AGENT_KEYS = {
  context: "agent-context",
  endpoint: (proto: string) => `agent-endpoint[${proto}]`,
  parent: "guild.parent",
  generation: "guild.generation",
  status: "guild.status",
  capability: "guild.capability",
  jobs: "guild.jobs",
  findings: "guild.findings",
  rating: "guild.rating",
} as const;
/** Keys the agent itself may set (per-key setter grants); the rest are fleet-owner records. */
export const AGENT_SELF_KEYS = ["guild.jobs", "guild.findings", "guild.rating"] as const;

export function ensClient(rpcUrl = process.env.SEPOLIA_RPC_URL): PublicClient {
  return createPublicClient({ chain: sepolia, transport: http(rpcUrl) }) as PublicClient;
}

const text = (c: PublicClient, name: string, key: string) =>
  c.getEnsText({ name: normalize(name), key }).catch(() => null);

export type RoomRules = {
  name: string;
  view: "public" | "members";
  join: { kind: "open" } | { kind: "invite" } | { kind: "stake"; amount: number };
  steer: Requirement | null;
  evaluate: Requirement | null;
  split: Record<string, number>;
  vault: Address | null;
  escrow: Address | null;
  sync: string | null;
  target: string | null;
};

export type Requirement = { skill: string; minScore: number };

/** "certified:security+score>=80" -> { skill: "security", minScore: 80 } */
export function parseRequirement(v: string | null): Requirement | null {
  if (!v) return null;
  const m = /^certified:([a-z0-9-]+)(?:\+score>=?(\d+))?$/i.exec(v.trim());
  return m ? { skill: m[1].toLowerCase(), minScore: m[2] ? Number(m[2]) : 0 } : null;
}

function parseJoin(v: string | null): RoomRules["join"] {
  if (v?.startsWith("stake:")) return { kind: "stake", amount: Number(v.slice(6)) };
  return v === "open" ? { kind: "open" } : { kind: "invite" };
}

function parseSplit(v: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (v ?? "owner=60,steerers=30,platform=10").split(",")) {
    const [k, n] = part.split("=");
    if (k && n) out[k.trim()] = Number(n);
  }
  return out;
}

/** Read a room's rules straight from its ENS records: the name IS the room. */
export async function readRoom(c: PublicClient, name: string): Promise<RoomRules> {
  const [view, join, steer, evaluate, split, vault, escrow, sync, target] = await Promise.all(
    Object.values(ROOM_KEYS).map((k) => text(c, name, k)),
  );
  return {
    name,
    view: view === "members" ? "members" : "public",
    join: parseJoin(join),
    steer: parseRequirement(steer),
    evaluate: parseRequirement(evaluate),
    split: parseSplit(split),
    vault: (vault as Address) ?? null,
    escrow: (escrow as Address) ?? null,
    sync,
    target,
  };
}

/** "alice.certified.guildhall.eth" in room "demo.rooms.guildhall.eth" -> "alice.demo.rooms.guildhall.eth" */
export function memberName(room: string, certName: string): string {
  return `${certName.split(".")[0]}.${room}`;
}

/**
 * Membership = the member name exists under the room AND resolves to this wallet. In a room with its own
 * member resolver (roomResolverOf), the name must also point at that resolver and be held by the wallet:
 * a lead holding ROLE_REGISTRAR could otherwise mint member names whose records live in a resolver it
 * keeps writing after take-back (or whose holder could repoint them). Rooms opened before room resolvers
 * keep the resolves-to check alone. Lookup errors count as "no".
 */
export async function isMember(c: PublicClient, room: string, certName: string, wallet: Address): Promise<boolean> {
  const same = (a: string | null | undefined) => !!a && a.toLowerCase() === wallet.toLowerCase();
  try {
    const name = normalize(memberName(room, certName));
    if (!same(await c.getEnsAddress({ name }))) return false;
    const shared = await roomResolverOf(room, c);
    if (!shared) return true;
    const [resolver, owner] = await Promise.all([nameResolver(name, c), nameOwner(name, c)]);
    return !!resolver && resolver.toLowerCase() === shared.toLowerCase() && same(owner);
  } catch {
    return false;
  }
}

/** Primary ENS name (reverse record) and its avatar, for showing people instead of addresses. */
export async function primaryProfile(c: PublicClient, addr: Address): Promise<{ name: string | null; avatar: string | null }> {
  const name = await c.getEnsName({ address: addr }).catch(() => null);
  if (!name) return { name: null, avatar: null };
  const avatar = await c.getEnsAvatar({ name: normalize(name) }).catch(() => null);
  return { name, avatar };
}

export type Certification = { name: string; skills: string[]; score: number; active: boolean };

/**
 * A wallet's certification is valid only if the cert name sits under CERT_PARENT AND resolves
 * to that exact wallet. Revoking the subname (or flipping guild.status) removes steering rights
 * in every room at once.
 */
export async function readCertification(c: PublicClient, certName: string, wallet: Address): Promise<Certification | null> {
  const name = normalize(certName);
  if (!name.endsWith(`.${CERT_PARENT}`)) return null;
  const addr = await c.getEnsAddress({ name }).catch(() => null);
  if (!addr || addr.toLowerCase() !== wallet.toLowerCase()) return null;
  const [skills, score, status] = await Promise.all([
    text(c, name, CERT_KEYS.skills),
    text(c, name, CERT_KEYS.score),
    text(c, name, CERT_KEYS.status),
  ]);
  return {
    name,
    skills: (skills ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    score: Number(score ?? 0),
    active: status !== "revoked",
  };
}

export const meets = (cert: Certification | null, req: Requirement | null): boolean =>
  !!req && !!cert && cert.active && cert.skills.includes(req.skill) && cert.score >= req.minScore;

export type Role = "viewer" | "member" | "steerer" | "evaluator";

/**
 * Highest role a wallet holds in a room. Re-run this on EVERY steer (cache ≤30s) so that
 * revocations take effect live.
 */
export async function roleIn(
  c: PublicClient,
  room: RoomRules,
  wallet: Address,
  certName?: string,
  isMember = false,
): Promise<{ role: Role; missing?: string }> {
  const cert = certName ? await readCertification(c, certName, wallet) : null;
  if (meets(cert, room.evaluate)) return { role: "evaluator" };
  if (meets(cert, room.steer)) return { role: "steerer" };
  const missing = room.steer ? `needs a ${room.steer.skill} certification${room.steer.minScore ? ` (score ≥ ${room.steer.minScore})` : ""}` : undefined;
  return { role: isMember || room.join.kind === "open" ? "member" : "viewer", missing };
}

/**
 * Small TTL cache so per-message role checks don't hammer the RPC. `invalidate(key)` drops one
 * entry so the next call re-reads (e.g. right after a member name is minted). A rejected read
 * is not kept.
 */
export function cached<T>(ttlMs: number, fn: (key: string) => Promise<T>) {
  const m = new Map<string, { at: number; v: Promise<T> }>();
  const get = (key: string) => {
    const hit = m.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.v;
    const v = fn(key);
    const entry = { at: Date.now(), v };
    m.set(key, entry);
    v.catch(() => { if (m.get(key) === entry) m.delete(key); });
    return v;
  };
  return Object.assign(get, { invalidate: (key: string) => void m.delete(key) });
}

// ENSv2 write side (calldata builders, addresses, roles) and registry reads.
export * from "./v2.js";
export * from "./erc7930.js";
export * from "./payment.js";
export * from "./agent-profile.js";
export * from "./devices.js";
