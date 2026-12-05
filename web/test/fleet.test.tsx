import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TACHI_CHAIN_ID } from "@guildhall/ens";
import FleetPage from "../app/fleet/page";
import { SiteHeader } from "../components/site/SiteHeader";

const OWNER = "0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5";
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
const fetchMock = vi.fn();

const base = {
  owner: OWNER, capability: "security-review", resolver: null,
  selfReported: { jobs: null, findings: null, rating: null }, payment: null, teachers: [],
};
const ROOT = {
  ...base, agentId: "1n", ensName: "audit.agents.guildhall.eth", generation: 0, parent: null, status: "active",
  jobs: 2, scoreSum: 150,
  selfReported: { jobs: 3, findings: 4, rating: 75 },
  payment: [{ chainId: `${TACHI_CHAIN_ID}n`, token: "0x00000000000000000000000000000000000000d1" }],
  teachers: [{ certName: "alice.certified.guildhall.eth", lessons: 2, inherited: 1 }],
};
const CHILD = { ...base, agentId: "2n", ensName: "audit-2.agents.guildhall.eth", generation: 1, parent: "audit.agents.guildhall.eth", status: "retired", jobs: 0 };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.NEXT_PUBLIC_TACHI_EXPLORER;
  const a = "0x00000000000000000000000000000000000000a1";
  Object.assign(process.env, {
    NEXT_PUBLIC_ROOM_SERVER: "http://srv.test", NEXT_PUBLIC_ESCROW_RELAY: a, NEXT_PUBLIC_ESCROW: a, NEXT_PUBLIC_USD: a,
    NEXT_PUBLIC_AGENT_REGISTRY: a, NEXT_PUBLIC_CERT_PARENT: "certified.guildhall.eth", NEXT_PUBLIC_ROOMS_PARENT: "rooms.guildhall.eth",
    NEXT_PUBLIC_CERT_REGISTRAR: a, NEXT_PUBLIC_ROOM_REGISTRAR: a,
  });
});

const TOKEN = "0x00000000000000000000000000000000000000d1";
/** GET /fleet answers `fleet`; GET /escrow/terms answers `terms` (a promise that never settles: still loading). */
function serve(fleet: unknown, terms: unknown = reply(200, { token: TOKEN, platformBps: 500, steererBps: 2000 })) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith("/escrow/terms")) {
      if (terms instanceof Error) throw terms;
      return terms;
    }
    if (url.endsWith("/fleet")) return fleet instanceof Error ? Promise.reject(fleet) : reply(200, fleet);
    return reply(404, { error: "no route" });
  });
}

const card = (name: string) => screen.getByRole("link", { name }).closest("article")!;

describe("fleet page", () => {
  it("renders parent and child nested, with generation and status", async () => {
    serve([ROOT, CHILD]);
    render(<FleetPage />);
    const rootLink = await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    expect(rootLink).toHaveAttribute("href", "https://sepolia.app.ens.domains/audit.agents.guildhall.eth");
    const rootItem = rootLink.closest("li")!;
    const nested = within(rootItem).getByRole("list", { name: "Children of audit.agents.guildhall.eth" });
    expect(within(nested).getByRole("link", { name: "audit-2.agents.guildhall.eth" })).toBeInTheDocument();
    expect(card("audit.agents.guildhall.eth")).toHaveTextContent("gen 0");
    expect(card("audit-2.agents.guildhall.eth")).toHaveTextContent("gen 1");
    expect(card("audit.agents.guildhall.eth")).toHaveTextContent("avg +75 · 2 ratings");
    expect(card("audit-2.agents.guildhall.eth")).toHaveTextContent("no ratings yet");
    expect(card("audit.agents.guildhall.eth")).toHaveTextContent("Reported by the agent on ENS: 3 jobs · 4 findings · rating +75");
    await waitFor(() => expect(card("audit.agents.guildhall.eth")).toHaveTextContent("Paid in tUSD on Tachi"));
    expect(within(card("audit.agents.guildhall.eth")).getByRole("link", { name: OWNER })).toHaveAttribute("href", `https://signet.tachibtcscan.com/evm/address/${OWNER}`);
  });

  it("uses h2 for agent names and h3 for Teachers", async () => {
    serve([ROOT]);
    render(<FleetPage />);
    await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    expect(screen.getByRole("heading", { level: 2, name: "audit.agents.guildhall.eth" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Teachers" })).toBeInTheDocument();
  });

  it("shows the rating count without an average when scoreSum is missing", async () => {
    serve([{ ...ROOT, jobs: 3, scoreSum: undefined }]);
    render(<FleetPage />);
    await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    expect(card("audit.agents.guildhall.eth")).toHaveTextContent("3 ratings");
    expect(card("audit.agents.guildhall.eth")).not.toHaveTextContent("avg");
  });

  it("retired agents are marked Retired", async () => {
    serve([ROOT, CHILD]);
    render(<FleetPage />);
    await screen.findByRole("link", { name: "audit-2.agents.guildhall.eth" });
    expect(card("audit-2.agents.guildhall.eth")).toHaveTextContent("Retired");
    expect(card("audit.agents.guildhall.eth")).not.toHaveTextContent("Retired");
  });

  it("teachers list lesson counts and inherited counts", async () => {
    serve([ROOT, CHILD]);
    render(<FleetPage />);
    await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    expect(card("audit.agents.guildhall.eth")).toHaveTextContent("alice.certified.guildhall.eth · 2 lessons (1 inherited)");
    expect(card("audit-2.agents.guildhall.eth")).toHaveTextContent("No lessons yet");
  });

  it("a parent missing from the list makes its child a root; empty list says so; unknown status is flagged", async () => {
    serve([{ ...CHILD, status: "unknown", parent: "gone.agents.guildhall.eth" }]);
    render(<FleetPage />);
    expect(await screen.findByText("status unavailable")).toBeInTheDocument();
    serve([]);
    render(<FleetPage />);
    expect(await screen.findByText(/No agents yet/)).toBeInTheDocument();
  });

  it("shows an error when the room server is unreachable", async () => {
    serve(new Error("down"));
    render(<FleetPage />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not load the fleet: down"));
  });

  it("says Paid in tUSD on Tachi only when the payment list holds the escrow's token on Tachi", async () => {
    const other = { ...ROOT, agentId: "3n", ensName: "other.agents.guildhall.eth", payment: [{ chainId: `${TACHI_CHAIN_ID}n`, token: "0x00000000000000000000000000000000000000ee" }] };
    const sepolia = { ...ROOT, agentId: "4n", ensName: "sep.agents.guildhall.eth", payment: [{ chainId: "11155111n", token: TOKEN }] };
    serve([ROOT, other, sepolia]);
    render(<FleetPage />);
    await screen.findByRole("link", { name: "other.agents.guildhall.eth" });
    await waitFor(() => expect(card("audit.agents.guildhall.eth")).toHaveTextContent("Paid in tUSD on Tachi"));
    expect(card("other.agents.guildhall.eth")).not.toHaveTextContent("Paid in tUSD");
    expect(card("sep.agents.guildhall.eth")).not.toHaveTextContent("Paid in tUSD");
  });

  it("shows no payment line while the escrow terms load or when they fail", async () => {
    serve([ROOT], new Promise(() => {}));
    const { unmount } = render(<FleetPage />);
    await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    expect(card("audit.agents.guildhall.eth")).not.toHaveTextContent("Paid in tUSD");
    unmount();
    serve([ROOT], reply(502, { error: "could not read the escrow terms" }));
    render(<FleetPage />);
    await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/escrow/terms")).length).toBe(2));
    expect(card("audit.agents.guildhall.eth")).not.toHaveTextContent("Paid in tUSD");
  });

  it("header links to /fleet", () => {
    render(<SiteHeader />);
    expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Fleet" })).toHaveAttribute("href", "/fleet");
  });
});
