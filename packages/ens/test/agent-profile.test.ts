import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  type Address,
  type Hex,
  labelhash,
  type PublicClient,
} from "viem";
import {
  encodePaymentPreference,
  readAgentProfile,
  resolverAbi,
  textSetter,
  setResolverCalldata,
  registryAbi,
  AGENT_SELF_KEYS,
  AGENT_KEYS,
  ROLE_SET_TEXT,
  canSetText,
  grantTextSetterCalldata,
} from "../src/index.js";

const NAME = "bot.audit.agents.guildhall.eth";
const REGISTRY: Address = "0x00000000000000000000000000000000000000a1";
const RESOLVER: Address = "0x00000000000000000000000000000000000000b1";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const TUSD: Address = "0x1111111111111111111111111111111111111111";
const inner = parseAbi(["function text(bytes32 node, string key) view returns (string)", "function data(bytes32 node, string key) view returns (bytes)"]);

function fake(opts: { resolver?: Address; text?: Record<string, string>; data?: Record<string, Hex>; fail?: boolean }) {
  const resolver = opts.resolver ?? ZERO;
  return {
    readContract: async (r: { functionName: string; args: unknown[] }) => {
      if (opts.fail) throw new Error("rpc down");
      if (r.functionName === "findParentRegistry") return REGISTRY;
      if (r.functionName === "getResolver") return resolver;
      if (r.functionName === "resolve") {
        const d = decodeFunctionData({ abi: inner, data: r.args[1] as Hex });
        const key = d.args[1] as string;
        return d.functionName === "text"
          ? encodeFunctionResult({ abi: inner, functionName: "text", result: opts.text?.[key] ?? "" })
          : encodeFunctionResult({ abi: inner, functionName: "data", result: opts.data?.[key] ?? "0x" });
      }
      throw new Error(`unexpected ${r.functionName}`);
    },
  } as unknown as PublicClient;
}

test("reads fleet, self-reported and payment records", async () => {
  const c = fake({
    resolver: RESOLVER,
    text: {
      "guild.parent": "audit.agents.guildhall.eth",
      "guild.generation": "2",
      "guild.status": "active",
      "guild.capability": "security-review",
      "guild.jobs": "3",
      "guild.findings": "4",
      "guild.rating": "75",
    },
    data: { "payment-preference": encodePaymentPreference([{ chainId: 0x54434849n, token: TUSD }]) },
  });
  const p = await readAgentProfile(c, NAME);
  assert.deepEqual(p, {
    name: NAME,
    resolver: RESOLVER,
    parent: "audit.agents.guildhall.eth",
    generation: 2,
    status: "active",
    capability: "security-review",
    jobs: 3,
    findings: 4,
    rating: 75,
    payment: [{ chainId: 0x54434849n, token: TUSD }],
  });
});

test("missing records default to generation 1, active, nulls", async () => {
  const none = { name: NAME, parent: null, generation: 1, status: "active", capability: null, jobs: null, findings: null, rating: null, payment: null };
  assert.deepEqual(await readAgentProfile(fake({}), NAME), { ...none, resolver: null });
  assert.deepEqual(await readAgentProfile(fake({ resolver: RESOLVER }), NAME), { ...none, resolver: RESOLVER });
});

test("generation and numeric keys fall back on bad values", async () => {
  const p = await readAgentProfile(fake({ resolver: RESOLVER, text: { "guild.generation": "0", "guild.jobs": "abc", "guild.rating": "Infinity", "guild.findings": "7" } }), NAME);
  assert.equal(p.generation, 1);
  assert.equal(p.jobs, null);
  assert.equal(p.rating, null);
  assert.equal(p.findings, 7);
  assert.equal((await readAgentProfile(fake({ resolver: RESOLVER, text: { "guild.generation": "1.5" } }), NAME)).generation, 1);
});

test("status is retired only for the exact value 'retired'", async () => {
  const st = async (v: string) => (await readAgentProfile(fake({ resolver: RESOLVER, text: { "guild.status": v } }), NAME)).status;
  assert.equal(await st("retired"), "retired");
  assert.equal(await st("Retired "), "active");
  assert.equal(await st("active"), "active");
});

test("RPC failure throws", async () => {
  await assert.rejects(readAgentProfile(fake({ fail: true }), NAME));
});

test("textSetter encodes setText('0x', key, '')", () => {
  assert.equal(textSetter("guild.jobs"), encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: ["0x", "guild.jobs", ""] }));
});

test("setResolverCalldata targets the registry with the labelhash", () => {
  const c = setResolverCalldata(REGISTRY, "Bot", RESOLVER);
  assert.equal(c.to, REGISTRY);
  const d = decodeFunctionData({ abi: registryAbi, data: c.data });
  assert.equal(d.functionName, "setResolver");
});

test("agent keys", () => {
  assert.equal(AGENT_KEYS.context, "agent-context");
  assert.equal(AGENT_KEYS.parent, "guild.parent");
  assert.deepEqual([...AGENT_SELF_KEYS], ["guild.jobs", "guild.findings", "guild.rating"]);
});

test("numeric records parse strictly", async () => {
  const p = await readAgentProfile(fake({ resolver: RESOLVER, text: { "guild.jobs": " ", "guild.findings": "0x10", "guild.rating": " 12.5 " } }), NAME);
  assert.equal(p.jobs, null);
  assert.equal(p.findings, null);
  assert.equal(p.rating, 12.5);
});

test("canSetText decodes the setter then checks hasRoles with ROLE_SET_TEXT", async () => {
  const reads: { functionName: string; args: unknown[] }[] = [];
  const c = {
    readContract: async (r: { functionName: string; args: unknown[] }) => {
      reads.push(r);
      if (r.functionName === "decodeSetter") return ["0x", 77n, 16n];
      if (r.functionName === "hasRoles") return r.args[2] === REGISTRY;
      throw new Error("unexpected");
    },
  } as unknown as PublicClient;
  assert.equal(await canSetText(RESOLVER, "guild.jobs", REGISTRY, c), true);
  assert.equal(await canSetText(RESOLVER, "guild.jobs", TUSD, c), false);
  assert.equal(reads[0]!.functionName, "decodeSetter");
  assert.deepEqual(reads[0]!.args, [textSetter("guild.jobs")]);
  assert.deepEqual(reads[1]!.args, [77n, ROLE_SET_TEXT, REGISTRY]);
});

test("grantTextSetterCalldata encodes grantSetterRoles(textSetter(key), account)", () => {
  const c = grantTextSetterCalldata(RESOLVER, "guild.jobs", TUSD);
  assert.equal(c.to, RESOLVER);
  assert.equal(c.data, encodeFunctionData({ abi: resolverAbi, functionName: "grantSetterRoles", args: [textSetter("guild.jobs"), TUSD] }));
});

test("setResolverCalldata anyId is the labelhash of the normalized label", () => {
  const d = decodeFunctionData({ abi: registryAbi, data: setResolverCalldata(REGISTRY, "Bot", RESOLVER).data });
  assert.equal(d.args![0], BigInt(labelhash("bot")));
  assert.equal((d.args![1] as string).toLowerCase(), RESOLVER);
});
