"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientMsg, ServerEvent } from "@guildhall/steer";
import { config } from "./config";

const BIG = /^-?\d+n$/;

/** Wire format: bigints travel as strings like "123n". */
export function reviveBigInts<T = unknown>(v: unknown): T {
  if (typeof v === "string") return (BIG.test(v) ? BigInt(v.slice(0, -1)) : v) as T;
  if (Array.isArray(v)) return v.map((x) => reviveBigInts(x)) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reviveBigInts(x)])) as T;
  }
  return v as T;
}

export const serializeBigInts = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));

/** The server's RoomState, with bigints revived. Its exact shape is the server's; callers narrow it. */
export type RoomState = Record<string, unknown>;

export function useRoom(name: string) {
  const [state, setState] = useState<RoomState | null>(null);
  const [events, setEvents] = useState<ServerEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const ws = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    const ctl = new AbortController();
    const base = config.roomServer.replace(/\/$/, "");
    const path = `/rooms/${name}`;
    setState(null);
    setEvents([]);
    setError(null);

    (async () => {
      try {
        const res = await fetch(`${base}${path}/state`, { signal: ctl.signal });
        if (!res.ok) throw new Error(`state ${res.status}`);
        const s = reviveBigInts<RoomState>(await res.json());
        if (closed) return;
        setState(s);
        const sock = new WebSocket(`${base.replace(/^http/, "ws")}${path}`);
        ws.current = sock;
        sock.onmessage = (e: MessageEvent) => {
          try {
            const ev = reviveBigInts<ServerEvent>(JSON.parse(String(e.data)));
            setEvents((prev) => [...prev, ev]);
          } catch {
            /* ignore malformed frames */
          }
        };
        sock.onclose = () => { if (!closed) setError("disconnected"); };
      } catch (e) {
        if (!closed && (e as Error).name !== "AbortError") setError((e as Error).message);
      }
    })();

    return () => {
      closed = true;
      ctl.abort();
      ws.current?.close();
      ws.current = null;
    };
  }, [name]);

  const send = useCallback((msg: ClientMsg) => {
    const sock = ws.current;
    if (!sock || sock.readyState !== 1) throw new Error("room socket not open");
    sock.send(serializeBigInts(msg));
  }, []);

  return { state, events, error, send };
}
