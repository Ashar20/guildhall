/** An agent's public profile, read from its ENS records (fleet, self-reported stats, payment preference). */
import type { Address, PublicClient } from "viem";
import { AGENT_KEYS } from "./index.js";
import { PAYMENT_PREFERENCE_KEY, parsePaymentPreference, type PaymentOption } from "./payment.js";
import { nameResolver, readDataFrom, readTextFrom } from "./v2.js";

export type AgentStatus = "active" | "retired";

export type AgentProfile = {
  name: string;
  resolver: Address | null;
  parent: string | null;
  generation: number;
  status: AgentStatus;
  capability: string | null;
  jobs: number | null;
  findings: number | null;
  rating: number | null;
  payment: PaymentOption[] | null;
};

const blank = (v: string) => (v === "" ? null : v);
const num = (v: string | null): number | null => {
  const t = v?.trim();
  return t && /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** Read an agent's profile. No resolver means no records (defaults). Throws on RPC failure. */
export async function readAgentProfile(client: PublicClient, name: string): Promise<AgentProfile> {
  const resolver = await nameResolver(name, client);
  const empty: AgentProfile = {
    name, resolver, parent: null, generation: 1, status: "active", capability: null, jobs: null, findings: null, rating: null, payment: null,
  };
  if (!resolver) return empty;
  const t = async (key: string) => blank(await readTextFrom(resolver, name, key, client));
  const [parent, generation, status, capability, jobs, findings, rating, payment] = await Promise.all([
    t(AGENT_KEYS.parent),
    t(AGENT_KEYS.generation),
    t(AGENT_KEYS.status),
    t(AGENT_KEYS.capability),
    t(AGENT_KEYS.jobs),
    t(AGENT_KEYS.findings),
    t(AGENT_KEYS.rating),
    readDataFrom(resolver, name, PAYMENT_PREFERENCE_KEY, client),
  ]);
  const gen = Number(generation);
  return {
    name,
    resolver,
    parent,
    generation: Number.isInteger(gen) && gen > 0 ? gen : 1,
    status: status === "retired" ? "retired" : "active",
    capability,
    jobs: num(jobs),
    findings: num(findings),
    rating: num(rating),
    payment: parsePaymentPreference(payment),
  };
}
