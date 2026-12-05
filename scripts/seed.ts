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
 *   2. GuildEscrowRelay(11155111, TACHI_SALT)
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
 * Sepolia ENSv2 (signer DEPLOYER_KEY, records on the deployer's PermissionedResolver):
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
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  MAX_GAS_PER_EVM_CALL,
  MIN_GAS_PRICE,
  TachiClient,
  buildCallTx,
  buildDeployTx,
  evmAddressFromPubKey,
  evmTxHash,
  maxGasFeeSats,
  signEVMTx,
  type EVMTx,
} from "@tachibtc/tachi-sdk-ts";
import {
  bytesToHex,
  concatHex,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  getAddress,
  hexToBytes,
  isAddress,
  isAddressEqual,
  keccak256,
  namehash,
  numberToHex,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TACHI_SALT, SEPOLIA_CHAIN_ID } from "@guildhall/steer";
import { TACHI_CHAIN_ID, agentRegistrationKey } from "../packages/ens/src/erc7930.js";
import { ENS_V2, OWNER_ROLES, dnsEncode, readTextFrom, registerSubnameCalldata, registryAbi, setTextCalldata } from "../packages/ens/src/v2.js";
import { agentDirectory, agentRegistryAbi, tachiLogSource } from "../agent/src/agents.js";
import { ROOT, deployer, deployerResolver, ensureSubregistry, writeEnv } from "./lib/registrar-deploy.js";

const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`missing ${k} in .env`);
  return v;
};
const keyBytes = (k: string) => {
  const v = env(k).replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${k} must be a 32-byte hex key`);
  return hexToBytes(`0x${v}`);
};
const exists = (what: string) => console.log(`exists: ${what}`);
const done = (what: string) => console.log(`done:   ${what}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const CONSENT_EXPIRES_AT = 1830297600n; // 2028-01-01T00:00:00Z (fixed, so the signed proof is reproducible)


const PUBLIC_URL = (() => {
  const v = process.env.PUBLIC_ROOM_SERVER_URL?.trim();
  if (!v) return undefined;
  const u = new URL(v);
  if (u.protocol !== "https:") throw new Error(`PUBLIC_ROOM_SERVER_URL must be an https:// URL (got ${u.protocol})`);
  return v.replace(/\/+$/, "");
})();

// ── Tachi ────────────────────────────────────────────────────────────────────
const tachi = new TachiClient({ baseUrl: env("TACHI_RPC_URL") });

function tachiKey(name: string) {
  const sk = keyBytes(name);
  const pubKey = bytesToHex(schnorr.getPublicKey(sk)).slice(2); // x-only
  return { name, pubKey, address: getAddress(evmAddressFromPubKey(pubKey)), sign: (h: Uint8Array) => schnorr.sign(h, sk), sk };
}
type TachiKey = ReturnType<typeof tachiKey>;
const relayKey = tachiKey("TACHI_RELAY_KEY");
const ownerKey = tachiKey("AGENT_OWNER_KEY");

const sats = async (k: TachiKey) => BigInt((await tachi.getAddress(k.pubKey)).balance_sat);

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

async function view<T>(to: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const r = await tachi.evmCall({ from: relayKey.address, to, data });
  if (r.status !== 1) throw new Error(`${functionName} view on ${to} failed: ${r.error ?? r.return_data}`);
  return decodeFunctionResult({ abi, functionName, data: r.return_data as Hex } as never) as T;
}
const hasCode = async (a: string | undefined): Promise<boolean> => {
  if (!a || !isAddress(a)) return false;
  const { code } = await tachi.getEvmCode(a);
  return !!code && code !== "0x";
};

const txs: { what: string; hash: string }[] = [];

/** Simulate, build, sign, send, wait; throws unless the receipt has status 1. */
async function sendEvm(k: TachiKey, what: string, p: { initCode: Hex } | { to: Address; data: Hex }, extra: { owner: string; amount: bigint }[] = []) {
  const sim = await tachi.evmCall("initCode" in p ? { from: k.address, data: p.initCode } : { from: k.address, to: p.to, data: p.data });
  if (sim.status !== 1) throw new Error(`${what} simulation failed: ${sim.error ?? sim.return_data}`);
  const used = BigInt(sim.gas_used);
  if (used > MAX_GAS_PER_EVM_CALL) throw new Error(`${what} needs ${used} gas, over Tachi's 1,000,000 cap`);
  const g = (used * 12n + 9n) / 10n;
  const gasLimit = g < MAX_GAS_PER_EVM_CALL ? g : MAX_GAS_PER_EVM_CALL;
  const gasPrice = MIN_GAS_PRICE;
  const need = maxGasFeeSats({ gasLimit, gasPrice }) + extra.reduce((s, o) => s + o.amount, 0n);
  const { vtxos } = await tachi.getAddressVtxos(k.pubKey);
  const inputs: string[] = [];
  let total = 0n;
  for (const v of vtxos.filter((x) => !x.spent && !x.locked).sort((a, b) => b.amount - a.amount)) {
    if (total >= need) break;
    inputs.push(v.id);
    total += BigInt(v.amount);
  }
  if (total < need) throw new Error(`${k.name} has ${total} spendable sats, ${what} needs ${need}`);
  const outputs = [...extra, ...(total > need ? [{ owner: k.pubKey, amount: total - need }] : [])];
  const common = { inputs, outputs, pubKey: k.pubKey, nonce: await tachi.getEvmNonce(k.pubKey), gasLimit, gasPrice };
  const unsigned: EVMTx = "initCode" in p ? buildDeployTx({ ...common, initCode: p.initCode }) : buildCallTx({ ...common, to: p.to, data: p.data });
  const signed = await signEVMTx(unsigned, k.sign);
  const hash = await evmTxHash(signed);
  const r = (await tachi.sendEvmTx(signed)).result as { code: number; log: string };
  if (r.code !== 0) throw new Error(`${what} CheckTx code ${r.code}: ${r.log}`);
  let receipt;
  for (let i = 0; i < 45 && !receipt; i++) {
    await sleep(2000);
    receipt = await tachi.getEvmReceipt(hash).catch(() => undefined);
  }
  if (!receipt) throw new Error(`${what}: no receipt for ${hash} after 90 s (check it before re-running)`);
  if (receipt.status !== 1) throw new Error(`${what} reverted (${hash}): ${receipt.error ?? receipt.return_data}`);
  txs.push({ what, hash });
  done(`${what}: tx ${hash} (gas ${receipt.gas_used})`);
  return receipt;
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

  // 2. GuildEscrowRelay. Kept only if its code is current AND it is unbound or bound to a current escrow
  //    (init binds once: an escrow with old code needs a fresh relay).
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
    const bound = await view<Address>(r, tachiAbi, "escrow");
    if (isAddressEqual(bound, zeroAddress)) return true;
    if (await escrowOk(bound, r)) return true;
    console.log(`stale:  GuildEscrowRelay ${r} is bound to GuildEscrow ${bound}, whose code differs from the current build: redeploying both`);
    return false;
  })();
  if (relayKept) exists(`GuildEscrowRelay ${relay}`);
  else {
    relay = await deploy(relayKey, "GuildEscrowRelay", "GuildEscrowRelay", domainArgs);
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
    if ((await sats(ownerKey)) < 500n) {
      // A TxCall carries plain VTXO outputs: pay the owner's x-only key alongside a no-op view call.
      await sendEvm(relayKey, `fund agent owner ${ownerKey.address} with ${OWNER_FUNDING_SATS} sats`, {
        to: usdAddr,
        data: encodeFunctionData({ abi: tachiAbi, functionName: "balanceOf", args: [ownerKey.address] }),
      }, [{ owner: ownerKey.pubKey, amount: OWNER_FUNDING_SATS }]);
      for (let i = 0; i < 15 && (await sats(ownerKey)) < 500n; i++) await sleep(2000);
    }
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
const dataAbi = parseAbi([
  "function data(bytes32 node, string key) view returns (bytes)",
  "function setData(bytes name, string key, bytes value)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);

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

  // 8. the agent's name
  const agentsRegistry = await subregistryOf(AGENTS_PARENT);
  const label = AGENT_NAME.split(".")[0]!;
  const owner = await read<Address>(agentsRegistry, "findOwner", [label]);
  if (!isAddressEqual(owner, zeroAddress)) exists(`${AGENT_NAME} (owner ${owner})`);
  else await d.send(`mint ${AGENT_NAME}`, registerSubnameCalldata(agentsRegistry, label, d.account.address, resolver, { roles: OWNER_ROLES }));
  const resolverOfName = await read<Address>(agentsRegistry, "getResolver", [label]);
  if (!isAddressEqual(resolverOfName, resolver)) throw new Error(`${AGENT_NAME} resolver is ${resolverOfName}, expected ${resolver}`);

  const registration = agentRegistrationKey(TACHI_CHAIN_ID, t.registry, t.agentId);
  const texts: [string, string][] = [
    ["alias", "Guildhall Audit Agent"],
    ["description", "AI security-audit agent: steered by certified experts, proves findings with exploit tests, paid through escrow on Tachi."],
    ["avatar", AVATAR],
    ["class", "Agent"],
    ["agent-context", AGENT_CONTEXT],
    [registration, "1"],
  ];
  if (PUBLIC_URL) texts.push(["agent-endpoint[a2a]", PUBLIC_URL]);
  // A redeployed AgentRegistry: the old agent-registration record must no longer claim the agent.
  const [prevRegistry, prevId] = (process.env.AGENT_REGISTRATION_PREVIOUS ?? "").split(":");
  if (prevRegistry && isAddress(prevRegistry) && prevId) {
    const old = agentRegistrationKey(TACHI_CHAIN_ID, getAddress(prevRegistry), BigInt(prevId));
    if (old !== registration) texts.push([old, ""]);
  }
  for (const [key, value] of texts) {
    const shown = key.length > 60 ? `${key.slice(0, 60)}…` : key;
    if ((await readTextFrom(resolver, AGENT_NAME, key, d.pub)) === value) exists(`${AGENT_NAME} text ${shown}`);
    else await d.send(`set ${AGENT_NAME} text ${shown}`, setTextCalldata(resolver, AGENT_NAME, key, value));
  }
  if (!PUBLIC_URL) {
    const cur = await readTextFrom(resolver, AGENT_NAME, "agent-endpoint[a2a]", d.pub);
    console.log(`note:   agent-endpoint[a2a] ${cur ? `is ${cur}` : "not set"} (set PUBLIC_ROOM_SERVER_URL after hosting, then re-run)`);
  }

  // ENSIP-28: the agent owner's Tachi account, with its EIP-712 consent (domain chainId = Sepolia, where the records live)
  const node = namehash(AGENT_NAME);
  const ownerSigner = (() => {
    const d0 = BigInt(bytesToHex(ownerKey.sk));
    for (const k of [d0, SECP256K1_N - d0]) {
      const a = privateKeyToAccount(numberToHex(k, { size: 32 }));
      if (isAddressEqual(a.address, ownerKey.address)) return a;
    }
    throw new Error("no ECDSA key for the agent owner's Tachi address");
  })();
  // ENSIP-28's published type hashes, so a typo in the struct can't produce a proof nobody verifies
  if (keccak256(toHex("Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)")) !== "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d" ||
      keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId)")) !== "0xc2f8787176b8ac6bf7215b4adcc1e069bf4ab82d9ab1df05a57a91d425935b6e") {
    throw new Error("ENSIP-28 type hashes do not match the spec");
  }
  const signature = await ownerSigner.signTypedData({
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: SEPOLIA_CHAIN_ID },
    types: { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] },
    primaryType: "Consent",
    message: { node, accountChainId: BigInt(TACHI_CHAIN_ID), account: ownerKey.address, expiresAt: CONSENT_EXPIRES_AT },
  });
  const datas: [string, Hex][] = [
    [`accounts[${TACHI_CHAIN_ID}]`, encodeAbiParameters([{ type: "address" }], [ownerKey.address])],
    ["accounts-chains", encodeAbiParameters([{ type: "uint256" }], [BigInt(TACHI_CHAIN_ID)])],
    [`accounts[${TACHI_CHAIN_ID}][${ownerKey.address.toLowerCase()}]`, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [CONSENT_EXPIRES_AT, signature])],
  ];
  for (const [key, value] of datas) {
    const inner = encodeFunctionData({ abi: dataAbi, functionName: "data", args: [node, key] });
    const out = await d.pub.readContract({ address: resolver, abi: dataAbi, functionName: "resolve", args: [dnsEncode(AGENT_NAME), inner] });
    const cur = decodeAbiParameters([{ type: "bytes" }], out)[0];
    const shown = key.length > 40 ? `${key.slice(0, 40)}…]` : key;
    if (cur.toLowerCase() === value.toLowerCase()) exists(`${AGENT_NAME} data ${shown}`);
    else await d.send(`set ${AGENT_NAME} data ${shown}`, { to: resolver, data: encodeFunctionData({ abi: dataAbi, functionName: "setData", args: [dnsEncode(AGENT_NAME), key, value] }) });
  }

  const endEth = await d.pub.getBalance({ address: d.account.address });
  console.log(`deployer balance ${formatEther(endEth)} ETH (spent ${formatEther(startEth - endEth)} this run)`);
  return { registration };
}

const t = await seedTachi();
const e = await seedEns(t);
console.log(`
== addresses (in .env) ==
Tachi  TestUSD           USD_ADDRESS=${t.usd}  NEXT_PUBLIC_USD
Tachi  GuildEscrowRelay  ESCROW_RELAY_ADDRESS=${t.relay}  NEXT_PUBLIC_ESCROW_RELAY
Tachi  GuildEscrow       ESCROW_ADDRESS=${t.escrow}  NEXT_PUBLIC_ESCROW
Tachi  AgentRegistry     AGENT_REGISTRY_ADDRESS=${t.registry}  NEXT_PUBLIC_AGENT_REGISTRY  (from height ${process.env.AGENT_REGISTRY_FROM_HEIGHT})
Tachi  agent             #${t.agentId} ${AGENT_NAME}, owner ${ownerKey.address}
ENS    ${AGENT_NAME}  ${e.registration} = 1`);
