/**
 * Guildhall room server entrypoint: wires the real ENS client, the persistent room store, the
 * escrow relay (Tachi) and the score writer (Sepolia). Routes and checks live in room-server.ts
 * (importable by tests without starting a listener).
 *
 * Relay: TACHI_RPC_URL + TACHI_RELAY_KEY + ESCROW_RELAY_ADDRESS → tachiRelay, else fakeRelay.
 * Scores: DEPLOYER_KEY + SEPOLIA_RPC_URL → ensScores, else fakeScores.
 * The fakes keep local runs working before the contracts are deployed; startup says which is live.
 * Without ESCROW_RELAY_ADDRESS drafts get 503 and escrow flows reply relay.failed { unavailable }.
 */
import { createWalletClient, getAddress, http, isAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { TachiClient } from "@tachibtc/tachi-sdk-ts";
import { ensClient } from "@guildhall/ens";
import { SEPOLIA_CHAIN_ID, TACHI_SALT } from "@guildhall/steer";
import { createStore, ROOM_STORE_FILE } from "./store.js";
import { createRoomServer } from "./room-server.js";
import { fakeRelay, type EscrowRelay } from "./relay.js";
import { tachiRelay } from "./tachi-relay.js";
import { ensScores, fakeScores, type ScoreWriter } from "./scores.js";

const PORT = Number(process.env.PORT ?? 8787);
const CHAIN_ID = Number(process.env.STEER_CHAIN_ID ?? 11155111); // Sepolia: where identities live
const env = process.env;

/** A 32-byte hex secret, 0x optional. Checked here so a malformed key never reaches an error message. */
function secret(name: string): Hex {
  const v = env[name]!.trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} must be a 32-byte hex key`);
  return `0x${v}`;
}
const missing = (...keys: string[]) => keys.filter((k) => !env[k]);

// GuildEscrowRelay on Tachi: the EIP-712 verifyingContract for escrow signatures (users sign with Sepolia wallets).
const RELAY_ADDRESS = env.ESCROW_RELAY_ADDRESS;
if (RELAY_ADDRESS && !isAddress(RELAY_ADDRESS)) throw new Error(`ESCROW_RELAY_ADDRESS is not an address: ${RELAY_ADDRESS}`);
const escrow = RELAY_ADDRESS ? { relay: getAddress(RELAY_ADDRESS), salt: TACHI_SALT, chainId: SEPOLIA_CHAIN_ID } : undefined;

const ens = ensClient();

let relay: EscrowRelay;
const relayMissing = missing("TACHI_RPC_URL", "TACHI_RELAY_KEY", "ESCROW_RELAY_ADDRESS");
if (relayMissing.length === 0) {
  const real = tachiRelay({ client: new TachiClient({ baseUrl: env.TACHI_RPC_URL! }), key: secret("TACHI_RELAY_KEY"), relay: escrow!.relay });
  relay = real;
  console.log(`escrow relay: Tachi (${env.TACHI_RPC_URL}), relay ${escrow!.relay}, sender ${real.sender}`);
} else {
  relay = fakeRelay();
  console.warn(`escrow relay: FAKE, in-memory, nothing reaches Tachi (missing ${relayMissing.join(", ")})`);
}

let scores: ScoreWriter;
const scoresMissing = missing("DEPLOYER_KEY", "SEPOLIA_RPC_URL");
if (scoresMissing.length === 0) {
  const account = privateKeyToAccount(secret("DEPLOYER_KEY"));
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
  scores = ensScores({ client: ens, wallet });
  console.log(`scores: guild.score on Sepolia, written by ${account.address}`);
} else {
  scores = fakeScores();
  console.warn(`scores: FAKE, in-memory, guild.score is not written (missing ${scoresMissing.join(", ")})`);
}

const store = createStore(ROOM_STORE_FILE);
await store.load();
const server = createRoomServer({ ens, store, chainId: CHAIN_ID, escrow, relay, scores });
const port = await server.listen(PORT);
console.log(`Guildhall room server on :${port} (rooms in ${ROOM_STORE_FILE}; escrow relay ${RELAY_ADDRESS ?? "not configured"})`);
