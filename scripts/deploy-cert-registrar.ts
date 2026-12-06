/**
 * Deploy CertRegistrar on Sepolia (one cert name per wallet), import the old registrar's holders, and
 * swap the roles over (idempotent: re-running skips what is done).
 *
 *   npm run deploy:cert-registrar
 *
 * 1. remember the OLD registrar (CERT_REGISTRAR_ADDRESS when it is a pre-`isSealed` deployment) as
 *    OLD_CERT_REGISTRAR_ADDRESS in .env, so a crash can't lose it
 * 2. deploy contracts/src/CertRegistrar.sol (skipped if CERT_REGISTRAR_ADDRESS is the new version with the
 *    same registry/resolver/parent); the address goes into .env at once
 * 3. FIRST of all (before deploying), REVOKE the old registrar's ROLE_REGISTRAR and ROLE_SET_TEXT |
 *    ROLE_SET_ADDRESS, so nobody can mint through it while the snapshot is taken (and a rerun after a crash
 *    sees the same, final, set of holders). Minting pauses until the new one is granted.
 * 4. before the new one gets any role: read ALL of the old registrar's Registered events, preload each owner
 *    (a label since unregistered still counts, so a revoked wallet can't mint again; a label now owned by
 *    someone else is skipped; one label per wallet), in chunks, then seal
 * 5. grant the new one ROLE_REGISTRAR on CERT_PARENT's UserRegistry and ROLE_SET_TEXT | ROLE_SET_ADDRESS on
 *    the deployer's PermissionedResolver
 * 6. CERT_REGISTRAR_ADDRESS and NEXT_PUBLIC_CERT_REGISTRAR in .env; OLD_CERT_REGISTRAR_ADDRESS is cleared
 *
 * Wallets that held several labels at the old registrar are preloaded with one (a still-owned one if any).
 * Set CERT_REGISTRAR_FROM_BLOCK to skip the search for the old registrar's deployment block.
 */
import { encodeFunctionData, getAddress, isAddress, isAddressEqual, parseAbiItem, zeroAddress, type Address } from "viem";
import {
  ENS_V2,
  ROLE_REGISTRAR,
  ROLE_SET_ADDRESS,
  ROLE_SET_TEXT,
  certRegistrarAbi,
  registryAbi,
  resolverAbi,
  revokeRegistrarCalldata,
  revokeResolverRolesCalldata,
} from "../packages/ens/src/v2.js";
import { deployRegistrar, deployer, deployerResolver, writeEnv } from "./lib/registrar-deploy.js";
import { pickHolders, type CertEvent } from "./lib/cert-snapshot.js";

const CERT_PARENT = process.env.CERT_PARENT ?? "certified.guildhall.eth";
const RESOLVER_ROLES = ROLE_SET_TEXT | ROLE_SET_ADDRESS;
const CHUNK = 40;
const LOG_RANGE = 10_000n;
const d = deployer();
const { pub, send } = d;
const holder = await ENS_V2.rootRegistryOf(CERT_PARENT, pub);
const registry = await pub.readContract({ address: holder, abi: registryAbi, functionName: "getSubregistry", args: [CERT_PARENT.split(".")[0]!] });
if (isAddressEqual(registry, zeroAddress)) throw new Error(`${CERT_PARENT} has no subregistry`);
const resolver = await deployerResolver(pub, d.account.address);

const isNewVersion = async (a: Address) => {
  try {
    await pub.readContract({ address: a, abi: certRegistrarAbi, functionName: "isSealed" });
    return true;
  } catch {
    return false;
  }
};

// 1. the old registrar
let old: Address | null = null;
const savedOld = process.env.OLD_CERT_REGISTRAR_ADDRESS;
const current = process.env.CERT_REGISTRAR_ADDRESS;
if (savedOld && isAddress(savedOld)) old = getAddress(savedOld);
else if (current && isAddress(current) && (await pub.getCode({ address: current })) && !(await isNewVersion(getAddress(current)))) old = getAddress(current);
if (old) {
  writeEnv({ OLD_CERT_REGISTRAR_ADDRESS: old });
  console.log(`old CertRegistrar: ${old}`);
} else console.log("no old CertRegistrar to import or revoke");

/** First block at which `a` has code (binary search; needs an archive-capable RPC), or CERT_REGISTRAR_FROM_BLOCK. */
async function deployBlock(a: Address): Promise<bigint> {
  if (process.env.CERT_REGISTRAR_FROM_BLOCK) return BigInt(process.env.CERT_REGISTRAR_FROM_BLOCK);
  let lo = 0n;
  let hi = await pub.getBlockNumber();
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await pub.getCode({ address: a, blockNumber: mid })) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

const registered = parseAbiItem("event Registered(string label, address indexed owner, string skills)");

/** Every historical Registered owner of the old registrar, reduced by pickHolders (final once its roles are revoked). */
async function collectHolders(from: Address): Promise<{ owners: Address[]; labels: string[] }> {
  const head = await pub.getBlockNumber();
  const events: CertEvent[] = [];
  for (let start = await deployBlock(from); start <= head; start += LOG_RANGE) {
    const toBlock = start + LOG_RANGE - 1n < head ? start + LOG_RANGE - 1n : head;
    const logs = await pub.getLogs({ address: from, event: registered, fromBlock: start, toBlock });
    for (const l of logs) events.push({ owner: l.args.owner!, label: l.args.label! });
  }
  console.log(`old registrar: ${events.length} Registered events`);
  const now = new Map<string, Address>();
  for (const l of new Set(events.map((e) => e.label))) {
    now.set(l, await pub.readContract({ address: registry, abi: registryAbi, functionName: "findOwner", args: [l] }));
  }
  const { owners, labels, skipped } = pickHolders(events, now);
  for (const x of skipped) console.log(`skip ${x}`);
  return { owners, labels };
}

/** Revoke the old registrar's minting roles (each bit checked on its own: hasRootRoles means "has all of these"). */
async function revokeOld(from: Address) {
  if (await pub.readContract({ address: registry, abi: registryAbi, functionName: "hasRootRoles", args: [ROLE_REGISTRAR, from] })) {
    await send("revoke old ROLE_REGISTRAR", revokeRegistrarCalldata(registry, from));
  } else console.log("exists: old registrar has no ROLE_REGISTRAR");
  for (const role of [ROLE_SET_TEXT, ROLE_SET_ADDRESS]) {
    if (await pub.readContract({ address: resolver, abi: resolverAbi, functionName: "hasRootRoles", args: [role, from] })) {
      await send(`revoke old resolver role ${role}`, revokeResolverRolesCalldata(resolver, role, from));
    } else console.log(`exists: old registrar has no resolver role ${role}`);
  }
  console.log(`done: old registrar ${from} cannot mint`);
}

if (old) await revokeOld(old);

const sealedOf = (r: Address) => pub.readContract({ address: r, abi: certRegistrarAbi, functionName: "isSealed" });

const registrar = await deployRegistrar(d, {
  contract: "CertRegistrar",
  envKeys: ["CERT_REGISTRAR_ADDRESS", "NEXT_PUBLIC_CERT_REGISTRAR"],
  registry,
  resolver,
  parent: CERT_PARENT,
  resolverRoles: RESOLVER_ROLES,
  requireView: "isSealed",
  // 3. preload + seal while the new contract has no roles, so nobody can register ahead of the import
  beforeGrant: async (r) => {
    if (await sealedOf(r)) return void console.log("skip preload/seal (already sealed)");
    if (old) {
      const { owners, labels } = await collectHolders(old);
      const todo: { o: Address; l: string }[] = [];
      for (const [i, o] of owners.entries()) {
        const has = await pub.readContract({ address: r, abi: certRegistrarAbi, functionName: "certOf", args: [o] });
        if (has) console.log(`exists: ${o} -> ${has}`);
        else todo.push({ o, l: labels[i]! });
      }
      for (let i = 0; i < todo.length; i += CHUNK) {
        const part = todo.slice(i, i + CHUNK);
        await send(`preload ${part.length} certs`, {
          to: r,
          data: encodeFunctionData({ abi: certRegistrarAbi, functionName: "preload", args: [part.map((x) => x.o), part.map((x) => x.l)] }),
        });
      }
      console.log(`done: preloaded ${todo.length} of ${owners.length} holders`);
    }
    await send("seal", { to: r, data: encodeFunctionData({ abi: certRegistrarAbi, functionName: "seal" }) });
  },
});

// the old registrar is fully retired; forget it so a later redeploy starts from the then-current registrar
if (old && !isAddressEqual(old, registrar)) writeEnv({ OLD_CERT_REGISTRAR_ADDRESS: "" });
