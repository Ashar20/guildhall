/**
 * ENSv2 spike on Sepolia (idempotent: re-running skips whatever already exists on chain).
 *
 *   npm run spike:ens
 *
 * 0. register guildhall.eth to the deployer through the ENSv2 ETHRegistrar (commit/reveal, MockUSDC)
 * a. resolve guildhall.eth with getEnsAddress
 * b. deploy a UserRegistry for certified.guildhall.eth (VerifiableFactory) and setSubregistry
 * c. mint spike.certified.guildhall.eth to a throwaway wallet, set its addr and guild.score=0
 * d. grant ROLE_REGISTRAR to a second EOA, mint from it, revoke, confirm another mint reverts
 * e. read it all back with getEnsText / getEnsAddress / getEnsName
 *
 * Never prints private keys. Wallets: DEPLOYER_KEY (operator), AGENT_OWNER_KEY (second EOA), and a
 * throwaway derived from a hash of DEPLOYER_KEY (stable across runs so re-runs stay idempotent).
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import {
  ALL_ROLES,
  ENS_V2,
  MAX_EXPIRY,
  OWNER_ROLES,
  ROLE_REGISTRAR,
  ethRegistrarAbi,
  factoryAbi,
  registryAbi,
  resolverSalt,
  userRegistrySalt,
  deployResolverCalldata,
  deploySubregistryCalldata,
  setSubregistryCalldata,
  registerSubnameCalldata,
  grantRegistrarCalldata,
  revokeRegistrarCalldata,
  setTextCalldata,
  setAddrCalldata,
  type Call,
} from "../../packages/ens/src/v2.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing ${k} in .env`);
  return v;
};

const LABEL = "guildhall";
const ROOT = "guildhall.eth";
const CERT = "certified.guildhall.eth";
const SPIKE = "spike.certified.guildhall.eth";
const SCORE_KEY = "guild.score";

const transport = http(env("SEPOLIA_RPC_URL"));
const pub = createPublicClient({ chain: sepolia, transport });
const deployer = privateKeyToAccount(env("DEPLOYER_KEY") as Hex);
const second = privateKeyToAccount(env("AGENT_OWNER_KEY") as Hex);
const throwaway = privateKeyToAccount(keccak256(toHex(`guildhall-spike-throwaway:${env("DEPLOYER_KEY")}`)));

const reverseAbi = parseAbi(["function setName(string name) returns (bytes32)"]);
const usdcMintAbi = parseAbi(["function mint(address to, uint256 amount)"]);

const txs: { what: string; hash: Hash }[] = [];
async function send(from: PrivateKeyAccount, call: Call, what: string): Promise<Hash> {
  const wallet = createWalletClient({ account: from, chain: sepolia, transport });
  const hash = await wallet.sendTransaction({ to: call.to, data: call.data, value: 0n });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${what} reverted (${hash})`);
  txs.push({ what, hash });
  console.log(`    tx ${what}: ${hash} (gas ${r.gasUsed})`);
  return hash;
}
async function fund(to: Address, min: bigint, amount: bigint) {
  if ((await pub.getBalance({ address: to })) >= min) return;
  const wallet = createWalletClient({ account: deployer, chain: sepolia, transport });
  const hash = await wallet.sendTransaction({ to, value: amount });
  await pub.waitForTransactionReceipt({ hash });
  txs.push({ what: `fund ${to} ${formatEther(amount)} ETH`, hash });
  console.log(`    tx fund ${to}: ${hash}`);
}
const skip = (what: string) => console.log(`    skip ${what} (already done)`);
const hasCode = async (a: Address) => ((await pub.getCode({ address: a })) ?? "0x") !== "0x";
const predict = (s: bigint) =>
  pub.readContract({ address: ENS_V2.factory, abi: factoryAbi, functionName: "predictProxyAddress", args: [deployer.address, s] });
const read = <T>(address: Address, functionName: string, args: readonly unknown[]) =>
  pub.readContract({ address, abi: registryAbi, functionName, args } as never) as Promise<T>;

const results: Record<string, string> = {};
async function step(id: string, title: string, fn: () => Promise<string | void>) {
  console.log(`\n(${id}) ${title}`);
  try {
    const note = await fn();
    results[id] = `OK${note ? ` ${note}` : ""}`;
  } catch (e) {
    const reason = e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e);
    results[id] = `FAIL: ${reason}`;
  }
  console.log(`(${id}) ${results[id]}`);
  return results[id]!.startsWith("OK");
}

// addresses shared by the steps
let resolver: Address;
let rootRegistry: Address;
let certRegistry: Address;

async function registerRoot() {
  resolver = await predict(resolverSalt(deployer.address));
  rootRegistry = await predict(userRegistrySalt(ROOT));
  console.log(`    deployer resolver ${resolver}, ${ROOT} registry ${rootRegistry}`);

  const owner = await read<Address>(ENS_V2.ethRegistry, "findOwner", [LABEL]);
  if (owner !== zeroAddress && !isAddressEqual(owner, deployer.address)) {
    throw new Error(`NEEDS_CONTEXT: ${ROOT} is owned by ${owner}, not the deployer`);
  }

  if (await hasCode(resolver)) skip("deploy PermissionedResolver");
  else await send(deployer, deployResolverCalldata(deployer.address), "deploy PermissionedResolver (deployer)");

  if (await hasCode(rootRegistry)) skip(`deploy ${ROOT} UserRegistry`);
  else await send(deployer, deploySubregistryCalldata(ROOT, [{ account: deployer.address, roles: ALL_ROLES }]), `deploy ${ROOT} UserRegistry`);

  if (owner !== zeroAddress) {
    skip(`register ${ROOT}`);
  } else {
    const R = ENS_V2.ethRegistrar;
    const rd = <T>(functionName: string, args: readonly unknown[] = []) =>
      pub.readContract({ address: R, abi: ethRegistrarAbi, functionName, args } as never) as Promise<T>;
    if (!(await rd<boolean>("isAvailable", [LABEL]))) throw new Error(`NEEDS_CONTEXT: ${ROOT} is not available (reserved?)`);
    const duration = await rd<bigint>("MIN_REGISTER_DURATION");
    const minAge = await rd<bigint>("MIN_COMMITMENT_AGE");
    const [base, premium] = await rd<[bigint, bigint]>("getRegisterPrice", [LABEL, duration, ENS_V2.mockUsdc]);
    const price = base + premium;
    console.log(`    price ${price} MockUSDC units for ${duration}s`);

    const bal = await pub.readContract({ address: ENS_V2.mockUsdc, abi: erc20Abi, functionName: "balanceOf", args: [deployer.address] });
    if (bal < price) {
      const c = { to: ENS_V2.mockUsdc, data: encode(usdcMintAbi, "mint", [deployer.address, price]) };
      await send(deployer, c, "mint MockUSDC");
    }
    const allowance = await pub.readContract({ address: ENS_V2.mockUsdc, abi: erc20Abi, functionName: "allowance", args: [deployer.address, R] });
    if (allowance < price) await send(deployer, { to: ENS_V2.mockUsdc, data: encode(erc20Abi, "approve", [R, price]) }, "approve MockUSDC");

    // Deterministic secret so an interrupted run can resume between commit and register.
    const secret = keccak256(toHex(`guildhall-commit:${env("DEPLOYER_KEY")}`));
    const zero32 = `0x${"0".repeat(64)}` as Hex;
    const commitArgs = [LABEL, deployer.address, secret, rootRegistry, resolver, duration, zero32] as const;
    const commitment = await rd<Hex>("makeCommitment", commitArgs);
    let at = await rd<bigint>("commitmentAt", [commitment]);
    if (at === 0n) {
      await send(deployer, { to: R, data: encode(ethRegistrarAbi, "commit", [commitment]) }, "commit guildhall");
      at = await rd<bigint>("commitmentAt", [commitment]);
    } else skip("commit");
    for (;;) {
      const { timestamp } = await pub.getBlock();
      if (timestamp > at + minAge) break;
      console.log(`    waiting for commitment age (${at + minAge - timestamp + 1n}s)`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
    const regArgs = [LABEL, deployer.address, secret, rootRegistry, resolver, duration, ENS_V2.mockUsdc, zero32] as const;
    await send(deployer, { to: R, data: encode(ethRegistrarAbi, "register", regArgs) }, `register ${ROOT}`);
  }

  // guildhall.eth -> deployer, so (a) has something to resolve.
  const cur = await pub.getEnsAddress({ name: normalize(ROOT) }).catch(() => null);
  if (cur && isAddressEqual(cur, deployer.address)) skip(`set addr ${ROOT}`);
  else await send(deployer, setAddrCalldata(resolver, ROOT, deployer.address), `set addr ${ROOT}`);
  return `owner ${deployer.address}`;
}

function encode(abi: Abi, functionName: string, args: readonly unknown[]): Hex {
  return encodeFunctionData({ abi, functionName, args } as never);
}

async function main() {
  console.log(`deployer ${deployer.address}  second ${second.address}  throwaway ${throwaway.address}`);
  const startBal = await pub.getBalance({ address: deployer.address });
  console.log(`deployer balance ${formatEther(startBal)} ETH`);

  const ok0 = await step("0", `register ${ROOT} to the deployer`, registerRoot);
  if (!ok0 && results["0"]!.includes("NEEDS_CONTEXT")) return summary(startBal);

  await step("a", `getEnsAddress(${ROOT})`, async () => {
    const a = await pub.getEnsAddress({ name: normalize(ROOT) });
    if (!a || !isAddressEqual(a, deployer.address)) throw new Error(`resolved ${a}, expected ${deployer.address}`);
    return `-> ${a}`;
  });

  const okB = await step("b", `UserRegistry for ${CERT} + setSubregistry`, async () => {
    if (!ok0) throw new Error("depends on (0)");
    if ((await read<Address>(rootRegistry, "findOwner", ["certified"])) === zeroAddress) {
      await send(deployer, registerSubnameCalldata(rootRegistry, "certified", deployer.address, resolver, { roles: OWNER_ROLES }), `mint ${CERT}`);
    } else skip(`mint ${CERT}`);
    certRegistry = await predict(userRegistrySalt(CERT));
    if (await hasCode(certRegistry)) skip(`deploy ${CERT} UserRegistry`);
    else await send(deployer, deploySubregistryCalldata(CERT, [{ account: deployer.address, roles: ALL_ROLES }]), `deploy ${CERT} UserRegistry`);
    const holder = await ENS_V2.rootRegistryOf(CERT, pub as never);
    if (!isAddressEqual(holder, rootRegistry)) throw new Error(`rootRegistryOf(${CERT}) = ${holder}, expected ${rootRegistry}`);
    const cur = await read<Address>(rootRegistry, "getSubregistry", ["certified"]);
    if (isAddressEqual(cur, certRegistry)) skip("setSubregistry");
    else await send(deployer, setSubregistryCalldata(CERT, certRegistry, holder), `setSubregistry ${CERT}`);
    const after = await read<Address>(rootRegistry, "getSubregistry", ["certified"]);
    if (!isAddressEqual(after, certRegistry)) throw new Error(`getSubregistry = ${after}`);
    return `registry ${certRegistry}`;
  });

  const okC = await step("c", `mint ${SPIKE} to throwaway, set addr + ${SCORE_KEY}=0`, async () => {
    if (!okB) throw new Error("depends on (b)");
    if ((await read<Address>(certRegistry, "findOwner", ["spike"])) === zeroAddress) {
      await send(deployer, registerSubnameCalldata(certRegistry, "spike", throwaway.address, resolver), `mint ${SPIKE}`);
    } else skip(`mint ${SPIKE}`);
    const owner = await read<Address>(certRegistry, "findOwner", ["spike"]);
    if (!isAddressEqual(owner, throwaway.address)) throw new Error(`owner ${owner}`);
    const addr = await pub.getEnsAddress({ name: normalize(SPIKE) }).catch(() => null);
    if (addr && isAddressEqual(addr, throwaway.address)) skip(`set addr ${SPIKE}`);
    else await send(deployer, setAddrCalldata(resolver, SPIKE, throwaway.address), `set addr ${SPIKE}`);
    const score = await pub.getEnsText({ name: normalize(SPIKE), key: SCORE_KEY }).catch(() => null);
    if (score === "0") skip(`set ${SCORE_KEY}`);
    else await send(deployer, setTextCalldata(resolver, SPIKE, SCORE_KEY, "0"), `set ${SCORE_KEY}=0 on ${SPIKE}`);
    // Primary name for getEnsName in (e): ENSv2 still writes primary names through the v1 ReverseRegistrar.
    const primary = await pub.getEnsName({ address: throwaway.address }).catch(() => null);
    if (primary === SPIKE) skip("set primary name");
    else {
      await fund(throwaway.address, parseEther("0.0003"), parseEther("0.0005"));
      const c = { to: ENS_V2.reverseRegistrar as Address, data: encode(reverseAbi, "setName", [SPIKE]) };
      await send(throwaway, c, `throwaway setName ${SPIKE}`);
    }
    return `owner ${owner}`;
  });

  await step("d", "grant ROLE_REGISTRAR to second EOA, mint, revoke, mint reverts", async () => {
    if (!okB) throw new Error("depends on (b)");
    if ((await read<Address>(certRegistry, "findOwner", ["spike2"])) === zeroAddress) {
      await fund(second.address, parseEther("0.001"), parseEther("0.002"));
      if (await read<boolean>(certRegistry, "hasRootRoles", [ROLE_REGISTRAR, second.address])) skip("grant");
      else await send(deployer, grantRegistrarCalldata(certRegistry, second.address), "grant ROLE_REGISTRAR to second");
      await send(second, registerSubnameCalldata(certRegistry, "spike2", second.address, resolver), "second mints spike2");
    } else skip("grant + mint spike2");
    if (await read<boolean>(certRegistry, "hasRootRoles", [ROLE_REGISTRAR, second.address])) {
      await send(deployer, revokeRegistrarCalldata(certRegistry, second.address), "revoke ROLE_REGISTRAR from second");
    } else skip("revoke");
    // Third mint, simulated (no gas burnt on a known revert). Must fail on the missing role, nothing else.
    try {
      await pub.simulateContract({
        account: second.address,
        address: certRegistry,
        abi: registryAbi,
        functionName: "register",
        args: ["spike3", second.address, zeroAddress, resolver, 0n, MAX_EXPIRY],
      });
    } catch (e) {
      const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
      if (name === "EACUnauthorizedAccountRoles") return `post-revoke mint reverts with ${name}`;
      throw new Error(`post-revoke mint reverted for another reason: ${name ?? (e as Error).message}`);
    }
    throw new Error("mint after revoke did NOT revert");
  });

  await step("e", "read back via getEnsText / getEnsAddress / getEnsName", async () => {
    if (!okC) throw new Error("depends on (c)");
    const [text, addr, name] = await Promise.all([
      pub.getEnsText({ name: normalize(SPIKE), key: SCORE_KEY }),
      pub.getEnsAddress({ name: normalize(SPIKE) }),
      pub.getEnsName({ address: throwaway.address }),
    ]);
    console.log(`    getEnsText(${SPIKE}, ${SCORE_KEY}) = ${text}`);
    console.log(`    getEnsAddress(${SPIKE}) = ${addr}`);
    console.log(`    getEnsName(${throwaway.address}) = ${name}`);
    const bad: string[] = [];
    if (text !== "0") bad.push(`text=${text}`);
    if (!addr || !isAddressEqual(addr, throwaway.address)) bad.push(`addr=${addr}`);
    if (name !== SPIKE) bad.push(`name=${name}`);
    if (bad.length) throw new Error(bad.join(", "));
  });

  await summary(startBal);
}

async function summary(startBal: bigint) {
  console.log("\n== summary");
  for (const [k, v] of Object.entries(results)) console.log(`(${k}) ${v}`);
  for (const t of txs) console.log(`tx ${t.hash}  ${t.what}`);
  const end = await pub.getBalance({ address: deployer.address });
  console.log(`deployer spent ${formatEther(startBal - end)} ETH this run, balance ${formatEther(end)} ETH`);
  for (const [n, a] of [["second", second.address], ["throwaway", throwaway.address]] as const)
    console.log(`${n} ${getAddress(a)} balance ${formatEther(await pub.getBalance({ address: a }))} ETH`);
  if (Object.values(results).some((v) => v.startsWith("FAIL"))) process.exitCode = 1;
}

await main();
