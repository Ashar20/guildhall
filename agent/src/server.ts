/**
 * Guildhall room server entrypoint: wires the real ENS client and the persistent room store.
 * Routes and checks live in room-server.ts (importable by tests without starting a listener).
 */
import { ensClient } from "@guildhall/ens";
import { createStore, ROOM_STORE_FILE } from "./store.js";
import { createRoomServer } from "./room-server.js";

const PORT = Number(process.env.PORT ?? 8787);
const CHAIN_ID = Number(process.env.STEER_CHAIN_ID ?? 11155111); // Sepolia: where identities live

const store = createStore(ROOM_STORE_FILE);
await store.load();
const server = createRoomServer({ ens: ensClient(), store, chainId: CHAIN_ID });
const port = await server.listen(PORT);
console.log(`Guildhall room server on :${port} (rooms in ${ROOM_STORE_FILE})`);
