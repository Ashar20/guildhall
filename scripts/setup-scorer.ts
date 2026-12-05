/**
 * The room server's score writer wallet (SCORER_KEY), idempotent:
 *
 *   node --env-file=.env --import tsx scripts/setup-scorer.ts      (npm run setup:scorer)
 *
 * 1. SCORER_KEY / SCORER_ADDRESS: generated into .env if missing (the key is never printed).
 * 2. Funded from DEPLOYER_KEY up to enough Sepolia ETH for ~20 setText txs at today's fees (at least
 *    SCORER_FUND_ETH, default 0.001), only when below half of that.
 * 3. ROLE_SET_TEXT on the platform PermissionedResolver (the resolver cert names point at), nothing else.
 *    The server then writes guild.score with SCORER_KEY and never needs DEPLOYER_KEY.
 * 4. Checks a setText from the scorer would succeed (eth_estimateGas, nothing sent).
 *
 * The grant is resolver-wide: the scorer can set any text record on the platform resolver (every
 * guildhall name it serves), but it can't mint or transfer names, set addresses or grant roles.
 * It takes one of the resolver's EAC role slots.
 */
import { encodeFunctionData, formatEther, isAddressEqual, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CERT_KEYS, ROLE_SET_TEXT, dnsEncode, grantResolverRolesCalldata, readTextFrom, resolverAbi } from "../packages/ens/src/index.js";
import { deployer, deployerResolver, writeEnv } from "./lib/registrar-deploy.js";

const CERT_PARENT = process.env.CERT_PARENT ?? "certified.guildhall.eth";
const SET_TEXT_GAS = 200_000n; // one PermissionedResolver.setText estimates ~171k
const TXS = 20n;

const d = deployer();
let key = process.env.SCORER_KEY?.trim();
if (!key) {
  key = generatePrivateKey();
  const address = privateKeyToAccount(key as `0x${string}`).address;
  writeEnv({ SCORER_KEY: key, SCORER_ADDRESS: address });
  process.env.SCORER_KEY = key;
  console.log(`done:   generated SCORER_KEY (written to .env, not printed), address ${address}`);
}
if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error("SCORER_KEY must be a 32-byte hex key");
const scorer = privateKeyToAccount(`0x${key.replace(/^0x/, "")}`);
if (process.env.SCORER_ADDRESS !== scorer.address) writeEnv({ SCORER_ADDRESS: scorer.address });
if (isAddressEqual(scorer.address, d.account.address)) throw new Error("SCORER_KEY must not be the deployer's key");
console.log(`scorer ${scorer.address}`);

// 2. funding
const fees = await d.pub.estimateFeesPerGas();
const target = (() => {
  const need = SET_TEXT_GAS * TXS * fees.maxFeePerGas * 2n;
  const floor = parseEther(process.env.SCORER_FUND_ETH ?? "0.001");
  return need > floor ? need : floor;
})();
const bal = await d.pub.getBalance({ address: scorer.address });
console.log(`scorer balance ${formatEther(bal)} ETH; target ${formatEther(target)} ETH (maxFeePerGas ${fees.maxFeePerGas} wei)`);
if (bal >= target / 2n) console.log("exists: scorer funding");
else {
  const mine = await d.pub.getBalance({ address: d.account.address });
  if (mine - (target - bal) < parseEther("0.01")) throw new Error(`deployer would drop below 0.01 ETH (${formatEther(mine)}); not funding`);
  const hash = await d.wallet.sendTransaction({ to: scorer.address, value: target - bal });
  const r = await d.pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`funding reverted (${hash})`);
  console.log(`done:   fund scorer with ${formatEther(target - bal)} ETH: ${hash}`);
}

// 3. ROLE_SET_TEXT on the platform resolver
const resolver = await deployerResolver(d.pub, d.account.address);
const has = await d.pub.readContract({ address: resolver, abi: resolverAbi, functionName: "hasRootRoles", args: [ROLE_SET_TEXT, scorer.address] });
if (has) console.log(`exists: ROLE_SET_TEXT for the scorer on resolver ${resolver}`);
else await d.send(`grant ROLE_SET_TEXT to the scorer on resolver ${resolver}`, grantResolverRolesCalldata(resolver, ROLE_SET_TEXT, scorer.address));

// 4. a no-op setText (same value) from the scorer must not revert
const current = await readTextFrom(resolver, CERT_PARENT, CERT_KEYS.score, d.pub);
const gas = await d.pub.estimateGas({
  account: scorer.address,
  to: resolver,
  data: encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsEncode(CERT_PARENT), CERT_KEYS.score, current] }),
});
console.log(`ok:     the scorer can setText on ${resolver} (estimate ${gas} gas); deployer has ${formatEther(await d.pub.getBalance({ address: d.account.address }))} ETH left`);
