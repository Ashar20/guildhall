import { beforeEach, describe, expect, it, vi } from "vitest";

const NAMES = ["ROOM_SERVER", "ESCROW_RELAY", "USD", "AGENT_REGISTRY", "CERT_PARENT", "ROOMS_PARENT", "CERT_REGISTRAR", "ROOM_REGISTRAR", "ESCROW"];
const full = () => {
  process.env.NEXT_PUBLIC_ROOM_SERVER = "http://localhost:8787";
  process.env.NEXT_PUBLIC_ESCROW_RELAY = "0x00000000000000000000000000000000000000e1";
  process.env.NEXT_PUBLIC_USD = "0x00000000000000000000000000000000000000d1";
  process.env.NEXT_PUBLIC_AGENT_REGISTRY = "0x00000000000000000000000000000000000000a1";
  process.env.NEXT_PUBLIC_CERT_PARENT = "certified.guildhall.eth";
  process.env.NEXT_PUBLIC_ROOMS_PARENT = "rooms.guildhall.eth";
  process.env.NEXT_PUBLIC_CERT_REGISTRAR = "0x00000000000000000000000000000000000000c7";
  process.env.NEXT_PUBLIC_ROOM_REGISTRAR = "0x00000000000000000000000000000000000000c8";
  process.env.NEXT_PUBLIC_ESCROW = "0x00000000000000000000000000000000000000e2";
};

describe("config", () => {
  beforeEach(() => {
    vi.resetModules();
    full();
  });

  it("importing does not throw without env; reading does, naming the variable", async () => {
    for (const n of NAMES) delete process.env[`NEXT_PUBLIC_${n}`];
    const { config } = await import("../lib/config");
    expect(() => config.roomServer).toThrow(/NEXT_PUBLIC_ROOM_SERVER/);
  });

  it("names the specific missing variable", async () => {
    delete process.env.NEXT_PUBLIC_USD;
    const { config } = await import("../lib/config");
    expect(() => config.usd).toThrow(/NEXT_PUBLIC_USD/);
  });

  it("reads values from env", async () => {
    const { config } = await import("../lib/config");
    expect(config.escrowRelay).toBe("0x00000000000000000000000000000000000000e1");
    expect(config.certParent).toBe("certified.guildhall.eth");
  });
});
