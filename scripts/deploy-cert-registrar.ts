/**
 * Deploy the vouched CertRegistrar on Sepolia (registration needs a Vouch signed by an active cert holder
 * with guild.score >= MIN_VOUCH_SCORE, at most MAX_VOUCHES each; one cert name per wallet), import the
 * previous registrars' holders, and swap the roles over (idempotent: re-running skips what is done).
 *
 *   npm run deploy:cert-registrar
 *
 * Env (optional): CERT_MIN_VOUCH_SCORE (default 10), CERT_MAX_VOUCHES (default 3), CERT_REGISTRAR_FROM_BLOCK.
 *
 * 1. the PREVIOUS registrars: the original 0x5845F4CC… (no one-per-wallet), the one-per-wallet 0x6169641a…,
 *    OLD_CERT_REGISTRAR_ADDRESS (comma-separated) and CERT_REGISTRAR_ADDRESS when it is not the vouched version.
 *    They are remembered in OLD_CERT_REGISTRAR_ADDRESS in .env, so a crash can't lose them.
 * 2. FIRST of all (before deploying), REVOKE every previous registrar's ROLE_REGISTRAR and ROLE_SET_TEXT |
 *    ROLE_SET_ADDRESS (each checked; already revoked is skipped), so nobody can mint while the snapshot is
 *    taken (and a rerun after a crash sees the same, final, set of holders). Minting pauses until step 5.
 * 3. deploy contracts/src/CertRegistrar.sol(registry, resolver, parentDns, minVouchScore, maxVouches)
 *    (skipped if CERT_REGISTRAR_ADDRESS is already the vouched version with the same registry/resolver/parent);
 *    the address goes into .env at once
 * 4. before the new one gets any role: read ALL Registered events of EVERY previous registrar (oldest
 *    registrar first), preload each owner (a label since unregistered still counts, so a revoked wallet can't
 *    mint again; a label now owned by someone else is skipped; one label per wallet), in chunks, then seal.
 *    Preloaded holders whose cert is still theirs, active and scored >= MIN_VOUCH_SCORE are the first vouchers.
 * 5. grant the new one ROLE_REGISTRAR on CERT_PARENT's UserRegistry and ROLE_SET_TEXT | ROLE_SET_ADDRESS on
 *    the deployer's PermissionedResolver
 * 6. CERT_REGISTRAR_ADDRESS and NEXT_PUBLIC_CERT_REGISTRAR in .env; OLD_CERT_REGISTRAR_ADDRESS is cleared
 *
 * Wallets that held several labels are preloaded with one (a still-owned one if any).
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
const MIN_VOUCH_SCORE = BigInt(process.env.CERT_MIN_VOUCH_SCORE ?? "10");
const MAX_VOUCHES = BigInt(process.env.CERT_MAX_VOUCHES ?? "3");
/** Every CertRegistrar deployed before the vouched one, oldest first (their Registered events are the holders). */
const PREVIOUS_REGISTRARS: Address[] = [
  "0x5845F4CCC7e72bC204822538CEfD0aC65521508f", // original: self-registration, several labels per wallet
  "0x6169641aB19c554073ec8726e9D84c1FEf55c89e", // 2026-12-06: one cert per wallet, preload + seal
];
const RESOLVER_ROLES = ROLE_SET_TEXT | ROLE_SET_ADDRESS;
const CHUNK = 40;
const LOG_RANGE = 10_000n;
const d = deployer();
const { pub, send } = d;
const holder = await ENS_V2.rootRegistryOf(CERT_PARENT, pub);
const registry = await pub.readContract({ address: holder, abi: registryAbi, functionName: "getSubregistry", args: [CERT_PARENT.split(".")[0]!] });
if (isAddressEqual(registry, zeroAddress)) throw new Error(`${CERT_PARENT} has no subregistry`);
const resolver = await deployerResolver(pub, d.account.address);

/** The vouched version has MAX_VOUCHES (the previous ones don't). */
const isVouchVersion = async (a: Address) => {
  try {
    await pub.readContract({ address: a, abi: certRegistrarAbi, functionName: "MAX_VOUCHES" });
    return true;
  } catch {
    return false;
  }
};

// 1. the previous registrars, oldest first, deduplicated, with code
const candidates: Address[] = [...PREVIOUS_REGISTRARS];
for (const a of (process.env.OLD_CERT_REGISTRAR_ADDRESS ?? "").split(",").map((x) => x.trim())) if (isAddress(a)) candidates.push(getAddress(a));
const current = process.env.CERT_REGISTRAR_ADDRESS;
if (current && isAddress(current) && (await pub.getCode({ address: current })) && !(await isVouchVersion(getAddress(current)))) candidates.push(getAddress(current));
const olds: Address[] = [];
for (const a of candidates) {
  if (olds.some((o) => isAddressEqual(o, a))) continue;
  if (!(await pub.getCode({ address: a }))) {
    console.log(`skip ${a}: no code`);
    continue;
  }
  if (await isVouchVersion(a)) continue;
  olds.push(a);
}
if (olds.length) {
  writeEnv({ OLD_CERT_REGISTRAR_ADDRESS: olds.join(",") });
  console.log(`previous CertRegistrars: ${olds.join(", ")}`);
} else console.log("no previous CertRegistrar to import or revoke");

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

async function eventsOf(from: Address): Promise<CertEvent[]> {
  const head = await pub.getBlockNumber();
  const events: CertEvent[] = [];
  for (let start = await deployBlock(from); start <= head; start += LOG_RANGE) {
    const toBlock = start + LOG_RANGE - 1n < head ? start + LOG_RANGE - 1n : head;
    const logs = await pub.getLogs({ address: from, event: registered, fromBlock: start, toBlock });
    for (const l of logs) events.push({ owner: l.args.owner!, label: l.args.label! });
  }
  console.log(`${from}: ${events.length} Registered events`);
  return events;
}

/** Every historical Registered owner of all previous registrars (oldest first), reduced by pickHolders (final once their roles are revoked). */
async function collectHolders(from: Address[]): Promise<{ owners: Address[]; labels: string[] }> {
  const events: CertEvent[] = [];
  for (const a of from) events.push(...(await eventsOf(a)));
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

// 2. no previous registrar can mint from here on
for (const o of olds) await revokeOld(o);

const sealedOf = (r: Address) => pub.readContract({ address: r, abi: certRegistrarAbi, functionName: "isSealed" });

const registrar = await deployRegistrar(d, {
  contract: "CertRegistrar",
  envKeys: ["CERT_REGISTRAR_ADDRESS", "NEXT_PUBLIC_CERT_REGISTRAR"],
  registry,
  resolver,
  parent: CERT_PARENT,
  resolverRoles: RESOLVER_ROLES,
  requireView: "MAX_VOUCHES",
  extraArgs: [MIN_VOUCH_SCORE, MAX_VOUCHES],
  // 4. preload + seal while the new contract has no roles, so nobody can register ahead of the import
  beforeGrant: async (r) => {
    if (await sealedOf(r)) return void console.log("skip preload/seal (already sealed)");
    if (olds.length) {
      const { owners, labels } = await collectHolders(olds);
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

const [minScore, maxVouches] = await Promise.all([
  pub.readContract({ address: registrar, abi: certRegistrarAbi, functionName: "MIN_VOUCH_SCORE" }),
  pub.readContract({ address: registrar, abi: certRegistrarAbi, functionName: "MAX_VOUCHES" }),
]);
console.log(`vouch rules: score >= ${minScore}, at most ${maxVouches} vouches per voucher`);
if (minScore !== MIN_VOUCH_SCORE || maxVouches !== MAX_VOUCHES) console.log(`note: the deployed rules differ from CERT_MIN_VOUCH_SCORE=${MIN_VOUCH_SCORE} / CERT_MAX_VOUCHES=${MAX_VOUCHES} (clear CERT_REGISTRAR_ADDRESS to redeploy)`);

// the previous registrars are fully retired; forget them so a later redeploy starts from the then-current registrar
if (olds.length && !olds.some((o) => isAddressEqual(o, registrar))) writeEnv({ OLD_CERT_REGISTRAR_ADDRESS: "" });
