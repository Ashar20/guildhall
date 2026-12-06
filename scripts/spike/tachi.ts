/**
 * Tachi spike on Signet (idempotent: re-running skips whatever already exists on chain).
 *
 *   node --env-file=.env --import tsx scripts/spike/tachi.ts
 *
 * 0. claim the faucet's L1 deposit onto Tachi with a TxDeposit (skipped once any deposit exists)
 * a. deploy EcrecoverProbe (FOUNDRY_PROFILE=tachi artifact)
 * b. evmCall recover() on a digest signed by a known viem account and compare; then the same as a
 *    TxCall, to confirm buildCallTx end to end
 * c. deploy GuildEscrowRelay and GuildEscrow (tachi artifacts) and print the gas each used
 *    (gas measurement only: no TestUSD, no relay.init; production wiring is Task 13)
 *
 * Call sequence for an EVM tx: getEvmNonce -> evmCall (gas) -> buildDeployTx/buildCallTx -> signEVMTx
 * -> sendEvmTx (CheckTx code) -> getEvmReceipt (check status). Needs contracts built first:
 *   cd contracts && FOUNDRY_PROFILE=tachi forge build
 *
 * Signer: TACHI_RELAY_KEY (BIP-340 Schnorr). Never prints keys.
 */
import { readFileSync } from "node:fs";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  MAX_GAS_PER_EVM_CALL,
  MIN_GAS_PRICE,
  TachiClient,
  buildCallTx,
  buildDeployTx,
  contractAddress,
  evmAddressFromPubKey,
  evmTxHash,
  maxGasFeeSats,
  signEVMTx,
  type EVMTx,
} from "@tachibtc/tachi-sdk-ts";
import {
  bytesToHex,
  concatHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBytes,
  isAddressEqual,
  keccak256,
  numberToHex,
  parseAbi,
  parseSignature,
  sha256,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing ${k} in .env`);
  return v;
};

// The faucet's L1 payment to TACHI_RELAY_BTC_ADDRESS (Bitcoin Signet).
const DEPOSIT_TXID = "36cd5ad71882ceab20fce4b571bc2faf34b4b3fd2b7243699e5e1cc07c33784a";
const DEPOSIT_VOUT = 0;
const DEPOSIT_FEE_SATS = 1n; // tachi_feeEstimate?type=deposit: min = recommended = 1 sat
const SIG_CHAIN = 11155111n; // Sepolia: escrow signatures are made where users' wallets are
const GAS_HEADROOM = (g: bigint) => (g * 12n) / 10n;

const client = new TachiClient({ baseUrl: env("TACHI_RPC_URL") });
const sk = hexToBytes(`0x${env("TACHI_RELAY_KEY").replace(/^0x/, "")}`);
const pubKey = bytesToHex(schnorr.getPublicKey(sk)).slice(2); // x-only, no 0x
const sender = evmAddressFromPubKey(pubKey) as Address;
const signer = (h: Uint8Array) => schnorr.sign(h, sk);
const probeSigner = privateKeyToAccount(keccak256(toHex("guildhall-tachi-spike-ecrecover"))); // known, throwaway

const artifact = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(new URL(`../../contracts/out-tachi/${file}/${name}.json`, import.meta.url), "utf8"));
  return { initCode: j.bytecode.object as Hex, runtime: j.deployedBytecode.object as Hex };
};

const results: Record<string, string> = {};
const txs: { what: string; hash: string; gas?: number }[] = [];
async function step(id: string, title: string, fn: () => Promise<string | void>) {
  console.log(`\n(${id}) ${title}`);
  try {
    const note = await fn();
    results[id] = `OK${note ? ` ${note}` : ""}`;
  } catch (e) {
    results[id] = `FAIL: ${e instanceof Error ? e.message : String(e)}`;
  }
  console.log(`(${id}) ${results[id]}`);
  return results[id]!.startsWith("OK");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sats() {
  const a = await client.getAddress(pubKey);
  return BigInt(a.balance_sat);
}

// ── 0. deposit claim ─────────────────────────────────────────────────────────
// A TxDeposit (type 4) carrying the L1 outpoint as its one input and one output to our key for
// amount - fee. SDK 0.3.0 has no builder for it; the wire format is taurus-vault-core's encodeTachiTx
// (= daemon types.EncodeTx) and the sighash is SHA256 of the encoding with the signature empty and each
// input reduced to its vtxoId. TxDeposit consumes no nonce and nothing dedupes a re-signed retry, so
// this step only runs when the address has never had a deposit.
const be = (n: bigint | number, bytes: number) => numberToHex(BigInt(n), { size: bytes });
function encodeDeposit(amount: bigint, outpointValue: bigint, sig: Hex, forSigning: boolean): Hex {
  const txid = `0x${DEPOSIT_TXID}` as Hex;
  const vtxoId = sha256(concatHex([txid, be(DEPOSIT_VOUT, 4)]));
  const owner = `0x${pubKey}` as Hex;
  return concatHex([
    be(1, 1), // version
    be(4, 1), // TxDeposit
    be(1, 2), // inputs
    vtxoId,
    forSigning ? be(0, 32) : txid,
    be(forSigning ? 0 : DEPOSIT_VOUT, 4),
    be(forSigning ? 0n : outpointValue, 8),
    be(0, 2), // sigScript
    be(1, 2), // outputs
    be(32, 2),
    owner,
    be(amount, 8),
    be(0, 2), // script
    be(DEPOSIT_FEE_SATS, 8),
    be(0, 8), // nonce (signed, never checked for deposits)
    be(32, 2),
    owner,
    be((sig.length - 2) / 2, 2),
    sig,
    be(0, 4), // psbtPayload
  ]);
}

async function claimDeposit() {
  // getDepositStatus is in the SDK's main branch, not 0.3.0
  const res0 = await fetch(`${env("TACHI_RPC_URL")}/tachi_depositStatus?txid=${DEPOSIT_TXID}&vout=${DEPOSIT_VOUT}`);
  const st = (await res0.json()) as { status: string; claimed: boolean; amount_sat?: number };
  const history = await client.getAddressTransactions(pubKey, { pageSize: 50 });
  const prior = history.transactions.find((t) => t.type === "deposit");
  if (st.claimed || prior) {
    return `skip (already claimed: ${prior ? `deposit ${prior.tx_hash}` : "depositStatus claimed"}), balance ${await sats()} sats`;
  }
  if (st.status !== "claimable" || st.amount_sat === undefined) throw new Error(`deposit not claimable: ${st.status}`);
  const value = BigInt(st.amount_sat);
  const unsigned = encodeDeposit(value - DEPOSIT_FEE_SATS, value, "0x", true);
  const sig = bytesToHex(signer(hexToBytes(sha256(unsigned))));
  const hex = encodeDeposit(value - DEPOSIT_FEE_SATS, value, sig, false).slice(2);
  const res = await client.broadcastTxSync(hex);
  const r = res.result as { code: number; log: string; hash: string };
  if (r.code !== 0) throw new Error(`deposit CheckTx code ${r.code}: ${r.log}`);
  const hash = r.hash.toLowerCase();
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const tx = await client.getTransaction(hash).catch(() => undefined);
    if (tx && (tx as { state?: string }).state === "committed") break;
  }
  txs.push({ what: "TxDeposit claim", hash });
  console.log(`    tx deposit: ${hash}`);
  return `claimed ${value - DEPOSIT_FEE_SATS} sats (fee ${DEPOSIT_FEE_SATS}), balance ${await sats()} sats`;
}

// ── EVM tx helper ────────────────────────────────────────────────────────────
async function biggestVtxo() {
  const { vtxos } = await client.getAddressVtxos(pubKey);
  const v = vtxos.filter((x) => !x.spent && !x.locked).sort((a, b) => b.amount - a.amount)[0];
  if (!v) throw new Error("no spendable VTXO");
  return v;
}

/** Simulate for gas, build, sign, send, wait for the receipt; throws unless status is 1. */
async function sendEvm(what: string, p: { initCode: Hex } | { to: Address; data: Hex }) {
  const sim = await client.evmCall("initCode" in p ? { from: sender, data: p.initCode } : { from: sender, to: p.to, data: p.data });
  if (sim.status !== 1) throw new Error(`${what} simulation failed: ${sim.error ?? sim.return_data}`);
  // +20% headroom, clamped to the cap: near-cap deploys (escrow, relay) get whatever room is left
  if (BigInt(sim.gas_used) > MAX_GAS_PER_EVM_CALL) throw new Error(`${what} needs ${sim.gas_used} gas, over Tachi's 1,000,000 cap`);
  const gasLimit = GAS_HEADROOM(BigInt(sim.gas_used)) < MAX_GAS_PER_EVM_CALL ? GAS_HEADROOM(BigInt(sim.gas_used)) : MAX_GAS_PER_EVM_CALL;
  const gasPrice = MIN_GAS_PRICE;
  const v = await biggestVtxo();
  const fee = maxGasFeeSats({ gasLimit, gasPrice });
  const change = BigInt(v.amount) - fee;
  if (change <= 0n) throw new Error(`VTXO ${v.amount} sats cannot cover ${fee} sats of gas`);
  const common = {
    inputs: [v.id],
    outputs: [{ owner: pubKey, amount: change }],
    pubKey,
    nonce: await client.getEvmNonce(pubKey),
    gasLimit,
    gasPrice,
  };
  const unsigned: EVMTx = "initCode" in p ? buildDeployTx({ ...common, initCode: p.initCode }) : buildCallTx({ ...common, to: p.to, data: p.data });
  const signed = await signEVMTx(unsigned, signer);
  const hash = await evmTxHash(signed);
  const res = await client.sendEvmTx(signed);
  const r = res.result as { code: number; log: string };
  if (r.code !== 0) throw new Error(`${what} CheckTx code ${r.code}: ${r.log}`);
  let receipt;
  for (let i = 0; i < 30 && !receipt; i++) {
    await sleep(2000);
    receipt = await client.getEvmReceipt(hash).catch(() => undefined);
  }
  if (!receipt) throw new Error(`${what}: no receipt for ${hash} after 60s`);
  txs.push({ what, hash, gas: receipt.gas_used });
  console.log(`    tx ${what}: ${hash} (gas ${receipt.gas_used}, simulated ${sim.gas_used}, limit ${gasLimit})`);
  if (receipt.status !== 1) throw new Error(`${what} status 0 (${hash}): ${receipt.error ?? receipt.return_data}`);
  return { hash, receipt, nonce: common.nonce };
}

/** Our earlier deploys, newest first: CREATE address per used nonce, with its code. */
async function priorDeploys() {
  const n = await client.getEvmNonce(pubKey);
  const out: { address: Address; code: Hex }[] = [];
  for (let i = n - 1n; i >= 0n; i--) {
    const address = contractAddress(sender, i) as Address;
    const { code } = await client.getEvmCode(address);
    if (code && code !== "0x") out.push({ address, code: code as Hex });
  }
  return out;
}
const codeLen = (h: Hex) => (h.length - 2) / 2;

// ── a/b. ecrecover ───────────────────────────────────────────────────────────
const probeAbi = parseAbi(["function recover(bytes32 digest, uint8 v, bytes32 r, bytes32 s) pure returns (address)"]);
let probe: Address;

async function deployProbe() {
  const art = artifact("EcrecoverProbe.sol", "EcrecoverProbe");
  const found = (await priorDeploys()).find((d) => d.code.toLowerCase() === art.runtime.toLowerCase());
  if (found) {
    probe = found.address;
    return `skip (already at ${probe})`;
  }
  const { receipt } = await sendEvm("deploy EcrecoverProbe", { initCode: art.initCode });
  probe = receipt.contract_address as Address;
  return `at ${probe}, gas ${receipt.gas_used}`;
}

async function ecrecover() {
  const digest = keccak256(toHex("guildhall tachi ecrecover probe"));
  const sig = parseSignature(await probeSigner.sign({ hash: digest }));
  const v = Number(sig.v ?? BigInt(27 + (sig.yParity ?? 0)));
  const data = encodeFunctionData({ abi: probeAbi, functionName: "recover", args: [digest, v, sig.r, sig.s] });

  const call = await client.evmCall({ from: sender, to: probe, data });
  if (call.status !== 1) throw new Error(`evmCall failed: ${call.error ?? call.return_data}`);
  const viaCall = decodeFunctionResult({ abi: probeAbi, functionName: "recover", data: call.return_data as Hex });
  console.log(`    evmCall recover -> ${viaCall}, expected ${probeSigner.address}`);
  if (!isAddressEqual(viaCall, probeSigner.address)) throw new Error(`evmCall recovered ${viaCall}`);

  const { receipt } = await sendEvm("TxCall EcrecoverProbe.recover", { to: probe, data });
  const viaTx = decodeFunctionResult({ abi: probeAbi, functionName: "recover", data: receipt.return_data as Hex });
  console.log(`    TxCall recover -> ${viaTx}`);
  if (!isAddressEqual(viaTx, probeSigner.address)) throw new Error(`TxCall recovered ${viaTx}`);
  console.log("ecrecover OK");
  return `${viaCall} (evmCall and TxCall)`;
}

// ── c. deploy gas ────────────────────────────────────────────────────────────
let relay: Address | undefined;

async function deployRelay() {
  const art = artifact("GuildEscrowRelay.sol", "GuildEscrowRelay");
  const found = (await priorDeploys()).find((d) => codeLen(d.code) === codeLen(art.runtime));
  if (found) {
    relay = found.address;
    return `skip (already at ${relay}; gas in the spike doc)`;
  }
  // attestor: a placeholder (the spike measures deploy gas; credits on this relay are never made)
  const args = encodeAbiParameters(
    [{ type: "uint256" }, { type: "bytes32" }, { type: "address" }],
    [SIG_CHAIN, keccak256(toHex("guildhall-tachi-spike")), "0x000000000000000000000000000000000000dEaD"],
  );
  const { receipt } = await sendEvm("deploy GuildEscrowRelay", { initCode: concatHex([art.initCode, args]) });
  relay = receipt.contract_address as Address;
  console.log(`relay deploy gas ${receipt.gas_used}`);
  return `at ${relay}, gas ${receipt.gas_used}`;
}

async function deployEscrow() {
  const art = artifact("GuildEscrow.sol", "GuildEscrow");
  const found = (await priorDeploys()).find((d) => codeLen(d.code) === codeLen(art.runtime));
  if (found) return `skip (already at ${found.address}; gas in the spike doc)`;
  // Measurement values: token is a placeholder (the constructor never calls it); bps as in the forge cap test.
  const token = "0x000000000000000000000000000000000000dEaD";
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint16" }, { type: "uint16" }, { type: "address" }],
    [token, sender, 1000, 3000, relay ?? "0x0000000000000000000000000000000000000000"],
  );
  const { receipt } = await sendEvm("deploy GuildEscrow", { initCode: concatHex([art.initCode, args]) });
  console.log(`escrow deploy gas ${receipt.gas_used}`);
  return `at ${receipt.contract_address}, gas ${receipt.gas_used}`;
}

// ── run ──────────────────────────────────────────────────────────────────────
console.log(`Tachi sender ${sender} (x-only ${pubKey})`);
const start = await sats();
console.log(`balance ${start} sats`);

if (await step("0", "claim L1 deposit onto Tachi", claimDeposit)) {
  if (await step("a", "deploy EcrecoverProbe", deployProbe)) await step("b", "ecrecover", ecrecover);
  await step("c1", "deploy GuildEscrowRelay (gas)", deployRelay);
  await step("c2", "deploy GuildEscrow (gas)", deployEscrow);
}

console.log("\n== results ==");
for (const [k, v] of Object.entries(results)) console.log(`(${k}) ${v}`);
console.log("\n== txs ==");
for (const t of txs) console.log(`${t.what}: ${t.hash}${t.gas !== undefined ? ` gas ${t.gas}` : ""}`);
const end = await sats();
console.log(`\nbalance ${end} sats (spent ${start - end} this run)`);
if (Object.values(results).some((r) => r.startsWith("FAIL"))) process.exitCode = 1;
