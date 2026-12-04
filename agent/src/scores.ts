/**
 * ScoreWriter: adds credited points to a certification's `guild.score` text record on Sepolia
 * (platform key, on the certified.guildhall.eth resolver).
 *
 * The real writer needs the ENSv2 setText calldata from the ENS spike (plan Task 1); `fakeScores`
 * stands in for tests and local runs.
 */
export type Points = 1 | 2 | 3;

export interface ScoreWriter {
  /** Reads guild.score, writes score + points; resolves with the new score. */
  add(certName: string, points: Points): Promise<number>;
}

export const isPoints = (n: unknown): n is Points => n === 1 || n === 2 || n === 3;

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
