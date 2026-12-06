/**
 * Shared by the Sepolia deploy scripts (and the ENS spike): the deployer's clients, sending a call,
 * writing .env, creating a parent's UserRegistry, and deploying + granting a platform registrar
 * contract (CertRegistrar, RoomRegistrar). Everything is idempotent: a step that is already done on
 * chain is skipped. Uses DEPLOYER_KEY (ALL_ROLES on guildhall.eth's registries and resolver, from the
 * ENSv2 spike). Never prints the key.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  ALL_ROLES,
  ENS_V2,
  OWNER_ROLES,
  ROLE_REGISTRAR,
  deploySubregistryCalldata,
  dnsEncode,
  grantRegistrarCalldata,
  grantResolverRolesCalldata,
  predictProxy,
  registerSubnameCalldata,
  registryAbi,
  resolverAbi,
  resolverSalt,
  setSubregistryCalldata,
  userRegistrySalt,
  type Call,
} from "../../packages/ens/src/v2.js";

export const ROOT = path.resolve(import.meta.dirname, "../..");
export type Send = (what: string, call: Call) => Promise<unknown>;

export function deployer() {
  const env = process.env;
  const key = (env.DEPLOYER_KEY ?? "").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) throw new Error("DEPLOYER_KEY must be a 32-byte hex key");
  const account = privateKeyToAccount(`0x${key}`);
  const pub = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) }) as PublicClient;
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
  const send: Send = async (what, call) => {
    const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${what} reverted (${hash})`);
    console.log(`${what}: ${hash}`);
    return hash;
  };
  return { account, pub, wallet, send };
}
export type Deployer = ReturnType<typeof deployer>;

/** Sets KEY=value lines in the repo's .env (adds missing ones). */
export function writeEnv(vars: Record<string, string>) {
  const file = path.join(ROOT, ".env");
  let text = readFileSync(file, "utf8");
  for (const [k, v] of Object.entries(vars)) {
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k}=.*$`, "m");
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
  }
  writeFileSync(file, text);
}

const read = <T>(pub: PublicClient, address: Address, functionName: string, args: readonly unknown[]) =>
  pub.readContract({ address, abi: registryAbi, functionName, args } as never) as Promise<T>;

/** The deployer's PermissionedResolver (serves every guildhall.eth name the platform writes). */
export async function deployerResolver(pub: PublicClient, owner: Address): Promise<Address> {
  const resolver = await predictProxy(owner, resolverSalt(owner), pub);
  if (!(await pub.getCode({ address: resolver }))) throw new Error(`deployer resolver ${resolver} is not deployed`);
  return resolver;
}

/**
 * Make `name` (e.g. "rooms.guildhall.eth") a parent with its own UserRegistry, owned by `owner`:
 * mint the label in its parent's registry (owner roles, records on `resolver`), deploy the
 * UserRegistry (owner = ALL_ROLES) and setSubregistry. Returns the name's registry. An existing
 * subregistry is kept as is.
 */
export async function ensureSubregistry(pub: PublicClient, send: Send, owner: Address, name: string, resolver: Address): Promise<Address> {
  const [label, ...rest] = name.split(".");
  const parent = rest.join(".");
  const holder = await read<Address>(pub, await ENS_V2.rootRegistryOf(parent, pub), "getSubregistry", [parent.split(".")[0]]);
  if (isAddressEqual(holder, zeroAddress)) throw new Error(`${parent} has no subregistry`);

  if (isAddressEqual(await read<Address>(pub, holder, "findOwner", [label]), zeroAddress)) {
    await send(`mint ${name}`, registerSubnameCalldata(holder, label!, owner, resolver, { roles: OWNER_ROLES }));
  } else console.log(`skip mint ${name} (already done)`);

  const current = await read<Address>(pub, holder, "getSubregistry", [label]);
  if (!isAddressEqual(current, zeroAddress)) {
    console.log(`skip ${name} UserRegistry (already set: ${current})`);
    return current;
  }
  const registry = await predictProxy(owner, userRegistrySalt(name), pub);
  if (await pub.getCode({ address: registry })) console.log(`skip deploy ${name} UserRegistry (already done)`);
  else await send(`deploy ${name} UserRegistry`, deploySubregistryCalldata(name, [{ account: owner, roles: ALL_ROLES }]));
  await send(`setSubregistry ${name}`, setSubregistryCalldata(name, registry, holder));
  const after = await read<Address>(pub, holder, "getSubregistry", [label]);
  if (!isAddressEqual(after, registry)) throw new Error(`setSubregistry ${name}: getSubregistry = ${after}, expected ${registry}`);
  return registry;
}

const registrarViews = [
  { type: "function", name: "registry", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "resolver", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "parentDns", stateMutability: "view", inputs: [], outputs: [{ type: "bytes" }] },
] as const;

/**
 * Deploy `contract` (constructor(registry, resolver, parentDns, ...extraArgs)) unless `envKeys[0]` already names one
 * with the same registry/resolver/parent, then grant it ROLE_REGISTRAR on `registry` and
 * `resolverRoles` on `resolver`. The address goes into .env (under every `envKeys`) right after the
 * deploy, so a later crash can't cause a second deploy (each grantee takes one of the 15 EAC slots).
 */
export async function deployRegistrar(
  d: Deployer,
  o: {
    contract: string;
    envKeys: string[];
    registry: Address;
    resolver: Address;
    parent: string;
    resolverRoles: bigint;
    /** A view only the current version has (an older deployment at envKeys[0] then counts as not deployed). Any return type. */
    requireView?: string;
    /** Constructor arguments after (registry, resolver, parentDns), e.g. CertRegistrar's vouch rules. */
    extraArgs?: readonly unknown[];
    /** Runs after deploy/reuse and before any role is granted (e.g. preload + seal while nobody can register yet). */
    beforeGrant?: (registrar: Address) => Promise<void>;
  },
): Promise<Address> {
  const { pub, wallet, send } = d;
  const parentDns = dnsEncode(o.parent);
  console.log(`${o.contract}: registry ${o.registry}, resolver ${o.resolver}, parent ${o.parent}`);
  const save = (a: Address) => writeEnv(Object.fromEntries(o.envKeys.map((k) => [k, a])));

  const matches = async (addr: Address) => {
    if (!(await pub.getCode({ address: addr }))) return false;
    if (o.requireView) {
      // no outputs: only whether the call succeeds matters (a deployment without the view reverts)
      const abi = [{ type: "function", name: o.requireView, stateMutability: "view", inputs: [], outputs: [] }] as const;
      try { await pub.readContract({ address: addr, abi, functionName: o.requireView }); } catch { return false; }
    }
    const [reg, res, dns] = await Promise.all(registrarViews.map((f) => pub.readContract({ address: addr, abi: registrarViews, functionName: f.name })));
    return isAddressEqual(reg as Address, o.registry) && isAddressEqual(res as Address, o.resolver) && (dns as Hex).toLowerCase() === parentDns.toLowerCase();
  };

  let registrar: Address;
  const existing = process.env[o.envKeys[0]!];
  if (existing && isAddress(existing) && (await matches(getAddress(existing)))) {
    registrar = getAddress(existing);
    console.log(`skip deploy (already done): ${o.contract} ${registrar}`);
  } else {
    execFileSync("forge", ["build"], { cwd: path.join(ROOT, "contracts"), stdio: "inherit" });
    const artifact = JSON.parse(readFileSync(path.join(ROOT, `contracts/out/${o.contract}.sol/${o.contract}.json`), "utf8"));
    const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object as Hex, args: [o.registry, o.resolver, parentDns, ...(o.extraArgs ?? [])] });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy reverted (${hash})`);
    registrar = getAddress(r.contractAddress);
    save(registrar);
    console.log(`deploy ${o.contract} ${registrar}: ${hash}`);
  }

  await o.beforeGrant?.(registrar);

  if (await pub.readContract({ address: o.registry, abi: registryAbi, functionName: "hasRootRoles", args: [ROLE_REGISTRAR, registrar] })) {
    console.log("skip ROLE_REGISTRAR (already done)");
  } else {
    await send("grant ROLE_REGISTRAR", grantRegistrarCalldata(o.registry, registrar));
  }
  if (await pub.readContract({ address: o.resolver, abi: resolverAbi, functionName: "hasRootRoles", args: [o.resolverRoles, registrar] })) {
    console.log(`skip resolver roles ${o.resolverRoles} (already done)`);
  } else {
    await send(`grant resolver roles ${o.resolverRoles}`, grantResolverRolesCalldata(o.resolver, o.resolverRoles, registrar));
  }
  save(registrar);
  console.log(`${o.contract} ${registrar} (written to .env as ${o.envKeys.join(", ")})`);
  return registrar;
}
