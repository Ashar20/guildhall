import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import type { RoomSnapshot } from "../lib/room-client";

const CLIENT: Address = "0x00000000000000000000000000000000000000c1";
const ROOM = "vulnerablevault-k3f9.rooms.guildhall.eth";
const RELAY: Address = "0x00000000000000000000000000000000000000e1";
const TX = `0x${"ab".repeat(32)}`;

vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: undefined, chainId: 11155111, isConnected: false }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: undefined }),
}));
vi.mock("../lib/ens-client", () => ({ browserEnsClient: () => ({ getEnsAddress: async () => null, getEnsText: async () => null, readContract: async () => { throw new Error("unread"); }, getCode: async () => undefined }) }));
const room = { state: null as RoomSnapshot | null };
vi.mock("../lib/room-client", async (orig) => ({
  ...(await orig<typeof import("../lib/room-client")>()),
  useRoom: () => ({ state: room.state, events: [], error: null, send: vi.fn(), connected: true }),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ room: ROOM }), useSearchParams: () => new URLSearchParams("") }));

import RoomPage from "../app/[room]/page";

const nowS = () => BigInt(Math.floor(Date.now() / 1000));
const state = (over: Record<string, unknown> = {}) =>
  ({ name: ROOM, jobId: "7", paused: false, client: CLIENT, reward: 1n, history: [], applications: [], presence: [], leadOffers: [], deadline: nowS() - 10n, ...over }) as unknown as RoomSnapshot;
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
let refundReply: () => ReturnType<typeof reply> = () => reply(200, { jobId: "7", tx: TX });
const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => (url.endsWith("/refund") ? refundReply() : reply(200, [])));

beforeEach(() => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
  process.env.NEXT_PUBLIC_ESCROW_RELAY = RELAY;
  process.env.NEXT_PUBLIC_USD = "0x00000000000000000000000000000000000000d1";
  process.env.NEXT_PUBLIC_AGENT_REGISTRY = "0x00000000000000000000000000000000000000a2";
  process.env.NEXT_PUBLIC_CERT_PARENT = "certified.guildhall.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "rooms.guildhall.eth";
  process.env.NEXT_PUBLIC_CERT_REGISTRAR = "0x00000000000000000000000000000000000000c7";
  process.env.NEXT_PUBLIC_ROOM_REGISTRAR = "0x00000000000000000000000000000000000000c8";
  process.env.NEXT_PUBLIC_ESCROW = "0x00000000000000000000000000000000000000e2";
  fetchMock.mockClear();
  refundReply = () => reply(200, { jobId: "7", tx: TX });
  vi.stubGlobal("fetch", fetchMock);
  room.state = state();
});

const refundButton = () => screen.queryByRole("button", { name: "Refund the client" });

describe("refund button on the room page", () => {
  it("is hidden before the deadline", async () => {
    room.state = state({ deadline: nowS() + 3600n });
    render(<RoomPage />);
    await screen.findByRole("heading", { name: ROOM });
    expect(refundButton()).toBeNull();
  });

  it("is hidden when the job is closed (no job id left after payout, rejection or refund)", async () => {
    room.state = state({ jobId: undefined });
    render(<RoomPage />);
    await screen.findByRole("heading", { name: ROOM });
    expect(refundButton()).toBeNull();
  });

  it("is shown once the funded job's deadline has passed, with the explanation", async () => {
    render(<RoomPage />);
    expect(await screen.findByRole("button", { name: "Refund the client" })).toBeEnabled();
    expect(screen.getByText("The deadline passed without a payout, so anyone can return the escrow to the client.")).toBeInTheDocument();
  });

  it("posts to the room's refund route and shows the Tachi tx", async () => {
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Refund the client" }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0].endsWith("/refund"))).toBe(true));
    const [url, init] = fetchMock.mock.calls.find((c) => c[0].endsWith("/refund"))!;
    expect(url).toBe(`http://srv.test/jobs/${encodeURIComponent(ROOM)}/refund`);
    expect(init?.method).toBe("POST");
    const link = await screen.findByRole("link", { name: /tx 0xabababab/ });
    expect(link).toHaveAttribute("href", expect.stringContaining(`/evm/address/${RELAY}`));
    expect(refundButton()).toBeNull();
  });

  it("shows the server's error inline and lets you retry", async () => {
    refundReply = () => reply(502, { error: "refund revert" });
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Refund the client" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("refund revert");
    expect(refundButton()).toBeEnabled();
  });
});
