import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { namehash } from "viem/ens";
import { privateKeyToAccount } from "viem/accounts";
import { ALL_ROLES, ENS_V2, TACHI_CHAIN_ID, factoryAbi, registryAbi, resolverAbi, roomRegistrarAbi, roomResolverSalt, userRegistrySalt } from "@guildhall/ens";
import { TACHI_SALT, escrowDomain, recoverCreateJob, signCreateJob, signPermit, type CreateJobReq } from "@guildhall/steer";

const me = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const WALLET = me.address;
const BOB: Address = "0x00000000000000000000000000000000000000b0";
const CAROL: Address = "0x00000000000000000000000000000000000000ca";
const AGENT_OWNER: Address = "0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5";
const MEMBERS: Address = "0x00000000000000000000000000000000000000f1";
const ROOM_REGISTRAR: Address = "0x00000000000000000000000000000000000000c8";
const RELAY: Address = "0x00000000000000000000000000000000000000e1";
const USD: Address = "0x00000000000000000000000000000000000000d1";
const ESCROW: Address = "0x00000000000000000000000000000000000000e2";
const VAULT = "src/demo/VulnerableVault.sol";

const sendTransaction = vi.fn(async (_tx: unknown) => `0x${"11".repeat(32)}` as Hex);
const waitForTransactionReceipt = vi.fn(async (_a: unknown) => ({ status: "success" }));
const signTypedData = vi.fn((args: Parameters<typeof me.signTypedData>[0]) => me.signTypedData(args));

vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: WALLET, chainId: 11155111, isConnected: true }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: { account: { address: WALLET, type: "json-rpc" }, chain: { id: 11155111 }, sendTransaction, signTypedData } }),
}));
vi.mock("@guildhall/ens", async (orig) => ({
  ...(await orig<typeof import("@guildhall/ens")>()),
  primaryProfile: async () => ({ name: null, avatar: null }),
  readAgentProfile: vi.fn(),
}));

// Sepolia, as the browser sees it: names -> addresses, "name|key" -> text, and the factory's prediction.
const addrs: Record<string, Address> = {
  "bob.eth": BOB, "bob.certified.guildhall.eth": BOB, "carol.eth": CAROL, "carol.certified.guildhall.eth": CAROL, "me.eth": WALLET,
  "owner.eth": AGENT_OWNER,
};
const texts: Record<string, string> = {
  "bob.certified.guildhall.eth|guild.skills": "security,gas",
  "bob.certified.guildhall.eth|guild.score": "4",
  "carol.certified.guildhall.eth|guild.skills": "gas",
  "carol.certified.guildhall.eth|guild.score": "9",
};
const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
  if (functionName === "predictProxyAddress") return MEMBERS;
  throw new Error(`unexpected read ${functionName}`);
});
const fakeEns = {
  getEnsAddress: async ({ name }: { name: string }) => addrs[name] ?? null,
  getEnsText: async ({ name, key }: { name: string; key: string }) => texts[`${name}|${key}`] ?? null,
  readContract,
  waitForTransactionReceipt,
};
vi.mock("../lib/ens-client", () => ({ browserEnsClient: () => fakeEns }));

const certs: Record<string, string> = { [BOB.toLowerCase()]: "bob.certified.guildhall.eth", [CAROL.toLowerCase()]: "carol.certified.guildhall.eth" };
const server = { pending: null as string | null, spender: ESCROW as Address, draftStatus: 202, termsToken: USD as Address, termsStatus: 200 };
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const path = url.replace("http://srv.test", "");
  if (path === "/targets") return reply(200, ["src/demo/SafeVault.sol", VAULT]);
  if (path === "/agents" || path.startsWith("/agents?")) {
    const all = [
      { agentId: "1n", owner: AGENT_OWNER, node: "0x", ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "" },
      { agentId: "2n", owner: AGENT_OWNER, node: "0x", ensName: "gas.agents.guildhall.eth", capability: "gas-optimisation", endpoint: "" },
    ];
    const cap = new URL(url).searchParams.get("capability");
    return reply(200, cap ? all.filter((a) => a.capability === cap) : all);
  }
  if (path === "/escrow/terms") return server.termsStatus === 200 ? reply(200, { token: server.termsToken, platformBps: 1000, steererBps: 3000 }) : reply(server.termsStatus, { error: "no relay" });
  if (path.startsWith("/certs/")) {
    const c = certs[path.slice(7).toLowerCase()];
    return c ? reply(200, { certName: c }) : reply(404, { error: "none" });
  }
  if (path.startsWith("/permit/")) return reply(200, { token: USD, spender: server.spender, nonce: "2n", pending: server.pending });
  if (path === "/faucet") return reply(200, { tx: "0xfeed", amount: "1000000000n" });
  if (path === "/jobs/draft" && init?.method === "POST") return reply(server.draftStatus, server.draftStatus < 300 ? { ok: true } : { error: "could not read the room's ENS owner" });
  if (path === "/rooms") {
    return reply(200, [
      { name: "vulnerablevault-k3f9.rooms.guildhall.eth", target: VAULT, client: WALLET, lead: BOB, reward: "250000000n", status: "awaiting-lead" },
      { name: "safevault-a1b2.rooms.guildhall.eth", target: "src/demo/SafeVault.sol", client: BOB, lead: CAROL, reward: "1000000n", status: "in-progress", jobId: "3" },
      { name: "safevault-zz00.rooms.guildhall.eth", target: "src/demo/SafeVault.sol", client: CAROL, lead: BOB, reward: "1000000n", status: "expired" },
    ]);
  }
  return reply(404, { error: `no route ${path}` });
});

import { readAgentProfile, type AgentProfile } from "@guildhall/ens";
import { draftJob, roomSlug, roomTxs, splitRecord, splitText } from "../lib/post";
import { labelError } from "../lib/register";
import PostPage from "../app/post/page";
import TasksPage from "../app/tasks/page";

beforeEach(() => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
  process.env.NEXT_PUBLIC_ESCROW_RELAY = RELAY;
  process.env.NEXT_PUBLIC_USD = USD;
  process.env.NEXT_PUBLIC_AGENT_REGISTRY = "0x00000000000000000000000000000000000000a1";
  process.env.NEXT_PUBLIC_CERT_PARENT = "certified.guildhall.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "rooms.guildhall.eth";
  process.env.NEXT_PUBLIC_CERT_REGISTRAR = "0x00000000000000000000000000000000000000c7";
  process.env.NEXT_PUBLIC_ROOM_REGISTRAR = ROOM_REGISTRAR;
  process.env.NEXT_PUBLIC_ESCROW = ESCROW;
  Object.assign(server, { pending: null, spender: ESCROW, draftStatus: 202, termsToken: USD, termsStatus: 200 });
  vi.mocked(readAgentProfile).mockReset();
  vi.mocked(readAgentProfile).mockResolvedValue(profile([{ chainId: BigInt(TACHI_CHAIN_ID), token: USD }]));
  for (const f of [sendTransaction, waitForTransactionReceipt, signTypedData, fetchMock, readContract]) f.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

const profile = (payment: { chainId: bigint; token: Address }[] | null) => ({ payment }) as unknown as AgentProfile;

describe("escrow terms", () => {
  const token = USD;
  it("splitRecord and splitText come from escrow bps", () => {
    expect(splitRecord({ token, platformBps: 1000, steererBps: 3000 })).toBe("owner=60,steerers=30,platform=10");
    expect(splitRecord({ token, platformBps: 500, steererBps: 2500 })).toBe("owner=70,steerers=25,platform=5");
    expect(splitText({ token, platformBps: 1000, steererBps: 3000 }, 5)).toBe("Agent owner 60% (the lead's 5% fee comes out of it) · steerers 30% · platform 10%");
  });
});

describe("roomSlug", () => {
  const NOW = 1_765_000_000_000;
  it("is deterministic for a fixed now, from the target's file name, and a valid label", () => {
    const slug = roomSlug(VAULT, NOW);
    expect(roomSlug(VAULT, NOW)).toBe(slug);
    expect(slug).toMatch(/^vulnerablevault-[a-z0-9]{4}$/);
    expect(labelError(slug)).toBeNull();
    expect(roomSlug(VAULT, NOW + 1000)).not.toBe(slug);
  });
  it("sanitizes odd file names into a valid label", () => {
    for (const t of ["src/demo/My__Weird--Vault.sol", "src/demo/AB--C.sol", "src/demo/X.sol", `src/demo/${"Long".repeat(20)}.sol`]) {
      expect(labelError(roomSlug(t, NOW)), t).toBeNull();
    }
  });
});

describe("roomTxs", () => {
  const rules = { target: VAULT, steer: "certified:security", split: "owner=60,steerers=30,platform=10", escrow: ESCROW };
  it("deploys the client's member registry and the room's member resolver, then RoomRegistrar.open with the registry and the guild.* records", async () => {
    const txs = await roomTxs("vulnerablevault-k3f9", WALLET, rules, fakeEns as never);
    expect(txs).toHaveLength(3);
    const room = "vulnerablevault-k3f9.rooms.guildhall.eth";

    expect(txs[0]!.to).toBe(ENS_V2.factory);
    const deploy = decodeFunctionData({ abi: factoryAbi, data: txs[0]!.data });
    expect(deploy.functionName).toBe("deployProxy");
    const [impl, salt, init] = deploy.args as [Address, bigint, Hex];
    expect(impl.toLowerCase()).toBe(ENS_V2.userRegistryImpl);
    expect(salt).toBe(userRegistrySalt(room));
    expect(decodeFunctionData({ abi: registryAbi, data: init }).args).toEqual([[{ account: WALLET, roleBitmap: ALL_ROLES }]]);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "predictProxyAddress", args: [WALLET, userRegistrySalt(room)] }));

    // the room's member resolver: a PermissionedResolver at the room's salt, client = admin (every role)
    expect(txs[1]!.to).toBe(ENS_V2.factory);
    const res = decodeFunctionData({ abi: factoryAbi, data: txs[1]!.data });
    expect(res.functionName).toBe("deployProxy");
    const [rImpl, rSalt, rInit] = res.args as [Address, bigint, Hex];
    expect(rImpl.toLowerCase()).toBe(ENS_V2.resolverImpl.toLowerCase());
    expect(rSalt).toBe(roomResolverSalt(room));
    expect(rSalt).not.toBe(roomResolverSalt("other-k3f9.rooms.guildhall.eth"));
    expect(decodeFunctionData({ abi: resolverAbi, data: rInit }).args).toEqual([[{ account: WALLET, roleBitmap: ALL_ROLES }], []]);

    expect(txs[2]!.to).toBe(ROOM_REGISTRAR);
    const open = decodeFunctionData({ abi: roomRegistrarAbi, data: txs[2]!.data });
    const [slug, members, keys, values] = open.args as [string, Address, string[], string[]];
    expect(slug).toBe("vulnerablevault-k3f9");
    expect(members).toBe(MEMBERS);
    const records = Object.fromEntries(keys.map((k, i) => [k, values[i]]));
    expect(records).toEqual({
      "guild.view": "public",
      "guild.join": "invite",
      "guild.steer": "certified:security",
      "guild.evaluate": "certified:security",
      "guild.split": "owner=60,steerers=30,platform=10",
      "guild.target": "src/demo/VulnerableVault.sol",
      "guild.escrow": ESCROW,
    });
  });
});

describe("draftJob", () => {
  const signer = {
    signCreateJob: (m: CreateJobReq) => signCreateJob(me, escrowDomain(RELAY, TACHI_SALT), m),
    signPermit: (m: Parameters<typeof signPermit>[2]) => signPermit(me, escrowDomain(USD, TACHI_SALT), m),
  };
  const d = {
    room: "vulnerablevault-k3f9.rooms.guildhall.eth", client: WALLET, agentOwner: AGENT_OWNER, lead: BOB,
    amount: 100_000_000n, leadBps: 500, deadline: 1_900_000_000n, permit: { token: USD, spender: ESCROW, nonce: 2n },
  };
  it("signs a CreateJob for the room with a fresh random 256-bit nonce, and a permit to the escrow", async () => {
    const a = await draftJob(signer, d);
    const b = await draftJob(signer, d);
    expect(a.req).toMatchObject({ agentOwner: AGENT_OWNER, evaluator: BOB, amount: 100_000_000n, leadBps: 500, roomNode: namehash(d.room), deadline: d.deadline, expiry: d.deadline });
    expect(a.req.nonce).not.toBe(b.req.nonce);
    expect(a.req.nonce > 2n ** 128n || b.req.nonce > 2n ** 128n).toBe(true);
    expect(await recoverCreateJob(escrowDomain(RELAY, TACHI_SALT), a.req, a.clientSig)).toBe(WALLET);
    expect(a.permit).toMatchObject({ value: 100_000_000n, deadline: d.deadline });
  });
});

async function fillForm(lead: string) {
  render(<PostPage />);
  const target = (await screen.findByLabelText("Contract")) as HTMLSelectElement;
  await waitFor(() => expect(within(target).getAllByRole("option")).toHaveLength(2));
  fireEvent.change(target, { target: { value: VAULT } });
  await screen.findByText("audit.agents.guildhall.eth");
  fireEvent.change(screen.getByLabelText("Reward (tUSD)"), { target: { value: "100" } });
  fireEvent.change(screen.getByLabelText("Lead"), { target: { value: lead } });
}

describe("/post page", () => {
  it("discovers agents by capability: the Service list comes from the registry and narrows the Agent list", async () => {
    render(<PostPage />);
    const service = (await screen.findByLabelText("Service")) as HTMLSelectElement;
    await waitFor(() => expect(within(service).getAllByRole("option").map((o) => o.textContent)).toEqual(["security-review", "gas-optimisation"]));
    const agentSel = screen.getByLabelText("Agent") as HTMLSelectElement;
    await waitFor(() => expect(within(agentSel).getAllByRole("option").map((o) => o.textContent)).toEqual(["audit.agents.guildhall.eth"]));
    fireEvent.change(service, { target: { value: "gas-optimisation" } });
    await waitFor(() => expect(within(agentSel).getAllByRole("option").map((o) => o.textContent)).toEqual(["gas.agents.guildhall.eth"]));
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/agents?capability=gas-optimisation"))).toBe(true);
  });

  it("a lead without a matching certification shows an inline error and disables Post", async () => {
    await fillForm("carol.eth");
    expect(await screen.findByText("carol.eth needs an active security certification")).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: "Post task" });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("a lead equal to the client: \"The lead can't be you\"", async () => {
    await fillForm("me.eth");
    expect(await screen.findByText("The lead can't be you")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post task" })).toBeDisabled();
  });

  it("a lead who owns the agent is refused", async () => {
    await fillForm("owner.eth");
    expect(await screen.findByText("The lead can't be the agent's owner")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post task" })).toBeDisabled();
  });

  it("a client with a task still waiting for its lead is stopped before signing or any room tx", async () => {
    server.pending = "safevault-a1b2.rooms.guildhall.eth";
    await fillForm("bob.eth");
    const btn = screen.getByRole("button", { name: "Post task" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByText("You already have a task waiting for its lead to accept. Wait for it to be funded or to expire first.")).toBeInTheDocument();
    expect(signTypedData).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("refuses to sign when the server's escrow is not NEXT_PUBLIC_ESCROW", async () => {
    server.spender = "0x00000000000000000000000000000000000000ee";
    await fillForm("bob.eth");
    const btn = screen.getByRole("button", { name: "Post task" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByText(/is not NEXT_PUBLIC_ESCROW/)).toBeInTheDocument();
    expect(signTypedData).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("if POST /jobs/draft fails after the room txs, Retry re-posts the same signed draft without new txs", async () => {
    server.draftStatus = 502;
    await fillForm("bob.eth");
    const btn = screen.getByRole("button", { name: "Post task" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    const retry = await screen.findByRole("button", { name: "Retry" }, { timeout: 8000 });
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    const drafts = () => fetchMock.mock.calls.filter(([u]) => u.endsWith("/jobs/draft"));
    const firstBody = drafts()[0]![1]!.body;
    server.draftStatus = 202;
    fireEvent.click(retry);
    expect(await screen.findByText("Waiting for bob.eth to accept")).toBeInTheDocument();
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    expect(signTypedData).toHaveBeenCalledTimes(2);
    expect(drafts().at(-1)![1]!.body).toBe(firstBody);
  }, 15_000);

  it("a score floor above the lead's score is an inline error too", async () => {
    await fillForm("bob.eth");
    fireEvent.change(screen.getByLabelText("Minimum score"), { target: { value: "5" } });
    expect(await screen.findByText("bob.eth needs an active security certification with score ≥ 5")).toBeInTheDocument();
  });

  it("posts: room txs, signed CreateJob + permit, POST /jobs/draft, then waits for the lead", async () => {
    await fillForm("bob.eth");
    const btn = screen.getByRole("button", { name: "Post task" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);

    expect(await screen.findByText("Waiting for bob.eth to accept")).toBeInTheDocument();
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    // both signatures come before the first room tx: a rejected signature leaves no room behind
    expect(Math.max(...signTypedData.mock.invocationCallOrder)).toBeLessThan(Math.min(...sendTransaction.mock.invocationCallOrder));
    const [deployTx, resolverTx, openTx] = sendTransaction.mock.calls.map((c) => c[0] as { to: Address; data: Hex });
    expect(deployTx!.to).toBe(ENS_V2.factory);
    expect(resolverTx!.to).toBe(ENS_V2.factory);
    expect(openTx!.to).toBe(ROOM_REGISTRAR);
    const [slug, , keys, values] = decodeFunctionData({ abi: roomRegistrarAbi, data: openTx!.data }).args as [string, Address, string[], string[]];
    expect(values[keys.indexOf("guild.target")]).toBe(VAULT);
    expect(values[keys.indexOf("guild.escrow")]).toBe(ESCROW);

    const draftCall = fetchMock.mock.calls.find(([u]) => u.endsWith("/jobs/draft"))!;
    const body = JSON.parse(String(draftCall[1]!.body));
    const room = `${slug}.rooms.guildhall.eth`;
    expect(body.room).toBe(room);
    expect(body.client).toBe(WALLET);
    expect(body.req).toMatchObject({ agentOwner: AGENT_OWNER, evaluator: getAddress(BOB), amount: "100000000n", leadBps: 500, roomNode: namehash(room) });
    expect(body.permit.value).toBe("100000000n");
    // the permit is signed over the token's current nonce and to the escrow (the spender)
    const permitSig = signTypedData.mock.calls.find((c) => c[0].primaryType === "Permit")![0];
    expect(permitSig.message).toMatchObject({ owner: WALLET, spender: ESCROW, nonce: 2n });
    expect(permitSig.domain).toMatchObject({ verifyingContract: USD, chainId: 11155111, salt: TACHI_SALT });
    const jobSig = signTypedData.mock.calls.find((c) => c[0].primaryType === "CreateJob")![0];
    expect(jobSig.domain).toMatchObject({ verifyingContract: RELAY, chainId: 11155111, salt: TACHI_SALT });
    expect(screen.getByRole("link", { name: room })).toHaveAttribute("href", `/${room}`);
  });

  it("shows the ENS payment line and the split when the agent lists tUSD on Tachi", async () => {
    await fillForm("bob.eth");
    expect(await screen.findByText("Paid in tUSD on Tachi — from audit.agents.guildhall.eth's ENS payment preferences")).toBeInTheDocument();
    expect(screen.getByText("Agent owner 60% (the lead's 5% fee comes out of it) · steerers 30% · platform 10%")).toBeInTheDocument();
    expect(readAgentProfile).toHaveBeenCalledWith(expect.anything(), "audit.agents.guildhall.eth");
  });

  it("blocks posting when the agent's payment preference lacks tUSD", async () => {
    vi.mocked(readAgentProfile).mockResolvedValue(profile([{ chainId: 1n, token: USD }]));
    await fillForm("bob.eth");
    expect(await screen.findByText("audit.agents.guildhall.eth does not list tUSD on Tachi in its ENS payment preferences")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post task" })).toBeDisabled();
    vi.mocked(readAgentProfile).mockResolvedValue(profile(null));
    fireEvent.change(screen.getByLabelText("Service"), { target: { value: "gas-optimisation" } });
    expect(await screen.findByText("gas.agents.guildhall.eth does not list tUSD on Tachi in its ENS payment preferences")).toBeInTheDocument();
  });

  it("blocks posting when the payment preference can't be read", async () => {
    vi.mocked(readAgentProfile).mockRejectedValue(new Error("rpc down"));
    await fillForm("bob.eth");
    expect(await screen.findByText("Could not read audit.agents.guildhall.eth's ENS payment preferences")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post task" })).toBeDisabled();
  });

  it("blocks posting when the escrow terms can't be loaded or name another token", async () => {
    server.termsToken = "0x00000000000000000000000000000000000000ee";
    await fillForm("bob.eth");
    expect(await screen.findByText("escrow token doesn't match NEXT_PUBLIC_USD")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post task" })).toBeDisabled();
  });

  it("blocks posting when GET /escrow/terms fails", async () => {
    server.termsStatus = 503;
    await fillForm("bob.eth");
    expect(await screen.findByText(/Could not load the escrow terms/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post task" })).toBeDisabled();
  });

  it("the room's guild.split record is built from the escrow terms", async () => {
    await fillForm("bob.eth");
    const btn = screen.getByRole("button", { name: "Post task" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByText("Waiting for bob.eth to accept")).toBeInTheDocument();
    const openTx = sendTransaction.mock.calls[2]![0] as { data: Hex };
    const [, , keys, values] = decodeFunctionData({ abi: roomRegistrarAbi, data: openTx.data }).args as [string, Address, string[], string[]];
    expect(values[keys.indexOf("guild.split")]).toBe("owner=60,steerers=30,platform=10");
  });

  it("[Get test tUSD] mints through the room server faucet", async () => {
    render(<PostPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Get test tUSD" }));
    expect(await screen.findByText(/Minted 1000 tUSD/)).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([u]) => u.endsWith("/faucet"))!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ address: WALLET });
  });
});

describe("/tasks", () => {
  it("lists rooms with target, reward, status and client, and links to /post", async () => {
    render(<TasksPage />);
    expect(await screen.findByRole("link", { name: "vulnerablevault-k3f9.rooms.guildhall.eth" })).toHaveAttribute("href", "/vulnerablevault-k3f9.rooms.guildhall.eth");
    expect(screen.getByText("250 tUSD")).toBeInTheDocument();
    expect(screen.getByText("Waiting for the lead")).toBeInTheDocument();
    expect(screen.getByText("In progress")).toBeInTheDocument();
    expect(screen.getByText("Expired before the lead accepted")).toBeInTheDocument();
    expect(screen.getAllByText(VAULT).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Post a task" })).toHaveAttribute("href", "/post");
  });
});
