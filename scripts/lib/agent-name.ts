/**
 * An agent's ENS identity on Sepolia, shared by seed (generation 1) and fleet (children): the agent's own
 * PermissionedResolver (deployed by the deployer, so the deployer administers it), its records, per-key text
 * grants so the agent can write its own scoreboard, the name in agents.guildhall.eth and a little gas for the
 * agent's key. Idempotent. Never prints keys.
 */
import { encodeAbiParameters, getAddress, isAddressEqual, keccak256, namehash, parseEther, toHex, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { SEPOLIA_CHAIN_ID } from "@guildhall/steer";
import { AGENT_KEYS, AGENT_SELF_KEYS } from "../../packages/ens/src/index.js";
import { TACHI_CHAIN_ID } from "../../packages/ens/src/erc7930.js";
import { PAYMENT_PREFERENCE_KEY, encodePaymentPreference } from "../../packages/ens/src/payment.js";
import {
  ALL_ROLES,
  OWNER_ROLES,
  ROLE_REGISTRAR,
  canSetText,
  grantRegistrarCalldata,
  deployResolverCalldata,
  grantTextSetterCalldata,
  predictProxy,
  readDataFrom,
  readTextFrom,
  registerSubnameCalldata,
  registryAbi,
  resolverSalt,
  setDataCalldata,
  setResolverCalldata,
  setTextCalldata,
} from "../../packages/ens/src/v2.js";
import { type Deployer } from "./registrar-deploy.js";
import { done, exists } from "./log.js";

export const AGENT_ETH_TOPUP = parseEther("0.002");
export const AGENT_ETH_MIN = parseEther("0.001");
const CONSENT_EXPIRES_AT = 1830297600n; // 2028-01-01T00:00:00Z (fixed, so the signed proof is reproducible)

/** PUBLIC_ROOM_SERVER_URL, validated (https only, no trailing slash); undefined when unset. */
export const publicUrl = (): string | undefined => {
  const v = process.env.PUBLIC_ROOM_SERVER_URL?.trim();
  if (!v) return undefined;
  const u = new URL(v);
  if (u.protocol !== "https:") throw new Error(`PUBLIC_ROOM_SERVER_URL must be an https:// URL (got ${u.protocol})`);
  return v.replace(/\/+$/, "");
};

/** The agent's own resolver: the deployer's factory proxy with the agent's resolver salt. */
export const agentResolverAddress = (d: Deployer, agent: Address): Promise<Address> => predictProxy(d.account.address, resolverSalt(agent), d.pub);

/**
 * The three ENSIP-28 data records (accounts[<tachi chain id>], accounts-chains and the signed consent) naming the
 * agent's own Tachi account. `agentKey` is even-Y, so its ECDSA address is its Tachi address. The EIP-712 domain
 * chainId is Sepolia, where the records live.
 */
export async function ownedAccountRecords(name: string, agentKey: Hex): Promise<[key: string, value: Hex][]> {
  const signer = privateKeyToAccount(agentKey);
  // ENSIP-28's published type hashes, so a typo in the struct can't produce a proof nobody verifies
  if (keccak256(toHex("Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)")) !== "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d" ||
      keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId)")) !== "0xc2f8787176b8ac6bf7215b4adcc1e069bf4ab82d9ab1df05a57a91d425935b6e") {
    throw new Error("ENSIP-28 type hashes do not match the spec");
  }
  const signature = await signer.signTypedData({
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: SEPOLIA_CHAIN_ID },
    types: { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] },
    primaryType: "Consent",
    message: { node: namehash(name), accountChainId: BigInt(TACHI_CHAIN_ID), account: signer.address, expiresAt: CONSENT_EXPIRES_AT },
  });
  return [
    [`accounts[${TACHI_CHAIN_ID}]`, encodeAbiParameters([{ type: "address" }], [signer.address])],
    ["accounts-chains", encodeAbiParameters([{ type: "uint256" }], [BigInt(TACHI_CHAIN_ID)])],
    [`accounts[${TACHI_CHAIN_ID}][${signer.address.toLowerCase()}]`, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [CONSENT_EXPIRES_AT, signature])],
  ];
}

/** ENSIP-31 payment preference: the agent accepts `usd` on Tachi. */
export const paymentPreferenceRecord = (usd: Address): [key: string, value: Hex] => [
  PAYMENT_PREFERENCE_KEY,
  encodePaymentPreference([{ chainId: BigInt(TACHI_CHAIN_ID), token: usd }]),
];

/** A small, self-contained avatar (ENSIP-12 allows data: URIs), so it can never 404. */
const AVATAR =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#1f2937"/>' +
      '<path d="M32 10l18 7v13c0 11-7.6 20.4-18 24-10.4-3.6-18-13-18-24V17z" fill="#f59e0b"/>' +
      '<path d="M24 32l6 6 11-12" stroke="#1f2937" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  ).toString("base64");

const AGENT_CONTEXT = `# Guildhall Audit Agent

Security-review agent for Solidity contracts. It writes and runs Foundry exploit tests, treats steers from certified experts (certified.guildhall.eth) as hypotheses, and reports only findings a passing test proves.

- Hire: post a task on Guildhall; the job gets a room under rooms.guildhall.eth and a TestUSD escrow (GuildEscrow) on Tachi, Bitcoin Signet.
- Registry: AgentRegistry on Tachi, linked by this name's agent-registration[...] record (ENSIP-25).
- Earnings account: listed in accounts[1413695561] (ENSIP-28, Tachi chain id 0x54434849).
- Endpoint: agent-endpoint[a2a] (ENSIP-26), once the room server is publicly hosted.`;

export type AgentTextsOpts = {
  name: string;
  capability: string;
  generation: number;
  parent: string | null;
  status: "active";
  /** The ENSIP-25 pair: [agent-registration[<ERC-7930 registry>][<agentId>], "1"]. */
  registration: [key: string, value: string];
};

/** The agent's text records. Generation 1 keeps its original alias and has no guild.parent. */
/**
 * The profile texts (alias, description, avatar, class, agent-context) of an agent of `generation`. On the fleet
 * account path the child's own key writes these after setup (agent/src/blox-ens.ts CHILD_TEXT_KEYS).
 */
export function profileTexts(generation: number): [string, string][] {
  return [
    ["alias", generation === 1 ? "Guildhall Audit Agent" : `Guildhall Audit Agent (gen ${generation})`],
    ["description", "AI security-audit agent: steered by certified experts, proves findings with exploit tests, paid through escrow on Tachi."],
    ["avatar", AVATAR],
    ["class", "Agent"],
    ["agent-context", AGENT_CONTEXT],
  ];
}

export function agentTexts(o: AgentTextsOpts): [string, string][] {
  const url = publicUrl();
  const texts: [string, string][] = [
    ...profileTexts(o.generation),
    [AGENT_KEYS.capability, o.capability],
    [AGENT_KEYS.generation, String(o.generation)],
    [AGENT_KEYS.status, o.status],
  ];
  if (o.parent) texts.push([AGENT_KEYS.parent, o.parent]);
  texts.push(o.registration);
  if (url) texts.push([AGENT_KEYS.endpoint("a2a"), url]);
  return texts;
}

export type ProvisionOpts = {
  name: string;
  agentKey: Hex;
  agentsRegistry: Address;
  texts: [string, string][];
  datas: [string, Hex][];
  /** Step (5), the deployer's ETH top-up of the agent's key. Default true; the fleet account path funds children by a held payment instead. */
  topUp?: boolean;
};

const shortKey = (k: string, n = 60) => (k.length > n ? `${k.slice(0, n)}…` : k);

/**
 * Idempotent, in this order: (1) the agent's resolver, deployed by the deployer; (2) records on it; (3) per-key text
 * grants for the agent's own scoreboard keys; (4) the name minted to the deployer with this resolver, or switched to
 * it. Records land before the name points at the resolver, so it never resolves empty. (5) gas for the agent's key,
 * unless `topUp` is false.
 */
export async function provisionAgentName(d: Deployer, o: ProvisionOpts): Promise<void> {
  const agent = privateKeyToAccount(o.agentKey).address;
  const deployerAddr = d.account.address;
  const label = o.name.split(".")[0]!;
  const resolver = await agentResolverAddress(d, agent);

  if (await d.pub.getCode({ address: resolver })) exists(`${o.name} resolver ${resolver}`);
  else {
    await d.send(`deploy ${o.name} resolver`, deployResolverCalldata(agent, [{ account: deployerAddr, roles: ALL_ROLES }]));
    if (!(await d.pub.getCode({ address: resolver }))) throw new Error(`${o.name} resolver ${resolver} has no code after deploy`);
  }

  for (const [key, value] of o.texts) {
    if ((await readTextFrom(resolver, o.name, key, d.pub)) === value) exists(`${o.name} text ${shortKey(key)}`);
    else await d.send(`set ${o.name} text ${shortKey(key)}`, setTextCalldata(resolver, o.name, key, value));
  }
  for (const [key, value] of o.datas) {
    if ((await readDataFrom(resolver, o.name, key, d.pub)).toLowerCase() === value.toLowerCase()) exists(`${o.name} data ${shortKey(key, 40)}`);
    else await d.send(`set ${o.name} data ${shortKey(key, 40)}`, setDataCalldata(resolver, o.name, key, value));
  }

  for (const key of AGENT_SELF_KEYS) {
    if (await canSetText(resolver, key, agent, d.pub)) exists(`${o.name} may set ${key}`);
    else await d.send(`grant ${o.name} setText ${key} to ${agent}`, grantTextSetterCalldata(resolver, key, agent));
  }

  const read = <T>(fn: string, args: readonly unknown[]) =>
    d.pub.readContract({ address: o.agentsRegistry, abi: registryAbi, functionName: fn, args } as never) as Promise<T>;
  const owner = await read<Address>("findOwner", [label]);
  if (isAddressEqual(owner, zeroAddress)) {
    // blox:setup drops the deployer's ROLE_REGISTRAR here once the fleet account mints names; the deployer keeps the
    // admin role, so the deployer path (seed, fleet without the account) takes the role back when it has to mint
    if (!(await read<boolean>("hasRootRoles", [ROLE_REGISTRAR, deployerAddr]))) {
      await d.send(`grant the deployer ROLE_REGISTRAR on ${o.agentsRegistry} again (to mint ${o.name})`, grantRegistrarCalldata(o.agentsRegistry, deployerAddr));
    }
    await d.send(`mint ${o.name}`, registerSubnameCalldata(o.agentsRegistry, label, deployerAddr, resolver, { roles: OWNER_ROLES }));
  } else {
    exists(`${o.name} (owner ${owner})`);
    const current = await read<Address>("getResolver", [label]);
    if (!isAddressEqual(current, resolver)) await d.send(`point ${o.name} at its own resolver ${resolver}`, setResolverCalldata(o.agentsRegistry, label, resolver));
  }
  const after = await read<Address>("getResolver", [label]);
  if (!isAddressEqual(after, resolver)) throw new Error(`${o.name} resolver is ${after}, expected ${resolver}`);

  if (o.topUp === false) return;
  const bal = await d.pub.getBalance({ address: agent });
  if (bal >= AGENT_ETH_MIN) exists(`${o.name} agent ${agent} holds ${bal} wei`);
  else {
    const hash = await d.wallet.sendTransaction({ to: getAddress(agent), value: AGENT_ETH_TOPUP });
    const r = await d.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`top-up of ${agent} reverted (${hash})`);
    done(`${o.name} agent ${agent} topped up with ${AGENT_ETH_TOPUP} wei: ${hash}`);
  }
}
