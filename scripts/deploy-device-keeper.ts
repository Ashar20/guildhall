/**
 * Deploy DeviceKeeper on Sepolia and give it the one role it needs (idempotent: re-running skips what is done).
 *
 *   npm run deploy:device-keeper
 *
 * 1. deploy contracts/src/DeviceKeeper.sol (skipped if DEVICE_KEEPER_ADDRESS has code wired to the same
 *    certified registry, factory, UserRegistry impl and cert parent); the address goes into .env at once
 * 2. grant it ROLE_SET_SUBREGISTRY at the certified registry's ROOT (never per name: a per-name grant
 *    regenerates the cert's token id), skipped when it already holds it
 * 3. DEVICE_KEEPER_ADDRESS and NEXT_PUBLIC_DEVICE_KEEPER in .env
 *
 * The constructor also deploys the keeper's own PermissionedResolver (factory proxy, owner = keeper); it
 * holds no role on the platform resolver.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { encodeFunctionData, getAddress, isAddress, isAddressEqual, zeroAddress, type Address, type Hex } from "viem";
import { ENS_V2, ROLE_SET_SUBREGISTRY, dnsEncode, registryAbi } from "../packages/ens/src/v2.js";
import { deviceKeeperAbi } from "../packages/ens/src/devices.js";
import { ROOT, deployer, writeEnv } from "./lib/registrar-deploy.js";

const CERT_PARENT = process.env.CERT_PARENT ?? "certified.guildhall.eth";
const ENV_KEYS = ["DEVICE_KEEPER_ADDRESS", "NEXT_PUBLIC_DEVICE_KEEPER"];
const d = deployer();
const { pub, wallet, send } = d;

const holder = await ENS_V2.rootRegistryOf(CERT_PARENT, pub);
const registry = await pub.readContract({ address: holder, abi: registryAbi, functionName: "getSubregistry", args: [CERT_PARENT.split(".")[0]!] });
if (isAddressEqual(registry, zeroAddress)) throw new Error(`${CERT_PARENT} has no subregistry`);
const parentDns = dnsEncode(CERT_PARENT);
console.log(`DeviceKeeper: certified registry ${registry}, parent ${CERT_PARENT}`);

const wiring = [
  { name: "certRegistry", want: registry },
  { name: "factory", want: ENS_V2.factory },
  { name: "userRegistryImpl", want: ENS_V2.userRegistryImpl },
] as const;
const views = [
  ...wiring.map((w) => ({ type: "function", name: w.name, stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }) as const),
  { type: "function", name: "certParentDns", stateMutability: "view", inputs: [], outputs: [{ type: "bytes" }] } as const,
] as const;

const matches = async (addr: Address) => {
  const got = await Promise.all(views.map((v) => pub.readContract({ address: addr, abi: views, functionName: v.name } as never)));
  return wiring.every((w, i) => isAddressEqual(got[i] as Address, w.want)) && (got[3] as Hex).toLowerCase() === parentDns.toLowerCase();
};

let keeper: Address;
const existing = process.env.DEVICE_KEEPER_ADDRESS;
if (existing && !isAddress(existing)) throw new Error(`DEVICE_KEEPER_ADDRESS "${existing}" is not an address; fix or clear it in .env deliberately (nothing deployed)`);
const existingHasCode = !!existing && !!(await pub.getCode({ address: existing as Address }).catch((e) => {
  throw new Error(`cannot read the code at DEVICE_KEEPER_ADDRESS ${existing} (nothing deployed): ${(e as Error).message.split("\n")[0]}`);
}));
if (existingHasCode) {
  // Never replace a deployed keeper: a new one would orphan its devices (registries and salts are per keeper).
  const ok = await matches(getAddress(existing!)).catch(() => false);
  if (!ok) {
    throw new Error(
      `DEVICE_KEEPER_ADDRESS ${existing} has code but its wiring doesn't match (or can't be read): expected certRegistry ${registry}, factory, userRegistryImpl and ${CERT_PARENT}. Refusing to deploy a second keeper; fix or clear DEVICE_KEEPER_ADDRESS in .env deliberately.`,
    );
  }
  keeper = getAddress(existing!);
  console.log(`exists: DeviceKeeper ${keeper}`);
} else {
  execFileSync("forge", ["build"], { cwd: path.join(ROOT, "contracts"), stdio: "inherit" });
  const artifact = JSON.parse(readFileSync(path.join(ROOT, "contracts/out/DeviceKeeper.sol/DeviceKeeper.json"), "utf8"));
  const hash = await wallet.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object as Hex,
    args: [registry, ENS_V2.factory, ENS_V2.userRegistryImpl, ENS_V2.resolverImpl, parentDns],
  });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy reverted (${hash})`);
  keeper = getAddress(r.contractAddress);
  writeEnv(Object.fromEntries(ENV_KEYS.map((k) => [k, keeper])));
  console.log(`done: deploy DeviceKeeper ${keeper}: ${hash}`);
}

if (await pub.readContract({ address: registry, abi: registryAbi, functionName: "hasRootRoles", args: [ROLE_SET_SUBREGISTRY, keeper] })) {
  console.log("exists: ROLE_SET_SUBREGISTRY at the certified registry root");
} else {
  const data = encodeFunctionData({ abi: registryAbi, functionName: "grantRootRoles", args: [ROLE_SET_SUBREGISTRY, keeper] });
  await send("done: grant ROLE_SET_SUBREGISTRY", { to: registry, data });
}
writeEnv(Object.fromEntries(ENV_KEYS.map((k) => [k, keeper])));
const resolver = await pub.readContract({ address: keeper, abi: deviceKeeperAbi, functionName: "deviceResolver" });
console.log(`DeviceKeeper ${keeper}, device resolver ${resolver} (written to .env as ${ENV_KEYS.join(", ")})`);
