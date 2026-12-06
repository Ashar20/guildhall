/**
 * Seed the live deployment (idempotent: everything already on chain is reported as "exists" and costs
 * nothing; a second run spends no ETH and no sats).
 *
 *   node --env-file=.env --import tsx scripts/seed.ts        (npm run seed)
 *
 * Tachi Signet (signer TACHI_RELAY_KEY, FOUNDRY_PROFILE=tachi bytecode, EIP-712 domains on chain id
 * 11155111 with salt TACHI_SALT = keccak256("tachi-signet")). A deployed GuildEscrow / GuildEscrowRelay
 * counts as existing only if its runtime code equals the current build (immutables masked), so a
 * contract change redeploys cleanly: relay.init binds once, so a new escrow needs a new relay, and
 * AgentRegistry is bound to the escrow, so it is redeployed too and the agent re-registered (its old
 * ENSIP-25 agent-registration record is cleared on Sepolia). The same holds when only AgentRegistry's code
 * changed (e.g. giveFeedbackBySig): a registry counts as existing only if its code is current:
 *   1. TestUSD(11155111, TACHI_SALT)
 *   2. GuildEscrowRelay(11155111, TACHI_SALT, attestor): attestor = the address of CREDIT_ATTESTOR_KEY (the room
 *      server's credit co-signer; generated into .env if missing, never printed). A relay whose attestor() is
 *      another address is stale and redeployed (with a new escrow and registry, as for a code change).
 *   3. GuildEscrow(TestUSD, PLATFORM_ADDRESS, 1000, 3000, relay)
 *   4. relay.init(escrow)
 *   5. AgentRegistry(escrow, 11155111, TACHI_SALT): kept only if its runtime code is the current build
 *      (immutables masked), its DOMAIN_SEPARATOR is the salted "AgentRegistry" domain and it is bound to the
 *      current escrow; otherwise redeployed (feedback by signature needs the new code)
 *   6. fund the agent owner's Tachi key with a few sats (extra output on a relay tx), then the agent
 *      owner (AGENT_OWNER_KEY) registers audit.agents.guildhall.eth / security-review
 *   Each address goes into .env right after its deploy (crash-safe): USD_ADDRESS, ESCROW_RELAY_ADDRESS,
 *   ESCROW_ADDRESS, AGENT_REGISTRY_ADDRESS, AGENT_REGISTRY_FROM_HEIGHT and the NEXT_PUBLIC_* copies.
 *
 * Sepolia ENSv2 (signer DEPLOYER_KEY; generation 1's records live on the agent's own PermissionedResolver, see
 * scripts/lib/agent-name.ts, and the name is pointed at it only after the records are written):
 *   7. certified. and rooms.guildhall.eth must already have registries (spike / deploy scripts);
 *      agents.guildhall.eth gets one here
 *   8. audit.agents.guildhall.eth: alias, description, avatar, class, agent-context,
 *      ENSIP-25 agent-registration[<ERC-7930 AgentRegistry on Tachi>][<agentId>] = "1",
 *      ENSIP-28 owned account (data records accounts[<tachi chain id>], accounts-chains and the signed
 *      consent), and agent-endpoint[a2a] = PUBLIC_ROOM_SERVER_URL only when that is set.
 *
 * Tachi's msg.sender for a key is the Ethereum address of its even-Y (BIP-340) form. AGENT_OWNER_KEY's
 * point has odd Y, so its Tachi address is the Ethereum address of (n - key), not AGENT_OWNER_ADDRESS.
 * That Tachi address is the registered agent owner (and gets the agent's share); it is written to
 * .env as AGENT_OWNER_TACHI_ADDRESS. Never prints keys.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  getAddress,
  isAddress,
  isAddressEqual,
  keccak256,
  namehash,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { TACHI_SALT, SEPOLIA_CHAIN_ID } from "@guildhall/steer";
import { TACHI_CHAIN_ID, agentRegistrationKey } from "../packages/ens/src/erc7930.js";
import { ENS_V2, readTextFrom, registryAbi } from "../packages/ens/src/v2.js";
import { agentDirectory, agentRegistryAbi, tachiLogSource } from "../agent/src/agents.js";
import { AGENT_KEYS_FILE, agentAddress, evenY, loadAgentKeys, saveAgentKey } from "../agent/src/agent-keys.js";
import { PLAYBOOK_DIR } from "../agent/src/playbook.js";
import { ROOT, deployer, deployerResolver, ensureSubregistry, writeEnv } from "./lib/registrar-deploy.js";
import { agentResolverAddress, agentTexts, ownedAccountRecords, paymentPreferenceRecord, provisionAgentName, publicUrl } from "./lib/agent-name.js";
import { done, env, exists, sleep } from "./lib/log.js";
import { fundSats, getTachi, hasCode, sendEvm, sats, tachiKey, view, type TachiKey } from "./lib/tachi-tx.js";

const save = (vars: Record<string, string>) => {
  writeEnv(vars);
  Object.assign(process.env, vars);
};

const AGENT_NAME = "audit.agents.guildhall.eth";
const AGENT_CAPABILITY = "security-review";
const CERT_PARENT = process.env.CERT_PARENT ?? "certified.guildhall.eth";
const ROOMS_PARENT = process.env.ROOMS_PARENT ?? "rooms.guildhall.eth";
const AGENTS_PARENT = "agents.guildhall.eth";
const MIN_RELAY_SATS = 10_000n;
const OWNER_FUNDING_SATS = 2_000n; // the owner's register costs ~100 sats
const PUBLIC_URL = publicUrl();

// ── Tachi ────────────────────────────────────────────────────────────────────
const tachi = getTachi();
const relayKey = tachiKey("TACHI_RELAY_KEY");
// Generation 1's key is the even-Y form of AGENT_OWNER_KEY: its Ethereum address is its Tachi address.
const AGENT_KEY = (() => {
  const v = env("AGENT_OWNER_KEY").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(v)) throw new Error("AGENT_OWNER_KEY must be a 32-byte hex key");
  return evenY(`0x${v}`);
})();
const ownerKey = tachiKey(AGENT_KEY, AGENT_NAME);

type Artifact = { bytecode: { object: Hex }; deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> } };
const artifactJson = (name: string): Artifact => {
  const file = path.join(ROOT, `contracts/out-tachi/${name}.sol/${name}.json`);
  if (!existsSync(file) || !built) {
    execFileSync("forge", ["build"], { cwd: path.join(ROOT, "contracts"), env: { ...process.env, FOUNDRY_PROFILE: "tachi" }, stdio: "ignore" });
    built = true;
  }
  return JSON.parse(readFileSync(file, "utf8")) as Artifact;
};
const artifact = (name: string) => artifactJson(name).bytecode.object;
let built = false;

/** Is the runtime code at `a` the current build of `name`? Immutable slots (zero in the artifact) are masked. */
async function codeMatches(a: string, name: string): Promise<boolean> {
  const { code } = await tachi.getEvmCode(a);
  const want = artifactJson(name).deployedBytecode;
  const have = (code ?? "").toLowerCase().replace(/^0x/, "").split("");
  const expected = want.object.toLowerCase().replace(/^0x/, "");
  if (have.length !== expected.length) return false;
  for (const refs of Object.values(want.immutableReferences ?? {})) {
    for (const { start, length } of refs) have.fill("0", start * 2, (start + length) * 2);
  }
  return have.join("") === expected;
}

async function deploy(k: TachiKey, what: string, contract: string, args: Hex = "0x") {
  const receipt = await sendEvm(k, `deploy ${what}`, { initCode: concatHex([artifact(contract), args]) });
  if (!receipt.contract_address) throw new Error(`deploy ${what}: no contract address`);
  return getAddress(receipt.contract_address);
}

const tachiAbi = parseAbi([
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function token() view returns (address)",
  "function relay() view returns (address)",
  "function platform() view returns (address)",
  "function escrow() view returns (address)",
  "function attestor() view returns (address)",
  "function init(address escrow)",
  "function balanceOf(address) view returns (uint256)",
  "function register(bytes32 node, string ensName, string capability, string endpoint) returns (uint256)",
]);
const DOMAIN_TYPEHASH = keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)"));
const domainSeparator = (name: string, at: Address) =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }],
      [DOMAIN_TYPEHASH, keccak256(toHex(name)), keccak256(toHex("1")), BigInt(SEPOLIA_CHAIN_ID), at, TACHI_SALT],
    ),
  );
const domainArgs = encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [BigInt(SEPOLIA_CHAIN_ID), TACHI_SALT]);

/**
 * The credit-attestor's address: CREDIT_ATTESTOR_KEY from .env, generated into .env when missing (the key is
 * never printed). The room server signs each credit's CreditAttest with it; the relay is deployed for its address.
 */
function creditAttestor(): Address {
  let key = process.env.CREDIT_ATTESTOR_KEY?.trim();
  if (!key) {
    key = generatePrivateKey();
    save({ CREDIT_ATTESTOR_KEY: key });
    done("generated CREDIT_ATTESTOR_KEY (written to .env, not printed); give it to the room server");
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error("CREDIT_ATTESTOR_KEY must be a 32-byte hex key");
  const addr = privateKeyToAccount(`0x${key.replace(/^0x/, "")}`).address;
  if (process.env.CREDIT_ATTESTOR_ADDRESS?.trim() !== addr) save({ CREDIT_ATTESTOR_ADDRESS: addr });
  return addr;
}

async function seedTachi() {
  console.log(`\n== Tachi Signet (sender ${relayKey.address}) ==`);
  const startSats = await sats(relayKey);
  console.log(`relay balance ${startSats} sats`);
  const platform = getAddress(env("PLATFORM_ADDRESS"));

  // 1. TestUSD: the address must carry our salted domain (a "sepolia"-salted token would accept Sepolia permits)
  let usd = process.env.USD_ADDRESS;
  if ((await hasCode(usd)) && (await view<Hex>(usd as Address, tachiAbi, "DOMAIN_SEPARATOR")) === domainSeparator("Guildhall Test USD", usd as Address)) exists(`TestUSD ${usd}`);
  else {
    if (startSats < MIN_RELAY_SATS) throw new Error(`relay has ${startSats} sats, below ${MIN_RELAY_SATS}: top it up first`);
    usd = await deploy(relayKey, "TestUSD", "TestUSD", domainArgs);
    save({ USD_ADDRESS: usd, NEXT_PUBLIC_USD: usd });
  }
  const usdAddr = getAddress(usd!);

  // 2. GuildEscrowRelay. Kept only if its code is current, its attestor is CREDIT_ATTESTOR_KEY's address AND it
  //    is unbound or bound to a current escrow (init binds once: an escrow with old code needs a fresh relay).
  const attestor = creditAttestor();
  console.log(`credit attestor ${attestor}`);
  let relay = process.env.ESCROW_RELAY_ADDRESS;
  let escrow = process.env.ESCROW_ADDRESS;
  const escrowOk = async (a: string | undefined, relayAt: Address) =>
    (await hasCode(a)) &&
    (await codeMatches(a!, "GuildEscrow")) &&
    isAddressEqual(await view<Address>(a as Address, tachiAbi, "token"), usdAddr) &&
    isAddressEqual(await view<Address>(a as Address, tachiAbi, "relay"), relayAt) &&
    isAddressEqual(await view<Address>(a as Address, tachiAbi, "platform"), platform);
  const relayKept = await (async () => {
    if (!(await hasCode(relay))) return false;
    const r = relay as Address;
    if ((await view<Hex>(r, tachiAbi, "DOMAIN_SEPARATOR")) !== domainSeparator("Guildhall Escrow", r)) return false;
    if (!(await codeMatches(r, "GuildEscrowRelay"))) {
      console.log(`stale:  GuildEscrowRelay ${r} (code differs from the current build): redeploying`);
      return false;
    }
    const onChain = await view<Address>(r, tachiAbi, "attestor");
    if (!isAddressEqual(onChain, attestor)) {
      console.log(`stale:  GuildEscrowRelay ${r} trusts attestor ${onChain}, not CREDIT_ATTESTOR_KEY's ${attestor}: redeploying`);
      return false;
    }
    const bound = await view<Address>(r, tachiAbi, "escrow");
    if (isAddressEqual(bound, zeroAddress)) return true;
    if (await escrowOk(bound, r)) return true;
    console.log(`stale:  GuildEscrowRelay ${r} is bound to GuildEscrow ${bound}, whose code differs from the current build: redeploying both`);
    return false;
  })();
  if (relayKept) exists(`GuildEscrowRelay ${relay}`);
  else {
    const relayArgs = encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes32" }, { type: "address" }],
      [BigInt(SEPOLIA_CHAIN_ID), TACHI_SALT, attestor],
    );
    relay = await deploy(relayKey, "GuildEscrowRelay", "GuildEscrowRelay", relayArgs);
    save({ ESCROW_RELAY_ADDRESS: relay, NEXT_PUBLIC_ESCROW_RELAY: relay });
  }
  const relayAddr = getAddress(relay!);

  // 3. GuildEscrow(token, platform, 10% platform, 30% steerers, relay)
  if (await escrowOk(escrow, relayAddr)) exists(`GuildEscrow ${escrow}`);
  else {
    const args = encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint16" }, { type: "uint16" }, { type: "address" }],
      [usdAddr, platform, 1000, 3000, relayAddr],
    );
    escrow = await deploy(relayKey, "GuildEscrow", "GuildEscrow", args);
    save({ ESCROW_ADDRESS: escrow, NEXT_PUBLIC_ESCROW: escrow });
  }
  const escrowAddr = getAddress(escrow!);

  // 4. relay.init(escrow): binds once
  const bound = await view<Address>(relayAddr, tachiAbi, "escrow");
  if (isAddressEqual(bound, escrowAddr)) exists(`relay.init (relay -> escrow ${escrowAddr})`);
  else if (!isAddressEqual(bound, zeroAddress)) throw new Error(`relay ${relayAddr} is bound to ${bound}, not ${escrowAddr}`);
  else {
    await sendEvm(relayKey, "relay.init(escrow)", { to: relayAddr, data: encodeFunctionData({ abi: tachiAbi, functionName: "init", args: [escrowAddr] }) });
    const after = await view<Address>(relayAddr, tachiAbi, "escrow");
    if (!isAddressEqual(after, escrowAddr)) throw new Error(`relay.init: escrow() = ${after}`);
  }
  if (!isAddressEqual(await view<Address>(relayAddr, tachiAbi, "token"), usdAddr)) throw new Error("relay.token() is not TestUSD");

  // 5. AgentRegistry(escrow, sigChainId, salt); FROM_HEIGHT = the tip just before the deploy (a safe lower bound).
  //    Kept only if its code is current (giveFeedbackBySig), its EIP-712 domain is ours and it is bound to this escrow.
  let registry = process.env.AGENT_REGISTRY_ADDRESS;
  const registryKept = await (async () => {
    if (!(await hasCode(registry)) || !process.env.AGENT_REGISTRY_FROM_HEIGHT) return false;
    const r = registry as Address;
    if (!(await codeMatches(r, "AgentRegistry"))) {
      console.log(`stale:  AgentRegistry ${r} (code differs from the current build): redeploying, the agent re-registers`);
      return false;
    }
    if ((await view<Hex>(r, tachiAbi, "DOMAIN_SEPARATOR")) !== domainSeparator("AgentRegistry", r)) {
      console.log(`stale:  AgentRegistry ${r} (EIP-712 domain is not ours): redeploying`);
      return false;
    }
    if (!isAddressEqual(await view<Address>(r, tachiAbi, "escrow"), escrowAddr)) {
      console.log(`stale:  AgentRegistry ${r} is bound to another escrow: redeploying`);
      return false;
    }
    return true;
  })();
  if (registryKept) {
    exists(`AgentRegistry ${registry} (logs from height ${process.env.AGENT_REGISTRY_FROM_HEIGHT})`);
  } else {
    // The old registry's ENSIP-25 record is cleared in seedEns (remembered here, in case of a crash in between).
    if (registry && isAddress(registry) && process.env.AGENT_ID) save({ AGENT_REGISTRATION_PREVIOUS: `${getAddress(registry)}:${process.env.AGENT_ID}` });
    const fromHeight = await tachiLogSource(env("TACHI_RPC_URL")).latestHeight();
    const args = encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [escrowAddr, BigInt(SEPOLIA_CHAIN_ID), TACHI_SALT]);
    registry = await deploy(relayKey, "AgentRegistry", "AgentRegistry", args);
    save({ AGENT_REGISTRY_ADDRESS: registry, NEXT_PUBLIC_AGENT_REGISTRY: registry, AGENT_REGISTRY_FROM_HEIGHT: String(fromHeight) });
  }
  const registryAddr = getAddress(registry!);

  // 6. the agent owner registers the agent (msg.sender = owner)
  save({ AGENT_OWNER_TACHI_ADDRESS: ownerKey.address });
  const node = namehash(AGENT_NAME);
  const findAgent = async () => {
    const dir = agentDirectory({ source: tachiLogSource(env("TACHI_RPC_URL")), registry: registryAddr, fromHeight: Number(env("AGENT_REGISTRY_FROM_HEIGHT")) });
    return (await dir.list()).find((a) => isAddressEqual(a.owner, ownerKey.address) && a.node === node)?.agentId;
  };
  let agentId = await findAgent();
  if (agentId !== undefined) exists(`agent #${agentId} ${AGENT_NAME} (owner ${ownerKey.address})`);
  else {
    if ((await sats(ownerKey)) < 500n) await fundSats(relayKey, ownerKey, OWNER_FUNDING_SATS, usdAddr);
    const receipt = await sendEvm(ownerKey, `register ${AGENT_NAME}`, {
      to: registryAddr,
      data: encodeFunctionData({ abi: tachiAbi, functionName: "register", args: [node, AGENT_NAME, AGENT_CAPABILITY, PUBLIC_URL ?? ""] }),
    });
    const ev = parseEventLogs({ abi: agentRegistryAbi, eventName: "AgentRegistered", logs: receipt.logs as never })[0];
    agentId = ev?.args.agentId ?? (await findAgent());
    if (agentId === undefined) throw new Error("register: no AgentRegistered event");
  }
  save({ AGENT_ID: String(agentId) });

  const endSats = await sats(relayKey);
  console.log(`relay balance ${endSats} sats (spent ${startSats - endSats} this run)`);
  return { usd: usdAddr, relay: relayAddr, escrow: escrowAddr, registry: registryAddr, agentId };
}

// ── Sepolia ENS ──────────────────────────────────────────────────────────────
async function seedEns(t: Awaited<ReturnType<typeof seedTachi>>) {
  const d = deployer();
  console.log(`\n== Sepolia ENS (deployer ${d.account.address}) ==`);
  const startEth = await d.pub.getBalance({ address: d.account.address });
  console.log(`deployer balance ${formatEther(startEth)} ETH`);
  const resolver = await deployerResolver(d.pub, d.account.address);
  const read = <T>(address: Address, functionName: string, args: readonly unknown[]) =>
    d.pub.readContract({ address, abi: registryAbi, functionName, args } as never) as Promise<T>;
  const subregistryOf = async (name: string) => {
    const [label, ...rest] = name.split(".");
    const holder = await read<Address>(await ENS_V2.rootRegistryOf(rest.join("."), d.pub), "getSubregistry", [rest[0]]);
    return isAddressEqual(holder, zeroAddress) ? zeroAddress : read<Address>(holder, "getSubregistry", [label]);
  };

  // 7. parents
  for (const parent of [CERT_PARENT, ROOMS_PARENT, AGENTS_PARENT]) {
    const sub = await subregistryOf(parent);
    if (!isAddressEqual(sub, zeroAddress)) exists(`${parent} registry ${sub}`);
    else if (parent === AGENTS_PARENT) done(`${parent} registry ${await ensureSubregistry(d.pub, d.send, d.account.address, parent, resolver)}`);
    else throw new Error(`${parent} has no registry: run the ENS spike / npm run deploy:${parent.startsWith("rooms") ? "room" : "cert"}-registrar first`);
  }
  for (const [k, what] of [["CERT_REGISTRAR_ADDRESS", "CertRegistrar"], ["ROOM_REGISTRAR_ADDRESS", "RoomRegistrar"]] as const) {
    const a = process.env[k];
    if (a && isAddress(a) && (await d.pub.getCode({ address: a }))) exists(`${what} ${a}`);
    else console.warn(`warn:   ${what} missing (${k}); run npm run deploy:${what === "CertRegistrar" ? "cert" : "room"}-registrar`);
  }

  // 8. the agent's name: its own resolver (records first), then the name points at it
  const agentsRegistry = await subregistryOf(AGENTS_PARENT);
  const registration = agentRegistrationKey(TACHI_CHAIN_ID, t.registry, t.agentId);
  const texts = agentTexts({
    name: AGENT_NAME,
    capability: AGENT_CAPABILITY,
    generation: 1,
    parent: null,
    status: "active",
    registration: [registration, "1"],
  });
  // A redeployed AgentRegistry: the old agent-registration record must no longer claim the agent.
  const [prevRegistry, prevId] = (process.env.AGENT_REGISTRATION_PREVIOUS ?? "").split(":");
  if (prevRegistry && isAddress(prevRegistry) && prevId) {
    const old = agentRegistrationKey(TACHI_CHAIN_ID, getAddress(prevRegistry), BigInt(prevId));
    if (old !== registration) texts.push([old, ""]);
  }
  await provisionAgentName(d, {
    name: AGENT_NAME,
    agentKey: AGENT_KEY,
    agentsRegistry,
    texts,
    datas: [...(await ownedAccountRecords(AGENT_NAME, AGENT_KEY)), paymentPreferenceRecord(t.usd)],
  });
  if (!PUBLIC_URL) {
    const cur = await readTextFrom(await agentResolverAddress(d, agentAddress(AGENT_KEY)), AGENT_NAME, "agent-endpoint[a2a]", d.pub);
    console.log(`note:   agent-endpoint[a2a] ${cur ? `is ${cur}` : "not set"} (set PUBLIC_ROOM_SERVER_URL after hosting, then re-run)`);
  }

  const endEth = await d.pub.getBalance({ address: d.account.address });
  console.log(`deployer balance ${formatEther(endEth)} ETH (spent ${formatEther(startEth - endEth)} this run)`);
  return { registration };
}

/** Generation 1: its key goes in the key store, and the legacy playbook becomes its own (plain copy, nothing inherited). */
async function seedGenerationOne() {
  console.log(`\n== generation 1 (${AGENT_NAME}) ==`);
  const tachiAddress = process.env.AGENT_OWNER_TACHI_ADDRESS;
  if (!tachiAddress || !isAddressEqual(agentAddress(AGENT_KEY), getAddress(tachiAddress))) {
    throw new Error("the even-Y form of AGENT_OWNER_KEY does not match AGENT_OWNER_TACHI_ADDRESS");
  }
  const stored = (await loadAgentKeys())[AGENT_NAME];
  if (stored && stored.key.toLowerCase() === AGENT_KEY.toLowerCase()) exists(`key store ${AGENT_KEYS_FILE} holds ${AGENT_NAME} (${agentAddress(AGENT_KEY)})`);
  else {
    await saveAgentKey(AGENT_NAME, { key: AGENT_KEY, generation: 1 });
    done(`key store ${AGENT_KEYS_FILE} holds ${AGENT_NAME} (${agentAddress(AGENT_KEY)})`);
  }
  const legacy = path.resolve(process.env.PLAYBOOK_FILE ?? path.join(ROOT, "agent/playbook.json"));
  const target = path.join(PLAYBOOK_DIR, `${AGENT_NAME}.json`);
  if (existsSync(target)) exists(`playbook ${target}`);
  else if (existsSync(legacy)) {
    mkdirSync(PLAYBOOK_DIR, { recursive: true });
    copyFileSync(legacy, target);
    done(`playbook ${legacy} copied to ${target}`);
  } else console.log(`note:   no legacy playbook at ${legacy}; ${AGENT_NAME} starts empty`);
}

const t = await seedTachi();
await seedGenerationOne();
const e = await seedEns(t);
console.log(`
== addresses (in .env) ==
Tachi  TestUSD           USD_ADDRESS=${t.usd}  NEXT_PUBLIC_USD
Tachi  GuildEscrowRelay  ESCROW_RELAY_ADDRESS=${t.relay}  NEXT_PUBLIC_ESCROW_RELAY
Tachi  GuildEscrow       ESCROW_ADDRESS=${t.escrow}  NEXT_PUBLIC_ESCROW
Tachi  AgentRegistry     AGENT_REGISTRY_ADDRESS=${t.registry}  NEXT_PUBLIC_AGENT_REGISTRY  (from height ${process.env.AGENT_REGISTRY_FROM_HEIGHT})
Tachi  agent             #${t.agentId} ${AGENT_NAME}, owner ${ownerKey.address}
ENS    ${AGENT_NAME}  ${e.registration} = 1`);
