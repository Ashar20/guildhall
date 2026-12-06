/**
 * Agent key store. Each agent has its own secp256k1 key, kept even-Y so its Ethereum address equals
 * its Tachi address (Tachi derives the address from the x-only pubkey). File is mode 0600; never log keys.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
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

// --- encryption at rest: scrypt(AGENT_KEYS_PASSPHRASE) -> AES-256-GCM over the JSON store ---
const SCRYPT = { n: 1 << 15, r: 8, p: 1 };
const AAD = Buffer.from("guildhall-agent-keys:v1");
const passphrase = (): string | undefined => process.env.AGENT_KEYS_PASSPHRASE || undefined;

const deriveKey = (pass: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scrypt(pass, salt, 32, { N: n, r, p, maxmem: 256 * 1024 * 1024 }, (err, k) => (err ? reject(err) : resolve(k))),
  );

type Envelope = { v: 1; kdf: "scrypt"; salt: string; n: number; r: number; p: number; iv: string; tag: string; ct: string };

async function encryptStore(plain: string, pass: string): Promise<string> {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = await deriveKey(pass, salt, SCRYPT.n, SCRYPT.r, SCRYPT.p);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(AAD);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  const env: Envelope = {
    v: 1, kdf: "scrypt", salt: salt.toString("hex"), ...SCRYPT,
    iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("base64"),
  };
  return JSON.stringify(env, null, 2);
}

const isEnvelope = (o: unknown): o is Envelope =>
  !!o && typeof o === "object" && (o as Envelope).v === 1 && (o as Envelope).kdf === "scrypt" && typeof (o as Envelope).ct === "string";

async function decryptStore(env: Envelope, pass: string, file: string): Promise<string> {
  const bad = () => new Error(`agent key store ${file}: wrong AGENT_KEYS_PASSPHRASE or the file was tampered with`);
  const { n, r, p } = env;
  if (![n, r, p].every((x) => Number.isInteger(x) && x > 0) || n > 1 << 20 || r > 32 || p > 16 || (n & (n - 1)) !== 0)
    throw new Error(`agent key store ${file} has invalid encryption parameters`);
  try {
    const key = await deriveKey(pass, Buffer.from(env.salt, "hex"), n, r, p);
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "hex"));
    d.setAAD(AAD);
    d.setAuthTag(Buffer.from(env.tag, "hex"));
    return Buffer.concat([d.update(Buffer.from(env.ct, "base64")), d.final()]).toString("utf8");
  } catch {
    throw bad();
  }
}

async function readStore(file: string): Promise<{ store: AgentKeyStore; encrypted: boolean } | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read agent key store ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
  // never echo parse errors: they can quote file contents
  const invalid = () => new Error(`agent key store ${file} is not valid JSON; fix or remove it by hand`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!isEnvelope(parsed)) return { store: parsed as AgentKeyStore, encrypted: false };
  const pass = passphrase();
  if (!pass) throw new Error(`agent key store ${file} is encrypted: set AGENT_KEYS_PASSPHRASE`);
  try {
    return { store: JSON.parse(await decryptStore(parsed, pass, file)), encrypted: true };
  } catch (e) {
    if (e instanceof SyntaxError) throw invalid();
    throw e;
  }
}

export async function loadAgentKeys(file = AGENT_KEYS_FILE): Promise<AgentKeyStore> {
  return (await readStore(file))?.store ?? {};
}

async function writeStore(store: AgentKeyStore, file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pass = passphrase();
  const body = pass ? await encryptStore(JSON.stringify(store), pass) : JSON.stringify(store, null, 2);
  // atomic: temp file (0600) in the same dir, then rename into place
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, body, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw new Error(`cannot write agent key store ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
}

export async function saveAgentKey(name: string, entry: AgentKeyEntry, file = AGENT_KEYS_FILE): Promise<void> {
  const store = await loadAgentKeys(file);
  const existing = store[name];
  if (existing && existing.key.toLowerCase() !== entry.key.toLowerCase()) {
    throw new Error(`refusing to overwrite the key stored for ${name}`);
  }
  store[name] = entry;
  await writeStore(store, file);
}

/** Rewrite the store encrypted (needs AGENT_KEYS_PASSPHRASE). Returns the number of agents. */
export async function migrateAgentKeys(file = AGENT_KEYS_FILE): Promise<number> {
  if (!passphrase()) throw new Error("AGENT_KEYS_PASSPHRASE is not set; cannot encrypt the agent key store");
  const r = await readStore(file);
  if (!r) throw new Error(`agent key store ${file} does not exist`);
  await writeStore(r.store, file);
  return Object.keys(r.store).length;
}

/** For server startup (non-fake mode): refuse to run with a missing passphrase or a plaintext store. */
export async function assertKeyStoreEncrypted(file = AGENT_KEYS_FILE): Promise<void> {
  if (!passphrase())
    throw new Error("AGENT_KEYS_PASSPHRASE is not set: the agent key store must be encrypted at rest");
  const r = await readStore(file);
  if (r && !r.encrypted)
    throw new Error(`agent key store ${file} is plaintext: run \`npm run keys:encrypt\` first`);
}

export const agentAddress = (key: Hex): Address => privateKeyToAccount(key).address;
