import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, type Address, type Hex } from "viem";
import { deviceKeeperAbi } from "@guildhall/ens";
import { SiteHeader } from "../components/site/SiteHeader";
import { stubPasskeys } from "./fake-passkey";

const ALICE: Address = "0x00000000000000000000000000000000000000a1";
const KEEPER: Address = "0x00000000000000000000000000000000000000d9";
const CERT = "alice.certified.guildhall.eth";
const PRIV = `0x${"07".repeat(32)}` as const;

const viewer = { address: ALICE as Address | undefined };
const sendTransaction = vi.fn(async (_tx: { to: Address; data: Hex }) => `0x${"11".repeat(32)}` as Hex);
vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: viewer.address, chainId: 11155111, isConnected: !!viewer.address }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: viewer.address ? { account: { address: viewer.address, type: "json-rpc" }, chain: { id: 11155111 }, sendTransaction } : undefined }),
}));

const receipt = { fn: async (): Promise<{ status: string }> => ({ status: "success" }) };
const chain = { fail: false, devices: [] as string[], synced: {} as Record<string, boolean> };
vi.mock("@guildhall/ens", async (orig) => ({
  ...(await orig<typeof import("@guildhall/ens")>()),
  primaryProfile: async () => ({ name: null, avatar: null }),
  listDevices: async () => { if (chain.fail) throw new Error("rpc down"); return [...chain.devices]; },
  readDevice: async (_c: unknown, _k: Address, device: string) => ({ exists: true, owner: ALICE, certOwner: ALICE, pubkey: "0x04", rpId: "localhost", synced: chain.synced[device] ?? false }),
}));
vi.mock("../lib/ens-client", () => ({ browserEnsClient: () => ({ waitForTransactionReceipt: () => receipt.fn() }) }));

import DevicesPage from "../app/devices/page";

/** Add stays disabled until the device list has loaded; click it once it is enabled. */
async function clickAdd() {
  const add = screen.getByRole("button", { name: "Add this device" });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
}

const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });

beforeEach(() => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
  for (const k of ["ESCROW_RELAY", "ESCROW", "USD", "AGENT_REGISTRY", "CERT_REGISTRAR", "ROOM_REGISTRAR"]) process.env[`NEXT_PUBLIC_${k}`] = "0x00000000000000000000000000000000000000c7";
  process.env.NEXT_PUBLIC_CERT_PARENT = "certified.guildhall.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "rooms.guildhall.eth";
  process.env.NEXT_PUBLIC_DEVICE_KEEPER = KEEPER;
  process.env.NEXT_PUBLIC_PASSKEY_RP_ID = "localhost";
  viewer.address = ALICE;
  chain.devices = [];
  chain.synced = {};
  sendTransaction.mockClear();
  receipt.fn = async () => ({ status: "success" });
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("/certs/") ? reply(200, { certName: CERT }) : reply(404, {}))));
});

describe("/devices page", () => {
  it("lists the cert name's devices as synced passkey or device-bound, and marks this browser's", async () => {
    chain.devices = [`laptop.${CERT}`, `phone.${CERT}`];
    chain.synced = { [`laptop.${CERT}`]: true };
    localStorage.setItem(`guildhall.device.phone.${CERT}`, "abc");
    render(<DevicesPage />);
    const list = await screen.findByRole("list", { name: "Devices" });
    const [laptop, phone] = within(list).getAllByRole("listitem");
    expect(laptop).toHaveTextContent(`laptop.${CERT}`);
    expect(laptop).toHaveTextContent("synced passkey");
    expect(laptop).not.toHaveTextContent("this browser");
    expect(phone).toHaveTextContent("device-bound");
    expect(phone).toHaveTextContent("this browser");
  });

  it("[Add this device] creates the passkey, then sends addDevice with the extracted key", async () => {
    const fake = stubPasskeys({ privateKey: PRIV, rpId: "localhost", origin: "http://localhost:3000", synced: true });
    render(<DevicesPage />);
    fireEvent.change(await screen.findByLabelText("Device name"), { target: { value: "laptop" } });
    await clickAdd();
    await waitFor(() => expect(sendTransaction).toHaveBeenCalledTimes(1));
    expect(fake.creds.create).toHaveBeenCalledTimes(1);
    const tx = sendTransaction.mock.calls[0]![0];
    expect(tx.to).toBe(KEEPER);
    const { functionName, args } = decodeFunctionData({ abi: deviceKeeperAbi, data: tx.data });
    expect(functionName).toBe("addDevice");
    expect(args).toEqual(["alice", "laptop", fake.publicKey, "localhost", true]);
    expect(localStorage.getItem(`guildhall.device.laptop.${CERT}`)).toBe(fake.credentialId);
  });

  it("does not remember the passkey when the transaction fails", async () => {
    stubPasskeys({ privateKey: PRIV, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    sendTransaction.mockRejectedValueOnce(new Error("user rejected"));
    render(<DevicesPage />);
    fireEvent.change(await screen.findByLabelText("Device name"), { target: { value: "laptop" } });
    await clickAdd();
    expect(await screen.findByText("user rejected")).toBeInTheDocument();
    expect(localStorage.getItem(`guildhall.device.laptop.${CERT}`)).toBeNull();
  });

  it("a reverted add forgets the passkey; a receipt error after the send keeps it and says to check status", async () => {
    const fake = stubPasskeys({ privateKey: PRIV, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    receipt.fn = async () => ({ status: "reverted" });
    render(<DevicesPage />);
    const input = await screen.findByLabelText("Device name");
    fireEvent.change(input, { target: { value: "laptop" } });
    await clickAdd();
    expect(await screen.findByText(/Transaction reverted/)).toBeInTheDocument();
    expect(localStorage.getItem(`guildhall.device.laptop.${CERT}`)).toBeNull();

    receipt.fn = async () => { throw new Error("rpc timeout"); };
    await clickAdd();
    expect(await screen.findByText(/Could not confirm the transaction.*Check its status/)).toBeInTheDocument();
    expect(localStorage.getItem(`guildhall.device.laptop.${CERT}`)).toBe(fake.credentialId);
  });

  it("a receipt error on Remove keeps the credential", async () => {
    chain.devices = [`laptop.${CERT}`];
    localStorage.setItem(`guildhall.device.laptop.${CERT}`, "abc");
    receipt.fn = async () => { throw new Error("rpc timeout"); };
    render(<DevicesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(await screen.findByText(/Check its status/)).toBeInTheDocument();
    expect(localStorage.getItem(`guildhall.device.laptop.${CERT}`)).toBe("abc");
  });

  it("Add stays disabled while the device list loads or when it failed to load", async () => {
    stubPasskeys({ privateKey: PRIV, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    chain.fail = true;
    render(<DevicesPage />);
    fireEvent.change(await screen.findByLabelText("Device name"), { target: { value: "laptop" } });
    expect(await screen.findByText(/Could not load your devices/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add this device" })).toBeDisabled();
    chain.fail = false;
  });

  it("Add is disabled with a note once the cert already has 8 devices", async () => {
    stubPasskeys({ privateKey: PRIV, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    chain.devices = Array.from({ length: 8 }, (_, i) => `dev${i}x.${CERT}`);
    render(<DevicesPage />);
    await screen.findByRole("list", { name: "Devices" });
    fireEvent.change(screen.getByLabelText("Device name"), { target: { value: "extra" } });
    expect(screen.getByRole("button", { name: "Add this device" })).toBeDisabled();
    expect(screen.getByText(/has 8 devices/)).toBeInTheDocument();
  });

  it("refuses a bad or taken label before any passkey prompt", async () => {
    const fake = stubPasskeys({ privateKey: PRIV, rpId: "localhost", origin: "http://localhost:3000", synced: false });
    chain.devices = [`laptop.${CERT}`];
    render(<DevicesPage />);
    const input = await screen.findByLabelText("Device name");
    fireEvent.change(input, { target: { value: "ab" } });
    expect(screen.getByText(/3 to 32 characters/, { selector: '[role="alert"]' })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "laptop" } });
    expect(await screen.findByText("That device name is already registered")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add this device" })).toBeDisabled();
    expect(fake.creds.create).not.toHaveBeenCalled();
  });

  it("[Remove] sends removeDevice and forgets the credential", async () => {
    chain.devices = [`laptop.${CERT}`];
    localStorage.setItem(`guildhall.device.laptop.${CERT}`, "abc");
    render(<DevicesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(sendTransaction).toHaveBeenCalledTimes(1));
    const { functionName, args } = decodeFunctionData({ abi: deviceKeeperAbi, data: sendTransaction.mock.calls[0]![0].data });
    expect([functionName, args]).toEqual(["removeDevice", ["alice", "laptop"]]);
    await waitFor(() => expect(localStorage.getItem(`guildhall.device.laptop.${CERT}`)).toBeNull());
  });

  it("says devices aren't configured without NEXT_PUBLIC_DEVICE_KEEPER", async () => {
    process.env.NEXT_PUBLIC_DEVICE_KEEPER = "";
    render(<DevicesPage />);
    expect(await screen.findByText("Devices aren't configured on this deployment.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Device name")).toBeNull();
  });

  it("a wallet with no cert name is sent to get certified", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(404, { error: "none" })));
    render(<DevicesPage />);
    expect(await screen.findByRole("link", { name: "Get certified" })).toHaveAttribute("href", "/register");
  });
});

describe("site header", () => {
  it("links to /devices", () => {
    render(<SiteHeader />);
    expect(screen.getByRole("link", { name: "Devices" })).toHaveAttribute("href", "/devices");
  });
});
