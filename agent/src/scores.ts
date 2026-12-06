/**
 * ScoreWriter: adds credited points to a certification's `guild.score` text record on Sepolia
 * (platform key, on the certified.guildhall.eth resolver).
 *
 * `ensScores` is the real writer (ENSv2 setText, see docs/superpowers/spikes/ens-v2.md): the wallet
 * needs ROLE_SET_TEXT on the cert names' PermissionedResolver. `fakeScores` stands in for tests and
 * local runs.
 */
import type { PublicClient, WalletClient } from "viem";
import { normalize } from "viem/ens";
import { CERT_KEYS, nameResolver, readTextFrom, setTextCalldata } from "@guildhall/ens";

export type Points = 1 | 2 | 3;

export interface ScoreWriter {
  /** Reads guild.score, writes score + points; resolves with the new score. */
  add(certName: string, points: Points): Promise<number>;
}

export const isPoints = (n: unknown): n is Points => n === 1 || n === 2 || n === 3;

/**
 * Real writer: read guild.score from the resolver the cert name points at, setText(score + points)
 * on that same resolver, wait for the receipt. Adds run one at a time so two credits for one cert
 * never read the same old score, and the base is max(read, last value this process wrote): a
 * lagging load-balanced RPC backend returning the previous score cannot drop a credit (with `memory` from
 * the room store, not even after a restart). Any
 * failure throws (the server reports score.failed; the on-chain credit stands).
 */
/** Where the writer keeps the last score it wrote per cert name. server.ts passes the room store's (persisted). */
export type ScoreMemory = { get(certName: string): number | undefined; set(certName: string, score: number): void };

export function ensScores(deps: { client: PublicClient; wallet: WalletClient; memory?: ScoreMemory }): ScoreWriter {
  const { client, wallet } = deps;
  let tail: Promise<unknown> = Promise.resolve();
  const lastWritten: ScoreMemory = deps.memory ?? new Map<string, number>();

  async function addNow(certName: string, points: Points): Promise<number> {
    const name = normalize(certName);
    const resolver = await nameResolver(name, client);
    if (!resolver) throw new Error(`${name} has no resolver`);
    // A failed read throws (never looks like "no score", which would reset the score to `points`).
    const raw = await readTextFrom(resolver, name, CERT_KEYS.score, client);
    const read = raw === "" ? 0 : Number(raw);
    if (!Number.isSafeInteger(read) || read < 0) throw new Error(`${name} has a non-numeric guild.score: ${raw}`);
    const next = Math.max(read, lastWritten.get(name) ?? 0) + points;
    const call = setTextCalldata(resolver, name, CERT_KEYS.score, String(next));
    if (!wallet.account) throw new Error("score wallet has no account");
    const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: call.to, data: call.data });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`guild.score write for ${name} reverted (tx ${hash})`);
    lastWritten.set(name, next);
    return next;
  }

  return {
    add(certName, points) {
      const run = tail.then(() => addNow(certName, points));
      tail = run.catch(() => undefined); // the caller gets the error; the queue moves on
      return run;
    },
  };
}

/** In-memory scores. Set `fail` to make add() throw. */
export function fakeScores(initial: Record<string, number> = {}) {
  const scores = new Map(Object.entries(initial));
  const calls: [string, Points][] = [];
  const writer = {
    fail: undefined as string | undefined,
    scores,
    calls,
    async add(certName: string, points: Points) {
      calls.push([certName, points]);
      if (writer.fail) throw new Error(writer.fail);
      const next = (scores.get(certName) ?? 0) + points;
      scores.set(certName, next);
      return next;
    },
  };
  return writer satisfies ScoreWriter;
}

export type FakeScores = ReturnType<typeof fakeScores>;
