import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TACHI_CHAIN_ID } from "@guildhall/ens";
import type { Address } from "viem";

const OWNER = "0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5";
const SIG = `0x${"5a".repeat(65)}`;
const viewer = { address: undefined as Address | undefined };
const signTypedData = vi.fn(async (_req: unknown) => SIG);
vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: viewer.address, chainId: 11155111, isConnected: !!viewer.address }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: viewer.address ? { account: { address: viewer.address, type: "json-rpc" }, chain: { id: 11155111 }, signTypedData } : undefined }),
}));

import FleetPage from "../app/fleet/page";
import { buildOwnerTypedData, OWNER_META_ACTIONS, type OwnerMetaTx } from "../lib/owner-typed-data";
import { SiteHeader } from "../components/site/SiteHeader";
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
  signTypedData.mockClear();
  viewer.address = undefined;
  account = reply(404, { error: "no fleet account configured" });
  prepared = reply(200, prepareBody());
  relayed = reply(200, { hash: TX, action: "approve", txId: "3n" });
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
const ACCOUNT = "0x20E5e5a149cB6cae7AC714a313ed16E1D70E264f";
const BOT = "0x00000000000000000000000000000000000000b0";
const BROADCASTER = "0x00000000000000000000000000000000000000b1";
const VIEW = {
  address: ACCOUNT, owner: OWNER, broadcasters: [BROADCASTER], bot: BOT, timeLockSec: 86_400,
  balance: "5000000000000000n", whitelisted: 2,
  held: [{ txId: "3n", to: OWNER, value: "2000000000000000n", releaseTime: "1800000000n" }],
  pending: [{ txId: "3n", requester: BOT, target: OWNER, value: "2000000000000000n", releaseTime: "1800000000n", selector: "0xd8cb519d", fn: "native transfer", args: "0.002 ETH to x" }],
  ownerRelay: true,
};
/** GET /fleet/account answer; the default is 404 (no fleet account configured). */
let account: unknown = reply(404, { error: "no fleet account configured" });
const TX = `0x${"ab".repeat(32)}`;
/** POST /fleet/account/meta-tx/prepare answer: the unsigned meta-tx (bigints as 123n) and its typed data. */
const ZERO = "0x0000000000000000000000000000000000000000";
/** The unsigned owner meta-tx for payment #3 (native transfer of 0.002 ETH to OWNER). */
const metaTxFor = (o: { signer?: string; verifying?: string; txId?: bigint; action?: "approve" | "cancel"; target?: string } = {}): OwnerMetaTx => {
  const a = OWNER_META_ACTIONS[o.action ?? "approve"];
  return {
    txRecord: {
      txId: o.txId ?? 3n,
      params: {
        requester: BOT as Address, target: (o.target ?? OWNER) as Address, value: 2_000_000_000_000_000n, gasLimit: 100_000n,
        operationType: `0x${"0a".repeat(32)}`, executionSelector: "0xd8cb519d", executionParams: "0x",
      },
      payment: { recipient: ZERO, nativeTokenAmount: 0n, erc20TokenAddress: ZERO, erc20TokenAmount: 0n },
    },
    params: {
      chainId: 11155111n, nonce: 4n, handlerContract: (o.verifying ?? ACCOUNT) as Address, handlerSelector: a.handlerSelector, action: a.action,
      deadline: 1_800_000_600n, maxGasPrice: 0n, signer: (o.signer ?? OWNER) as Address,
    },
    data: "0x",
  };
};
/** Bigints as the server's "123n" wire form. */
const wire = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x)));
const prepareBody = (signer: string = OWNER, verifying: string = ACCOUNT, txId = 3n, o: { action?: "approve" | "cancel"; typedFrom?: OwnerMetaTx; target?: string } = {}) => {
  const metaTx = metaTxFor({ signer, verifying, txId, action: o.action, target: o.target });
  return wire({
    metaTx: { ...metaTx, txRecord: { ...metaTx.txRecord, releaseTime: 1_800_000_000n, status: 1, message: `0x${"00".repeat(32)}`, resultHash: `0x${"00".repeat(32)}` }, message: `0x${"11".repeat(32)}`, signature: "0x" },
    typedData: buildOwnerTypedData(o.typedFrom ?? metaTx, verifying as Address, "1.1.0"),
  });
};
let prepared: unknown = reply(200, prepareBody());
let relayed: unknown = reply(200, { hash: TX, action: "approve", txId: "3n" });
function serve(fleet: unknown, terms: unknown = reply(200, { token: TOKEN, platformBps: 500, steererBps: 2000 })) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith("/escrow/terms")) {
      if (terms instanceof Error) throw terms;
      return terms;
    }
    if (url.endsWith("/fleet/account")) return account;
    if (url.endsWith("/fleet/account/meta-tx/prepare")) return prepared;
    if (url.endsWith("/fleet/account/meta-tx")) return relayed;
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

  it("shows the Bloxchain account panel: address, owner, bot, broadcaster, time-lock, balance, resolvers", async () => {
    account = reply(200, VIEW);
    serve([ROOT]);
    render(<FleetPage />);
    const panel = (await screen.findByRole("heading", { name: "Governed by a Bloxchain account" })).closest("section")!;
    expect(within(panel).getByRole("link", { name: ACCOUNT })).toHaveAttribute("href", `https://sepolia.etherscan.io/address/${ACCOUNT}`);
    expect(panel).toHaveTextContent(`Owner${OWNER}`);
    expect(panel).toHaveTextContent(`Fleet bot${BOT}`);
    expect(panel).toHaveTextContent(`Broadcaster${BROADCASTER}`);
    expect(panel).toHaveTextContent("Time-lock1 day");
    expect(panel).toHaveTextContent("Balance0.005 ETH");
    expect(panel).toHaveTextContent("2 agent resolvers allowed");
    expect(panel).toHaveTextContent("payment #3 · 0.002 ETH to audit.agents.guildhall.eth · awaiting the owner");
  });

  it("lists a held payment with the fleet name when the recipient owns an agent, else the address (older server: held only)", async () => {
    const other = "0x00000000000000000000000000000000000000c9";
    account = reply(200, { ...VIEW, pending: undefined, held: [
      { txId: "3n", to: OWNER, value: "2000000000000000n", releaseTime: "1n" },
      { txId: "4n", to: other, value: "2000000000000000n", releaseTime: "1n" },
    ] });
    serve([CHILD]);
    render(<FleetPage />);
    expect(await screen.findByText("payment #3 · 0.002 ETH to audit-2.agents.guildhall.eth · awaiting the owner")).toBeInTheDocument();
    expect(screen.getByText(`payment #4 · 0.002 ETH to ${other} · awaiting the owner`)).toBeInTheDocument();
  });

  it("formats other time-locks in hours or days, and a single resolver in the singular", async () => {
    account = reply(200, { ...VIEW, timeLockSec: 7200, whitelisted: 1 });
    serve([ROOT]);
    render(<FleetPage />);
    const panel = (await screen.findByRole("heading", { name: "Governed by a Bloxchain account" })).closest("section")!;
    expect(panel).toHaveTextContent("Time-lock2 hours");
    expect(panel).toHaveTextContent("1 agent resolver allowed");
  });

  it("says No requests held when nothing waits", async () => {
    account = reply(200, { ...VIEW, held: [], pending: [] });
    serve([ROOT]);
    render(<FleetPage />);
    expect(await screen.findByText("No requests held")).toBeInTheDocument();
  });

  it("lists any held request generically: decoded function, target, arguments, release time", async () => {
    const resolver = "0x00000000000000000000000000000000000000e5";
    account = reply(200, { ...VIEW, pending: [
      { txId: "9n", requester: BOT, target: resolver, value: "0n", releaseTime: "1800000000n", selector: "0xc7279f88", fn: "setText(bytes,string,string)", args: 'alice.eth, "guild.status", "active"' },
      { txId: "10n", requester: BOT, target: resolver, value: "0n", releaseTime: "1800000000n", selector: "0xdeadbeef", fn: "0xdeadbeef", args: "" },
    ] });
    serve([ROOT]);
    render(<FleetPage />);
    expect(await screen.findByText(`request #9 · setText(bytes,string,string) on ${resolver} · alice.eth, "guild.status", "active" · awaiting the owner`)).toBeInTheDocument();
    expect(screen.getByText(`request #10 · 0xdeadbeef on ${resolver} · awaiting the owner`)).toBeInTheDocument();
    expect(screen.getAllByText("releases 2027-01-15 08:00 UTC")).toHaveLength(2);
  });

  it("shows no Approve / Cancel to a visitor or a wallet that is not the owner", async () => {
    account = reply(200, VIEW);
    serve([ROOT]);
    const { unmount } = render(<FleetPage />);
    await screen.findByText(/payment #3/);
    expect(screen.queryByRole("button", { name: "Approve request #3" })).toBeNull();
    unmount();
    viewer.address = BOT;
    render(<FleetPage />);
    await screen.findByText(/payment #3/);
    expect(screen.queryByRole("button", { name: "Approve request #3" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel request #3" })).toBeNull();
  });

  it("the owner approves: prepare, sign the typed data in the wallet, post the signed meta-tx, show the tx", async () => {
    viewer.address = OWNER as Address;
    account = reply(200, VIEW);
    serve([ROOT]);
    render(<FleetPage />);
    expect(await screen.findByRole("button", { name: "Cancel request #3" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Approve request #3" }));
    expect(await screen.findByRole("link", { name: TX })).toHaveAttribute("href", `https://sepolia.etherscan.io/tx/${TX}`);
    expect(screen.getByText(/Approved ·/)).toBeInTheDocument();
    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(posts.map(([u]) => u)).toEqual(["http://srv.test/fleet/account/meta-tx/prepare", "http://srv.test/fleet/account/meta-tx"]);
    expect(JSON.parse((posts[0]![1] as RequestInit).body as string)).toEqual({ txId: "3n", action: "approve" });
    expect(signTypedData).toHaveBeenCalledTimes(1);
    const req = signTypedData.mock.calls[0]![0] as { account: { address: string }; domain: { verifyingContract: string }; primaryType: string };
    expect(req.account.address).toBe(OWNER);
    expect(req.domain.verifyingContract).toBe(ACCOUNT);
    expect(req.primaryType).toBe("MetaTransaction");
    const relayedBody = JSON.parse((posts[1]![1] as RequestInit).body as string);
    expect(relayedBody.metaTx.signature).toBe(SIG);
    expect(relayedBody.metaTx.txRecord.txId).toBe("3n");
    expect(screen.queryByRole("button", { name: "Approve request #3" })).toBeNull();
  });

  it("the owner cancels; a refused relay shows the server's reason", async () => {
    viewer.address = OWNER as Address;
    account = reply(200, VIEW);
    relayed = reply(403, { error: "not signed by the account's owner" });
    prepared = reply(200, prepareBody(OWNER, ACCOUNT, 3n, { action: "cancel" }));
    serve([ROOT]);
    render(<FleetPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel request #3" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not cancel request #3: not signed by the account's owner");
    expect(screen.getByRole("button", { name: "Cancel request #3" })).toBeEnabled();
  });

  it("refuses to sign a meta-tx the server prepared for another signer or account", async () => {
    viewer.address = OWNER as Address;
    account = reply(200, VIEW);
    prepared = reply(200, prepareBody(BOT));
    serve([ROOT]);
    render(<FleetPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve request #3" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("another signer");
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("refuses to sign when the server's typed data, action or request is not the clicked one", async () => {
    viewer.address = OWNER as Address;
    account = reply(200, VIEW);
    serve([ROOT]);
    const cases: [unknown, RegExp][] = [
      // typed data for another request than the meta-tx it came with
      [prepareBody(OWNER, ACCOUNT, 3n, { typedFrom: metaTxFor({ txId: 4n }) }), /typed data does not match its meta-tx/],
      // typed data that signs a cancel's handler while the meta-tx says approve
      [prepareBody(OWNER, ACCOUNT, 3n, { typedFrom: metaTxFor({ action: "cancel" }) }), /typed data does not match its meta-tx/],
      // a cancel prepared when Approve was clicked
      [prepareBody(OWNER, ACCOUNT, 3n, { action: "cancel" }), /prepared a cancel, not the approve you clicked/],
      // another request id
      [prepareBody(OWNER, ACCOUNT, 4n), /request #4/],
      // the same id, another recipient than the page shows
      [prepareBody(OWNER, ACCOUNT, 3n, { target: BOT }), new RegExp(`calls ${BOT}`, "i")],
    ];
    for (const [body, why] of cases) {
      prepared = reply(200, body);
      const { unmount } = render(<FleetPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Approve request #3" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(why);
      unmount();
    }
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("an unplanned request shows a red UNEXPECTED warning with every decoded inner call, and Approve asks to confirm", async () => {
    const resolver = "0x00000000000000000000000000000000000000e5";
    const longKey = `guild.${"x".repeat(120)}`;
    const decoded = {
      fn: "multicall(bytes[])",
      args: [{ name: "data", type: "bytes[]", value: "2 call(s)", calls: [
        { fn: "grantSetterRoles(bytes,address)", args: [{ name: "setter", type: "bytes", value: "0x10", call: { fn: "setText(bytes,string,string)", args: [{ name: "key", type: "string", value: JSON.stringify(longKey) }] } }, { name: "account", type: "address", value: BOT }] },
        { fn: "grantRootRoles(uint256,address)", args: [{ name: "roleBitmap", type: "uint256", value: "16" }, { name: "account", type: "address", value: BOT }] },
      ] }],
    };
    viewer.address = OWNER as Address;
    account = reply(200, { ...VIEW, pending: [
      { txId: "9n", requester: BOT, target: resolver, value: "0n", releaseTime: "1800000000n", selector: "0x9e5d0b44", fn: "multicall(bytes[])", args: "[…]",
        planned: false, decoded, setup: { stage: "grants", child: "kid.agents.guildhall.eth", planned: false, what: "UNEXPECTED: does not match the planned setup: kid.agents.guildhall.eth ENS grants (multicall(bytes[]) on x)" } },
    ] });
    serve([ROOT]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<FleetPage />);
    const note = await screen.findByRole("note");
    expect(note).toHaveTextContent("UNEXPECTED: does not match the planned setup");
    expect(note).toHaveTextContent("kid.agents.guildhall.eth ENS grants");
    expect(note).toHaveTextContent("grantRootRoles(uint256,address)");
    expect(note).toHaveTextContent(longKey); // nothing clipped
    expect(within(note).getAllByText(BOT)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Approve request #9" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]![0])).toMatch(/UNEXPECTED/);
    // declined: nothing prepared, nothing signed
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/meta-tx/prepare"))).toBe(false);
    expect(signTypedData).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("a planned request shows no warning and Approve asks no confirmation", async () => {
    viewer.address = OWNER as Address;
    account = reply(200, { ...VIEW, pending: VIEW.pending.map((p) => ({ ...p, planned: true })) });
    serve([ROOT]);
    const confirm = vi.spyOn(window, "confirm");
    render(<FleetPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve request #3" }));
    expect(await screen.findByRole("link", { name: TX })).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("without a broadcaster on the server, the owner is told approvals need the CLI", async () => {
    viewer.address = OWNER as Address;
    account = reply(200, { ...VIEW, ownerRelay: false });
    serve([ROOT]);
    render(<FleetPage />);
    expect(await screen.findByText(/approvals need the CLI/)).toHaveTextContent("npm run fleet -- --approve <id>");
    expect(screen.queryByRole("button", { name: "Approve request #3" })).toBeNull();
  });

  it("shows no panel when no fleet account is configured (404)", async () => {
    serve([ROOT]);
    render(<FleetPage />);
    await screen.findByRole("link", { name: "audit.agents.guildhall.eth" });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/fleet/account"))).toBe(true));
    expect(screen.queryByRole("heading", { name: "Governed by a Bloxchain account" })).toBeNull();
    expect(screen.queryByText("Fleet account unavailable")).toBeNull();
  });

  it("says Fleet account unavailable on 502, and the fleet still shows", async () => {
    account = reply(502, { error: "could not read the fleet account" });
    serve([ROOT]);
    render(<FleetPage />);
    expect(await screen.findByText("Fleet account unavailable")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "audit.agents.guildhall.eth" })).toBeInTheDocument();
  });

  it("header links to /fleet", () => {
    render(<SiteHeader />);
    expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Fleet" })).toHaveAttribute("href", "/fleet");
  });
});
