import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = { chainId: 1 as number | undefined, isConnected: true };
const switchChain = vi.fn();
const connect = vi.fn();
const signTypedData = vi.fn(async () => "0xsig");
const walletClient = { account: { address: "0x00000000000000000000000000000000000000aa" }, signTypedData, type: "json-rpc" };

vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ chainId: state.chainId, isConnected: state.isConnected }),
  useSwitchChain: () => ({ switchChain }),
  useConnect: () => ({ connect, connectors: [{ id: "injected" }] }),
  useWalletClient: () => ({ data: walletClient }),
}));

import { ChainGuard } from "../components/ChainGuard";
import { useSigner, WrongChain } from "../lib/signer";

beforeEach(() => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://r.test";
  process.env.NEXT_PUBLIC_ESCROW_RELAY = "0x00000000000000000000000000000000000000e1";
  process.env.NEXT_PUBLIC_USD = "0x00000000000000000000000000000000000000d1";
  process.env.NEXT_PUBLIC_AGENT_REGISTRY = "0x00000000000000000000000000000000000000a1";
  process.env.NEXT_PUBLIC_CERT_PARENT = "c.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "r.eth";
  process.env.NEXT_PUBLIC_CERT_REGISTRAR = "0x00000000000000000000000000000000000000c7";
  process.env.NEXT_PUBLIC_ROOM_REGISTRAR = "0x00000000000000000000000000000000000000c8";
  process.env.NEXT_PUBLIC_ESCROW = "0x00000000000000000000000000000000000000e2";
  state.chainId = 1;
  state.isConnected = true;
  switchChain.mockReset();
  signTypedData.mockClear();
});

const credit = { jobId: 1n, steerer: "0x00000000000000000000000000000000000000bb", points: 5, findingId: `0x${"11".repeat(32)}`, nonce: 1n, expiry: 99n } as const;

describe("<ChainGuard>", () => {
  it("off Sepolia renders Switch to Sepolia instead of the child", () => {
    render(<ChainGuard><button>Fund job</button></ChainGuard>);
    expect(screen.queryByText("Fund job")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Sepolia" }));
    expect(switchChain).toHaveBeenCalledWith({ chainId: 11155111 });
  });

  it("on Sepolia renders the child", () => {
    state.chainId = 11155111;
    render(<ChainGuard><button>Fund job</button></ChainGuard>);
    expect(screen.getByText("Fund job")).toBeInTheDocument();
    expect(screen.queryByText("Switch to Sepolia")).toBeNull();
  });

  it("disconnected renders a connect button, not the child", () => {
    state.isConnected = false;
    state.chainId = undefined;
    render(<ChainGuard><button>Fund job</button></ChainGuard>);
    expect(screen.queryByText("Fund job")).toBeNull();
    expect(screen.getByRole("button", { name: "Connect wallet" })).toBeInTheDocument();
  });
});

describe("useSigner", () => {
  it("signCredit on chain 1 throws WrongChain and never asks the wallet", async () => {
    const { result } = renderHook(() => useSigner());
    await expect(result.current.signCredit(credit)).rejects.toBeInstanceOf(WrongChain);
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("signCredit on Sepolia signs with the escrow relay domain", async () => {
    state.chainId = 11155111;
    const { result } = renderHook(() => useSigner());
    await expect(result.current.signCredit(credit)).resolves.toBe("0xsig");
    const arg = (signTypedData.mock.calls as unknown as unknown[][])[0][0] as { domain: { verifyingContract: string; chainId: number } };
    expect(arg.domain.verifyingContract).toBe(process.env.NEXT_PUBLIC_ESCROW_RELAY);
    expect(arg.domain.chainId).toBe(11155111);
  });
});
