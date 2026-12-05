/**
 * Agent key store. Each agent has its own secp256k1 key, kept even-Y so its Ethereum address equals
 * its Tachi address (Tachi derives the address from the x-only pubkey). File is mode 0600; never log keys.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const AGENT_KEYS_FILE = process.env.AGENT_KEYS_FILE ?? path.join(import.meta.dirname, "../agent-keys.json");

export type AgentKeyEntry = { key: Hex; parent?: string; generation: number };
export type AgentKeyStore = Record<string, AgentKeyEntry>;

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const toHex32 = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;

/** `key` if its public key has even Y, else n - key. */
export function evenY(key: Hex): Hex {
  const pub = secp256k1.getPublicKey(hexToBytes(key), true);
  return pub[0] === 0x02 ? key : toHex32(N - BigInt(key));
}

export function newAgentKey(): Hex {
  return evenY(bytesToHex(secp256k1.utils.randomSecretKey()));
}

export async function loadAgentKeys(file = AGENT_KEYS_FILE): Promise<AgentKeyStore> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read agent key store ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    // never echo the parse error: it can quote file contents
    throw new Error(`agent key store ${file} is not valid JSON; fix or remove it by hand`);
  }
}

export async function saveAgentKey(name: string, entry: AgentKeyEntry, file = AGENT_KEYS_FILE): Promise<void> {
  const store = await loadAgentKeys(file);
  const existing = store[name];
  if (existing && existing.key.toLowerCase() !== entry.key.toLowerCase()) {
    throw new Error(`refusing to overwrite the key stored for ${name}`);
  }
  store[name] = entry;
  await mkdir(path.dirname(file), { recursive: true });
  // atomic: temp file (0600) in the same dir, then rename into place
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw new Error(`cannot write agent key store ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
}

export const agentAddress = (key: Hex): Address => privateKeyToAccount(key).address;
