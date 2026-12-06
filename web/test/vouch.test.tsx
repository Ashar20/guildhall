import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BaseError, ContractFunctionRevertedError, encodeErrorResult } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { certRegistrarAbi } from "@guildhall/ens";

const VIC = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000a11ce");
const APPLICANT = "0x00000000000000000000000000000000000000aa";
const REGISTRAR = "0x00000000000000000000000000000000000000c7";

let voucherCheck: string | Error = "vic";
let applicantHolds = "";
let labelOwner: string | null = null;
const readContract = vi.fn(async (a: { functionName: string; args?: unknown[] }) => {
  switch (a.functionName) {
    case "checkVoucher":
      if (voucherCheck instanceof Error) throw voucherCheck;
      return voucherCheck;
    case "MIN_VOUCH_SCORE": return 10n;
    case "MAX_VOUCHES": return 3n;
    case "vouchesBy": return 1n;
    case "certOf": return applicantHolds;
    default: throw new Error(`unexpected read ${a.functionName}`);
  }
});
const signTypedData = vi.fn((args: Parameters<typeof VIC.signTypedData>[0]) => VIC.signTypedData(args));

vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: VIC.address, chainId: 11155111, isConnected: true }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: { account: { address: VIC.address }, chain: { id: 11155111 }, signTypedData } }),
}));
vi.mock("@guildhall/ens", async (orig) => ({
  ...(await orig<typeof import("@guildhall/ens")>()),
  primaryProfile: async () => ({ name: null, avatar: null }),
  nameOwner: async () => labelOwner,
}));
vi.mock("../lib/ens-client", () => ({ browserEnsClient: () => ({ readContract }) }));

import VouchPage from "../app/vouch/page";
import { decodeVouch } from "../lib/register";

beforeEach(() => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
  process.env.NEXT_PUBLIC_ESCROW_RELAY = "0x00000000000000000000000000000000000000e1";
  process.env.NEXT_PUBLIC_USD = "0x00000000000000000000000000000000000000d1";
  process.env.NEXT_PUBLIC_AGENT_REGISTRY = "0x00000000000000000000000000000000000000a1";
  process.env.NEXT_PUBLIC_CERT_PARENT = "certified.guildhall.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "rooms.guildhall.eth";
  process.env.NEXT_PUBLIC_CERT_REGISTRAR = REGISTRAR;
  process.env.NEXT_PUBLIC_ROOM_REGISTRAR = "0x00000000000000000000000000000000000000c8";
  process.env.NEXT_PUBLIC_ESCROW = "0x00000000000000000000000000000000000000e2";
  voucherCheck = "vic";
  applicantHolds = "";
  labelOwner = null;
  readContract.mockClear();
  signTypedData.mockClear();
});

function fill(label: string, wallet: string) {
  fireEvent.change(screen.getByLabelText("Applicant's name"), { target: { value: label } });
  fireEvent.change(screen.getByLabelText("Applicant's wallet"), { target: { value: wallet } });
}

describe("/vouch page", () => {
  it("a certified member signs a Vouch and gets a /register link that decodes to it", async () => {
    render(<VouchPage />);
    expect(await screen.findByText("You're vic.certified.guildhall.eth, 2 of 3 vouches left.")).toBeInTheDocument();
    fill("alice", APPLICANT);
    const btn = screen.getByRole("button", { name: "Sign vouch" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);

    const link = (await screen.findByLabelText("Register link")) as HTMLInputElement;
    expect(link.value).toMatch(/^http:\/\/localhost(:\d+)?\/register\?vouch=[A-Za-z0-9_-]+$/);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    const typed = signTypedData.mock.calls[0]![0];
    expect(typed.primaryType).toBe("Vouch");
    expect(typed.domain).toEqual({ name: "Guildhall CertRegistrar", version: "1", chainId: 11155111, verifyingContract: REGISTRAR });
    const v = await decodeVouch(link.value);
    expect(v).toMatchObject({ label: "alice", owner: "0x00000000000000000000000000000000000000AA", voucher: VIC.address });
    expect(Number(v.expiry) - Date.now() / 1000).toBeGreaterThan(6 * 86400);
  });

  it("a wallet that can't vouch is told why and can't sign", async () => {
    const data = encodeErrorResult({ abi: certRegistrarAbi, errorName: "VoucherHasNoCert", args: [VIC.address] });
    voucherCheck = new BaseError("reverted", { cause: new ContractFunctionRevertedError({ abi: certRegistrarAbi, data, functionName: "checkVoucher" }) });
    render(<VouchPage />);
    expect(await screen.findByText(/You can't vouch: The voucher holds no certification name/)).toBeInTheDocument();
    fill("alice", APPLICANT);
    expect(screen.getByRole("button", { name: "Sign vouch" })).toBeDisabled();
  });

  it("refuses its own wallet, a bad address, a taken name and a wallet that already holds a cert", async () => {
    render(<VouchPage />);
    await screen.findByText(/You're vic/);
    fill("alice", VIC.address);
    expect(await screen.findByText("You can't vouch for your own wallet")).toBeInTheDocument();
    fill("alice", "0x12");
    expect(await screen.findByText("Enter the applicant's wallet address (0x…)")).toBeInTheDocument();
    labelOwner = "0x00000000000000000000000000000000000000bb";
    fill("taken", APPLICANT);
    expect(await screen.findByText("taken.certified.guildhall.eth is taken")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign vouch" })).toBeDisabled();
    labelOwner = null;
    applicantHolds = "carol";
    fill("alice2", APPLICANT);
    expect(await screen.findByText("That wallet already holds carol.certified.guildhall.eth, so it can't register another")).toBeInTheDocument();
    expect(signTypedData).not.toHaveBeenCalled();
  });
});
