import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reviveBigInts, serializeBigInts } from "../lib/room-client";

describe("wire format", () => {
  it("revives 123n strings recursively", () => {
    expect(reviveBigInts({ a: "123n", b: ["7n", "x", "12"], c: { d: "0n" } })).toEqual({ a: 123n, b: [7n, "x", "12"], c: { d: 0n } });
  });
  it("serializes bigints as 123n strings", () => {
    expect(serializeBigInts({ nonce: 5n, n: [1n], s: "hi" })).toBe('{"nonce":"5n","n":["1n"],"s":"hi"}');
  });
});

class FakeWS {
  static last: FakeWS;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: () => void;
  readyState = 1;
  constructor(public url: string) { FakeWS.last = this; }
  send(s: string) { this.sent.push(s); }
  close() {}
}

describe("useRoom", () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
    for (const k of ["ESCROW_RELAY", "USD", "AGENT_REGISTRY"]) process.env[`NEXT_PUBLIC_${k}`] = "0x00000000000000000000000000000000000000e1";
    process.env.NEXT_PUBLIC_CERT_PARENT = "c.eth";
    process.env.NEXT_PUBLIC_ROOMS_PARENT = "r.eth";
    process.env.NEXT_PUBLIC_CERT_REGISTRAR = "0x00000000000000000000000000000000000000c7";
    process.env.NEXT_PUBLIC_ROOM_REGISTRAR = "0x00000000000000000000000000000000000000c8";
    process.env.NEXT_PUBLIC_ESCROW = "0x00000000000000000000000000000000000000e2";
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ history: [], job: { id: "5n" } }) })));
  });

  it("fetches state, opens the WS, appends events and sends bigints as strings", async () => {
    const { useRoom } = await import("../lib/room-client");
    const { result } = renderHook(() => useRoom("demo.rooms.guildhall.eth"));
    await waitFor(() => expect(result.current.state).toEqual({ history: [], job: { id: 5n } }));
    expect(fetch).toHaveBeenCalledWith("http://srv.test/rooms/demo.rooms.guildhall.eth/state", expect.anything());
    expect(FakeWS.last.url).toBe("ws://srv.test/rooms/demo.rooms.guildhall.eth");
    act(() => FakeWS.last.onmessage?.({ data: JSON.stringify({ type: "job.started", at: 1, jobId: "5", target: "t" }) }));
    expect(result.current.events).toHaveLength(1);
    act(() => result.current.send({ type: "lead.accept", leadSig: "0x01", leadNonce: 3n, leadExpiry: 9n }));
    expect(JSON.parse(FakeWS.last.sent[0])).toEqual({ type: "lead.accept", leadSig: "0x01", leadNonce: "3n", leadExpiry: "9n" });
  });
});
