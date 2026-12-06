/**
 * Guildhall room server entrypoint: wires the real ENS client, the persistent room store, the
 * escrow relay (Tachi) and the score writer (Sepolia). Routes and checks live in room-server.ts
 * (importable by tests without starting a listener).
 *
 * Relay: TACHI_RPC_URL + TACHI_RELAY_KEY + ESCROW_RELAY_ADDRESS + CREDIT_ATTESTOR_KEY → tachiRelay. CREDIT_ATTESTOR_KEY's
 * address is GuildEscrowRelay.attestor: it co-signs each credit after the server's finding checks.
 * Scores: SCORER_KEY + SEPOLIA_RPC_URL → ensScores. SCORER_KEY is a wallet that only holds
 * ROLE_SET_TEXT on the platform resolver (scripts/setup-scorer.ts); the server never reads DEPLOYER_KEY.
 * Agents: TACHI_RPC_URL + AGENT_REGISTRY_ADDRESS + AGENT_REGISTRY_FROM_HEIGHT → AgentRegistered logs; the same
 * AGENT_REGISTRY_ADDRESS is the EIP-712 verifyingContract of agent feedback, which the relay submits
 * (giveFeedbackBySig) and whose totals GET /agents reads.
 * Fleet account: FLEET_ACCOUNT_ADDRESS + FLEET_BOT_ADDRESS → GET /fleet/account; + BLOX_BROADCASTER_KEY → the owner relay
 * (owner-relay.ts) submits the owner's browser-signed approve/cancel. The owner key (DEPLOYER_KEY) is never read here.
 * LLM: ANTHROPIC_API_KEY.
 * Startup fails unless all of these are set (config.ts); ALLOW_FAKE=1 (tests, local dev) swaps the
 * missing ones for in-memory fakes and says so. ADMIN_TOKEN enables POST /jobs; STEER_INTERVAL_MS sets
 * the per-member steer rate limit (default 30 s).
 * Devices: DEVICE_KEEPER_ADDRESS (+ PASSKEY_RP_ID, PASSKEY_ORIGINS) enables device passes and session-key
 * steers (config.ts deviceConfig); device lists are cached 60 s, device records are read fresh (room-server.ts deviceDeps), and
 * DEVICE_ACTIVATION_DELAY_S (900) is how long after being added a device can start a session; DEVICE_REMOVAL_COOLDOWN_S (86400) how long
 * a cert name's wallet steers stay refused after its last device is removed.
 * DeviceKeeper's DeviceAdded/DeviceRemoved events are watched (deviceKeeperWatcher, ~4 s polling) so changes apply at once.
 */
import { existsSync } from "node:fs";
import { createWalletClient, getAddress, http, isAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { TachiClient } from "@tachibtc/tachi-sdk-ts";
import { ensClient, listDevices, readDevice } from "@guildhall/ens";
import { SEPOLIA_CHAIN_ID, TACHI_SALT } from "@guildhall/steer";
import { createStore, defaultStoreBackend } from "./store.js";
import { createRoomServer, deviceDeps, deviceKeeperWatcher } from "./room-server.js";
import { forgeSandboxMode } from "./forge.js";
import { fakeRelay, type EscrowRelay } from "./relay.js";
import { tachiRelay } from "./tachi-relay.js";
import { ensScores, fakeScores, type ScoreWriter } from "./scores.js";
import { agentDirectory, tachiLogSource, type AgentDirectory } from "./agents.js";
import { AGENT_KEYS_FILE, agentAddress, assertKeyStoreEncrypted, loadAgentKeys } from "./agent-keys.js";
import { ensAgentRecords, type AgentRecordWriter } from "./agent-records.js";
import { fleetAccountReader, type FleetAccountView } from "./fleet-account.js";
import { broadcasterSender, ownerRelay as makeOwnerRelay, ownerRelayChain, type OwnerRelay } from "./owner-relay.js";
import { UNUSED_SECRETS, checkConfig, deviceConfig, keyStoreMustBeEncrypted } from "./config.js";
import type { RoomServerDeps } from "./room-server.js";

const PORT = Number(process.env.PORT ?? 8787);
const CHAIN_ID = Number(process.env.STEER_CHAIN_ID ?? 11155111); // Sepolia: where identities live
const env = process.env;

// Keys in a shared .env that this process never needs: drop them before anything else runs.
for (const k of Object.keys(env)) {
  if (UNUSED_SECRETS.test(k)) {
    delete env[k];
    console.warn(`${k} is not used by the room server; removed from its environment (give the server only its own variables, see docs/DEPLOY.md)`);
  }
}
const config = checkConfig(env);

/** A 32-byte hex secret, 0x optional. Checked here so a malformed key never reaches an error message. */
function secret(name: string): Hex {
  const v = env[name]!.trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} must be a 32-byte hex key`);
  return `0x${v}`;
}

// GuildEscrowRelay on Tachi: the EIP-712 verifyingContract for escrow signatures (users sign with Sepolia wallets).
const RELAY_ADDRESS = env.ESCROW_RELAY_ADDRESS;
if (RELAY_ADDRESS && !isAddress(RELAY_ADDRESS)) throw new Error(`ESCROW_RELAY_ADDRESS is not an address: ${RELAY_ADDRESS}`);
const escrow = RELAY_ADDRESS ? { relay: getAddress(RELAY_ADDRESS), salt: TACHI_SALT, chainId: SEPOLIA_CHAIN_ID } : undefined;

// AgentRegistry on Tachi: discovery logs, and the EIP-712 verifyingContract for agent feedback.
const REGISTRY_ADDRESS = env.AGENT_REGISTRY_ADDRESS?.trim();
if (REGISTRY_ADDRESS && !isAddress(REGISTRY_ADDRESS)) throw new Error(`AGENT_REGISTRY_ADDRESS is not an address: ${REGISTRY_ADDRESS}`);
const registry = REGISTRY_ADDRESS ? { address: getAddress(REGISTRY_ADDRESS), salt: TACHI_SALT, chainId: SEPOLIA_CHAIN_ID } : undefined;

const ens = ensClient();

let relay: EscrowRelay;
const relayMissing = config.missing.relay;
if (relayMissing.length === 0) {
  const real = tachiRelay({
    client: new TachiClient({ baseUrl: env.TACHI_RPC_URL! }),
    key: secret("TACHI_RELAY_KEY"),
    attestorKey: secret("CREDIT_ATTESTOR_KEY"),
    relay: escrow!.relay,
    registry: registry?.address,
  });
  relay = real;
  console.log(`escrow relay: Tachi (${env.TACHI_RPC_URL}), relay ${escrow!.relay}, registry ${registry?.address ?? "none (feedback unavailable)"}, sender ${real.sender}, credit attestor ${real.attestor}`);
  // A relay deployed for another attestor reverts every credit (BadSig): say so at startup, not at the first credit.
  real.attestorOnChain().then(
    (onChain) => {
      if (onChain.toLowerCase() !== real.attestor.toLowerCase()) {
        console.error(`CREDIT_ATTESTOR_KEY is ${real.attestor} but GuildEscrowRelay.attestor is ${onChain}: credits will revert (redeploy with npm run seed, or set the matching key)`);
      }
    },
    (e) => console.warn(`could not read GuildEscrowRelay.attestor: ${e instanceof Error ? e.message : String(e)}`),
  );
} else {
  relay = fakeRelay();
  console.warn(`escrow relay: FAKE (ALLOW_FAKE=1), in-memory, nothing reaches Tachi (missing ${relayMissing.join(", ")})`);
}

let scores: ScoreWriter;
const scoresMissing = config.missing.scores;
if (scoresMissing.length === 0) {
  const account = privateKeyToAccount(secret("SCORER_KEY"));
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
  // The last-written score floor (1 h) lives in the room store; `store` is loaded before any add, and the floor is
  // saved by the save that the score.updated broadcast right after add() triggers.
  scores = ensScores({ client: ens, wallet, memory: { get: (n) => store.scoreWritten(n), set: (n, v) => store.setScoreWritten(n, v) } });
  console.log(`scores: guild.score on Sepolia, written by ${account.address}`);
} else {
  scores = fakeScores();
  console.warn(`scores: FAKE (ALLOW_FAKE=1), in-memory, guild.score is not written (missing ${scoresMissing.join(", ")})`);
}

let agents: AgentDirectory | undefined;
const agentsMissing = config.missing.agents;
if (agentsMissing.length === 0) {
  const fromHeight = Number(env.AGENT_REGISTRY_FROM_HEIGHT);
  if (!Number.isInteger(fromHeight) || fromHeight < 1) throw new Error("AGENT_REGISTRY_FROM_HEIGHT must be a positive integer (the registry's deploy height)");
  agents = agentDirectory({ source: tachiLogSource(env.TACHI_RPC_URL!), registry: registry!.address, fromHeight });
  console.log(`agents: AgentRegistry ${registry!.address} on Tachi, logs from height ${fromHeight}`);
} else {
  console.warn(`agents: none (ALLOW_FAKE=1), GET /agents returns [] (missing ${agentsMissing.join(", ")})`);
}
if (config.missing.llm.length) console.warn("agent LLM: ANTHROPIC_API_KEY missing (ALLOW_FAKE=1): audits and steers will fail with agent.error");

// Outside ALLOW_FAKE the agent key store must be encrypted at rest (AGENT_KEYS_PASSPHRASE; npm run keys:encrypt),
// when there is one (the file exists or a passphrase is set); a server with no fleet keys starts without it.
if (keyStoreMustBeEncrypted(env, existsSync(AGENT_KEYS_FILE))) await assertKeyStoreEncrypted();

// Always built: a key store written after startup (seed, or a fleet spawn) is re-read on a lookup miss.
let initialKeys = {};
try {
  initialKeys = await loadAgentKeys();
} catch (e) {
  console.warn(`agent records: ${(e as Error).message}; starting with no keys`);
}
const agentRecords: AgentRecordWriter = ensAgentRecords({ client: ens, keys: initialKeys, keysFile: AGENT_KEYS_FILE, rpcUrl: env.SEPOLIA_RPC_URL });
const keyNames = Object.keys(initialKeys);
console.log(`agent records: ${keyNames.length} agent key(s) in ${AGENT_KEYS_FILE}${keyNames.length ? ` (${keyNames.join(", ")})` : ""}, re-read on a miss; agents write guild.jobs/findings/rating on Sepolia`);

const adminToken = env.ADMIN_TOKEN?.trim() || undefined;
console.log(adminToken ? "POST /jobs: enabled (ADMIN_TOKEN)" : "POST /jobs: disabled (no ADMIN_TOKEN)");
const steerIntervalMs = env.STEER_INTERVAL_MS ? Number(env.STEER_INTERVAL_MS) : undefined;
if (steerIntervalMs !== undefined && !(Number.isFinite(steerIntervalMs) && steerIntervalMs >= 0)) throw new Error("STEER_INTERVAL_MS must be a number of milliseconds");

// Optional: the Bloxchain account governing the fleet (GET /fleet/account). Needs the account and the fleet bot's address.
let fleetAccount: (() => Promise<FleetAccountView>) | undefined;
let ownerRelay: OwnerRelay | undefined;
const FLEET_ACCOUNT = env.FLEET_ACCOUNT_ADDRESS?.trim();
const FLEET_BOT = env.FLEET_BOT_ADDRESS?.trim();
if (FLEET_ACCOUNT && FLEET_BOT) {
  if (!isAddress(FLEET_ACCOUNT)) throw new Error(`FLEET_ACCOUNT_ADDRESS is not an address: ${FLEET_ACCOUNT}`);
  if (!isAddress(FLEET_BOT)) throw new Error(`FLEET_BOT_ADDRESS is not an address: ${FLEET_BOT}`);
  const address = getAddress(FLEET_ACCOUNT), bot = getAddress(FLEET_BOT);
  // BLOX_BROADCASTER_KEY: relays the owner's browser-signed approve/cancel (owner-relay.ts); the owner key stays in the owner's wallet.
  const broadcaster = env.BLOX_BROADCASTER_KEY?.trim() ? privateKeyToAccount(secret("BLOX_BROADCASTER_KEY")) : undefined;
  // children from the key store (re-read, so a fresh spawn counts): a setup request is "planned" only if it is exactly theirs
  const children = async () => Object.entries(await loadAgentKeys()).map(([name, e]) => ({ name, agent: agentAddress(e.key) }));
  fleetAccount = fleetAccountReader({ client: ens, address, bot, ownerRelay: !!broadcaster, children });
  ownerRelay = makeOwnerRelay({
    account: address, chainId: SEPOLIA_CHAIN_ID, chain: ownerRelayChain({ client: ens, address, bot }),
    send: broadcaster && broadcasterSender({ client: ens, address, wallet: createWalletClient({ account: broadcaster, chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) }) }),
  });
  console.log(`fleet account: ${address} on Sepolia, read as the fleet bot ${bot}`);
  console.log(broadcaster ? `owner relay: on, broadcaster ${broadcaster.address} relays owner-signed approvals` : "owner relay: off, POST /fleet/account/meta-tx is 503 (set BLOX_BROADCASTER_KEY)");
} else {
  console.log(`fleet account: none, GET /fleet/account is 404 (set FLEET_ACCOUNT_ADDRESS and FLEET_BOT_ADDRESS)`);
}

const secondsEnv = (name: string): number | undefined => {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!(Number.isFinite(n) && n >= 0)) throw new Error(`${name} must be a number of seconds`);
  return n;
};
const deviceActivationDelayS = secondsEnv("DEVICE_ACTIVATION_DELAY_S");
const deviceRemovalCooldownS = secondsEnv("DEVICE_REMOVAL_COOLDOWN_S");

// Optional: steer devices (DeviceKeeper). Without it, every steerer steers with their wallet.
let devices: RoomServerDeps["devices"];
let deviceEvents: RoomServerDeps["deviceEvents"];
const deviceCfg = deviceConfig(env);
if (deviceCfg) {
  const keeper = getAddress(deviceCfg.keeper);
  devices = deviceDeps(
    { list: (certName) => listDevices(ens, keeper, certName), read: (device, certName) => readDevice(ens, keeper, device, certName) },
    deviceCfg.rpId,
    deviceCfg.origins,
  );
  deviceEvents = deviceKeeperWatcher(ens, keeper); // DeviceAdded/DeviceRemoved, polled every 4 s; the 60 s re-check stays as a fallback
  console.log(`devices: DeviceKeeper ${keeper} on Sepolia, passkeys for ${deviceCfg.rpId} from ${deviceCfg.origins.join(", ")}, events watched`);
} else {
  console.log("devices: none, every steerer steers with their wallet (set DEVICE_KEEPER_ADDRESS)");
}

const store = createStore(defaultStoreBackend());
await store.load();
const server = createRoomServer({ ens, store, chainId: CHAIN_ID, escrow, registry, relay, scores, agents, agentRecords, fleetAccount, ownerRelay, adminToken, steerIntervalMs, devices, deviceEvents, deviceActivationDelayS, deviceRemovalCooldownS });
console.log(`forge sandbox: ${forgeSandboxMode()}`);
const port = await server.listen(PORT);
console.log(`Guildhall room server on :${port} (rooms in ${store.describe}; escrow relay ${RELAY_ADDRESS ?? "not configured"})`);
