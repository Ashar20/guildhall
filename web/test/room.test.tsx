import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { namehash } from "viem/ens";
import { privateKeyToAccount } from "viem/accounts";
import { ENS_V2, ROLE_REGISTRAR, ROLE_SET_ADDRESS, dnsEncode, factoryAbi, registryAbi, resolverAbi, roomResolverSalt } from "@guildhall/ens";
import { verifyDecline, verifyHello, verifyPass, verifySessionSteer, TACHI_SALT, escrowDomain, hashFeedbackUri, findingIdHash, recoverCredit, recoverFeedback, recoverRelease, registryDomain, type ServerEvent } from "@guildhall/steer";
import type { RoomSnapshot } from "../lib/room-client";

const clientKey = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const bobKey = privateKeyToAccount(`0x${"0b".repeat(32)}`);
const aliceKey = privateKeyToAccount(`0x${"0a".repeat(32)}`);
const carolKey = privateKeyToAccount(`0x${"0e".repeat(32)}`);
const CLIENT = clientKey.address;
const BOB = bobKey.address; // the lead
const ALICE = aliceKey.address; // approved steerer
const CAROL = carolKey.address; // certified, applies
const DAVE: Address = "0x00000000000000000000000000000000000000da"; // no certification
const AGENT_OWNER: Address = "0x00000000000000000000000000000000000000ad";
const REGISTRY: Address = "0x00000000000000000000000000000000000000a2";
const OTHER_OWNER: Address = "0x00000000000000000000000000000000000000ae";
const ROOM = "vulnerablevault-k3f9.rooms.guildhall.eth";
const ROOMS_REGISTRY: Address = "0x00000000000000000000000000000000000000a1";
const MEMBERS: Address = "0x00000000000000000000000000000000000000f1";
/** The room's member resolver (new rooms only: deployed with the room; absent = a room opened before room resolvers). */
const ROOM_RESOLVER = getAddress("0x00000000000000000000000000000000000000f2");
const RESOLVER_OF: Record<string, Address> = { [CLIENT.toLowerCase()]: "0x00000000000000000000000000000000000000c1", [BOB.toLowerCase()]: "0x00000000000000000000000000000000000000b1" };
const RELAY: Address = "0x00000000000000000000000000000000000000e1";
const VAULT = "src/demo/VulnerableVault.sol";
const keys = { [CLIENT]: clientKey, [BOB]: bobKey, [ALICE]: aliceKey, [CAROL]: carolKey } as Record<string, typeof clientKey>;

// ---- wallet ----
const viewer = { address: undefined as Address | undefined };
const sendTransaction = vi.fn(async (tx: { to: Address; data: Hex }) => {
  chain.onTx(tx);
  return `0x${"11".repeat(32)}` as Hex;
});
const signTypedData = vi.fn((args: Parameters<typeof clientKey.signTypedData>[0]) => keys[viewer.address!]!.signTypedData(args));
const signMessage = vi.fn(({ message }: { message: string }) => keys[viewer.address!]!.signMessage({ message }));
vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: viewer.address, chainId: 11155111, isConnected: !!viewer.address }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: viewer.address ? { account: { address: viewer.address, type: "json-rpc" }, chain: { id: 11155111 }, sendTransaction, signTypedData, signMessage } : undefined }),
}));
vi.mock("@guildhall/ens", async (orig) => ({
  ...(await orig<typeof import("@guildhall/ens")>()),
  primaryProfile: async (_c: unknown, a: Address) => ({ name: a === BOB ? "bob.eth" : null, avatar: null }),
  listDevices: async (_c: unknown, _k: Address, certName: string) => [...(deviceNames[certName] ?? [])],
}));
const deviceNames: Record<string, string[]> = {};

// ---- Sepolia, as the browser sees it ----
const chain = {
  addrs: {} as Record<string, Address>,
  texts: {} as Record<string, string>,
  registrars: new Set<string>(),
  /** ROLE_SET_ADDRESS holders on the room's member resolver. */
  addressSetters: new Set<string>(),
  deployed: new Set<string>(),
  onTx(tx: { to: Address; data: Hex }) {
    if (tx.to.toLowerCase() === ENS_V2.factory) {
      // the sender's resolver proxy now has code (only the client approves in these tests)
      chain.deployed.add(RESOLVER_OF[CLIENT.toLowerCase()]!);
      return;
    }
    if (tx.to === ROOM_RESOLVER) {
      const { functionName, args } = decodeFunctionData({ abi: resolverAbi, data: tx.data });
      if (functionName === "grantRootRoles") chain.addressSetters.add((args[1] as string).toLowerCase());
      if (functionName === "revokeRootRoles") chain.addressSetters.delete((args[1] as string).toLowerCase());
      return;
    }
    if (tx.to !== MEMBERS) return;
    const { functionName, args } = decodeFunctionData({ abi: registryAbi, data: tx.data });
    if (functionName === "grantRootRoles") chain.registrars.add((args[1] as string).toLowerCase());
    if (functionName === "revokeRootRoles") chain.registrars.delete((args[1] as string).toLowerCase());
  },
};
const fakeEns = {
  getEnsAddress: async ({ name }: { name: string }) => chain.addrs[name] ?? null,
  getEnsText: async ({ name, key }: { name: string; key: string }) => chain.texts[`${name}|${key}`] ?? null,
  getCode: async ({ address }: { address: Address }) => (chain.deployed.has(address.toLowerCase()) ? "0x6000" : undefined),
  readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args: unknown[] }) => {
    if (functionName === "findParentRegistry") return ROOMS_REGISTRY;
    if (functionName === "getSubregistry" && address === ROOMS_REGISTRY && args[0] === "vulnerablevault-k3f9") return MEMBERS;
    if (functionName === "hasRootRoles" && address === MEMBERS) return args[0] === ROLE_REGISTRAR && chain.registrars.has((args[1] as string).toLowerCase());
    if (functionName === "hasRootRoles" && address === ROOM_RESOLVER) return args[0] === ROLE_SET_ADDRESS && chain.addressSetters.has((args[1] as string).toLowerCase());
    if (functionName === "findOwner" && address === ROOMS_REGISTRY && args[0] === "vulnerablevault-k3f9") return CLIENT;
    if (functionName === "predictProxyAddress") {
      if (args[1] === roomResolverSalt(ROOM)) return (args[0] as string).toLowerCase() === CLIENT.toLowerCase() ? ROOM_RESOLVER : "0x00000000000000000000000000000000000000ff";
      return RESOLVER_OF[(args[0] as string).toLowerCase()];
    }
    throw new Error(`unexpected read ${functionName}`);
  },
  waitForTransactionReceipt: async () => ({ status: "success" }),
};
vi.mock("../lib/ens-client", () => ({ browserEnsClient: () => fakeEns }));

// ---- room server ----
const certs: Record<string, string> = {
  [BOB.toLowerCase()]: "bob.certified.guildhall.eth",
  [ALICE.toLowerCase()]: "alice.certified.guildhall.eth",
  [CAROL.toLowerCase()]: "carol.certified.guildhall.eth",
};
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
const fetchMock = vi.fn(async (url: string) => {
  const path = url.replace("http://srv.test", "");
  if (path.startsWith("/certs/")) {
    const c = certs[path.slice(7).toLowerCase()];
    return c ? reply(200, { certName: c }) : reply(404, { error: "none" });
  }
  if (path === "/agents") return reply(200, [
    { agentId: "1n", owner: AGENT_OWNER, node: "0x", ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "", jobs: 0, scoreSum: 0 },
    { agentId: "2n", owner: OTHER_OWNER, node: "0x", ensName: "gas.agents.guildhall.eth", capability: "gas", endpoint: "" },
  ]);
  if (path === `/playbook?agent=${encodeURIComponent("audit.agents.guildhall.eth")}`) {
    return reply(200, [{ id: 1, rule: "audit's own lesson", taughtBy: "bob.certified.guildhall.eth", jobId: "3", status: "active", hits: 2 }]);
  }
  if (path === "/playbook") return reply(200, [{ id: 1, rule: "check reentrancy before transfers", taughtBy: "alice.certified.guildhall.eth", jobId: "1", status: "probation", hits: 0 }]);
  return reply(404, { error: `no route ${path}` });
});

const room = {
  state: null as RoomSnapshot | null,
  events: [] as ServerEvent[],
  send: vi.fn(),
};
vi.mock("../lib/room-client", async (orig) => ({
  ...(await orig<typeof import("../lib/room-client")>()),
  useRoom: () => ({ state: room.state, events: room.events, error: null, send: room.send, connected: true }),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ room: ROOM }),
  useSearchParams: () => new URLSearchParams(search.value),
}));
const search = { value: "" };

import { NO_ENS, resetViewerCache, viewerRole } from "../lib/role";
import { serializeBigInts } from "../lib/room-client";
import RoomPage from "../app/[room]/page";
import { stubPasskeys } from "./fake-passkey";

const ev = (e: Record<string, unknown>) => ({ at: 1, ...e }) as unknown as ServerEvent;

function baseState(over: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    name: ROOM, jobId: "7", target: VAULT, paused: false, client: CLIENT, evaluator: BOB, reward: 100_000_000n, leadBps: 500,
    history: [
      ev({ type: "job.started", jobId: "7", target: VAULT }),
      ev({ type: "agent.thinking", text: "Reading withdraw()" }),
    ],
    applications: [
      { certName: "alice.certified.guildhall.eth", wallet: ALICE, at: 1, status: "approved" },
      { certName: "carol.certified.guildhall.eth", wallet: CAROL, at: 2, status: "pending" },
    ],
    presence: [CLIENT, ALICE],
    leadOffers: [],
    ...over,
  };
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
  process.env.NEXT_PUBLIC_ESCROW_RELAY = RELAY;
  process.env.NEXT_PUBLIC_USD = "0x00000000000000000000000000000000000000d1";
  process.env.NEXT_PUBLIC_AGENT_REGISTRY = REGISTRY;
  process.env.NEXT_PUBLIC_CERT_PARENT = "certified.guildhall.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "rooms.guildhall.eth";
  process.env.NEXT_PUBLIC_CERT_REGISTRAR = "0x00000000000000000000000000000000000000c7";
  process.env.NEXT_PUBLIC_ROOM_REGISTRAR = "0x00000000000000000000000000000000000000c8";
  process.env.NEXT_PUBLIC_ESCROW = "0x00000000000000000000000000000000000000e2";
  chain.addrs = {
    "bob.certified.guildhall.eth": BOB, "alice.certified.guildhall.eth": ALICE, "carol.certified.guildhall.eth": CAROL,
    [`alice.${ROOM}`]: ALICE, "bob.eth": BOB, "erin.eth": DAVE,
  };
  chain.texts = {
    [`${ROOM}|guild.steer`]: "certified:security",
    [`${ROOM}|guild.evaluate`]: "certified:security",
    [`${ROOM}|guild.target`]: VAULT,
    [`${ROOM}|guild.join`]: "invite",
    ...Object.fromEntries(["bob", "alice", "carol"].flatMap((n) => [
      [`${n}.certified.guildhall.eth|guild.skills`, "security"],
      [`${n}.certified.guildhall.eth|guild.score`, "3"],
    ])),
  };
  chain.registrars = new Set([CLIENT.toLowerCase()]);
  chain.addressSetters = new Set([CLIENT.toLowerCase()]);
  chain.deployed = new Set();
  delete process.env.NEXT_PUBLIC_DEVICE_KEEPER;
  for (const k of Object.keys(deviceNames)) delete deviceNames[k];
  localStorage.clear();
  room.state = baseState();
  room.events = [];
  search.value = "";
  for (const f of [sendTransaction, signTypedData, signMessage, fetchMock, room.send]) f.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  resetViewerCache();
});

const D = escrowDomain(RELAY, TACHI_SALT);
const sent = (type: string) => room.send.mock.calls.map((c) => c[0]).filter((m: { type: string }) => m.type === type);

describe("viewerRole", () => {
  const s = baseState();
  it("covers the six roles", () => {
    expect(viewerRole(s, NO_ENS, CLIENT)).toBe("client");
    expect(viewerRole(s, NO_ENS, BOB)).toBe("lead");
    expect(viewerRole(s, { ...NO_ENS, certName: "alice.certified.guildhall.eth", certified: true, member: true }, ALICE)).toBe("steerer");
    expect(viewerRole(s, { ...NO_ENS, certName: "carol.certified.guildhall.eth", certified: true }, CAROL)).toBe("applicant");
    expect(viewerRole({ ...s, applications: [] }, { ...NO_ENS, certName: "carol.certified.guildhall.eth", certified: true }, CAROL)).toBe("certified");
    expect(viewerRole(s, NO_ENS, DAVE)).toBe("visitor");
    expect(viewerRole(s, NO_ENS, undefined)).toBe("visitor");
  });
  it("the client and the lead stay client and lead even with a certification and membership", () => {
    const all = { certName: "x.certified.guildhall.eth", certified: true, member: true, canApprove: true };
    expect(viewerRole(s, all, CLIENT)).toBe("client");
    expect(viewerRole(s, all, BOB)).toBe("lead");
  });
});

describe("/[room] page", () => {
  it("links back to the task list at /tasks", async () => {
    viewer.address = DAVE;
    render(<RoomPage />);
    expect(await screen.findByRole("link", { name: /Open tasks/ })).toHaveAttribute("href", "/tasks");
  });

  it("presence names are separated by a comma that screen readers read", async () => {
    viewer.address = DAVE;
    render(<RoomPage />);
    const here = await screen.findByLabelText("Here now");
    await waitFor(() => expect(here.textContent).toMatch(/…[0-9a-f]{4}, \S/i));
  });

  it("presence never prompts on its own; [Show my name here] signs once and sends the signed hello", async () => {
    viewer.address = CAROL; // connected, not listed
    render(<RoomPage />);
    const show = await screen.findByRole("button", { name: "Show my name here" });
    await new Promise((r) => setTimeout(r, 20));
    expect(signMessage).not.toHaveBeenCalled();
    expect(sent("hello").filter((m: { signature?: string }) => m.signature)).toEqual([]); // only the bare connect hello
    fireEvent.click(show);
    const signed = () => sent("hello").filter((m: { signature?: string }) => m.signature);
    await waitFor(() => expect(signed()).toHaveLength(1));
    const h = signed()[0] as { address: Address; at: number; signature: Hex };
    expect(h.address).toBe(CAROL);
    expect(await verifyHello(h, { room: ROOM })).toBe(true);
    expect(signMessage).toHaveBeenCalledTimes(1);
  });

  it("a listed viewer sees no [Show my name here]", async () => {
    viewer.address = ALICE; // in baseState's presence
    render(<RoomPage />);
    await screen.findByLabelText("Here now");
    expect(screen.queryByRole("button", { name: "Show my name here" })).toBeNull();
  });

  it("the rules panel is a region named by its heading, before and after the rules load", async () => {
    viewer.address = DAVE;
    render(<RoomPage />);
    expect(screen.getByRole("region", { name: "Rules" })).toBeInTheDocument();
    expect(await screen.findByText(VAULT, { exact: false, selector: "dd" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Rules" })).toContainElement(screen.getByText(VAULT, { exact: false, selector: "dd" }));
  });

  it("a visitor sees the rules, \"Register to steer\" and no steer box", async () => {
    viewer.address = DAVE;
    render(<RoomPage />);
    const link = await screen.findByRole("link", { name: "Register to steer" });
    expect(link).toHaveAttribute("href", "/register");
    expect(await screen.findByText(VAULT, { exact: false, selector: "dd" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Steer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Request to steer" })).toBeNull();
  });

  it("renders the history before any live event (catch-up), proven findings marked as proven, and the playbook", async () => {
    viewer.address = DAVE;
    room.events = [ev({ type: "finding.proven", title: "Reentrancy in withdraw", severity: "high", via: "alice.certified.guildhall.eth" })];
    render(<RoomPage />);
    const feed = await screen.findByRole("list", { name: "Feed" });
    const items = within(feed).getAllByRole("listitem").map((li) => li.textContent);
    expect(items.findIndex((t) => t?.includes("Reading withdraw()"))).toBeLessThan(items.findIndex((t) => t?.includes("Reentrancy in withdraw")));
    expect(within(feed).getByText(/Reentrancy in withdraw/).closest("li")).toHaveAttribute("data-proven", "true");
    expect(await screen.findByText(/check reentrancy before transfers/)).toBeInTheDocument();
    expect(screen.getByText(/taught by alice.certified.guildhall.eth/)).toBeInTheDocument();
  });

  it("a room with an agent shows that agent's playbook; live lessons merge only from the same agent's book", async () => {
    viewer.address = DAVE;
    room.state = baseState({ agentName: "audit.agents.guildhall.eth" });
    room.events = [
      ev({ type: "playbook.lesson", id: 2, rule: "audit's new lesson", from: "alice.certified.guildhall.eth", agent: "audit.agents.guildhall.eth" }),
      // another book's lesson whose id collides with nothing here: never shown in this room's book
      ev({ type: "playbook.lesson", id: 5, rule: "gas agent's lesson", from: "alice.certified.guildhall.eth", agent: "gas.agents.guildhall.eth" }),
      // an id the agent's fetched book already has: the same lesson, shown once
      ev({ type: "playbook.lesson", id: 1, rule: "audit's own lesson", from: "bob.certified.guildhall.eth", agent: "audit.agents.guildhall.eth" }),
    ];
    render(<RoomPage />);
    const book = await screen.findByRole("region", { name: "Playbook" });
    await waitFor(() => expect(within(book).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "audit's own lesson (taught by bob.certified.guildhall.eth)",
      "audit's new lesson (taught by alice.certified.guildhall.eth)",
    ]));
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/playbook?agent=audit.agents.guildhall.eth"))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/playbook"))).toBe(false);
  });

  it("a legacy lesson event (no agent) never merges into an agent's book even when its id is new", async () => {
    viewer.address = DAVE;
    room.state = baseState({ agentName: "audit.agents.guildhall.eth" });
    room.events = [ev({ type: "playbook.lesson", id: 9, rule: "legacy lesson", from: "alice.certified.guildhall.eth" })];
    render(<RoomPage />);
    const book = await screen.findByRole("region", { name: "Playbook" });
    await waitFor(() => expect(within(book).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "audit's own lesson (taught by bob.certified.guildhall.eth)",
    ]));
  });

  it("a certified viewer signs Apply with [Request to steer]", async () => {
    viewer.address = CAROL;
    room.state = baseState({ applications: [] });
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Request to steer" }));
    await waitFor(() => expect(sent("apply")).toHaveLength(1));
    const { apply } = sent("apply")[0];
    expect(apply.message).toMatchObject({ room: ROOM, certName: "carol.certified.guildhall.eth" });
    expect(typeof apply.message.nonce).toBe("bigint");
  });

  it("an applicant sees \"Waiting for approval\"", async () => {
    viewer.address = CAROL;
    render(<RoomPage />);
    expect(await screen.findByText("Waiting for approval")).toBeInTheDocument();
  });

  it("an approved steerer gets the steer box; the steer goes out with bigints as \"<n>n\"", async () => {
    viewer.address = ALICE;
    render(<RoomPage />);
    fireEvent.change(await screen.findByLabelText("Steer"), { target: { value: "withdraw() calls out before updating balances" } });
    fireEvent.click(screen.getByRole("button", { name: "Send steer" }));
    await waitFor(() => expect(sent("steer")).toHaveLength(1));
    const msg = sent("steer")[0];
    expect(msg.steer).toMatchObject({ certName: "alice.certified.guildhall.eth", text: "withdraw() calls out before updating balances" });
    expect(msg.steer.message.jobId).toBe(7n);
    expect(JSON.parse(serializeBigInts(msg)).steer.message.jobId).toBe("7n");
  });

  it("a client who is not the evaluator sees no [Approve payout], [Reject] or [Credit]; the lead does", async () => {
    room.events = [ev({ type: "finding.proven", id: "J7-1", title: "Reentrancy", severity: "medium", fn: "withdraw", via: "alice.certified.guildhall.eth" })];
    viewer.address = CLIENT;
    const { unmount } = render(<RoomPage />);
    await screen.findByRole("button", { name: "Pause" });
    expect(screen.queryByRole("button", { name: "Approve payout" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Credit/ })).toBeNull();
    unmount();

    viewer.address = BOB;
    render(<RoomPage />);
    expect(await screen.findByRole("button", { name: "Approve payout" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();
    // preselected from severity: medium → 2
    expect(screen.getByRole("radio", { name: "2" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Credit 2" }));
    await waitFor(() => expect(sent("credit")).toHaveLength(1));
    const c = sent("credit")[0];
    expect(c.credit).toMatchObject({ jobId: 7n, steerer: ALICE, points: 2, findingId: findingIdHash("J7-1") });
    expect(c.findingId).toBe("J7-1");
    expect(await recoverCredit(D, c.credit, c.sig)).toBe(BOB);

    fireEvent.click(screen.getByRole("button", { name: "Approve payout" }));
    await waitFor(() => expect(sent("release")).toHaveLength(1));
    const r = sent("release")[0];
    expect(r.release).toMatchObject({ jobId: 7n, approve: true });
    expect(await recoverRelease(D, r.release, r.sig)).toBe(BOB);
    expect(r.release.nonce).not.toBe(c.credit.nonce);
  });

  it("the lead's inbox: a steer the agent already proved shows \"already found by the agent\" without [Credit]; a credited finding leaves the list", async () => {
    room.events = [
      ev({ type: "finding.proven", id: "J7-1", title: "Reentrancy (agent)", severity: "high", fn: "withdraw" }),
      ev({ type: "finding.proven", id: "J7-2", title: "Reentrancy again", severity: "high", fn: "withdraw", via: "alice.certified.guildhall.eth", duplicateOf: "J7-1" }),
      ev({ type: "finding.proven", id: "J7-3", title: "Access control", severity: "medium", fn: "setFee", via: "alice.certified.guildhall.eth" }),
      ev({ type: "steer.credited", certName: "alice.certified.guildhall.eth", steerer: ALICE, points: 2, findingId: "J7-3", tx: "0x01" }),
      ev({ type: "finding.proven", id: "J7-4", title: "Rounding", severity: "low", fn: "share", via: "alice.certified.guildhall.eth" }),
    ];
    viewer.address = BOB;
    render(<RoomPage />);
    expect(await screen.findByText("already found by the agent")).toBeInTheDocument();
    const credits = screen.getAllByRole("button", { name: /^Credit/ });
    expect(credits).toHaveLength(1); // only J7-4: J7-1 is the agent's, J7-2 a duplicate, J7-3 credited
    fireEvent.click(credits[0]!);
    await waitFor(() => expect(sent("credit")).toHaveLength(1));
    expect(sent("credit")[0].findingId).toBe("J7-4");
    expect(sent("credit")[0].credit.findingId).toBe(findingIdHash("J7-4")); // the lead signs the hash of the id it credits
  });

  it("a closed job's status line matches the home list: Paid out, Rejected, Refunded", async () => {
    for (const [type, words] of [["job.approved", "Paid out"], ["job.rejected", "Rejected"], ["job.refunded", "Refunded"]] as const) {
      viewer.address = DAVE;
      room.state = baseState({ jobId: undefined, history: [ev({ type: "job.started", jobId: "7", target: VAULT }), ev({ type, jobId: "7", tx: "0x01" })] });
      room.events = [];
      const { unmount } = render(<RoomPage />);
      expect(await screen.findByText(words, { selector: "span" })).toBeInTheDocument();
      unmount();
    }
  });

  it("[Approve] (room opened before room resolvers) mints the member name to the applicant with the approver's resolver, then sends member.added", async () => {
    viewer.address = CLIENT;
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(sent("member.added")).toHaveLength(1));
    expect(sent("member.added")[0]).toEqual({ type: "member.added", certName: "carol.certified.guildhall.eth" });
    const txs = sendTransaction.mock.calls.map((c) => c[0]);
    expect(txs).toHaveLength(3);
    expect(decodeFunctionData({ abi: factoryAbi, data: txs[0]!.data }).functionName).toBe("deployProxy");
    expect(txs[1]!.to).toBe(MEMBERS);
    const reg = decodeFunctionData({ abi: registryAbi, data: txs[1]!.data });
    expect(reg.functionName).toBe("register");
    expect(reg.args.slice(0, 2)).toEqual(["carol", CAROL]);
    expect((reg.args[3] as string).toLowerCase()).toBe(RESOLVER_OF[CLIENT.toLowerCase()]);
    expect(txs[2]!.to.toLowerCase()).toBe(RESOLVER_OF[CLIENT.toLowerCase()]);
    const setAddr = decodeFunctionData({ abi: resolverAbi, data: txs[2]!.data });
    expect(setAddr.functionName).toBe("setAddress");
    expect(setAddr.args).toEqual([dnsEncode(`carol.${ROOM}`), 60n, CAROL.toLowerCase()]);
  });

  it("[Decline] signs a Decline for the applicant and sends it; the row stays until the server's apply.declined", async () => {
    viewer.address = CLIENT;
    const { rerender } = render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Decline" }));
    await waitFor(() => expect(sent("decline")).toHaveLength(1));
    const d = sent("decline")[0] as { decline: { message: { room: string; certName: string; nonce: bigint; expiry: bigint }; signature: Hex } };
    expect(d.decline.message.room).toBe(ROOM);
    expect(d.decline.message.certName).toBe("carol.certified.guildhall.eth");
    const signer = await verifyDecline(d.decline, { chainId: 11155111, room: ROOM, seenNonce: () => false });
    expect(signer).toEqual({ ok: true, signer: CLIENT });
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(screen.getByText("carol.certified.guildhall.eth")).toBeInTheDocument();
    room.events = [ev({ type: "apply.declined", certName: "carol.certified.guildhall.eth", wallet: CAROL, by: CLIENT })];
    rerender(<RoomPage />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Decline" })).toBeNull());
    expect(screen.getByText("No pending requests.")).toBeInTheDocument();
  });

  it("a declined application (catch-up state) is not shown to anyone", async () => {
    viewer.address = CLIENT;
    room.state = baseState({
      applications: [{ certName: "carol.certified.guildhall.eth", wallet: CAROL, at: 2, status: "declined" }],
    });
    render(<RoomPage />);
    expect(await screen.findByText("No pending requests.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("a second approval reuses the approver's resolver (no redeploy)", async () => {
    viewer.address = CLIENT;
    room.state = baseState({
      applications: [
        { certName: "carol.certified.guildhall.eth", wallet: CAROL, at: 2, status: "pending" },
        { certName: "dave.certified.guildhall.eth", wallet: DAVE, at: 3, status: "pending" },
      ],
    });
    render(<RoomPage />);
    const [first] = await screen.findAllByRole("button", { name: "Approve" });
    fireEvent.click(first!);
    await waitFor(() => expect(sent("member.added")).toHaveLength(1));
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(sent("member.added")).toHaveLength(2));
    const second = sendTransaction.mock.calls.slice(3).map((c) => c[0]);
    expect(second).toHaveLength(2);
    expect(decodeFunctionData({ abi: registryAbi, data: second[0]!.data }).args.slice(0, 2)).toEqual(["dave", getAddress(DAVE)]);
    expect(decodeFunctionData({ abi: resolverAbi, data: second[1]!.data }).args).toEqual([dnsEncode(`dave.${ROOM}`), 60n, DAVE.toLowerCase()]);
  });

  it("after [Hand decisions to bob.eth], the lead's view shows [Approve] on applications; [Take back] revokes", async () => {
    viewer.address = BOB;
    const first = render(<RoomPage />);
    await screen.findByText(/carol.certified.guildhall.eth/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    first.unmount();

    viewer.address = CLIENT;
    const asClient = render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Hand decisions to bob.eth" }));
    await screen.findByRole("button", { name: "Take back" });
    const grant = decodeFunctionData({ abi: registryAbi, data: sendTransaction.mock.calls[0]![0].data });
    expect(sendTransaction.mock.calls[0]![0].to).toBe(MEMBERS);
    expect(grant).toMatchObject({ functionName: "grantRootRoles", args: [ROLE_REGISTRAR, BOB] });
    asClient.unmount();

    viewer.address = BOB;
    const asLead = render(<RoomPage />);
    expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
    asLead.unmount();

    viewer.address = CLIENT;
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Take back" }));
    await screen.findByRole("button", { name: "Hand decisions to bob.eth" });
    expect(decodeFunctionData({ abi: registryAbi, data: sendTransaction.mock.calls.at(-1)![0].data }).functionName).toBe("revokeRootRoles");
  });

  it("in a room with its own member resolver, [Approve] registers the member there and sets its address there (no resolver deploy)", async () => {
    chain.deployed.add(ROOM_RESOLVER.toLowerCase());
    viewer.address = CLIENT;
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(sent("member.added")).toHaveLength(1));
    const txs = sendTransaction.mock.calls.map((c) => c[0]);
    expect(txs).toHaveLength(2);
    expect(txs[0]!.to).toBe(MEMBERS);
    const reg = decodeFunctionData({ abi: registryAbi, data: txs[0]!.data });
    expect(reg.functionName).toBe("register");
    expect(reg.args[3]).toBe(ROOM_RESOLVER);
    expect(txs[1]!.to).toBe(ROOM_RESOLVER);
    expect(decodeFunctionData({ abi: resolverAbi, data: txs[1]!.data }).args).toEqual([dnsEncode(`carol.${ROOM}`), 60n, CAROL.toLowerCase()]);
  });

  it("in a room with its own member resolver, [Hand decisions] grants ROLE_SET_ADDRESS there and ROLE_REGISTRAR; [Take back] revokes both", async () => {
    chain.deployed.add(ROOM_RESOLVER.toLowerCase());
    viewer.address = CLIENT;
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Hand decisions to bob.eth" }));
    await screen.findByRole("button", { name: "Take back" });
    let txs = sendTransaction.mock.calls.map((c) => c[0]);
    expect(txs.map((t) => t.to)).toEqual([ROOM_RESOLVER, MEMBERS]);
    expect(decodeFunctionData({ abi: resolverAbi, data: txs[0]!.data })).toMatchObject({ functionName: "grantRootRoles", args: [ROLE_SET_ADDRESS, BOB] });
    expect(decodeFunctionData({ abi: registryAbi, data: txs[1]!.data })).toMatchObject({ functionName: "grantRootRoles", args: [ROLE_REGISTRAR, BOB] });

    sendTransaction.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Take back" }));
    await screen.findByRole("button", { name: "Hand decisions to bob.eth" });
    txs = sendTransaction.mock.calls.map((c) => c[0]);
    expect(txs.map((t) => t.to)).toEqual([ROOM_RESOLVER, MEMBERS]);
    expect(decodeFunctionData({ abi: resolverAbi, data: txs[0]!.data })).toMatchObject({ functionName: "revokeRootRoles", args: [ROLE_SET_ADDRESS, BOB] });
    expect(decodeFunctionData({ abi: registryAbi, data: txs[1]!.data })).toMatchObject({ functionName: "revokeRootRoles", args: [ROLE_REGISTRAR, BOB] });
  });

  it("a half-done hand-off (the lead holds only the room resolver's address role) still offers [Take back], which revokes both", async () => {
    chain.deployed.add(ROOM_RESOLVER.toLowerCase());
    chain.addressSetters.add(BOB.toLowerCase());
    viewer.address = CLIENT;
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Take back" }));
    await screen.findByRole("button", { name: "Hand decisions to bob.eth" });
    expect(sendTransaction.mock.calls.map((c) => c[0].to)).toEqual([ROOM_RESOLVER, MEMBERS]);
    expect(chain.addressSetters.has(BOB.toLowerCase())).toBe(false);
  });

  it("lead controls are client only; the invited lead alone sees [Accept] on a pending draft", async () => {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const pending = {
      roomNode: namehash(ROOM), leadAddress: BOB, permit: { deadline },
      req: { agentOwner: DAVE, evaluator: BOB, amount: 1n, deadline, roomNode: namehash(ROOM), leadBps: 500, nonce: 1n, expiry: deadline },
    };
    room.state = baseState({ jobId: undefined, pending, history: [] });
    viewer.address = CLIENT;
    const c = render(<RoomPage />);
    expect(await screen.findByText("Waiting for the lead to accept")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    c.unmount();

    viewer.address = BOB;
    render(<RoomPage />);
    expect(screen.queryByRole("button", { name: /Hand decisions/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await waitFor(() => expect(sent("lead.accept")).toHaveLength(1));
    expect(typeof sent("lead.accept")[0].leadNonce).toBe("bigint");
  });

  it("an expired draft says so instead of waiting for the lead", async () => {
    const past = BigInt(Math.floor(Date.now() / 1000) - 10);
    const pending = {
      roomNode: namehash(ROOM), leadAddress: BOB, permit: { deadline: past },
      req: { agentOwner: DAVE, evaluator: BOB, amount: 1n, deadline: past, roomNode: namehash(ROOM), leadBps: 500, nonce: 1n, expiry: past },
    };
    room.state = baseState({ jobId: undefined, pending, history: [] });
    viewer.address = BOB;
    render(<RoomPage />);
    expect(await screen.findByText("This task expired before the lead accepted")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for the lead to accept")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it("[Change lead]: the invited candidate offers, then the client signs SetEvaluator and sends lead.change", async () => {
    search.value = "lead=erin.eth";
    chain.addrs["erin.eth"] = CAROL;
    viewer.address = CAROL;
    room.state = baseState({ applications: [] });
    const cand = render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Accept lead role" }));
    await waitFor(() => expect(sent("lead.offer")).toHaveLength(1));
    const offer = sent("lead.offer")[0];
    expect(offer.accept).toMatchObject({ roomNode: namehash(ROOM), client: CLIENT, leadBps: 500 });
    cand.unmount();

    search.value = "";
    room.state = baseState({ leadOffers: [{ lead: CAROL, accept: offer.accept, leadSig: offer.leadSig, at: 1 }] });
    viewer.address = CLIENT;
    render(<RoomPage />);
    fireEvent.change(await screen.findByLabelText("New lead"), { target: { value: "erin.eth" } });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    fireEvent.click(await screen.findByRole("button", { name: "Change lead to erin.eth" }));
    await waitFor(() => expect(sent("lead.change")).toHaveLength(1));
    const change = sent("lead.change")[0];
    expect(change.setEvaluator).toMatchObject({ jobId: 7n, evaluator: CAROL });
    expect(change.accept).toEqual(offer.accept);
    expect(change.leadSig).toBe(offer.leadSig);
  });

  it("[Change lead] revokes the outgoing lead's approval role only after lead.changed arrives", async () => {
    chain.registrars.add(BOB.toLowerCase()); // decisions were handed to bob
    chain.addrs["erin.eth"] = CAROL;
    const accept = { roomNode: namehash(ROOM), client: CLIENT, leadBps: 500, nonce: 9n, expiry: BigInt(Math.floor(Date.now() / 1000) + 3600) };
    room.state = baseState({ leadOffers: [{ lead: CAROL, accept, leadSig: `0x${"ab".repeat(65)}`, at: 1 }] });
    viewer.address = CLIENT;
    const view = render(<RoomPage />);
    await screen.findByRole("button", { name: "Take back" });
    fireEvent.change(screen.getByLabelText("New lead"), { target: { value: "erin.eth" } });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    fireEvent.click(await screen.findByRole("button", { name: "Change lead to erin.eth" }));
    await waitFor(() => expect(sent("lead.change")).toHaveLength(1));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(sendTransaction).not.toHaveBeenCalled(); // nothing irreversible before the change is confirmed

    room.events = [ev({ type: "lead.changed", lead: CAROL, tx: "0x01" })];
    view.rerender(<RoomPage />);
    await waitFor(() => expect(sendTransaction).toHaveBeenCalledTimes(1));
    const revoke = decodeFunctionData({ abi: registryAbi, data: sendTransaction.mock.calls[0]![0].data });
    expect(sendTransaction.mock.calls[0]![0].to).toBe(MEMBERS);
    expect(revoke).toMatchObject({ functionName: "revokeRootRoles", args: [ROLE_REGISTRAR, BOB] });
    await waitFor(() => expect(chain.registrars.has(BOB.toLowerCase())).toBe(false));
  });
});

describe("rate the agent (AgentRegistry feedback)", () => {
  const finished = (over: Partial<RoomSnapshot> = {}) => baseState({
    jobId: undefined, agentOwner: AGENT_OWNER,
    history: [ev({ type: "job.started", jobId: "7", target: VAULT }), ev({ type: "job.approved", jobId: "7", tx: "0x01" })],
    finished: { jobId: "7", lead: BOB, outcome: "approved", agentOwner: AGENT_OWNER },
    ...over,
  });

  it("a new draft for another agent: the form still rates the finished job's agent", async () => {
    room.state = finished({ agentOwner: OTHER_OWNER });
    viewer.address = CLIENT;
    render(<RoomPage />);
    const form = await screen.findByRole("region", { name: "Rate the agent" });
    expect(await within(form).findByText("audit.agents.guildhall.eth")).toBeInTheDocument();
    fireEvent.click(within(form).getByRole("radio", { name: "3 stars" }));
    fireEvent.click(within(form).getByRole("button", { name: "Sign and send rating" }));
    await waitFor(() => expect(sent("feedback")).toHaveLength(1));
    expect(sent("feedback")[0].feedback.agentId).toBe(1n);
  });

  it("after sending, the form shows the server's error for this message, or our own relay failure, not another party's", async () => {
    room.state = finished();
    viewer.address = CLIENT;
    const view = render(<RoomPage />);
    const form = await screen.findByRole("region", { name: "Rate the agent" });
    fireEvent.click(within(form).getByRole("radio", { name: "5 stars" }));
    fireEvent.click(within(form).getByRole("button", { name: "Sign and send rating" }));
    await waitFor(() => expect(sent("feedback")).toHaveLength(1));
    expect(await within(form).findByText(/Waiting for Tachi/)).toBeInTheDocument();

    // the lead's relay failure is not ours: still waiting
    room.events = [ev({ type: "relay.failed", action: "feedback", reason: "timeout", from: BOB })];
    view.rerender(<RoomPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(within(form).getByText(/Waiting for Tachi/)).toBeInTheDocument();

    // a sender-only error for our feedback: shown, and the button is usable again
    room.events = [...room.events, ev({ type: "error", action: "feedback", message: "feedback: expired" })];
    view.rerender(<RoomPage />);
    expect(await within(form).findByText(/feedback: expired/)).toBeInTheDocument();
    expect(within(form).queryByText(/Waiting for Tachi/)).toBeNull();
    expect(within(form).getByRole("button", { name: "Sign and send rating" })).toBeEnabled();

    // send again; then our own relay failure
    fireEvent.click(within(form).getByRole("button", { name: "Sign and send rating" }));
    await waitFor(() => expect(sent("feedback")).toHaveLength(2));
    room.events = [...room.events, ev({ type: "relay.failed", action: "feedback", reason: "reverted", from: CLIENT })];
    view.rerender(<RoomPage />);
    expect(await within(form).findByText(/relay failed/i)).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Sign and send rating" })).toBeEnabled();
  });

  it("after the payout the client picks stars and a note, signs Feedback over the registry's domain and sends it", async () => {
    room.state = finished();
    viewer.address = CLIENT;
    render(<RoomPage />);
    const form = await screen.findByRole("region", { name: "Rate the agent" });
    expect(within(form).getByText(/audit.agents.guildhall.eth/)).toBeInTheDocument();
    const send = within(form).getByRole("button", { name: "Sign and send rating" });
    expect(send).toBeDisabled();
    fireEvent.click(within(form).getByRole("radio", { name: "4 stars" }));
    fireEvent.change(within(form).getByLabelText(/Note/), { target: { value: "clean, well-proven report" } });
    fireEvent.click(send);
    await waitFor(() => expect(sent("feedback")).toHaveLength(1));
    const m = sent("feedback")[0];
    expect(m.feedback).toMatchObject({ agentId: 1n, jobId: 7n, score: 50, uriHash: hashFeedbackUri("clean, well-proven report") });
    expect(m.uri).toBe("clean, well-proven report");
    expect(await recoverFeedback(registryDomain(REGISTRY, TACHI_SALT), m.feedback, m.sig)).toBe(CLIENT);
  });

  it("the lead rates too; nobody rates while the job runs; visitors and steerers never see the form", async () => {
    room.state = finished();
    viewer.address = BOB;
    const asLead = render(<RoomPage />);
    expect(await screen.findByRole("region", { name: "Rate the agent" })).toBeInTheDocument();
    asLead.unmount();

    for (const who of [DAVE, ALICE]) {
      viewer.address = who;
      const v = render(<RoomPage />);
      await screen.findByRole("list", { name: "Feed" });
      expect(screen.queryByRole("region", { name: "Rate the agent" })).toBeNull();
      v.unmount();
    }

    room.state = baseState({ agentOwner: AGENT_OWNER }); // job 7 still running
    viewer.address = CLIENT;
    render(<RoomPage />);
    await screen.findByRole("button", { name: "Pause" });
    expect(screen.queryByRole("region", { name: "Rate the agent" })).toBeNull();
  });

  it("the form hides for a party once their rating is in; the feed shows it with the Tachi registry link", async () => {
    room.state = finished();
    room.events = [ev({ type: "agent.feedback", agentId: "1", jobId: "7", from: CLIENT, score: 50, uri: "solid work", tx: "abcdef0123456789" })];
    viewer.address = CLIENT;
    const c = render(<RoomPage />);
    const feed = await screen.findByRole("list", { name: "Feed" });
    const line = within(feed).getByText(/rated the agent/).closest("li")!;
    expect(line.textContent).toMatch(/4\/5/);
    expect(line.textContent).toMatch(/solid work/);
    const link = within(line).getByRole("link");
    expect(link).toHaveAttribute("href", `https://signet.tachibtcscan.com/evm/address/${REGISTRY}`);
    expect(link.textContent).toMatch(/0xabcdef01/);
    expect(screen.queryByRole("region", { name: "Rate the agent" })).toBeNull();
    c.unmount();

    viewer.address = BOB; // the lead has not rated yet
    render(<RoomPage />);
    expect(await screen.findByRole("region", { name: "Rate the agent" })).toBeInTheDocument();
  });

  it("a failed feedback relay is shown so the party can retry", async () => {
    room.state = finished();
    room.events = [ev({ type: "relay.failed", action: "feedback", reason: "timeout" })];
    viewer.address = CLIENT;
    render(<RoomPage />);
    const form = await screen.findByRole("region", { name: "Rate the agent" });
    expect(screen.getByRole("list", { name: "Feed" }).textContent).toMatch(/Relay failed \(feedback: timeout\)/);
    expect(within(form).getByRole("button", { name: "Sign and send rating" })).toBeInTheDocument();
  });
});

describe("steering from a device", () => {
  const ALICE_CERT = "alice.certified.guildhall.eth";
  const DEVICE = `laptop.${ALICE_CERT}`;
  const KEEPER: Address = "0x00000000000000000000000000000000000000d9";
  const DEVICE_KEY = `0x${"07".repeat(32)}` as const;

  it("with a device keeper but no devices, the wallet steers as before", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    viewer.address = ALICE;
    render(<RoomPage />);
    fireEvent.change(await screen.findByLabelText("Steer"), { target: { value: "check the withdraw order" } });
    fireEvent.click(screen.getByRole("button", { name: "Send steer" }));
    await waitFor(() => expect(sent("steer")).toHaveLength(1));
    expect(sent("steer")[0].steer.session).toBeUndefined();
    expect(signTypedData).toHaveBeenCalled();
  });

  it("devices but no credential in this browser: tells you to add this device, no start button, no steer box", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    deviceNames[ALICE_CERT] = [DEVICE];
    viewer.address = ALICE;
    render(<RoomPage />);
    expect(await screen.findByText(/Add this device on the/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Devices page" })).toHaveAttribute("href", "/devices");
    expect(screen.queryByRole("button", { name: "Start steering on this device" })).toBeNull();
    expect(screen.queryByLabelText("Steer")).toBeNull();
  });

  it("a held credential: [Start steering on this device] sends a pass, the box unlocks on device.active, steers carry the session", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    deviceNames[ALICE_CERT] = [DEVICE];
    const fake = stubPasskeys({ privateKey: DEVICE_KEY, rpId: "localhost", origin: "http://localhost:3000", synced: true });
    localStorage.setItem(`guildhall.device.${DEVICE}`, fake.credentialId);
    viewer.address = ALICE;
    const { rerender } = render(<RoomPage />);
    expect(screen.queryByLabelText("Steer")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Start steering on this device" }));
    await waitFor(() => expect(sent("device.pass")).toHaveLength(1));
    const { pass, assertion } = sent("device.pass")[0];
    expect(pass).toMatchObject({ certName: ALICE_CERT, room: ROOM, jobId: 7n, device: DEVICE });
    expect(typeof pass.expiry).toBe("bigint");
    const now = Math.floor(Date.now() / 1000);
    expect(pass.expiry > BigInt(now + 3 * 3600) && pass.expiry <= BigInt(now + 4 * 3600)).toBe(true);
    // the wire form of bigints is what the server's asPass reads
    expect(JSON.parse(serializeBigInts({ pass })).pass).toMatchObject({ jobId: "7n", expiry: `${pass.expiry}n` });
    expect(verifyPass(pass, assertion, { devicePubkey: fake.publicKey, rpId: "localhost", origins: ["http://localhost:3000"] })).toEqual({ ok: true });
    expect(signTypedData).not.toHaveBeenCalled();
    // not unlocked until the server says so
    expect(screen.queryByLabelText("Steer")).toBeNull();

    room.events = [ev({ type: "device.active", by: ALICE_CERT, device: DEVICE, synced: true })];
    rerender(<RoomPage />);
    fireEvent.change(await screen.findByLabelText("Steer"), { target: { value: "withdraw() calls out first" } });
    expect(screen.getByText(/Signed by .* \(synced passkey\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send steer" }));
    await waitFor(() => expect(sent("steer")).toHaveLength(1));
    const { steer } = sent("steer")[0];
    expect(steer).toMatchObject({ certName: ALICE_CERT, text: "withdraw() calls out first" });
    expect(steer.session.sessionKey).toBe(pass.sessionKey);
    expect(verifySessionSteer(steer, { chainId: 11155111, room: ROOM, seenNonce: () => false })).toEqual({ ok: true, sessionKey: pass.sessionKey });
    expect(signTypedData).not.toHaveBeenCalled();
    expect(JSON.parse(serializeBigInts(sent("steer")[0])).steer.message.jobId).toBe("7n");
  });

  it("device.blocked after a pass shows the reason and keeps the box locked", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    deviceNames[ALICE_CERT] = [DEVICE];
    const fake = stubPasskeys({ privateKey: DEVICE_KEY, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    localStorage.setItem(`guildhall.device.${DEVICE}`, fake.credentialId);
    viewer.address = ALICE;
    const { rerender } = render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Start steering on this device" }));
    await waitFor(() => expect(sent("device.pass")).toHaveLength(1));
    room.events = [ev({ type: "device.blocked", reason: "no active job" })];
    rerender(<RoomPage />);
    expect(await screen.findByText("no active job")).toBeInTheDocument();
    expect(screen.queryByLabelText("Steer")).toBeNull();
  });

  it("a server without device support (device.blocked: not enabled) falls back to the wallet steer box", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    deviceNames[ALICE_CERT] = [DEVICE];
    const fake = stubPasskeys({ privateKey: DEVICE_KEY, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    localStorage.setItem(`guildhall.device.${DEVICE}`, fake.credentialId);
    viewer.address = ALICE;
    const { rerender } = render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Start steering on this device" }));
    await waitFor(() => expect(sent("device.pass")).toHaveLength(1));
    room.events = [ev({ type: "device.blocked", reason: "device steering is not enabled on this server" })];
    rerender(<RoomPage />);
    fireEvent.change(await screen.findByLabelText("Steer"), { target: { value: "wallet fallback" } });
    fireEvent.click(screen.getByRole("button", { name: "Send steer" }));
    await waitFor(() => expect(sent("steer")).toHaveLength(1));
    expect(sent("steer")[0].steer.session).toBeUndefined();
    expect(signTypedData).toHaveBeenCalled();
  });

  it("an older device.active (before this pass) does not unlock the box", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    deviceNames[ALICE_CERT] = [DEVICE];
    const fake = stubPasskeys({ privateKey: DEVICE_KEY, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    localStorage.setItem(`guildhall.device.${DEVICE}`, fake.credentialId);
    room.events = [ev({ type: "device.active", by: ALICE_CERT, device: DEVICE, synced: false })];
    viewer.address = ALICE;
    render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Start steering on this device" }));
    await waitFor(() => expect(sent("device.pass")).toHaveLength(1));
    expect(screen.queryByLabelText("Steer")).toBeNull();
  });

  async function unlocked() {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
    deviceNames[ALICE_CERT] = [DEVICE];
    const fake = stubPasskeys({ privateKey: DEVICE_KEY, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    localStorage.setItem(`guildhall.device.${DEVICE}`, fake.credentialId);
    viewer.address = ALICE;
    const view = render(<RoomPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Start steering on this device" }));
    await waitFor(() => expect(sent("device.pass")).toHaveLength(1));
    room.events = [ev({ type: "device.active", by: ALICE_CERT, device: DEVICE, synced: false })];
    view.rerender(<RoomPage />);
    await screen.findByLabelText("Steer");
    return view;
  }

  it("the box returns to Start once the pass has expired", async () => {
    const view = await unlocked();
    const expiry = sent("device.pass")[0].pass.expiry as bigint;
    vi.useFakeTimers({ toFake: ["Date"], now: Number(expiry) * 1000 + 1000 });
    try {
      view.rerender(<RoomPage />);
      expect(screen.queryByLabelText("Steer")).toBeNull();
      expect(screen.getByRole("button", { name: "Start steering on this device" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["this session was replaced: start steering on this device", "this pass expired: start steering on this device", "device revoked: laptop.alice.certified.guildhall.eth is no longer a device of alice.certified.guildhall.eth"])(
    "a blocked steer (%s) after the session started puts Start back, and a new pass unlocks again", async (reason) => {
      const view = await unlocked();
      room.events = [...room.events, ev({ type: "steer.blocked", reason })];
      view.rerender(<RoomPage />);
      expect(screen.queryByLabelText("Steer")).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Start steering on this device" }));
      await waitFor(() => expect(sent("device.pass")).toHaveLength(2));
      room.events = [...room.events, ev({ type: "device.active", by: ALICE_CERT, device: DEVICE, synced: false })];
      view.rerender(<RoomPage />);
      expect(await screen.findByLabelText("Steer")).toBeInTheDocument();
    });

  it("an unrelated blocked steer (rate limit) keeps the box open", async () => {
    const view = await unlocked();
    room.events = [...room.events, ev({ type: "steer.blocked", reason: "one steer per 30 s" })];
    view.rerender(<RoomPage />);
    expect(screen.getByLabelText("Steer")).toBeInTheDocument();
  });

  it("the feed announces device.active with the device and the passkey kind", async () => {
    viewer.address = DAVE;
    room.events = [
      ev({ type: "device.active", by: ALICE_CERT, device: DEVICE, synced: true }),
      ev({ type: "device.active", by: "bob.certified.guildhall.eth", device: "phone.bob.certified.guildhall.eth", synced: false }),
    ];
    render(<RoomPage />);
    const feed = await screen.findByRole("list", { name: "Feed" });
    const items = within(feed).getAllByRole("listitem").map((li) => li.textContent);
    expect(items.some((t) => t?.endsWith(`${ALICE_CERT} is now steering from ${DEVICE} (synced passkey)`))).toBe(true);
    expect(items.some((t) => t?.endsWith("bob.certified.guildhall.eth is now steering from phone.bob.certified.guildhall.eth"))).toBe(true);
  });

  it("the feed shows \"from <device>\" and the passkey kind on a device steer", async () => {
    viewer.address = DAVE;
    room.events = [
      ev({ type: "steer.received", by: ALICE_CERT, text: "look at withdraw", device: DEVICE, synced: true }),
      ev({ type: "steer.received", by: "bob.certified.guildhall.eth", text: "wallet steer" }),
    ];
    render(<RoomPage />);
    const feed = await screen.findByRole("list", { name: "Feed" });
    const items = within(feed).getAllByRole("listitem").map((li) => li.textContent);
    expect(items.some((t) => t?.endsWith(`${ALICE_CERT}: “look at withdraw” · from ${DEVICE} · synced passkey`))).toBe(true);
    expect(items.some((t) => t?.endsWith("bob.certified.guildhall.eth: “wallet steer”") && !t.includes("from "))).toBe(true);
  });
});
