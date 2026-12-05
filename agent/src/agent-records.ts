/**
 * AgentRecordWriter: an agent writes its own track record (guild.jobs, guild.findings, guild.rating)
 * to its ENS name on Sepolia, signing with its own key. ENS permissions let that key write only
 * those three records, so a key outside AGENT_SELF_KEYS is refused before anything is sent.
 *
 * `ensAgentRecords` is the real writer (same pattern as scores.ts: serialised writes, wait for the
 * receipt); `fakeAgentRecords` stands in for tests. With `keysFile`, a name missing from the key store
 * re-reads the file (at most once every 5 s), so a child spawned after startup needs no restart.
 */
import { createWalletClient, http, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { AGENT_SELF_KEYS, nameResolver, readTextFrom, setTextCalldata } from "@guildhall/ens";
import { agentAddress, loadAgentKeys, type AgentKeyEntry, type AgentKeyStore } from "./agent-keys.js";

/** Minimum time between two re-reads of the key store file on a lookup miss. */
export const KEYS_RELOAD_MS = 5_000;

export interface AgentRecordWriter {
  /** The address of the key held for a name, or undefined (a miss may re-read the key store file). */
  keyAddress(ensName: string): Promise<Address | undefined>;
  read(ensName: string, key: string): Promise<string>;
  /** Sends each setText from the agent's own key; resolves with the tx hashes. Throws before sending on a bad key or no key. */
  write(ensName: string, records: [key: string, value: string][]): Promise<string[]>;
}

const isSelfKey = (k: string) => (AGENT_SELF_KEYS as readonly string[]).includes(k);

export function ensAgentRecords(o: {
  client: PublicClient;
  /** Keys already loaded. Absent: the first lookup reads `keysFile`. */
  keys?: AgentKeyStore;
  /** The key store to re-read on a lookup miss (throttled to once every `reloadMs`). */
  keysFile?: string;
  reloadMs?: number;
  now?: () => number;
  load?: (file: string) => Promise<AgentKeyStore>;
  rpcUrl?: string;
  wallet?: (key: Hex) => WalletClient;
}): AgentRecordWriter {
  const { client } = o;
  const now = o.now ?? Date.now;
  const reloadMs = o.reloadMs ?? KEYS_RELOAD_MS;
  const load = o.load ?? loadAgentKeys;
  let keys: AgentKeyStore = o.keys ?? {};
  let lastRead = o.keys ? now() : -Infinity;
  let reading: Promise<void> | undefined;
  const tails = new Map<string, Promise<unknown>>();

  /** The entry for a name in the current map: the raw name first, then its normalised form (own properties only). */
  function lookup(ensName: string): AgentKeyEntry | undefined {
    if (Object.hasOwn(keys, ensName)) return keys[ensName];
    const n = normalize(ensName);
    return Object.hasOwn(keys, n) ? keys[n] : undefined;
  }

  /** Re-reads the key store file. A missing file means no keys; a corrupt one warns (never its contents) and keeps the old map. */
  function reload(file: string): Promise<void> {
    reading ??= (async () => {
      lastRead = now();
      try {
        keys = await load(file);
      } catch (e) {
        console.warn(`agent records: key store not reloaded, keeping ${Object.keys(keys).length} key(s): ${e instanceof Error ? e.message : "read failed"}`);
      }
    })().finally(() => { reading = undefined; });
    return reading;
  }

  /** The key entry for a name; on a miss, re-reads the key store file unless it was read in the last `reloadMs`. */
  async function entryFor(ensName: string): Promise<AgentKeyEntry | undefined> {
    const hit = lookup(ensName);
    if (hit || !o.keysFile) return hit;
    if (reading) await reading;
    else if (now() - lastRead >= reloadMs) await reload(o.keysFile);
    return lookup(ensName);
  }

  async function resolverOf(name: string) {
    const resolver = await nameResolver(name, client);
    if (!resolver) throw new Error(`${name} has no resolver`);
    return resolver;
  }

  async function writeNow(ensName: string, records: [string, string][]): Promise<string[]> {
    const name = normalize(ensName);
    const entry = await entryFor(ensName);
    if (!entry) throw new Error(`no key for ${ensName}`);
    const resolver = await resolverOf(name);
    const wallet: WalletClient = o.wallet?.(entry.key) ?? createWalletClient({ account: privateKeyToAccount(entry.key), chain: sepolia, transport: http(o.rpcUrl) });
    const txs: string[] = [];
    for (const [key, value] of records) {
      const call = setTextCalldata(resolver, name, key, value);
      const hash = await wallet.sendTransaction({ account: wallet.account!, chain: sepolia, to: call.to, data: call.data });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${key} write for ${name} reverted (tx ${hash})`);
      txs.push(hash);
    }
    return txs;
  }

  return {
    async keyAddress(ensName) {
      const entry = await entryFor(ensName);
      return entry ? agentAddress(entry.key) : undefined;
    },
    async read(ensName, key) {
      const name = normalize(ensName);
      return readTextFrom(await resolverOf(name), name, key, client);
    },
    async write(ensName, records) {
      for (const [key] of records) if (!isSelfKey(key)) throw new Error(`${key} is not a record an agent may write`);
      if (!(await entryFor(ensName))) throw new Error(`no key for ${ensName}`);
      const tail = tails.get(ensName) ?? Promise.resolve();
      const run = tail.then(() => writeNow(ensName, records));
      tails.set(ensName, run.catch(() => undefined)); // the caller gets the error; the queue moves on
      return run;
    },
  };
}

/**
 * In-memory records. `keys`: the agent names that hold a key (default: every name); `owner`: the address of
 * every held key (mutable). Set `fail` to make write() throw.
 */
export function fakeAgentRecords(keys?: string[], owner: Address = "0x00000000000000000000000000000000000a9e17") {
  const writes: [string, [string, string][]][] = [];
  const values = new Map<string, string>(); // "<name>|<key>" -> value
  let txs = 0;
  const w = {
    fail: undefined as string | undefined,
    owner,
    writes,
    values,
    hasKey: (ensName: string) => !keys || keys.includes(ensName),
    keyAddress: async (ensName: string): Promise<Address | undefined> => (w.hasKey(ensName) ? w.owner : undefined),
    async read(ensName: string, key: string) {
      return values.get(`${ensName}|${key}`) ?? "";
    },
    async write(ensName: string, records: [string, string][]) {
      for (const [key] of records) if (!isSelfKey(key)) throw new Error(`${key} is not a record an agent may write`);
      if (!w.hasKey(ensName)) throw new Error(`no key for ${ensName}`);
      if (w.fail) throw new Error(w.fail);
      writes.push([ensName, records]);
      for (const [k, v] of records) values.set(`${ensName}|${k}`, v);
      return records.map(() => `0xfake${++txs}`);
    },
  };
  return w satisfies AgentRecordWriter;
}

export type FakeAgentRecords = ReturnType<typeof fakeAgentRecords>;
