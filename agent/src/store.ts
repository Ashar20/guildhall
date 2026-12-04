import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Address, Hex } from "viem";
import type { CreateJobReq, PermitSig } from "@guildhall/steer";

export type RoomEvent = { type: string; at: number; [k: string]: unknown };
export type Application = { certName: string; wallet: Address; at: number; status: "pending" | "approved" | "declined" };
export type PendingJob = {
  roomNode: Hex; room: string; req: CreateJobReq; clientSig: Hex; permit: PermitSig; leadAddress: Address; createdAt: number;
};
export type RoomState = {
  name: string; jobId?: string; target?: string; paused: boolean;
  client?: Address; evaluator?: Address;
  history: RoomEvent[]; applications: Application[]; pending?: PendingJob; presence: Address[];
};

// bigint is not JSON-native (CreateJobReq / PermitSig carry bigints): tag them.
const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? { $bigint: v.toString() } : v);
const reviver = (_k: string, v: unknown) => {
  if (v && typeof v === "object" && "$bigint" in v && typeof (v as { $bigint: unknown }).$bigint === "string") {
    return BigInt((v as { $bigint: string }).$bigint);
  }
  return v;
};

let tmpSeq = 0;

export const ROOM_STORE_FILE = path.resolve(process.env.ROOM_STORE_FILE ?? path.join(import.meta.dirname, "../rooms.json"));

export function createStore(file: string, historyLimit = 500) {
  let rooms = new Map<string, RoomState>();

  const room = (name: string): RoomState => {
    let r = rooms.get(name);
    if (!r) {
      r = { name, paused: false, history: [], applications: [], presence: [] };
      rooms.set(name, r);
    }
    return r;
  };

  const push = (name: string, e: RoomEvent): RoomEvent => {
    const r = room(name);
    r.history.push(e);
    if (r.history.length > historyLimit) r.history.splice(0, r.history.length - historyLimit);
    return e;
  };

  // Saves run one at a time; each snapshots state when it runs, so the last one wins.
  let chain: Promise<void> = Promise.resolve();
  const save = (): Promise<void> => {
    const run = chain.then(doSave);
    chain = run.catch(() => {});
    return run;
  };

  const doSave = async (): Promise<void> => {
    const data = [...rooms.values()].map(({ presence: _p, ...rest }) => rest);
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(data, replacer));
    await rename(tmp, file);
  };

  const load = async (): Promise<void> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    let data: Omit<RoomState, "presence">[];
    try {
      data = JSON.parse(text, reviver) as Omit<RoomState, "presence">[];
      if (!Array.isArray(data)) throw new Error("expected an array of rooms");
    } catch (e) {
      throw new Error(`room store ${file} is corrupt: ${(e as Error).message}`);
    }
    rooms = new Map(data.map((r) => [r.name, { ...r, presence: [] }]));
  };

  const has = (name: string): boolean => rooms.has(name);

  return { room, has, push, save, load };
}

export type Store = ReturnType<typeof createStore>;
