import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { verifyHello } from "@guildhall/steer";
import { reviveBigInts, serializeBigInts } from "../lib/room-client";

const alice = privateKeyToAccount(`0x${"0a".repeat(32)}`);
const signMessage = vi.fn(async ({ message }: { message: string }) => alice.signMessage({ message }));
const wallet = { account: { address: alice.address, type: "json-rpc" }, signMessage } as never;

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
    signMessage.mockClear();
    localStorage.clear();
  });

  const ROOM = "demo.rooms.guildhall.eth";
  async function opened() {
    const { useRoom } = await import("../lib/room-client");
    const hook = renderHook(() => useRoom(ROOM));
    await waitFor(() => expect(hook.result.current.state).not.toBeNull());
    return hook;
  }
  const hellos = () => FakeWS.last.sent.map((s) => JSON.parse(s)).filter((m: { type: string }) => m.type === "hello");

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

  it("a bare hello (sent on connect) never prompts: without a saved signature nothing goes out", async () => {
    const { result } = await opened();
    act(() => result.current.send({ type: "hello", address: alice.address }));
    expect(hellos()).toHaveLength(0);
    expect(signMessage).not.toHaveBeenCalled();
  });

  it("signHello asks once (concurrent calls share the open prompt), saves it, and a reload or reconnect reuses it with no prompt", async () => {
    const { signHello } = await import("../lib/room-client");
    const [a, b] = await Promise.all([signHello(wallet, ROOM, alice.address), signHello(wallet, ROOM, alice.address)]);
    expect(signMessage).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(await verifyHello(a, { room: ROOM })).toBe(true);
    const { result } = await opened();
    act(() => result.current.send({ type: "hello", address: alice.address })); // what the page sends on (re)connect
    expect(hellos()).toEqual([JSON.parse(serializeBigInts(a))]);
    expect(signMessage).toHaveBeenCalledTimes(1);
  });

  it("the saved signature is reused for almost 24 h, then the next hello is anonymous until the user signs again", async () => {
    const { signHello, cachedHello, HELLO_REUSE_S } = await import("../lib/room-client");
    const t = Math.floor(Date.now() / 1000);
    await signHello(wallet, ROOM, alice.address, t);
    expect(HELLO_REUSE_S).toBeGreaterThan(23 * 3600);
    expect(cachedHello(ROOM, alice.address, t + 23 * 3600)).not.toBeNull();
    expect(cachedHello(ROOM, alice.address, t + 24 * 3600)).toBeNull();
    expect(cachedHello("other.rooms.guildhall.eth", alice.address, t)).toBeNull();
  });

  it("a refused signature rejects and saves nothing", async () => {
    const { signHello, cachedHello } = await import("../lib/room-client");
    signMessage.mockRejectedValueOnce(new Error("User rejected the request"));
    await expect(signHello(wallet, ROOM, alice.address)).rejects.toThrow(/rejected/);
    expect(cachedHello(ROOM, alice.address)).toBeNull();
  });
});
