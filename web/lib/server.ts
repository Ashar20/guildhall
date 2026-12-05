import { serverUrl } from "./config";
import { reviveBigInts, serializeBigInts } from "./room-client";

/** A room server reply that was not 2xx; `message` is the server's `error` text. */
export class ServerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ServerError";
  }
}

async function parse<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ServerError(res.status, body.error ?? `HTTP ${res.status}`);
  return reviveBigInts<T>(body);
}

/** GET a room server path; bigints ("123n") revived. */
export async function getJson<T>(path: string): Promise<T> {
  return parse<T>(await fetch(serverUrl(path)));
}

/** POST JSON (bigints as "123n"). Retries `tries` times, `delayMs` apart, e.g. while the server's RPC catches up with a tx. */
export async function postJson<T = unknown>(path: string, body: unknown, { tries = 1, delayMs = 2000 } = {}): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, delayMs));
    try {
      return await parse<T>(await fetch(serverUrl(path), { method: "POST", headers: { "content-type": "application/json" }, body: serializeBigInts(body) }));
    } catch (e) {
      last = e;
    }
  }
  throw last;
}
