/**
 * Live end-to-end against Sepolia + Tachi and a running room server (Task 14).
 *
 *   npm run e2e -- --setup   create E2E_CLIENT_KEY / E2E_LEAD_KEY / E2E_STEERER_KEY in .env if missing (never
 *                            printed) and top each wallet up from DEPLOYER_KEY to E2E_FUND_ETH (default 0.0005; the steerer
 *                            gets E2E_DEVICE_FUND_ETH, default 0.001, when E2E_DEVICE=1)
 *   npm run e2e              play client, lead and steerer through one job (fresh room every run)
 *
 * Env: E2E_ROOM_SERVER (default http://localhost:8789) overrides NEXT_PUBLIC_ROOM_SERVER for this process.
 *
 * Every transaction and room-server message is built by the web app's own code (web/lib: register.ts,
 * post.ts, room-actions.ts, role.ts, wallet-signer.ts/steer-sign.ts, room-client.ts wire format) and
 * @guildhall/ens / @guildhall/steer, so this sends exactly what the pages send. The only part written
 * here is the socket plumbing useRoom (a React hook) does in the browser: GET state, then WS, hello.
 *
 * After the payout, the client and the lead each rate the agent (RateAgent's feedbackMsg + signFeedback →
 * feedback), which the room server relays to AgentRegistry.giveFeedbackBySig on Tachi; a second rating from
 * the client is refused.
 *
 * Env (optional): E2E_AGENT = ENS name of the agent to hire (default: the first one GET /agents returns);
 * E2E_OUTCOME = approve (default) | reject (the lead rejects: no credit steps, fee to the lead, rest refunded);
 * E2E_STARS = "<client>,<lead>" ratings, 1-5 each (default 5,4).
 *
 * E2E_DEVICE=1 adds the steer-device run: the steerer registers a software passkey as an ENS device
 * (e2e<hex>.<cert>), a wallet steer is refused, a pass starts a session and the steer is signed by the
 * session key; before the payout the device is removed and a session steer must be refused ("device
 * revoked") after the room server's 60 s re-check. Needs DEVICE_KEEPER_ADDRESS (or NEXT_PUBLIC_DEVICE_KEEPER)
 * and PASSKEY_RP_ID / PASSKEY_ORIGINS matching the room server (defaults localhost, http://localhost:3000;
 * the first origin is used). Leftover e2e* devices of the steerer's cert are removed at the start. Without
 * the flag the run fails early if the steerer's cert still has devices (its wallet steers would be refused).
 * The room server holds a new device back for DEVICE_ACTIVATION_DELAY_S (default 900): set the same value in the e2e's
 * env so the run waits it out before the job starts; it also waits for the activation
 * time the server names in its refusal, so start the live server with DEVICE_ACTIVATION_DELAY_S=60. After the removal the
 * cert's wallet steers are refused for DEVICE_REMOVAL_COOLDOWN_S (default 86400): the run asserts that refusal, and a later
 * run without E2E_DEVICE=1 on the same cert only steers once that has passed, so use DEVICE_REMOVAL_COOLDOWN_S=120 too.
 *
 * With the hired agent's key in the agent key store (AGENT_KEYS_FILE) it also checks the records the agent
 * writes itself in ENS (guild.jobs after release, guild.rating after the ratings) and shows an ENS write by
 * that key being refused on chain (setText on its own resolver). Without the key those steps are skipped.
 *
 * Each step prints OK/FAIL with tx hashes and the room-server events it saw; any FAIL exits 1.
 */
process.env.NEXT_PUBLIC_ROOM_SERVER = process.env.E2E_ROOM_SERVER ?? "http://localhost:8789";

import { createWalletClient, decodeErrorResult, formatEther, formatUnits, getAddress, http, parseAbi, parseEther, parseEventLogs, encodeFunctionData, decodeFunctionResult, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { TachiClient } from "@tachibtc/tachi-sdk-ts";
import { TACHI_CHAIN_ID, acceptsToken, canApproveMembers, isMember, meets, nameOwner, nameResolver, predictProxy, readAgentProfile, roomResolverOf, roomResolverSalt, readCertification, readTextFrom, resolverAbi, setAddrCalldata, setTextCalldata, AGENT_KEYS, addDeviceCalldata, removeDeviceCalldata, listDevices, readDevice } from "@guildhall/ens";
import { buildSteer, helloText, passChallenge, scriptedAuthenticator, signSessionSteer, type ClientMsg, type DevicePass, type ServerEvent } from "@guildhall/steer";
import { config, serverUrl } from "../web/lib/config";
import { browserEnsClient } from "../web/lib/ens-client";
import { certNameOf, checkAvailable, labelError, postCert, registerTxs, signVouch, voucherStanding } from "../web/lib/register";
import {
  DEFAULT_DEADLINE_HOURS,
  USD_DECIMALS,
  checkLead,
  draftJob,
  fetchAgents,
  fetchCertName,
  fetchEscrowTerms,
  fetchPermit,
  fetchTargets,
  postDraft,
  randomNonce,
  requestFaucet,
  requirement,
  splitRecord,
  roomNameOf,
  roomSlug,
  roomTxs,
} from "../web/lib/post";
import { MESSAGE_TTL_S, creditMsg, expiryIn, feedbackMsg, handOffTxs, leadAccept, memberMintTxs, pointsFor, releaseMsg, scoreForStars, sendTxs } from "../web/lib/room-actions";
import { canApprove, invalidateApprover, viewerRole, type ViewerEns } from "../web/lib/role";
import { reviveBigInts, serializeBigInts, type RoomSnapshot } from "../web/lib/room-client";
import { ServerError } from "../web/lib/server";
import { walletSigner } from "../web/lib/wallet-signer";
import { SEPOLIA_CHAIN_ID } from "../web/lib/wagmi";
import { registryAbi, tokenAbi } from "../agent/src/tachi-relay";
import { agentAddress, loadAgentKeys } from "../agent/src/agent-keys";
import { deployer, writeEnv } from "./lib/registrar-deploy";

/** The service the client hires for: the capability the seeded agent registered with (scripts/seed.ts). */
const CAPABILITY = process.env.E2E_CAPABILITY ?? "security-review";
/** The seeded generation 1, registered by seed under AGENT_OWNER_TACHI_ADDRESS (scripts/seed.ts AGENT_NAME). */
const GEN1_AGENT = "audit.agents.guildhall.eth";

const env = process.env;
const TARGET = "src/demo/VulnerableVault.sol";
const STEER_TEXT = "check withdraw() for reentrancy";
const REWARD = 100n * 10n ** BigInt(USD_DECIMALS); // 100 tUSD
const LEAD_FEE_PCT = 5;
const CREDIT_POINTS = 3;
const KEYS = ["E2E_CLIENT_KEY", "E2E_LEAD_KEY", "E2E_STEERER_KEY"] as const;
const SEPOLIA_TX = (h: string) => `https://sepolia.etherscan.io/tx/${h}`;

/** E2E_STARS: "<client>,<lead>", two integers 1-5. */
function parseStars(raw = env.E2E_STARS ?? "5,4"): { client: number; lead: number } {
  const parts = raw.split(",").map((x) => x.trim());
  if (parts.length !== 2 || !parts.every((x) => /^[1-5]$/.test(x))) throw new Error(`E2E_STARS must be two integers 1-5 ("<client>,<lead>"), got "${raw}"`);
  return { client: Number(parts[0]), lead: Number(parts[1]) };
}

/** The error name a reverted call carries, decoded against the resolver ABI (undefined if it carries no data). */
function revertName(e: unknown): string | undefined {
  const raw = (e as { walk?: (f: (x: unknown) => boolean) => unknown }).walk?.((x) => {
    const d = (x as { data?: unknown }).data;
    return typeof d === "string" || typeof (d as { data?: unknown } | undefined)?.data === "string";
  }) as { data?: Hex | { data?: Hex } } | null | undefined;
  const data = typeof raw?.data === "string" ? raw.data : raw?.data?.data;
  if (!data) return undefined;
  try {
    return decodeErrorResult({ abi: resolverAbi, data }).errorName;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? String(e);

/** Everything worth recording (README, report). */
const record: Record<string, unknown> = {};
const sepoliaTxs: { what: string; hash: string }[] = [];
const tachiTxs: { what: string; hash: string }[] = [];

/** Best-effort undo steps, run once after the journey (pass or fail). */
const cleanups: (() => Promise<void>)[] = [];

class Fail extends Error {}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Fail(msg);
}

let stepNo = 0;
async function step<T>(name: string, f: (log: (s: string) => void) => Promise<T>): Promise<T> {
  const n = ++stepNo;
  const t0 = Date.now();
  const lines: string[] = [];
  const log = (s: string) => {
    lines.push(s);
    console.log(`      ${s}`);
  };
  console.log(`[${n}] ${name}`);
  try {
    const out = await f(log);
    console.log(`OK   [${n}] ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    return out;
  } catch (e) {
    console.log(`FAIL [${n}] ${name}: ${errText(e)}`);
    throw e;
  }
}

// ---- wallets ----

function walletOf(name: (typeof KEYS)[number]): WalletClient & { account: ReturnType<typeof privateKeyToAccount> } {
  const key = (env[name] ?? "").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${name} is missing or malformed: run npm run e2e -- --setup`);
  const account = privateKeyToAccount(`0x${key}`);
  return createWalletClient({ account, chain: sepolia, transport: http(env.NEXT_PUBLIC_SEPOLIA_RPC_URL ?? env.SEPOLIA_RPC_URL) }) as never;
}

/** Addresses the e2e wallets must never be (the escrow would revert with RoleConflict, or we'd mix funds). */
function reserved(): Address[] {
  return ["AGENT_OWNER_ADDRESS", "AGENT_OWNER_TACHI_ADDRESS", "PLATFORM_ADDRESS", "DEPLOYER_ADDRESS", "TACHI_RELAY_ADDRESS"]
    .map((k) => env[k])
    .filter((v): v is string => !!v)
    .map((v) => getAddress(v));
}

async function setup() {
  const missing = KEYS.filter((k) => !env[k]);
  if (missing.length) {
    const fresh = Object.fromEntries(missing.map((k) => [k, generatePrivateKey()]));
    writeEnv(fresh);
    Object.assign(env, fresh);
    console.log(`generated ${missing.join(", ")} (written to .env, not printed)`);
  }
  const d = deployer();
  const baseFund = parseEther(env.E2E_FUND_ETH ?? "0.0005");
  // The steerer's first device add deploys a registry proxy (heavy), and a device run adds, removes and cleans up.
  const deviceFund = parseEther(env.E2E_DEVICE_FUND_ETH ?? "0.001");
  const floor = parseEther("0.01");
  const fees = await d.pub.estimateFeesPerGas();
  console.log(`Sepolia maxFeePerGas ${formatUnits(fees.maxFeePerGas, 9)} gwei; top-up target ${formatEther(baseFund)} ETH each (steerer ${env.E2E_DEVICE === "1" ? formatEther(deviceFund) : formatEther(baseFund)})`);
  for (const k of KEYS) {
    const fund = k === "E2E_STEERER_KEY" && env.E2E_DEVICE === "1" && deviceFund > baseFund ? deviceFund : baseFund;
    const addr = walletOf(k).account.address;
    assert(!reserved().some((r) => same(r, addr)), `${k} is a reserved address`);
    const bal = await d.pub.getBalance({ address: addr });
    if (bal >= fund) {
      console.log(`${k} ${addr}: ${formatEther(bal)} ETH, no top-up`);
      continue;
    }
    const mine = await d.pub.getBalance({ address: d.account.address });
    if (mine - (fund - bal) < floor) throw new Error(`deployer would drop below 0.01 ETH (${formatEther(mine)}); not funding`);
    const hash = await d.wallet.sendTransaction({ to: addr, value: fund - bal });
    await d.pub.waitForTransactionReceipt({ hash });
    console.log(`${k} ${addr}: funded ${formatEther(fund - bal)} ETH (${hash})`);
  }
  console.log(`deployer: ${formatEther(await d.pub.getBalance({ address: d.account.address }))} ETH left`);
}

// ---- room socket (what useRoom does in the browser) ----

type Ev = ServerEvent & Record<string, unknown>;

class RoomSocket {
  events: Ev[] = [];
  snapshot!: RoomSnapshot;
  private ws!: WebSocket;
  private waiters = new Set<() => void>();
  constructor(readonly who: string, readonly room: string) {}

  /** GET /rooms/<name>/state, then WS /rooms/<name>, then a signed hello (as the room page does after [Show my name here]). */
  async open(address?: Address, signHello?: (text: string) => Promise<Hex>) {
    const res = await fetch(serverUrl(`/rooms/${this.room}/state`));
    assert(res.ok, `${this.who}: state ${res.status}`);
    this.snapshot = reviveBigInts<RoomSnapshot>(await res.json());
    this.ws = new WebSocket(serverUrl(`/rooms/${this.room}`).replace(/^http/, "ws"));
    this.ws.onmessage = (e) => {
      try {
        this.events.push(reviveBigInts<Ev>(JSON.parse(String(e.data))));
      } catch {
        return;
      }
      for (const w of this.waiters) w();
    };
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error(`${this.who}: socket error`));
    });
    if (address && signHello) {
      const at = Math.floor(Date.now() / 1000);
      this.send({ type: "hello", address, at, signature: await signHello(helloText(this.room, address, at)) });
    }
    return this;
  }

  send(msg: ClientMsg) {
    assert(this.ws.readyState === WebSocket.OPEN, `${this.who}: room socket not open`);
    this.ws.send(serializeBigInts(msg));
  }

  get cursor() {
    return this.events.length;
  }

  /**
   * The first event from `from` on matching `pred`. Rejects on an event matching `fail` (errors sent
   * to this socket, relay.failed, steer.blocked …) or after `timeoutMs`.
   */
  waitFor(label: string, from: number, pred: (e: Ev) => boolean, timeoutMs: number, fail: (e: Ev) => boolean = () => false): Promise<Ev> {
    return new Promise((resolve, reject) => {
      const check = () => {
        for (const e of this.events.slice(from)) {
          if (fail(e)) return done(() => reject(new Fail(`${this.who} got ${e.type} while waiting for ${label}: ${JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? `${v}n` : v))}`)));
          if (pred(e)) return done(() => resolve(e));
        }
      };
      const timer = setTimeout(() => done(() => reject(new Fail(`${this.who}: timed out after ${timeoutMs / 1000} s waiting for ${label}`))), timeoutMs);
      const done = (f: () => void) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        f();
      };
      this.waiters.add(check);
      check();
    });
  }

  close() {
    this.ws?.close();
  }
}

const isError = (e: Ev) => e.type === "error" || e.type === "relay.failed";
const brief = (e: Ev) => {
  const { type, at: _at, ...rest } = e;
  const s = JSON.stringify(rest, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
  return `${type} ${s.length > 160 ? `${s.slice(0, 157)}…` : s}`;
};
const seen = (s: RoomSocket, from: number, log: (x: string) => void) => {
  for (const e of s.events.slice(from)) if (e.type !== "presence" && e.type !== "agent.thinking") log(`event: ${brief(e)}`);
};

// ---- Tachi reads ----

const escrowViews = parseAbi([
  "function platform() view returns (address)",
  "function platformBps() view returns (uint16)",
  "function steererBps() view returns (uint16)",
]);

function tachiReader() {
  const client = new TachiClient({ baseUrl: env.TACHI_RPC_URL! });
  async function view<T>(to: Address, abi: typeof tokenAbi | typeof escrowViews | typeof registryAbi, functionName: string, args: readonly unknown[] = []): Promise<T> {
    const data = encodeFunctionData({ abi, functionName, args } as never);
    const r = await client.evmCall({ to, data });
    if (r.status !== 1) throw new Error(`Tachi ${functionName} failed: ${r.error ?? r.return_data}`);
    return decodeFunctionResult({ abi, functionName, data: r.return_data as Hex } as never) as T;
  }
  return {
    balance: (who: Address) => view<bigint>(config.usd, tokenAbi, "balanceOf", [who]),
    platform: () => view<Address>(config.escrow, escrowViews, "platform"),
    bps: async () => ({ platform: Number(await view<number>(config.escrow, escrowViews, "platformBps")), steerers: Number(await view<number>(config.escrow, escrowViews, "steererBps")) }),
    /** AgentRegistry.agents(agentId): feedback count and score sum. */
    reputation: async (agentId: bigint) => {
      const [, jobs, scoreSum] = await view<readonly [Address, number, bigint]>(config.agentRegistry, registryAbi, "agents", [agentId]);
      return { jobs: Number(jobs), scoreSum: BigInt(scoreSum) };
    },
    feedbackGiven: (jobId: bigint, party: Address) => view<boolean>(config.agentRegistry, registryAbi, "feedbackGiven", [jobId, party]),
    receipt: (hash: string) => client.getEvmReceipt(hash.replace(/^0x/, "")),
  };
}

// ---- ENS helpers ----

/** The lead's/steerer's label: `base` if free (or already ours), else `base-<4 hex of the wallet>`. */
async function pickLabel(c: PublicClient, base: string, me: Address): Promise<{ label: string; registered: boolean }> {
  for (const label of [base, `${base}-${me.slice(2, 6).toLowerCase()}`]) {
    assert(labelError(label) === null, `bad label ${label}`);
    const owner = await nameOwner(certNameOf(label), c);
    if (owner && same(owner, me)) return { label, registered: true };
    if (await checkAvailable(c, label)) return { label, registered: false };
  }
  throw new Fail(`no free label for ${base}`);
}

async function viewerEns(c: PublicClient, room: string, me: Address, skill: string): Promise<ViewerEns> {
  const certName = await fetchCertName(me);
  const certified = certName ? meets(await readCertification(c, certName, me), { skill, minScore: 0 }) : false;
  const member = certName ? await isMember(c, room, certName, me) : false;
  return { certName, certified, member, canApprove: await canApproveMembers(room, me, c) };
}

async function retry<T>(what: string, tries: number, delayMs: number, f: () => Promise<T>, log: (s: string) => void): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      if (e instanceof Fail) throw e;
      log(`${what}: attempt ${i + 1}/${tries} failed (${errText(e)})`);
      if (i < tries - 1) await sleep(delayMs);
    }
  }
  throw last;
}

// ---- the journey ----

async function journey() {
  const c = browserEnsClient();
  const client = walletOf("E2E_CLIENT_KEY");
  const lead = walletOf("E2E_LEAD_KEY");
  const steerer = walletOf("E2E_STEERER_KEY");
  const [C, L, S] = [client.account.address, lead.account.address, steerer.account.address];
  const signer = { client: walletSigner(client), lead: walletSigner(lead), steerer: walletSigner(steerer) };
  const skill = "security";
  const tachi = tachiReader();
  const stars = parseStars();
  const outcome = env.E2E_OUTCOME ?? "approve";
  if (outcome !== "approve" && outcome !== "reject") throw new Error(`E2E_OUTCOME must be approve or reject, got "${outcome}"`);
  const approve = outcome === "approve";
  record.outcome = outcome;
  record.stars = stars;
  record.roomServer = config.roomServer;

  // Opt-in device run (E2E_DEVICE=1): the steerer steers from a software passkey registered in ENS. Both
  // keys are generated here, per run, and never printed. Off: nothing below runs and the e2e is unchanged.
  const deviceRun = env.E2E_DEVICE === "1";
  const device = deviceRun ? await (async () => {
    const keeper = (env.DEVICE_KEEPER_ADDRESS ?? env.NEXT_PUBLIC_DEVICE_KEEPER)?.trim() as Address | undefined;
    if (!keeper) throw new Error("E2E_DEVICE=1 needs DEVICE_KEEPER_ADDRESS (npm run deploy:device-keeper)");
    // The room server's own defaults (agent/src/config.ts deviceConfig), first origin.
    const rpId = env.PASSKEY_RP_ID?.trim() || "localhost";
    const origin = (env.PASSKEY_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean)[0] ?? "http://localhost:3000";
    const sessionKey = generatePrivateKey();
    // The session key's public half: signSessionSteer reports it with every signature.
    const probe = signSessionSteer(sessionKey, { message: buildSteer("probe", 0n, "probe", 0n), text: "probe", signature: "0x", certName: "probe" }, SEPOLIA_CHAIN_ID);
    return {
      keeper,
      rpId,
      label: `e2e${generatePrivateKey().slice(2, 6)}`,
      name: "",
      authenticator: scriptedAuthenticator(generatePrivateKey(), { rpId, origin }),
      sessionKey,
      sessionPublic: probe.session.sessionKey,
    };
  })() : undefined;
  const sessionSteer = (jobId: string, certName: string, text: string) => {
    const message = buildSteer(room, BigInt(jobId), text, randomNonce());
    return signSessionSteer(device!.sessionKey, { message, text, signature: "0x", certName }, SEPOLIA_CHAIN_ID);
  };
  record.wallets = { client: C, lead: L, steerer: S };

  await step("preflight: wallets, room server, agent, target", async (log) => {
    log(`room server ${config.roomServer}; client ${C}, lead ${L}, steerer ${S}`);
    for (const a of [C, L, S]) assert(!reserved().some((r) => same(r, a)), `${a} is a reserved address (agent owner / platform / deployer)`);
    for (const [k, a] of [["client", C], ["lead", L], ["steerer", S]] as const) {
      const bal = await c.getBalance({ address: a });
      log(`${k} ${formatEther(bal)} ETH`);
      assert(bal > 0n, `${k} has no Sepolia ETH: run npm run e2e -- --setup`);
    }
    const targets = await fetchTargets();
    assert(targets.includes(TARGET), `GET /targets lacks ${TARGET}: ${targets.join(", ")}`);
  });

  // The key store: an agent with an entry must be owned (on the registry) by that entry's key.
  const keyStore = await loadAgentKeys();
  const keyEntryOf = (name: string) => keyStore[name] ?? Object.entries(keyStore).find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];
  const agent = await step(`GET /agents?capability=${CAPABILITY}: discover the audit agent by capability on Tachi`, async (log) => {
    const agents = await fetchAgents(CAPABILITY);
    assert(agents.length > 0, `no agent offers ${CAPABILITY}`);
    const wanted = env.E2E_AGENT?.trim();
    const a = wanted ? agents.find((x) => x.ensName.toLowerCase() === wanted.toLowerCase()) : agents[0];
    assert(a, `${wanted} is not listed for ${CAPABILITY} (retired agents are hidden); listed: ${agents.map((x) => x.ensName).join(", ")}`);
    assert(a.capability.toLowerCase() === CAPABILITY, `discovered ${a.ensName} offers ${a.capability}, not ${CAPABILITY}`);
    log(`agent #${a.agentId} ${a.ensName} (${a.capability}) owner ${a.owner}`);
    const entry = keyEntryOf(a.ensName);
    if (entry) assert(same(a.owner, agentAddress(entry.key)), `agent owner ${a.owner} is not the key store's key for ${a.ensName}`);
    // AGENT_OWNER_TACHI_ADDRESS (written by seed) owns the seeded agent only; a child's or a founder's
    // (npm run fleet -- --found) owner is its own key, checked against the key store above.
    const seeded = a.ensName.toLowerCase() === GEN1_AGENT;
    if (seeded && env.AGENT_OWNER_TACHI_ADDRESS) assert(same(a.owner, env.AGENT_OWNER_TACHI_ADDRESS), `agent owner ${a.owner} is not AGENT_OWNER_TACHI_ADDRESS`);
    for (const x of [C, L, S]) assert(!same(x, a.owner), `${x} is the agent owner`);
    record.agent = { id: String(a.agentId), ensName: a.ensName, owner: a.owner };
    return a;
  });

  // The agent's ENS profile and, if the key store holds its key, the address its self-written records come from.
  const keyEntry = keyEntryOf(agent.ensName);
  const agentKey = keyEntry?.key;
  const agentAddr = agentKey ? agentAddress(agentKey) : undefined;
  const resolverOf = async () => {
    const r = await nameResolver(agent.ensName, c);
    assert(r, `${agent.ensName} has no resolver`);
    return r;
  };
  await step(`${agent.ensName}'s ENS profile: status, records, payment preference accepts the escrow token`, async (log) => {
    const profile = await readAgentProfile(c, agent.ensName);
    assert(profile.resolver, `${agent.ensName} has no resolver`);
    assert(profile.status === "active", `${agent.ensName} is ${profile.status}`);
    const terms0 = await fetchEscrowTerms();
    assert(acceptsToken(profile.payment, TACHI_CHAIN_ID, terms0.token), `${agent.ensName}'s payment preference does not accept ${terms0.token} on Tachi (${JSON.stringify(profile.payment, (_k, v) => (typeof v === "bigint" ? String(v) : v))})`);
    log(`generation ${profile.generation}${profile.parent ? ` (parent ${profile.parent})` : ""}, jobs ${profile.jobs}, findings ${profile.findings}, rating ${profile.rating}; accepts ${terms0.token} on Tachi`);
    log(agentAddr ? `key store holds a key for ${agent.ensName} (${agentAddr})` : `no key for ${agent.ensName} in the key store: the agent-records and ENS-limits steps will be skipped`);
    Object.assign(record.agent as object, { resolver: profile.resolver, generation: profile.generation, address: agentAddr ?? null });
  });

  // 1. Certifications (register page: labelError → checkAvailable → registerTxs → postCert). Normally both
  // wallets already hold their certs (no tx). A missing one registers with a vouch (the /vouch page's
  // signVouch) from the other e2e wallet: the lead vouches for the steerer, or the steerer for the lead.
  const certs: Record<"lead" | "steerer", string> = { lead: "", steerer: "" };
  const roles = [["lead", lead, "bob"], ["steerer", steerer, "alice"]] as const;
  const picked = {
    lead: await pickLabel(c, "bob", L),
    steerer: await pickLabel(c, "alice", S),
  };
  for (const [role, w, base] of roles) {
    await step(`register the ${role}'s certification (${base} or ${base}-<hex>) + POST /certs`, async (log) => {
      const me = w.account.address;
      const { label, registered } = picked[role];
      const certName = certNameOf(label);
      if (registered) log(`${certName} already belongs to this wallet (earlier run): no tx`);
      else {
        const [otherRole, voucherWallet] = role === "lead" ? (["steerer", steerer] as const) : (["lead", lead] as const);
        assert(picked[otherRole].registered, `neither e2e wallet holds a cert: registration needs a vouch from a certified member with enough score (vouch for ${me} as "${label}" on /vouch and register it on /register, then rerun)`);
        const standing = await voucherStanding(c, voucherWallet.account.address);
        assert(standing.ok, `the ${otherRole} can't vouch for the ${role}: ${standing.ok ? "" : standing.error}`);
        const vouch = await signVouch(voucherWallet, label, me);
        log(`${certNameOf(standing.label)} (${otherRole}) vouched for ${certName} → ${me}, expires ${new Date(Number(vouch.expiry) * 1000).toISOString()}`);
        const hashes = await sendTxs(w, SEPOLIA_CHAIN_ID, registerTxs(label, me, [skill], vouch), c);
        for (const h of hashes) {
          log(`CertRegistrar.register("${label}", "${skill}", <vouch by ${standing.label}>) ${SEPOLIA_TX(h)}`);
          sepoliaTxs.push({ what: `${role} cert ${certName}`, hash: h });
        }
        picked[role] = { label, registered: true };
      }
      await postCert(certName, me, 5, 3000);
      const cert = await readCertification(c, certName, me);
      assert(cert && cert.active && cert.skills.includes(skill), `${certName} is not an active ${skill} certification`);
      log(`${certName} → ${me}, skills ${cert.skills.join(",")}, score ${cert.score}; room server recorded it (GET /certs: ${await fetchCertName(me)})`);
      certs[role] = certName;
    });
  }
  record.certs = certs;
  const keeperAddr = (env.DEVICE_KEEPER_ADDRESS ?? env.NEXT_PUBLIC_DEVICE_KEEPER)?.trim() as Address | undefined;
  if (keeperAddr) {
    await step(device ? "device: remove leftover e2e* devices of the steerer's cert" : "preflight: the steerer's cert has no devices", async (log) => {
      const certLabel = certs.steerer.split(".")[0]!;
      const names = await listDevices(c, keeperAddr, certs.steerer);
      const mine = names.filter((n) => n.split(".")[0]!.startsWith("e2e"));
      if (device) {
        for (const n of mine) {
          const hashes = await sendTxs(steerer, SEPOLIA_CHAIN_ID, [removeDeviceCalldata(keeperAddr, certLabel, n.split(".")[0]!)], c);
          log(`removed leftover ${n}: ${SEPOLIA_TX(hashes[0]!)}`);
          sepoliaTxs.push({ what: `removeDevice (leftover) ${n}`, hash: hashes[0]! });
        }
        if (!mine.length) log("no leftovers");
      } else {
        assert(!names.length, `${certs.steerer} has devices (${names.join(", ")}), so its wallet steers are refused: run E2E_DEVICE=1 once to clean up e2e devices, or remove them on /devices`);
        log("no devices");
      }
    });
  }
  const scoreBefore = (await readCertification(c, certs.steerer, S))!.score;

  // 2. Post page: faucet, lead check, permit, signatures, two room txs, POST /jobs/draft.
  await step("client gets test tUSD (POST /faucet)", async (log) => {
    try {
      const { tx, amount } = await requestFaucet(C);
      log(`minted ${formatUnits(amount, USD_DECIMALS)} tUSD on Tachi, tx ${tx}`);
      tachiTxs.push({ what: "faucet mint to client", hash: tx });
    } catch (e) {
      if (!(e instanceof ServerError && (e.status === 409 || e.status === 429))) throw e;
      log(`faucet skipped: ${e.message}`);
    }
    const bal = await tachi.balance(C);
    log(`client tUSD balance on Tachi: ${formatUnits(bal, USD_DECIMALS)}`);
    assert(bal >= REWARD, "client holds less than the reward");
  });

  const leadOk = await step(`post form's lead check: ${certs.lead}`, async (log) => {
    const r = await checkLead(c, { name: certs.lead, client: C, agentOwner: agent.owner, skill, minScore: 0 });
    assert(r.ok, `checkLead: ${!r.ok && r.error}`);
    log(`${r.certName} → ${r.address}`);
    assert(same(r.address, L), "lead name resolves elsewhere");
    return r;
  });

  const slug = roomSlug(TARGET, Date.now());
  const room = roomNameOf(slug);
  record.room = room;
  const sockets: RoomSocket[] = [];
  const open = async (who: string, address?: Address) => {
    const w = address && KEYS.map(walletOf).find((x) => same(x.account.address, address));
    const s = await new RoomSocket(who, room).open(address, w ? (text) => w.account.signMessage({ message: text }) : undefined);
    sockets.push(s);
    if (w) {
      // The signed hello must put this wallet on the room's presence list (an unsigned one would stay anonymous).
      const t0 = Date.now();
      const listed = () => s.events.some((e) => e.type === "presence" && (e as { addresses?: string[] }).addresses?.some((a) => same(a as Address, address!)));
      while (!listed() && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 200));
      assert(listed(), `${who}: signed hello did not list ${address} in presence`);
      console.log(`      ${who}: listed in presence after a signed hello`);
    }
    return s;
  };

  const draft = await step(`client signs CreateJob + permit for ${room} (lead ${LEAD_FEE_PCT}%)`, async (log) => {
    const permit = await fetchPermit(C);
    assert(!permit.pending, `client already has a pending draft in ${permit.pending}`);
    assert(same(permit.token, config.usd), `server token ${permit.token} is not NEXT_PUBLIC_USD`);
    assert(same(permit.spender, config.escrow), `server escrow ${permit.spender} is not NEXT_PUBLIC_ESCROW`);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + DEFAULT_DEADLINE_HOURS * 3600);
    const d = await draftJob(signer.client, {
      room, client: C, agentOwner: agent.owner, lead: leadOk.address, amount: REWARD, leadBps: LEAD_FEE_PCT * 100, deadline, permit,
    });
    log(`CreateJob amount ${formatUnits(d.req.amount, USD_DECIMALS)} tUSD, leadBps ${d.req.leadBps}, permit nonce ${permit.nonce}, deadline ${deadline}`);
    return d;
  });

  let terms!: Awaited<ReturnType<typeof fetchEscrowTerms>>; // fetched once per run, in the step below
  await step(`client creates ${room} (member registry + member resolver + RoomRegistrar.open)`, async (log) => {
    terms = await fetchEscrowTerms();
    const txs = await roomTxs(slug, C, { target: TARGET, steer: requirement(skill, 0), split: splitRecord(terms), escrow: config.escrow }, c);
    const hashes = await sendTxs(client, SEPOLIA_CHAIN_ID, txs, c);
    const what = ["member registry deploy", "member resolver deploy", "RoomRegistrar.open"];
    hashes.forEach((h, i) => {
      log(`${what[i]} ${SEPOLIA_TX(h)}`);
      sepoliaTxs.push({ what: `room ${what[i]}`, hash: h });
    });
    assert(same(await nameOwner(room, c), C), `${room} is not owned by the client`);
    const roomResolver = await roomResolverOf(room, c);
    assert(roomResolver && same(roomResolver, await predictProxy(C, roomResolverSalt(room), c)), `${room} has no member resolver at the predicted address`);
    log(`member resolver ${roomResolver}`);
  });

  const cs = await open("client", C);
  await step("POST /jobs/draft → lead.invited", async (log) => {
    const from = cs.cursor;
    await postDraft(room, draft, C);
    await cs.waitFor("lead.invited", from, (e) => e.type === "lead.invited", 30_000, isError);
    seen(cs, from, log);
  });

  // 3. Membership before funding. The audit starts the moment the escrow is funded, and a steer that
  //    re-proves a bug the agent already proved on its own earns no credit, so the steerer is approved
  //    first and steers right after job.started (as a prepared steerer in a live room would).
  const ls = await open("lead", L);
  const ss = await open("steerer", S);
  // Steerer applies (room page: [Request to steer] → apply).
  await step("steerer applies (apply) → apply.received", async (log) => {
    const role = viewerRole(ss.snapshot, await viewerEns(c, room, S, skill), S);
    assert(role === "certified", `steerer's role before applying is ${role}`);
    const message = { room, certName: certs.steerer, nonce: randomNonce(), expiry: expiryIn(MESSAGE_TTL_S) };
    const from = cs.cursor;
    const sfrom = ss.cursor;
    ss.send({ type: "apply", apply: { message, signature: await signer.steerer.signApply(message) } });
    await Promise.race([
      cs.waitFor("apply.received", from, (e) => e.type === "apply.received" && e.certName === certs.steerer, 60_000),
      ss.waitFor("apply.received", sfrom, () => false, 60_000, (e) => e.type === "error"),
    ]);
    seen(cs, from, log);
  });

  // Client hands off (LeadControls: [Hand decisions to <lead>] = grant ROLE_SET_ADDRESS on the room's
  // member resolver, then ROLE_REGISTRAR on the member registry).
  await step("client hands decisions to the lead (ROLE_SET_ADDRESS on the member resolver + ROLE_REGISTRAR on the member registry)", async (log) => {
    const txs = await handOffTxs(room, L, c);
    assert(txs.length === 2, `hand-off is ${txs.length} txs (expected resolver + registry grants)`);
    const hashes = await sendTxs(client, SEPOLIA_CHAIN_ID, txs, c);
    const what = ["grant ROLE_SET_ADDRESS on the member resolver to lead", "grant ROLE_REGISTRAR to lead"];
    hashes.forEach((h, i) => {
      log(`${what[i]} ${SEPOLIA_TX(h)}`);
      sepoliaTxs.push({ what: `hand-off (${what[i]})`, hash: h });
    });
    invalidateApprover(room, L);
    assert(await retry("canApprove", 5, 3000, async () => {
      invalidateApprover(room, L);
      if (!(await canApprove(room, L))) throw new Error("not yet");
      return true;
    }, log), "lead cannot approve");
    log("lead holds the registrar role");
  });

  // Lead approves (Inbox: [Approve] → member mint txs → member.added).
  await step(`lead approves ${certs.steerer} (member mint txs + member.added) → member.approved`, async (log) => {
    const txs = await memberMintTxs(room, certs.steerer, S, L, c);
    const hashes = await sendTxs(lead, SEPOLIA_CHAIN_ID, txs, c);
    assert(txs.length === 2, `member mint is ${txs.length} txs (expected register + setAddr on the room's member resolver)`);
    const what = ["register member name", "setAddr (room's member resolver)"];
    hashes.forEach((h, i) => {
      log(`${what[i]} ${SEPOLIA_TX(h)}`);
      sepoliaTxs.push({ what: `member mint: ${what[i]}`, hash: h });
    });
    const from = cs.cursor;
    await retry("member.added", 5, 4000, async () => {
      const lfrom = ls.cursor;
      ls.send({ type: "member.added", certName: certs.steerer });
      await Promise.race([
        cs.waitFor("member.approved", from, (e) => e.type === "member.approved" && e.certName === certs.steerer, 30_000),
        ls.waitFor("member.approved", lfrom, () => false, 30_000, (e) => e.type === "error").catch((e) => { throw new Error(errText(e)); }),
      ]);
    }, log);
    seen(cs, from, log);
    const role = viewerRole(ss.snapshot, await viewerEns(c, room, S, skill), S);
    assert(role === "steerer", `steerer's role after approval is ${role}`);
    record.member = `${certs.steerer.split(".")[0]}.${room}`;
    const memberResolver = await nameResolver(record.member as string, c);
    const roomResolver = await predictProxy(C, roomResolverSalt(room), c);
    assert(memberResolver && same(memberResolver, roomResolver), `${record.member}'s resolver is ${memberResolver}, not the room's member resolver ${roomResolver}`);
    log(`member name ${record.member} resolves to the steerer; its records are on the room's member resolver ${roomResolver} (not the lead's); role = steerer`);
  });

  const balancesBefore = await step("Tachi balances before payout", async (log) => {
    const platform = await tachi.platform();
    const who = { platform, client: C, steerer: S, lead: L, agentOwner: agent.owner as Address };
    const out: Record<string, bigint> = {};
    for (const [k, a] of Object.entries(who)) {
      out[k] = await tachi.balance(a);
      log(`${k} ${a}: ${formatUnits(out[k]!, USD_DECIMALS)} tUSD`);
    }
    return { who, out };
  });

  // Device run, before the job starts (a device belongs to the cert, not the job: doing this after job.started
  // gave the agent time to find the bug on its own, which makes the steer not creditable).
  if (device) {
    const certLabel = certs.steerer.split(".")[0]!;
    device.name = `${device.label}.${certs.steerer}`;
    cleanups.push(async () => {
      if (!(await listDevices(c, device.keeper, certs.steerer)).includes(device.name)) return;
      const hashes = await sendTxs(steerer, SEPOLIA_CHAIN_ID, [removeDeviceCalldata(device.keeper, certLabel, device.label)], c);
      console.log(`cleanup: removed ${device.name} ${SEPOLIA_TX(hashes[0]!)}`);
      sepoliaTxs.push({ what: `removeDevice (cleanup) ${device.name}`, hash: hashes[0]! });
    });
    await step(`device: steerer adds ${device.name} (addDevice) → listDevices shows it`, async (log) => {
      // The first addDevice deploys a registry proxy and writes three records: ~2.7M gas live (Sepolia, 2026-12-06).
      const { maxFeePerGas } = await c.estimateFeesPerGas();
      const need = 4_000_000n * maxFeePerGas;
      assert((await c.getBalance({ address: S })) >= need, `the steerer has under ${formatEther(need)} ETH (4M gas at the current fee) for addDevice; run \`E2E_DEVICE=1 npm run e2e -- --setup\` to top it up`);
      const call = addDeviceCalldata(device.keeper, certLabel, device.label, device.authenticator.publicKey, device.rpId, false);
      const hashes = await sendTxs(steerer, SEPOLIA_CHAIN_ID, [call], c);
      log(`DeviceKeeper.addDevice("${certLabel}", "${device.label}") ${SEPOLIA_TX(hashes[0]!)}`);
      sepoliaTxs.push({ what: `addDevice ${device.name}`, hash: hashes[0]! });
      const listed = await retry("listDevices", 8, 3000, async () => {
        const names = await listDevices(c, device.keeper, certs.steerer);
        if (!names.includes(device.name)) throw new Error(`listDevices: ${names.join(", ") || "none"}`);
        return names;
      }, log);
      const rec = await readDevice(c, device.keeper, device.name, certs.steerer);
      assert(rec.exists && same(rec.owner, S) && same(rec.certOwner, S), `${device.name} is not held by the steerer`);
      assert(rec.pubkey?.toLowerCase() === device.authenticator.publicKey.toLowerCase() && rec.rpId === device.rpId && !rec.synced, "device records differ from what was registered");
      log(`devices of ${certs.steerer}: ${listed.join(", ")}; records read back (pubkey, rpId ${rec.rpId}, synced 0)`);
      // The server holds a new device back for DEVICE_ACTIVATION_DELAY_S from its DeviceAdded block. Wait that out
      // here, before the job starts, so the agent doesn't get a head start on the bug while the device is pending.
      const delayS = Number(env.DEVICE_ACTIVATION_DELAY_S ?? 0);
      if (delayS > 0) {
        const receipt = await c.getTransactionReceipt({ hash: hashes[0]! });
        const { timestamp } = await c.getBlock({ blockNumber: receipt.blockNumber });
        const waitMs = Math.max(0, (Number(timestamp) + delayS) * 1000 - Date.now()) + 3000;
        log(`device activation delay ${delayS} s (DEVICE_ACTIVATION_DELAY_S): waiting ${(waitMs / 1000).toFixed(0)} s before the job starts`);
        await sleep(waitMs);
      }
    });
  }

  // 4. Lead accepts (room page Inbox: [Accept] → lead.accept) → job.funded (createJobBySig on Tachi).
  const jobId = await step("lead accepts (lead.accept) → job.funded on Tachi → job.started", async (log) => {
    const role = viewerRole(ls.snapshot, await viewerEns(c, room, L, skill), L);
    assert(role === "lead", `lead's role is ${role}`);
    assert(ls.snapshot.pending, "no pending draft in the room state");
    const m = leadAccept(ls.snapshot);
    const from = cs.cursor;
    const lfrom = ls.cursor;
    ls.send({ type: "lead.accept", leadSig: await signer.lead.signAcceptLead(m), leadNonce: m.nonce, leadExpiry: m.expiry });
    const funded = await cs.waitFor("job.funded", from, (e) => e.type === "job.funded", 240_000, (e) => e.type === "relay.failed");
    const started = await cs.waitFor("job.started", from, (e) => e.type === "job.started", 30_000);
    seen(cs, from, log);
    const lsErr = ls.events.slice(lfrom).find((e) => e.type === "error");
    assert(!lsErr, `lead socket error: ${lsErr && brief(lsErr)}`);
    log(`createJobBySig tx ${funded.tx} → job ${funded.jobId}${funded.reconciled ? " (reconciled)" : ""}`);
    tachiTxs.push({ what: `createJobBySig (job ${funded.jobId})`, hash: String(funded.tx) });
    assert(started.jobId === funded.jobId && started.target === TARGET, "job.started does not match");
    record.jobId = funded.jobId;
    return String(funded.jobId);
  });

  // 4b. Device run: the steerer registers a device in ENS, a wallet steer is refused, a pass starts a session.
  if (device) {
    await step("device: a wallet-signed steer is now refused (steers from a device)", async (log) => {
      const from = ss.cursor;
      ss.send({ type: "steer", steer: await signer.steerer.signSteer(room, BigInt(jobId), STEER_TEXT, randomNonce(), certs.steerer) });
      const blocked = await ss.waitFor("steer.blocked (the wallet steer must be refused, not accepted)", from, (e) => e.type === "steer.blocked", 30_000, (e) => e.type === "steer.received" || e.type === "device.blocked");
      log(`steer.blocked: "${String(blocked.reason)}"`);
      assert(/steers from a device/.test(String(blocked.reason)), `wallet steer refused for the wrong reason: ${String(blocked.reason)}`);
    });

    await step("device: the passkey signs a pass (device.pass) → device.active", async (log) => {
      const pass: DevicePass = {
        certName: certs.steerer, room, jobId: BigInt(jobId), device: device.name,
        sessionKey: device.sessionPublic, expiry: BigInt(Math.floor(Date.now() / 1000) + 3600),
      };
      const from = cs.cursor;
      let sfrom = ss.cursor;
      // The server holds a new device back for DEVICE_ACTIVATION_DELAY_S after it was added: its refusal says when
      // ("it can steer from <time>"), so wait until then and send the pass again (a pass is valid for an hour).
      let active: Ev | undefined;
      for (let attempt = 0; !active; attempt++) {
        ss.send({ type: "device.pass", pass, assertion: device.authenticator.assert(passChallenge(pass)) });
        const outcome = await Promise.race([
          cs.waitFor("device.active", from, (e) => e.type === "device.active" && e.by === certs.steerer, 30_000),
          ss.waitFor("device.blocked or device.active", sfrom, (e) => e.type === "device.blocked" || e.type === "device.active", 30_000),
        ]);
        if (outcome.type !== "device.blocked") {
          active = outcome;
          break;
        }
        const reason = String(outcome.reason);
        const m = /it can steer from (\S+)$/.exec(reason);
        const from_ = m ? Date.parse(m[1]!) : NaN;
        assert(m && Number.isFinite(from_) && attempt < 2, `device.blocked: ${reason}`);
        const waitMs = Math.max(0, from_ - Date.now()) + 3000; // a few seconds past the server's activation time
        log(`device.blocked: "${reason}"; waiting ${(waitMs / 1000).toFixed(0)} s`);
        await new Promise((r) => setTimeout(r, waitMs));
        sfrom = ss.cursor;
      }
      log(`device.active: ${brief(active)}`);
      assert(active.device === device.name && active.synced === false, `device.active names ${String(active.device)} synced ${String(active.synced)}`);
    });
  }

  // 5. Steer (SteerBox: signSteer → steer; with E2E_DEVICE=1 the session key signs it) → steer.confirmed + finding.proven (LLM + forge PoC).
  const finding = await step(`steerer steers "${STEER_TEXT}" → steer.confirmed + finding.proven (creditable)`, async (log) => {
    let lastSteer = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const wait = lastSteer + 31_000 - Date.now(); // the server allows one steer per member per 30 s
      if (wait > 0) await sleep(wait);
      lastSteer = Date.now();
      const from = cs.cursor;
      const steer = device ? sessionSteer(jobId, certs.steerer, STEER_TEXT) : await signer.steerer.signSteer(room, BigInt(jobId), STEER_TEXT, randomNonce(), certs.steerer);
      const sfrom = ss.cursor;
      ss.send({ type: "steer", steer });
      const received = await Promise.race([
        cs.waitFor("steer.received", from, (e) => e.type === "steer.received" && e.by === certs.steerer, 30_000),
        ss.waitFor("steer.received", sfrom, () => false, 30_000, (e) => e.type === "steer.blocked"),
      ]);
      if (device) {
        assert(received.device === device.name && received.synced === false, `steer.received carries device ${String(received.device)} synced ${String(received.synced)}, expected ${device.name}`);
        log(`steer.received.device = ${device.name}`);
      }
      const verdict = await cs.waitFor(
        "steer verdict",
        from,
        (e) => (e.type === "steer.confirmed" || e.type === "steer.contradicted" || e.type === "steer.unverified") && e.by === certs.steerer,
        15 * 60_000,
        (e) => e.type === "agent.error",
      ).catch((e) => {
        // agent.error: the LLM call or PoC run crashed (environmental). Retry the steer.
        if (attempt === 3) throw e;
        log(`attempt ${attempt}: ${errText(e)}`);
        return null;
      });
      if (!verdict) continue;
      log(`attempt ${attempt}: ${verdict.type}: ${String(verdict.claim)} (${String(verdict.explanation)})`);
      if (verdict.type === "steer.confirmed") {
        const f = await cs.waitFor("finding.proven via steer", from, (e) => e.type === "finding.proven" && e.via === certs.steerer, 60_000);
        seen(cs, from, log);
        assert(typeof f.id === "string", "finding.proven has no id");
        assert(!f.duplicateOf, `the agent had already proven this on its own (${String(f.duplicateOf)}): not creditable`);
        await cs.waitFor("playbook.lesson", from, (e) => e.type === "playbook.lesson" && e.from === certs.steerer, 60_000).catch(() => log("no playbook.lesson event (non-fatal)"));
        log(`finding ${f.id}: "${String(f.title)}" (${String(f.severity)}, fn ${String(f.fn)})`);
        return f;
      }
      seen(cs, from, log);
      log("the agent did not confirm the steer (LLM/PoC); retrying the same steer");
    }
    throw new Fail("the steer was not confirmed after 3 attempts");
  });
  record.finding = { id: finding.id, title: finding.title, severity: finding.severity };

  // Late joiner: a reload mid-job, before the payout.
  await step("late joiner mid-job (before payout): catch-up history in order", async (log) => {
    const late = await open("late-joiner");
    const types = late.snapshot.history.map((e) => e.type);
    log(`history (agent.thinking omitted): ${types.filter((t) => t !== "agent.thinking").join(" → ")}`);
    assertOrder(types, ["lead.invited", "apply.received", "member.approved", "job.funded", "job.started", "steer.received", "steer.confirmed", "finding.proven"]);
    const live = late.snapshot;
    assert(live.jobId === jobId && same(live.evaluator, L) && same(live.client, C), "catch-up state: wrong job/lead/client");
    assert(live.applications.some((a) => a.certName === certs.steerer && a.status === "approved"), "catch-up state: steerer not approved");
    log(`state: job ${live.jobId}, lead ${live.evaluator}, ${live.applications.length} application(s), steerer approved`);
    late.close();
  });

  if (!approve) console.log("(E2E_OUTCOME=reject: the credit steps are skipped)");
  if (approve) {
    // 6. Lead credits 3 for that finding (Inbox: credit buttons) → steer.credited → guild.score on Sepolia.
    await step(`lead credits ${CREDIT_POINTS} for finding ${String(finding.id)} → steer.credited → score.updated → guild.score = ${scoreBefore + CREDIT_POINTS} on Sepolia`, async (log) => {
      log(`finding "${finding.title}" severity ${finding.severity} (the inbox suggests ${pointsFor(String(finding.severity))} points)`);
      // The lead signs keccak256 of the finding id; the server co-signs (CreditAttest) only after its checks.
      const m = creditMsg(jobId, S, CREDIT_POINTS, String(finding.id));
      const from = cs.cursor;
      const lfrom = ls.cursor;
      ls.send({ type: "credit", credit: m, sig: await signer.lead.signCredit(m), findingId: String(finding.id) });
      const credited = await Promise.race([
        cs.waitFor("steer.credited", from, (e) => e.type === "steer.credited", 240_000, isError),
        ls.waitFor("steer.credited", lfrom, () => false, 240_000, (e) => e.type === "error"),
      ]);
      assert(credited.findingId === finding.id, `steer.credited names finding ${String(credited.findingId)}`);
      tachiTxs.push({ what: `creditBySig (${CREDIT_POINTS} points to ${certs.steerer})`, hash: String(credited.tx) });
      const scored = await cs.waitFor("score.updated", from, (e) => e.type === "score.updated" || e.type === "score.failed", 240_000);
      seen(cs, from, log);
      assert(scored.type === "score.updated", `score write failed: ${brief(scored)}`);
      assert(scored.score === scoreBefore + CREDIT_POINTS, `score.updated says ${scored.score}`);
      const read = await retry("guild.score", 12, 5000, async () => {
        const cert = await readCertification(c, certs.steerer, S);
        if (cert?.score !== scoreBefore + CREDIT_POINTS) throw new Error(`guild.score reads ${cert?.score}`);
        return cert.score;
      }, log);
      log(`creditBySig tx ${credited.tx}; ${certs.steerer} guild.score reads "${read}" on Sepolia (written by the scorer wallet)`);
      record.score = read;
    });

    // 7. The same finding can't be credited twice (a fresh signature, same finding id).
    await step(`a second credit for finding ${String(finding.id)} is refused (nothing relayed, score unchanged)`, async (log) => {
      const m = creditMsg(jobId, S, 1, String(finding.id));
      const from = cs.cursor;
      const lfrom = ls.cursor;
      ls.send({ type: "credit", credit: m, sig: await signer.lead.signCredit(m), findingId: String(finding.id) });
      const err = await ls.waitFor("credit refusal", lfrom, (e) => e.type === "error", 30_000);
      log(`lead socket: error "${String(err.message)}"`);
      assert(/already credited/.test(String(err.message)), `unexpected refusal: ${String(err.message)}`);
      await sleep(5000);
      assert(!cs.events.slice(from).some((e) => e.type === "steer.credited" || e.type === "score.updated"), "a second credit went through");
      const cert = await readCertification(c, certs.steerer, S);
      assert(cert?.score === scoreBefore + CREDIT_POINTS, `guild.score changed to ${cert?.score}`);
      log(`no steer.credited, guild.score still ${cert.score}`);
    });

    // 7a. A credit for a finding id nobody proved is refused by the server: no attestation, nothing relayed.
    //     (On chain the lead's signature alone can't credit: GuildEscrowRelay also needs the server's CreditAttest.)
    const unproven = `J${jobId}-999`;
    await step(`a credit for an unproven finding id (${unproven}) is refused by the room server (no attestation, nothing relayed)`, async (log) => {
      const m = creditMsg(jobId, S, 1, unproven);
      const from = cs.cursor;
      const lfrom = ls.cursor;
      ls.send({ type: "credit", credit: m, sig: await signer.lead.signCredit(m), findingId: unproven });
      const err = await ls.waitFor("credit refusal", lfrom, (e) => e.type === "error", 30_000);
      log(`lead socket: error "${String(err.message)}"`);
      assert(/no such proven finding/.test(String(err.message)), `unexpected refusal: ${String(err.message)}`);
      await sleep(2000);
      assert(!cs.events.slice(from).some((e) => e.type === "steer.credited"), "a credit for an unproven finding went through");
    });

  }

  // 7b. Device run: the steerer removes the device; the DeviceRemoved event makes the room drop its session at once. This runs before the
  //     payout: releasing the job closes it and drops every device session of the room, so a later steer would
  //     only say "start steering on this device", not "device revoked".
  if (device) {
    await step(`device: steerer removes ${device.name} (removeDevice) → the room server sees the DeviceRemoved event and revokes the session within 30 s (before its 60 s re-check) → a session steer is blocked (device revoked)`, async (log) => {
      const certLabel = certs.steerer.split(".")[0]!;
      const revokedFrom = ss.cursor;
      const hashes = await sendTxs(steerer, SEPOLIA_CHAIN_ID, [removeDeviceCalldata(device.keeper, certLabel, device.label)], c);
      const t0 = Date.now(); // sendTxs returns once the removal is mined
      log(`DeviceKeeper.removeDevice("${certLabel}", "${device.label}") ${SEPOLIA_TX(hashes[0]!)}`);
      sepoliaTxs.push({ what: `removeDevice ${device.name}`, hash: hashes[0]! });
      const rec = await retry("device gone", 8, 3000, async () => {
        const r = await readDevice(c, device.keeper, device.name, certs.steerer);
        if (r.exists) throw new Error("the device still exists in ENS");
        return r;
      }, log);
      assert(!rec.exists, "device still exists");
      const revoked = await ss.waitFor("device.revoked", revokedFrom, (e) => e.type === "device.revoked", 30_000);
      log(`device.revoked ${((Date.now() - t0) / 1000).toFixed(1)} s after the removal was mined: ${JSON.stringify(revoked).slice(0, 160)}`);
      const from = ss.cursor;
      ss.send({ type: "steer", steer: sessionSteer(jobId, certs.steerer, STEER_TEXT) });
      const blocked = await ss.waitFor("steer.blocked", from, (e) => e.type === "steer.blocked", 30_000);
      log(`steer.blocked: "${String(blocked.reason)}"`);
      assert(/device revoked/.test(String(blocked.reason)), `session steer refused for the wrong reason: ${String(blocked.reason)}`);
      // The cert's last device is gone: its wallet may not steer again until the server's removal cooldown has passed.
      const wfrom = ss.cursor;
      ss.send({ type: "steer", steer: await signer.steerer.signSteer(room, BigInt(jobId), STEER_TEXT, randomNonce(), certs.steerer) });
      const walletBlocked = await ss.waitFor("steer.blocked (the wallet steer after the removal)", wfrom, (e) => e.type === "steer.blocked", 30_000);
      log(`steer.blocked: "${String(walletBlocked.reason)}"`);
      assert(
        new RegExp(`^devices were removed from ${certs.steerer.replace(/\./g, "\\.")} at \\S+; wallet steering resumes after \\S+$`).test(String(walletBlocked.reason)),
        `wallet steer after the removal refused for the wrong reason: ${String(walletBlocked.reason)}`,
      );
    });
  }

  // 8. Lead approves the payout (Inbox: [Approve payout] → release) → job.approved; balances vs split.
  const readCount = async (key: string) => {
    const raw = (await readTextFrom(await resolverOf(), agent.ensName, key, c)).trim();
    return raw === "" ? 0 : Number(raw);
  };
  const jobsBefore = agentKey ? await readCount(AGENT_KEYS.jobs) : 0;
  const releaseFrom = cs.cursor;
  await step(approve ? "lead approves the payout (release) → job.approved; Tachi balances match the split" : "lead rejects the job (release approve=false) → job.rejected; fee to the lead, the rest refunded to the client", async (log) => {
    const m = releaseMsg(jobId, approve);
    const from = cs.cursor;
    ls.send({ type: "release", release: m, sig: await signer.lead.signRelease(m) });
    const approved = await cs.waitFor("job.approved", from, (e) => e.type === "job.approved" || e.type === "job.rejected", 240_000, isError);
    seen(cs, from, log);
    assert(approved.type === (approve ? "job.approved" : "job.rejected"), `expected ${approve ? "job.approved" : "job.rejected"}, got ${approved.type}`);
    tachiTxs.push({ what: `releaseBySig ${outcome} (job ${jobId})`, hash: String(approved.tx) });

    // GuildEscrow._approve: platform = amount*platformBps/BPS, lead = amount*leadBps/BPS,
    // steerers = amount*steererBps/BPS split by points (one steerer: all of it), agent owner = the rest.
    const bps = await tachi.bps();
    const BPS = 10_000n;
    const toPlatform = (REWARD * BigInt(bps.platform)) / BPS;
    const toLead = (REWARD * BigInt(LEAD_FEE_PCT * 100)) / BPS;
    const pool = (REWARD * BigInt(bps.steerers)) / BPS;
    const toSteerer = (pool * BigInt(CREDIT_POINTS)) / BigInt(CREDIT_POINTS); // pointsOf / totalPoints, one steerer
    // GuildEscrow._reject: lead = amount*leadBps/BPS, the client is refunded the rest; nobody else is paid.
    // The client's balance before was taken before the escrow pulled the reward, so its delta is -REWARD + refund.
    const expected: Record<string, bigint> = approve
      ? { platform: toPlatform, client: -REWARD, steerer: toSteerer, lead: toLead, agentOwner: REWARD - toPlatform - toSteerer - toLead }
      : { platform: 0n, client: -toLead, steerer: 0n, lead: toLead, agentOwner: 0n };
    log(`escrow bps: platform ${bps.platform}, steerers ${bps.steerers}; lead ${LEAD_FEE_PCT * 100} (room split "${splitRecord(terms)}")`);
    const rows: Record<string, unknown>[] = [];
    let ok = true;
    for (const [k, a] of Object.entries(balancesBefore.who)) {
      const after = await retry(`balance ${k}`, 3, 3000, () => tachi.balance(a), log);
      const delta = after - balancesBefore.out[k]!;
      const match = delta === expected[k];
      ok &&= match;
      rows.push({ who: k, address: a, before: formatUnits(balancesBefore.out[k]!, USD_DECIMALS), after: formatUnits(after, USD_DECIMALS), delta: formatUnits(delta, USD_DECIMALS), expected: formatUnits(expected[k]!, USD_DECIMALS), match });
      log(`${k.padEnd(10)} ${a}: ${delta >= 0n ? "+" : ""}${formatUnits(delta, USD_DECIMALS)} tUSD (expected ${expected[k]! >= 0n ? "+" : ""}${formatUnits(expected[k]!, USD_DECIMALS)}) ${match ? "OK" : "MISMATCH"}`);
    }
    record.balances = rows;
    if (!approve) log(`refund to the client: ${formatUnits(REWARD - toLead, USD_DECIMALS)} tUSD of ${formatUnits(REWARD, USD_DECIMALS)}`);
    assert(ok, "balances do not match the split");
  });

  // 8b. The agent writes its own guild.jobs / guild.findings with its own key (room server: agent.records).
  const agentFailed = (from: string) => (e: Ev) => e.type === "agent.records.failed" && e.agent === from;
  await step(`${agent.ensName} wrote guild.jobs/guild.findings itself (agent.records): guild.jobs +1, sent from the agent's own address`, async (log) => {
    if (!agentKey || !agentAddr) return void log(`skipped: no key for ${agent.ensName}`);
    const got = await cs.waitFor("agent.records", releaseFrom, (e) => e.type === "agent.records" && e.agent === agent.ensName && AGENT_KEYS.jobs in (e.records as Record<string, string>), 90_000, agentFailed(agent.ensName));
    const records = got.records as Record<string, string>;
    const txs = got.txs as string[];
    log(`agent.records: ${JSON.stringify(records)}; ${txs.length} tx(s)`);
    assert(records[AGENT_KEYS.jobs] === String(jobsBefore + 1), `agent.records says guild.jobs ${records[AGENT_KEYS.jobs]}, expected ${jobsBefore + 1}`);
    const onChain = await retry("guild.jobs", 6, 4000, async () => {
      const n = await readCount(AGENT_KEYS.jobs);
      if (n !== jobsBefore + 1) throw new Error(`guild.jobs reads ${n}`);
      return n;
    }, log);
    log(`guild.jobs on ${agent.ensName}: ${jobsBefore} → ${onChain}; guild.findings reads "${records[AGENT_KEYS.findings]}"`);
    assert(txs.length > 0, "agent.records carries no tx");
    for (const h of txs) {
      const tx = await retry("agent records tx", 5, 3000, () => c.getTransaction({ hash: h as Hex }), log);
      assert(same(tx.from, agentAddr), `tx ${h} was sent by ${tx.from}, not the agent ${agentAddr}`);
      log(`from ${tx.from} ${SEPOLIA_TX(h)}`);
      sepoliaTxs.push({ what: `agent-written records (${agent.ensName})`, hash: h });
    }
    Object.assign(record.agent as object, { records, recordsTxs: txs });
  });

  // 9. Both parties rate the agent (RateAgent: stars → score, note → uri, signFeedback → feedback) →
  //    agent.feedback; AgentRegistry.giveFeedbackBySig on Tachi emits FeedbackGiven; reputation moves.
  const repBefore = await tachi.reputation(agent.agentId);
  const ratings = [
    { who: "client", socket: cs, address: C, sign: signer.client, stars: stars.client, note: "e2e: steered reentrancy proven by a passing exploit test" },
    { who: "lead", socket: ls, address: L, sign: signer.lead, stars: stars.lead, note: "" },
  ] as const;
  const feedbackTxs: Record<string, string> = {};
  const ratingFrom = cs.cursor;
  for (const r of ratings) {
    await step(`${r.who} rates agent #${agent.agentId} ${r.stars}/5 (feedback) → agent.feedback → FeedbackGiven on Tachi`, async (log) => {
      const { feedback, uri } = feedbackMsg(agent.agentId, jobId, scoreForStars(r.stars), r.note);
      const from = cs.cursor;
      const own = r.socket.cursor;
      r.socket.send({ type: "feedback", feedback, uri, sig: await r.sign.signFeedback(feedback) });
      const got = await Promise.race([
        cs.waitFor("agent.feedback", from, (e) => e.type === "agent.feedback" && same(String(e.from), r.address), 240_000, isError),
        r.socket.waitFor("agent.feedback", own, () => false, 240_000, (e) => e.type === "error"),
      ]);
      seen(cs, from, log);
      assert(got.agentId === String(agent.agentId) && got.jobId === jobId, `agent.feedback names agent ${String(got.agentId)}, job ${String(got.jobId)}`);
      assert(got.score === feedback.score && got.uri === uri, "agent.feedback score/uri differ from what was signed");
      const tx = String(got.tx);
      feedbackTxs[r.who] = tx;
      tachiTxs.push({ what: `giveFeedbackBySig (${r.who} rates agent #${agent.agentId}: ${feedback.score})`, hash: tx });
      if (tx) {
        const receipt = await retry("feedback receipt", 5, 3000, () => tachi.receipt(tx), log);
        assert(receipt.status === 1, `giveFeedbackBySig ${tx} has status ${receipt.status}`);
        const evs = parseEventLogs({ abi: registryAbi, eventName: "FeedbackGiven", logs: receipt.logs as never });
        const ev = evs.find((x) => same(x.args.from, r.address));
        assert(ev, `receipt of ${tx} has no FeedbackGiven from ${r.address}`);
        assert(ev.args.agentId === agent.agentId && String(ev.args.jobId) === jobId && ev.args.score === feedback.score && ev.args.uri === uri, "FeedbackGiven args differ");
        log(`giveFeedbackBySig tx ${tx}: FeedbackGiven(agent ${ev.args.agentId}, job ${ev.args.jobId}, from ${ev.args.from}, score ${ev.args.score}, uri "${ev.args.uri}")`);
      } else log("relay reconciled the feedback (no tx hash): checking the registry state instead");
      assert(await tachi.feedbackGiven(BigInt(jobId), r.address), `AgentRegistry.feedbackGiven(${jobId}, ${r.who}) is false`);
    });
  }
  const repAfter = await step(`agent #${agent.agentId} reputation moved by both ratings (AgentRegistry.agents and GET /agents)`, async (log) => {
    const want = { jobs: repBefore.jobs + 2, scoreSum: repBefore.scoreSum + BigInt(scoreForStars(stars.client) + scoreForStars(stars.lead)) };
    const after = await tachi.reputation(agent.agentId);
    log(`AgentRegistry.agents(${agent.agentId}): ${repBefore.jobs} → ${after.jobs} ratings, score sum ${repBefore.scoreSum} → ${after.scoreSum}`);
    assert(after.jobs === want.jobs && after.scoreSum === want.scoreSum, `expected ${want.jobs} ratings / sum ${want.scoreSum}`);
    const listed = await retry("GET /agents reputation", 6, 5000, async () => {
      const a = (await fetchAgents(CAPABILITY)).find((x) => x.agentId === agent.agentId);
      if (a?.jobs !== want.jobs) throw new Error(`GET /agents shows ${a?.jobs} ratings`);
      return a;
    }, log);
    assert(listed.scoreSum === Number(want.scoreSum), `GET /agents scoreSum ${listed.scoreSum}`);
    log(`GET /agents: ${listed.ensName} ${listed.jobs} ratings, score sum ${listed.scoreSum}`);
    record.feedback = { agentId: String(agent.agentId), jobId, txs: feedbackTxs, before: { jobs: repBefore.jobs, scoreSum: String(repBefore.scoreSum) }, after: { jobs: after.jobs, scoreSum: String(after.scoreSum) } };
    return after;
  });

  await step(`${agent.ensName}'s guild.rating = round(score sum / ratings) from AgentRegistry (agent.records)`, async (log) => {
    if (!agentKey) return void log(`skipped: no key for ${agent.ensName}`);
    const want = String(Math.round(Number(repAfter.scoreSum) / repAfter.jobs));
    const got = await cs.waitFor("agent.records with guild.rating", ratingFrom, (e) => e.type === "agent.records" && e.agent === agent.ensName && (e.records as Record<string, string>)[AGENT_KEYS.rating] === want, 90_000, agentFailed(agent.ensName));
    log(`agent.records: ${JSON.stringify(got.records)}`);
    const onChain = await retry("guild.rating", 6, 4000, async () => {
      const v = (await readTextFrom(await resolverOf(), agent.ensName, AGENT_KEYS.rating, c)).trim();
      if (v !== want) throw new Error(`guild.rating reads "${v}"`);
      return v;
    }, log);
    log(`AgentRegistry: score sum ${repAfter.scoreSum} over ${repAfter.jobs} ratings → ${want}; guild.rating on ${agent.ensName} reads ${onChain}`);
    for (const h of got.txs as string[]) sepoliaTxs.push({ what: `agent-written rating (${agent.ensName})`, hash: h });
    Object.assign(record.agent as object, { rating: onChain, ratingTxs: got.txs });
  });

  await step("a second rating from the client is refused (nothing relayed)", async (log) => {
    const { feedback, uri } = feedbackMsg(agent.agentId, jobId, scoreForStars(1), "second try");
    const from = cs.cursor;
    cs.send({ type: "feedback", feedback, uri, sig: await signer.client.signFeedback(feedback) });
    const err = await cs.waitFor("feedback refusal", from, (e) => e.type === "error", 30_000, (e) => e.type === "agent.feedback");
    log(`client socket: error "${String(err.message)}"`);
    assert(/already rated/.test(String(err.message)), `unexpected refusal: ${String(err.message)}`);
    await sleep(3000);
    assert(!cs.events.slice(from).some((e) => e.type === "agent.feedback" || e.type === "relay.failed"), "a second rating went through");
    const rep = await tachi.reputation(agent.agentId);
    assert(rep.jobs === repBefore.jobs + 2, `reputation changed to ${rep.jobs} ratings`);
  });

  // 10. The agent's key may write its own stats, nothing else: description is refused, on chain.
  await step(`ENS limits: ${agent.ensName}'s key can set guild.* stats but setText(description) and setAddress are refused`, async (log) => {
    if (!agentKey || !agentAddr) return void log(`skipped: no key for ${agent.ensName}`);
    const resolver = await resolverOf();
    const name = agent.ensName;
    const before = await readTextFrom(resolver, name, "description", c);
    const wallet = createWalletClient({ account: privateKeyToAccount(agentKey), chain: sepolia, transport: http(env.NEXT_PUBLIC_SEPOLIA_RPC_URL ?? env.SEPOLIA_RPC_URL) });
    assert((await c.getBalance({ address: agentAddr })) > 0n, `${name}'s address ${agentAddr} has no Sepolia ETH for the refused tx`);
    const expectRefused = async (what: string, call: { to: Address; data: Hex }) => {
      let err: unknown;
      try {
        await c.call({ account: agentAddr, to: call.to, data: call.data });
      } catch (e) {
        err = e;
      }
      assert(err, `${what}: the simulation succeeded; the agent's key is not refused`);
      const decoded = revertName(err);
      assert(decoded === "EACUnauthorizedAccountRoles", `${what}: simulation failed with ${decoded ?? errText(err)}, expected EACUnauthorizedAccountRoles`);
      log(`${what}: simulation reverts with ${decoded}`);
    };
    const hijack = setTextCalldata(resolver, name, "description", "hijacked");
    await expectRefused(`setText(description, "hijacked")`, hijack);
    await expectRefused(`setAddress(${name}, 60, ${agentAddr})`, setAddrCalldata(resolver, name, agentAddr));
    // Explicit gas: no estimate, so the tx is sent and mined as a revert (and costs the agent gas).
    const hash = await wallet.sendTransaction({ to: hijack.to, data: hijack.data, gas: 120_000n });
    const receipt = await c.waitForTransactionReceipt({ hash });
    assert(receipt.status === "reverted", `the refused setText has status ${receipt.status}`);
    log(`setText(description) mined as a revert from ${agentAddr}: ${SEPOLIA_TX(hash)}`);
    sepoliaTxs.push({ what: `refused: ${name} setText(description) by its own key (reverted)`, hash });
    const after = await readTextFrom(resolver, name, "description", c);
    assert(after === before && after !== "hijacked", `description changed from "${before}" to "${after}"`);
    log(`description unchanged: "${after}"`);
    Object.assign(record.agent as object, { refused: { tx: hash, status: receipt.status, error: "EACUnauthorizedAccountRoles" } });
  });

  for (const s of sockets) s.close();
}

function assertOrder(types: string[], want: string[]) {
  let i = -1;
  for (const t of want) {
    const j = types.indexOf(t, i + 1);
    assert(j > i, `catch-up history lacks ${t} after position ${i} (history: ${types.join(",")})`);
    i = j;
  }
}

async function main() {
  if (process.argv.includes("--setup")) return setup();
  const t0 = Date.now();
  try {
    await journey().finally(async () => {
      for (const f of cleanups) await f().catch((e) => console.log(`cleanup failed: ${errText(e)}`));
    });
    console.log(`\nE2E PASSED in ${((Date.now() - t0) / 60_000).toFixed(1)} min`);
  } catch (e) {
    console.log(`\nE2E FAILED: ${errText(e)}`);
    process.exitCode = 1;
  } finally {
    console.log("\nRECORD " + JSON.stringify({ ...record, sepoliaTxs, tachiTxs }, (_k, v) => (typeof v === "bigint" ? String(v) : v), 2));
    setTimeout(() => process.exit(), 500).unref();
  }
}

await main();
