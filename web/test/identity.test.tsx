import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A plain function (not vi.fn) so a rejected promise is not also tracked by vitest as unhandled.
type Profile = { name: string | null; avatar: string | null };
let impl: () => Promise<Profile> = async () => ({ name: null, avatar: null });
const primaryProfile = {
  resolves: (p: Profile) => { impl = async () => p; },
  rejects: () => { impl = async () => { throw new Error("rpc"); }; },
};
vi.mock("@guildhall/ens", () => ({ primaryProfile: () => impl() }));

import { Identity } from "../components/Identity";

const ADDR = "0x1234567890abcdef1234567890abcdef1234abcd" as const;

describe("<Identity>", () => {
  beforeEach(() => primaryProfile.resolves({ name: null, avatar: null }));

  it("shows the primary name and avatar", async () => {
    primaryProfile.resolves({ name: "alice.eth", avatar: "https://x.test/a.png" });
    render(<Identity address={ADDR} />);
    expect(await screen.findByText("alice.eth")).toBeInTheDocument();
    expect(screen.getByRole("img")).toHaveAttribute("src", "https://x.test/a.png");
  });

  it("falls back to a short address when there is no profile", async () => {
    primaryProfile.resolves({ name: null, avatar: null });
    render(<Identity address={ADDR} />);
    expect(await screen.findByText("0x1234…abcd")).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("falls back to a short address when the lookup fails", async () => {
    primaryProfile.rejects();
    render(<Identity address={ADDR} />);
    expect(await screen.findByText("0x1234…abcd")).toBeInTheDocument();
  });
});
