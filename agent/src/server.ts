/**
 * Guildhall room server entrypoint: wires the real ENS client and the persistent room store.
 * Routes and checks live in room-server.ts (importable by tests without starting a listener).
 */
import { getAddress, isAddress } from "viem";
import { ensClient } from "@guildhall/ens";
import { SEPOLIA_CHAIN_ID, TACHI_SALT } from "@guildhall/steer";
import { createStore, ROOM_STORE_FILE } from "./store.js";
import { createRoomServer } from "./room-server.js";

const PORT = Number(process.env.PORT ?? 8787);
const CHAIN_ID = Number(process.env.STEER_CHAIN_ID ?? 11155111); // Sepolia: where identities live

// GuildEscrowRelay on Tachi: the EIP-712 verifyingContract for escrow signatures (users sign with Sepolia wallets).
const RELAY_ADDRESS = process.env.ESCROW_RELAY_ADDRESS;
if (RELAY_ADDRESS && !isAddress(RELAY_ADDRESS)) throw new Error(`ESCROW_RELAY_ADDRESS is not an address: ${RELAY_ADDRESS}`);
const escrow = RELAY_ADDRESS ? { relay: getAddress(RELAY_ADDRESS), salt: TACHI_SALT, chainId: SEPOLIA_CHAIN_ID } : undefined;

const store = createStore(ROOM_STORE_FILE);
await store.load();
// relay (Tachi) and scores (Sepolia guild.score) are wired once the Tachi and ENSv2 spikes land
// (plan Tasks 1-2). Until then escrow flows reply relay.failed { reason: "unavailable" }.
const server = createRoomServer({ ens: ensClient(), store, chainId: CHAIN_ID, escrow });
const port = await server.listen(PORT);
console.log(`Guildhall room server on :${port} (rooms in ${ROOM_STORE_FILE}; escrow relay ${RELAY_ADDRESS ?? "not configured"})`);
