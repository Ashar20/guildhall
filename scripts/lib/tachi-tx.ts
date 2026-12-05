/**
 * Tachi Signet helpers shared by the scripts (seed, fleet): keys, balances, simulate-sign-send-wait,
 * views and funding an address with sats. Never prints keys.
 */
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  MAX_GAS_PER_EVM_CALL,
  MIN_GAS_PRICE,
  TachiClient,
  buildCallTx,
  buildDeployTx,
  evmAddressFromPubKey,
  evmTxHash,
  maxGasFeeSats,
  signEVMTx,
  type EVMTx,
} from "@tachibtc/tachi-sdk-ts";
import { done, env, sleep } from "./log.js";
import { bytesToHex, decodeFunctionResult, encodeFunctionData, getAddress, hexToBytes, isAddress, parseAbi, type Address, type Hex } from "viem";

let client: TachiClient | undefined;
/** The Tachi RPC client, created on first use (importing this module needs no TACHI_RPC_URL). */
export const getTachi = () => (client ??= new TachiClient({ baseUrl: env("TACHI_RPC_URL") }));

const keyBytes = (label: string, v: string) => {
  const hex = v.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${label} must be a 32-byte hex key`);
  return hexToBytes(`0x${hex}`);
};

/**
 * A Tachi signer from an env var name (e.g. "TACHI_RELAY_KEY") or a raw 0x 32-byte key (the agent's own key).
 * `label` names a raw key in errors (e.g. the agent's ENS name).
 */
export function tachiKey(nameOrKey: string | Hex, label = "agent key") {
  const raw = /^0x[0-9a-fA-F]{64}$/.test(nameOrKey);
  const name = raw ? label : nameOrKey;
  const sk = raw ? keyBytes(name, nameOrKey) : keyBytes(name, env(nameOrKey));
  const pubKey = bytesToHex(schnorr.getPublicKey(sk)).slice(2); // x-only
  return { name, pubKey, address: getAddress(evmAddressFromPubKey(pubKey)), sign: (h: Uint8Array) => schnorr.sign(h, sk), sk };
}
export type TachiKey = ReturnType<typeof tachiKey>;

export const sats = async (k: TachiKey) => BigInt((await getTachi().getAddress(k.pubKey)).balance_sat);

let relayAddress: Address | undefined;
export async function view<T>(to: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const r = await getTachi().evmCall({ from: (relayAddress ??= tachiKey("TACHI_RELAY_KEY").address), to, data });
  if (r.status !== 1) throw new Error(`${functionName} view on ${to} failed: ${r.error ?? r.return_data}`);
  return decodeFunctionResult({ abi, functionName, data: r.return_data as Hex } as never) as T;
}
export const hasCode = async (a: string | undefined): Promise<boolean> => {
  if (!a || !isAddress(a)) return false;
  const { code } = await getTachi().getEvmCode(a);
  return !!code && code !== "0x";
};

/** Every tx sent through `sendEvm` this run, so a script can print them. */
export const txs: { what: string; hash: string }[] = [];

/** Simulate, build, sign, send, wait; throws unless the receipt has status 1. */
export async function sendEvm(k: TachiKey, what: string, p: { initCode: Hex } | { to: Address; data: Hex }, extra: { owner: string; amount: bigint }[] = []) {
  const sim = await getTachi().evmCall("initCode" in p ? { from: k.address, data: p.initCode } : { from: k.address, to: p.to, data: p.data });
  if (sim.status !== 1) throw new Error(`${what} simulation failed: ${sim.error ?? sim.return_data}`);
  const used = BigInt(sim.gas_used);
  if (used > MAX_GAS_PER_EVM_CALL) throw new Error(`${what} needs ${used} gas, over Tachi's 1,000,000 cap`);
  const g = (used * 12n + 9n) / 10n;
  const gasLimit = g < MAX_GAS_PER_EVM_CALL ? g : MAX_GAS_PER_EVM_CALL;
  const gasPrice = MIN_GAS_PRICE;
  const need = maxGasFeeSats({ gasLimit, gasPrice }) + extra.reduce((s, o) => s + o.amount, 0n);
  const { vtxos } = await getTachi().getAddressVtxos(k.pubKey);
  const inputs: string[] = [];
  let total = 0n;
  for (const v of vtxos.filter((x) => !x.spent && !x.locked).sort((a, b) => b.amount - a.amount)) {
    if (total >= need) break;
    inputs.push(v.id);
    total += BigInt(v.amount);
  }
  if (total < need) throw new Error(`${k.name} has ${total} spendable sats, ${what} needs ${need}`);
  const outputs = [...extra, ...(total > need ? [{ owner: k.pubKey, amount: total - need }] : [])];
  const common = { inputs, outputs, pubKey: k.pubKey, nonce: await getTachi().getEvmNonce(k.pubKey), gasLimit, gasPrice };
  const unsigned: EVMTx = "initCode" in p ? buildDeployTx({ ...common, initCode: p.initCode }) : buildCallTx({ ...common, to: p.to, data: p.data });
  const signed = await signEVMTx(unsigned, k.sign);
  const hash = await evmTxHash(signed);
  const r = (await getTachi().sendEvmTx(signed)).result as { code: number; log: string };
  if (r.code !== 0) throw new Error(`${what} CheckTx code ${r.code}: ${r.log}`);
  let receipt;
  for (let i = 0; i < 45 && !receipt; i++) {
    await sleep(2000);
    receipt = await getTachi().getEvmReceipt(hash).catch(() => undefined);
  }
  if (!receipt) throw new Error(`${what}: no receipt for ${hash} after 90 s (check it before re-running)`);
  if (receipt.status !== 1) throw new Error(`${what} reverted (${hash}): ${receipt.error ?? receipt.return_data}`);
  txs.push({ what, hash });
  done(`${what}: tx ${hash} (gas ${receipt.gas_used})`);
  return receipt;
}

const balanceAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/**
 * Pay `amount` sats to `to`'s x-only key. A TxCall carries plain VTXO outputs, so the payment rides as an extra
 * output on a no-op view call (`balanceOf` on the token contract `viaToken`), sent by `from`. Waits until the
 * balance is visible.
 */
export async function fundSats(from: TachiKey, to: TachiKey, amount: bigint, viaToken: Address) {
  const before = await sats(to);
  await sendEvm(
    from,
    `fund ${to.address} with ${amount} sats`,
    { to: viaToken, data: encodeFunctionData({ abi: balanceAbi, functionName: "balanceOf", args: [to.address] }) },
    [{ owner: to.pubKey, amount }],
  );
  for (let i = 0; i < 15 && (await sats(to)) < before + amount; i++) await sleep(2000);
}
