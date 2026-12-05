import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Stats } from "../lib/stats";

const fetchStats = vi.fn<(base?: string) => Promise<Stats | null>>();
vi.mock("../lib/stats", async (orig) => ({ ...(await orig<typeof import("../lib/stats")>()), fetchStats: (base?: string) => fetchStats(base) }));

import Home from "../app/page";
import { SiteHeader } from "../components/site/SiteHeader";
import { SiteFooter } from "../components/site/SiteFooter";

const STATS: Stats = { rooms: 3, open: 1, paidOut: 1, steerers: 4, proven: 2, credited: 1, agents: 1 };
const TX = (b: string) => `0x${b.repeat(32)}`;
const RELAY = "0x9cd173c800000000000000000000000000000001";
const RELAY_PAGE = `https://signet.tachibtcscan.com/evm/address/${RELAY}`;

beforeEach(() => {
  fetchStats.mockReset();
  delete process.env.NEXT_PUBLIC_SEPOLIA_EXPLORER;
  delete process.env.NEXT_PUBLIC_TACHI_EXPLORER;
  process.env.NEXT_PUBLIC_ESCROW_RELAY = RELAY;
});

const numbers = () => screen.getByRole("region", { name: "Live numbers" });
const proof = () => screen.getByRole("region", { name: "The recorded run" });
const valueOf = (label: string) => within(numbers()).getByText(label).closest("div")!.querySelector("dd")!;

describe("landing page", () => {
  it("has the hero heading and primary CTAs to /tasks and /register", async () => {
    fetchStats.mockResolvedValue(null);
    render(<Home />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/steer an AI auditor/i);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/Proofs, not opinions/i);
    const hero = screen.getByRole("region", { name: "Introduction" });
    expect(within(hero).getByRole("link", { name: "Browse open tasks" })).toHaveAttribute("href", "/tasks");
    expect(within(hero).getByRole("link", { name: "Get certified" })).toHaveAttribute("href", "/register");
    await waitFor(() => expect(fetchStats).toHaveBeenCalled());
  });

  it("shows a dash for every number when the stats can't be loaded", async () => {
    fetchStats.mockResolvedValue(null);
    render(<Home />);
    await waitFor(() => expect(fetchStats).toHaveBeenCalled());
    await waitFor(() => expect(valueOf("Rooms posted")).toHaveTextContent("—"));
    expect(valueOf("Findings proven by an exploit test")).toHaveTextContent("—");
    expect(within(proof()).queryAllByRole("link")).toHaveLength(0);
  });

  it("shows the live numbers from the room server", async () => {
    fetchStats.mockResolvedValue(STATS);
    render(<Home />);
    await waitFor(() => expect(valueOf("Rooms posted")).toHaveTextContent("3"));
    expect(valueOf("Findings proven by an exploit test")).toHaveTextContent("2");
    expect(valueOf("Jobs paid out")).toHaveTextContent("1");
    expect(valueOf("Certified steerers who steered")).toHaveTextContent("4");
  });

  it("without a lastRun the proof section has no tx links", async () => {
    fetchStats.mockResolvedValue(STATS);
    render(<Home />);
    await waitFor(() => expect(valueOf("Rooms posted")).toHaveTextContent("3"));
    expect(within(proof()).queryAllByRole("link")).toHaveLength(0);
    expect(within(proof()).getByText(/No job has been paid out/)).toBeInTheDocument();
  });

  it("shows each escrow tx hash and links to the relay's transaction list on Tachi (Tachi has no EVM tx pages)", async () => {
    fetchStats.mockResolvedValue({ ...STATS, lastRun: { room: "vault-ab12.rooms.guildhall.eth", jobId: "1", fundTx: TX("f1"), creditTx: TX("c1"), releaseTx: TX("a1") } });
    render(<Home />);
    const fund = await within(proof()).findByRole("link", { name: /escrow funded/i });
    expect(fund).toHaveAttribute("href", RELAY_PAGE);
    expect(within(proof()).getByRole("link", { name: /steer credited/i })).toHaveAttribute("href", RELAY_PAGE);
    expect(within(proof()).getByRole("link", { name: /escrow released/i })).toHaveAttribute("href", RELAY_PAGE);
    expect(fund).toHaveAccessibleName(/relay.s transactions/i);
    for (const b of ["f1", "c1", "a1"]) {
      const hash = within(proof()).getByTitle(TX(b));
      expect(hash).toHaveTextContent(`${TX(b).slice(0, 10)}…${TX(b).slice(-6)}`);
      expect(within(proof()).getByText(TX(b))).toBeInTheDocument(); // the full hash, for screen readers and copying
    }
    expect(within(proof()).queryAllByRole("link").every((a) => !a.getAttribute("href")!.includes("/tx/"))).toBe(true);
    expect(within(proof()).getByRole("link", { name: "vault-ab12.rooms.guildhall.eth" })).toHaveAttribute("href", "/vault-ab12.rooms.guildhall.eth");
  });

  it("without a configured relay, shows the hashes but no explorer links", async () => {
    delete process.env.NEXT_PUBLIC_ESCROW_RELAY;
    fetchStats.mockResolvedValue({ ...STATS, lastRun: { room: "vault-ab12.rooms.guildhall.eth", jobId: "1", creditTx: TX("c1") } });
    render(<Home />);
    expect(await within(proof()).findByTitle(TX("c1"))).toBeInTheDocument();
    expect(within(proof()).queryByRole("link", { name: /steer credited/i })).toBeNull();
  });

  it("omits the links for txs the server did not record", async () => {
    fetchStats.mockResolvedValue({ ...STATS, lastRun: { room: "vault-ab12.rooms.guildhall.eth", jobId: "1", creditTx: TX("c1") } });
    render(<Home />);
    await within(proof()).findByRole("link", { name: /steer credited/i });
    expect(within(proof()).queryByRole("link", { name: /escrow funded/i })).toBeNull();
    expect(within(proof()).queryByRole("link", { name: /escrow released/i })).toBeNull();
  });
});

describe("site chrome", () => {
  it("header nav links to /tasks, /post and /register", () => {
    render(<SiteHeader />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    const hrefs = within(nav).getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(expect.arrayContaining(["/tasks", "/post", "/register"]));
    expect(screen.getByRole("link", { name: "Guildhall home" })).toHaveAttribute("href", "/");
  });

  it("footer carries the testnet notice", () => {
    render(<SiteFooter />);
    expect(screen.getByRole("contentinfo")).toHaveTextContent(/testnet/i);
  });
});

describe("fetchStats", () => {
  it("returns null on a network error or a non-200, and the stats on 200", async () => {
    const { fetchStats: real } = await vi.importActual<typeof import("../lib/stats")>("../lib/stats");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await real("http://srv.test")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) })));
    expect(await real("http://srv.test")).toBeNull();
    const ok = vi.fn(async (_u: string) => ({ ok: true, status: 200, json: async () => STATS }));
    vi.stubGlobal("fetch", ok);
    expect(await real("http://srv.test/")).toEqual(STATS);
    expect(ok.mock.calls[0]![0]).toBe("http://srv.test/stats");
    vi.unstubAllGlobals();
  });

  it("needs only NEXT_PUBLIC_ROOM_SERVER: other missing variables don't blank the ledger", async () => {
    const { fetchStats: real } = await vi.importActual<typeof import("../lib/stats")>("../lib/stats");
    for (const k of Object.keys(process.env)) if (k.startsWith("NEXT_PUBLIC_")) delete process.env[k];
    process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test/";
    const ok = vi.fn(async (_u: string) => ({ ok: true, status: 200, json: async () => STATS }));
    vi.stubGlobal("fetch", ok);
    expect(await real()).toEqual(STATS);
    expect(ok.mock.calls[0]![0]).toBe("http://srv.test/stats");
    vi.unstubAllGlobals();
  });

  it("gives up after 3 s when the room server never answers", async () => {
    const { fetchStats: real } = await vi.importActual<typeof import("../lib/stats")>("../lib/stats");
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn((_u: string, init?: { signal?: AbortSignal }) => new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
      })));
      let settled: Stats | null | "pending" = "pending";
      const p = real("http://srv.test").then((v) => { settled = v; });
      await vi.advanceTimersByTimeAsync(2999);
      expect(settled).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(settled).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("returns null without a configured room server", async () => {
    const { fetchStats: real } = await vi.importActual<typeof import("../lib/stats")>("../lib/stats");
    delete process.env.NEXT_PUBLIC_ROOM_SERVER;
    expect(await real()).toBeNull();
  });

  it("explorer links honour the optional NEXT_PUBLIC_* overrides", async () => {
    const { sepoliaTxUrl, tachiRelayUrl } = await vi.importActual<typeof import("../lib/stats")>("../lib/stats");
    expect(tachiRelayUrl()).toBe(RELAY_PAGE);
    process.env.NEXT_PUBLIC_SEPOLIA_EXPLORER = "https://sep.example/";
    process.env.NEXT_PUBLIC_TACHI_EXPLORER = "https://tachi.example";
    expect(sepoliaTxUrl("0x1")).toBe("https://sep.example/tx/0x1");
    expect(tachiRelayUrl()).toBe(`https://tachi.example/evm/address/${RELAY}`);
    delete process.env.NEXT_PUBLIC_ESCROW_RELAY;
    expect(tachiRelayUrl()).toBeNull();
  });
});
