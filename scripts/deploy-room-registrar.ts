/**
 * Room issuance on Sepolia (idempotent: re-running skips what is done; Task 13's seed can call it again).
 *
 *   npm run deploy:room-registrar
 *
 * 1. make ROOMS_PARENT (rooms.guildhall.eth) a parent: mint it under guildhall.eth, deploy its
 *    UserRegistry (deployer = ALL_ROLES) and setSubregistry, unless done
 * 2. deploy contracts/src/RoomRegistrar.sol (skipped if ROOM_REGISTRAR_ADDRESS already points at the same
 *    registry/resolver/parent); the address goes into .env at once
 * 3. grant it ROLE_REGISTRAR on the rooms registry and ROLE_SET_TEXT on the deployer's PermissionedResolver
 * 4. ROOM_REGISTRAR_ADDRESS and NEXT_PUBLIC_ROOM_REGISTRAR in .env
 */
import { ROLE_SET_TEXT } from "../packages/ens/src/v2.js";
import { deployRegistrar, deployer, deployerResolver, ensureSubregistry } from "./lib/registrar-deploy.js";

const ROOMS_PARENT = process.env.ROOMS_PARENT ?? "rooms.guildhall.eth";
const d = deployer();
const resolver = await deployerResolver(d.pub, d.account.address);
const registry = await ensureSubregistry(d.pub, d.send, d.account.address, ROOMS_PARENT, resolver);

await deployRegistrar(d, {
  contract: "RoomRegistrar",
  envKeys: ["ROOM_REGISTRAR_ADDRESS", "NEXT_PUBLIC_ROOM_REGISTRAR"],
  registry,
  resolver,
  parent: ROOMS_PARENT,
  resolverRoles: ROLE_SET_TEXT,
});
