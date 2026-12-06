import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BaseError, ContractFunctionRevertedError, decodeFunctionData, encodeErrorResult, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { VOUCH_TYPES, certRegistrarAbi, vouchDomain } from "@guildhall/ens";

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const REGISTRAR = "0x00000000000000000000000000000000000000c7" as const;
const VIC = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000a11ce");
const FUTURE = BigInt(Math.floor(Date.now() / 1000) + 86400);

const sendTransaction = vi.fn(async (_tx: unknown) => "0xhash" as const);
const waitForTransactionReceipt = vi.fn(async (_a: unknown) => ({ status: "success" }));
let owner: string | null = null;
let held = "";
// what CertRegistrar.checkVoucher returns: the voucher's label, or an error to throw
let voucherCheck: string | Error = "vic";
const readContract = vi.fn(async (a: { functionName: string }) => {
  if (a.functionName === "checkVoucher") {
    if (voucherCheck instanceof Error) throw voucherCheck;
    return voucherCheck;
  }
  return held;
});

/** A Vouch signed by VIC for (label, owner, expiry), as the /vouch page makes it. */
async function vouchFor(label = "alice", who: `0x${string}` = WALLET, expiry = FUTURE) {
  const signature = await VIC.signTypedData({ domain: vouchDomain(REGISTRAR, 11155111), types: VOUCH_TYPES, primaryType: "Vouch", message: { label, owner: who, expiry } });
  return { label, owner: who, expiry, voucher: VIC.address, signature };
}

/** viem's shape for a custom-error revert of a read or simulated call. */
function revert(errorName: string, args: readonly unknown[]) {
  const data = encodeErrorResult({ abi: certRegistrarAbi, errorName, args } as never);
  return new BaseError("The contract function reverted", { cause: new ContractFunctionRevertedError({ abi: certRegistrarAbi, data, functionName: "register" }) });
}

vi.mock("wagmi", async (orig) => ({
  ...(await orig<typeof import("wagmi")>()),
  useAccount: () => ({ address: WALLET, chainId: 11155111, isConnected: true }),
  useSwitchChain: () => ({ switchChain: vi.fn() }),
  useConnect: () => ({ connect: vi.fn(), connectors: [] }),
  useWalletClient: () => ({ data: { account: { address: WALLET }, chain: { id: 11155111 }, sendTransaction } }),
}));
vi.mock("@guildhall/ens", async (orig) => ({
  ...(await orig<typeof import("@guildhall/ens")>()),
  primaryProfile: async () => ({ name: "alice.eth", avatar: null }),
  nameOwner: async () => owner,
}));
vi.mock("../lib/ens-client", () => ({ browserEnsClient: () => ({ waitForTransactionReceipt, readContract }) }));

import { certOfWallet, checkAvailable, decodeVouch, encodeVouch, labelError, registerErrorMessage, registerTxs, vouchLink, vouchProblem } from "../lib/register";
import RegisterPage from "../app/register/page";

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ ok: true }) }));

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
  owner = null;
  held = "";
  voucherCheck = "vic";
  window.history.replaceState(null, "", "/register");
  readContract.mockClear();
  sendTransaction.mockClear();
  waitForTransactionReceipt.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

describe("labelError", () => {
  it("rejects short, uppercase and odd characters; accepts a-z 0-9 - of 3-32", () => {
    expect(labelError("Al")).not.toBeNull();
    expect(labelError("al")).not.toBeNull();
    expect(labelError("Alice")).not.toBeNull();
    expect(labelError("al.ice")).not.toBeNull();
    expect(labelError("a".repeat(33))).not.toBeNull();
    expect(labelError("ab--c")).not.toBeNull(); // ENSIP-15: no "--" at positions 3-4
    expect(labelError("a--bc")).toBeNull();
    expect(labelError("alice")).toBeNull();
    expect(labelError("a-1")).toBeNull();
    expect(labelError("a".repeat(32))).toBeNull();
  });
});

describe("checkAvailable", () => {
  it("is true when the cert name has no owner, false when it does", async () => {
    const c = {} as never;
    expect(await checkAvailable(c, "alice")).toBe(true);
    owner = "0x00000000000000000000000000000000000000bb";
    expect(await checkAvailable(c, "alice")).toBe(false);
  });
});

describe("registerTxs", () => {
  it("is one CertRegistrar.register(label, skills, vouchExpiry, vouchSig) call to the configured registrar", async () => {
    const v = await vouchFor();
    const txs = registerTxs("alice", WALLET, ["security", "gas"], v);
    expect(txs).toHaveLength(1);
    expect(txs[0]!.to).toBe(REGISTRAR);
    const { functionName, args } = decodeFunctionData({ abi: certRegistrarAbi, data: txs[0]!.data });
    expect(functionName).toBe("register");
    expect(args).toEqual(["alice", "security,gas", FUTURE, v.signature]);
  });
  it("refuses a vouch for another label or wallet", async () => {
    const v = await vouchFor();
    expect(() => registerTxs("bob", WALLET, ["gas"], v)).toThrow(/is for "alice"/);
    expect(() => registerTxs("alice", "0x00000000000000000000000000000000000000bb", ["gas"], v)).toThrow(/is for wallet/);
  });
});

describe("/register page", () => {
  it("a taken label shows it is taken, disables Register and sends no tx", async () => {
    owner = "0x00000000000000000000000000000000000000bb";
    window.history.replaceState(null, "", vouchLink(await vouchFor()));
    render(<RegisterPage />);
    expect(await screen.findByText("alice.certified.guildhall.eth is taken")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("security"));
    const btn = screen.getByRole("button", { name: "Register" });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("registers with the vouch from the link: shows the voucher, sends the tx, posts /certs, shows the cert name and score 0", async () => {
    const v = await vouchFor();
    window.history.replaceState(null, "", vouchLink(v));
    render(<RegisterPage />);
    expect(await screen.findByText("vic.certified.guildhall.eth")).toBeInTheDocument();
    const input = (await screen.findByDisplayValue("alice")) as HTMLInputElement;
    expect(input.readOnly).toBe(true);
    fireEvent.click(screen.getByLabelText("security"));
    const btn = screen.getByRole("button", { name: "Register" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);

    expect(await screen.findByText("You're alice.certified.guildhall.eth, score 0")).toBeInTheDocument();
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    const tx = sendTransaction.mock.calls[0]![0] as { to: string; data: `0x${string}` };
    expect(tx.to).toBe(REGISTRAR);
    expect(decodeFunctionData({ abi: certRegistrarAbi, data: tx.data }).args).toEqual(["alice", "security", FUTURE, v.signature]);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "checkVoucher", args: [VIC.address] }));
    expect(waitForTransactionReceipt).toHaveBeenCalledWith({ hash: "0xhash" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://srv.test/certs");
    expect(JSON.parse(String(init!.body))).toEqual({ certName: "alice.certified.guildhall.eth", address: WALLET });
  });

  it("an invalid label shows the rule and disables Register", async () => {
    render(<RegisterPage />);
    const input = await screen.findByDisplayValue("alice");
    fireEvent.change(input, { target: { value: "Al" } });
    expect(await screen.findByText(/3.32 characters/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register" })).toBeDisabled();
  });

  it("a wallet that already holds a cert shows it and offers no Register", async () => {
    held = "carol";
    render(<RegisterPage />);
    expect(await screen.findByText("This wallet already holds carol.certified.guildhall.eth")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Register" })).toBeNull();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("a WalletHasCert revert is shown as such", async () => {
    sendTransaction.mockRejectedValueOnce({
      shortMessage: "The contract function reverted",
      cause: { data: encodeErrorResult({ abi: certRegistrarAbi, errorName: "WalletHasCert", args: [WALLET] }) },
    });
    window.history.replaceState(null, "", vouchLink(await vouchFor()));
    render(<RegisterPage />);
    await screen.findByDisplayValue("alice");
    fireEvent.click(screen.getByLabelText("security"));
    const btn = screen.getByRole("button", { name: "Register" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByText("This wallet already holds a certification name")).toBeInTheDocument();
  });
});

describe("/register page: vouches", () => {
  it("without a vouch, Register stays disabled and a pasted link is read", async () => {
    render(<RegisterPage />);
    await screen.findByDisplayValue("alice"); // prefilled from alice.eth
    fireEvent.click(screen.getByLabelText("security"));
    expect(screen.getByRole("button", { name: "Register" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Vouch link"), { target: { value: "not a vouch" } });
    fireEvent.click(screen.getByRole("button", { name: "Use vouch" }));
    expect(await screen.findByText("That is not a vouch link (could not read it)")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Vouch link"), { target: { value: `https://guildhall.test${vouchLink(await vouchFor())}` } });
    fireEvent.click(screen.getByRole("button", { name: "Use vouch" }));
    expect(await screen.findByText("vic.certified.guildhall.eth")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Register" })).toBeEnabled());
  });

  it("a voucher who can't vouch is explained and Register stays disabled", async () => {
    voucherCheck = revert("VoucherScoreTooLow", [VIC.address, 3n, 10n]);
    window.history.replaceState(null, "", vouchLink(await vouchFor()));
    render(<RegisterPage />);
    expect(await screen.findByText("The voucher's score is 3; vouching needs a score of at least 10")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("security"));
    expect(screen.getByRole("button", { name: "Register" })).toBeDisabled();
  });

  it("a vouch for another wallet says so", async () => {
    window.history.replaceState(null, "", vouchLink(await vouchFor("alice", "0x00000000000000000000000000000000000000bb")));
    render(<RegisterPage />);
    expect(await screen.findByText(/This vouch is for wallet 0x0+bB; connect that wallet/i)).toBeInTheDocument();
  });

  it("a VouchUsed revert on send is shown", async () => {
    sendTransaction.mockRejectedValueOnce(revert("VouchUsed", []));
    window.history.replaceState(null, "", vouchLink(await vouchFor()));
    render(<RegisterPage />);
    await screen.findByText("vic.certified.guildhall.eth");
    fireEvent.click(screen.getByLabelText("security"));
    const btn = screen.getByRole("button", { name: "Register" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByText("This vouch has already been used")).toBeInTheDocument();
  });
});

describe("vouch codes", () => {
  it("round-trip through the link and check the signer", async () => {
    const v = await vouchFor();
    const want = { ...v, owner: getAddress(v.owner) };
    expect(await decodeVouch(vouchLink(v, "https://x.test"))).toEqual(want);
    expect(await decodeVouch(encodeVouch(v))).toEqual(want);
  });
  it("reject a vouch whose signature is not the named voucher's", async () => {
    const v = await vouchFor();
    const other = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000000b0");
    await expect(decodeVouch(encodeVouch({ ...v, voucher: other.address }))).rejects.toThrow(/does not match its voucher/);
    await expect(decodeVouch(encodeVouch({ ...v, label: "mallory" }))).rejects.toThrow(/does not match its voucher/);
    await expect(decodeVouch(encodeVouch({ ...v, signature: "0x12" as Hex }))).rejects.toThrow(/incomplete or damaged/);
    await expect(decodeVouch("")).rejects.toThrow(/Paste the vouch link/);
  });
  it("vouchProblem: wrong wallet, expired", async () => {
    const v = await vouchFor();
    expect(vouchProblem(v, WALLET)).toBeNull();
    expect(vouchProblem(v, "0x00000000000000000000000000000000000000bb")).toMatch(/connect that wallet/);
    expect(vouchProblem({ ...v, expiry: 1n }, WALLET)).toMatch(/expired/);
  });
});

describe("certOfWallet / registerErrorMessage", () => {
  it("certOfWallet is null for an empty label, the label otherwise", async () => {
    expect(await certOfWallet({ readContract } as never, WALLET)).toBeNull();
    held = "carol";
    expect(await certOfWallet({ readContract } as never, WALLET)).toBe("carol");
  });
  it("registerErrorMessage decodes every CertRegistrar revert", () => {
    const cases: [string, readonly unknown[], string][] = [
      ["InvalidLabel", ["Al"], '"Al" is not a valid name: 3–32 characters, lowercase a–z, 0–9 and -'],
      ["LabelTaken", ["alice"], "alice.certified.guildhall.eth is taken"],
      ["VouchExpired", [1n], "This vouch has expired; ask your voucher for a new link"],
      ["BadVouchSig", [], "The vouch signature is invalid; ask your voucher for a new link"],
      ["VouchUsed", [], "This vouch has already been used"],
      ["VoucherHasNoCert", [VIC.address], "The voucher holds no certification name, so they can't vouch"],
      ["VoucherNotHolder", [VIC.address, "vic"], "The voucher no longer holds vic.certified.guildhall.eth, so they can't vouch"],
      ["VoucherInactive", [VIC.address, "revoked"], 'The voucher\'s certification is not active (status "revoked"), so they can\'t vouch'],
      ["VoucherScoreTooLow", [VIC.address, 3n, 10n], "The voucher's score is 3; vouching needs a score of at least 10"],
      ["VoucherScoreInvalid", [VIC.address, "x"], 'The voucher\'s score record ("x") is not a number, so they can\'t vouch'],
      ["VoucherLimitReached", [VIC.address, 3n], "The voucher has already used all 3 of their vouches"],
    ];
    for (const [name, args, text] of cases) {
      expect(registerErrorMessage(revert(name, args))).toBe(text);
      expect(registerErrorMessage({ shortMessage: "reverted", cause: { data: encodeErrorResult({ abi: certRegistrarAbi, errorName: name, args } as never) } })).toBe(text);
    }
  });
  it("registerErrorMessage passes other errors through", () => {
    expect(registerErrorMessage({ shortMessage: "User rejected" })).toBe("User rejected");
    expect(registerErrorMessage(new Error("execution reverted: WalletHasCert(0x1)"))).toBe("This wallet already holds a certification name");
  });
});
