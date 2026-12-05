/**
 * Deploy CertRegistrar on Sepolia and give it the roles it needs (idempotent: re-running skips what is done).
 *
 *   npm run deploy:cert-registrar
 *
 * 1. deploy contracts/src/CertRegistrar.sol (skipped if CERT_REGISTRAR_ADDRESS has code and points at
 *    the same registry/resolver/parent); the address goes into .env at once
 * 2. grant it ROLE_REGISTRAR on CERT_PARENT's UserRegistry
 * 3. grant it ROLE_SET_TEXT | ROLE_SET_ADDRESS on the deployer's PermissionedResolver (the resolver the
 *    cert names point at, and the one the score writer writes)
 * 4. CERT_REGISTRAR_ADDRESS and NEXT_PUBLIC_CERT_REGISTRAR in .env
 *
 * Note: the live deployment predates the "--" label rule (SubnameLabels.valid); its source changed, not
 * its address. Redeploying would take another EAC slot on each of registry and resolver.
 */
import { isAddressEqual, zeroAddress } from "viem";
import { ENS_V2, ROLE_SET_ADDRESS, ROLE_SET_TEXT, registryAbi } from "../packages/ens/src/v2.js";
import { deployRegistrar, deployer, deployerResolver } from "./lib/registrar-deploy.js";

const CERT_PARENT = process.env.CERT_PARENT ?? "certified.guildhall.eth";
const d = deployer();
const holder = await ENS_V2.rootRegistryOf(CERT_PARENT, d.pub);
const registry = await d.pub.readContract({ address: holder, abi: registryAbi, functionName: "getSubregistry", args: [CERT_PARENT.split(".")[0]!] });
if (isAddressEqual(registry, zeroAddress)) throw new Error(`${CERT_PARENT} has no subregistry`);

await deployRegistrar(d, {
  contract: "CertRegistrar",
  envKeys: ["CERT_REGISTRAR_ADDRESS", "NEXT_PUBLIC_CERT_REGISTRAR"],
  registry,
  resolver: await deployerResolver(d.pub, d.account.address),
  parent: CERT_PARENT,
  resolverRoles: ROLE_SET_TEXT | ROLE_SET_ADDRESS,
});
