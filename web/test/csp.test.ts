import { describe, expect, it } from "vitest";
import { buildCsp, STATIC_SECURITY_HEADERS } from "../lib/csp";

const directive = (csp: string, name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `));

describe("buildCsp", () => {
  const csp = buildCsp({ nonce: "abc123", roomServer: "https://rooms.example.org/", sepoliaRpc: "https://rpc.sepolia.example/v1/key" });

  it("allows scripts from this origin and with the nonce only", () => {
    expect(directive(csp, "script-src")).toBe("script-src 'self' 'nonce-abc123'");
    expect(csp).not.toContain("unsafe-eval");
    expect(directive(csp, "script-src")).not.toContain("unsafe-inline");
  });

  it("limits connect-src to this origin, the room server (http and ws) and the Sepolia RPC", () => {
    expect(directive(csp, "connect-src")).toBe("connect-src 'self' https://rooms.example.org wss://rooms.example.org https://rpc.sepolia.example");
  });

  it("forbids framing, plugins and base tags", () => {
    expect(directive(csp, "frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
    expect(directive(csp, "base-uri")).toBe("base-uri 'none'");
    expect(directive(csp, "default-src")).toBe("default-src 'self'");
  });

  it("maps a local room server to ws, and in dev adds eval and the HMR socket", () => {
    const dev = buildCsp({ nonce: "n", dev: true, roomServer: "http://localhost:8787", sepoliaRpc: "https://ethereum-sepolia-rpc.publicnode.com" });
    expect(directive(dev, "connect-src")).toContain("ws://localhost:8787");
    expect(directive(dev, "connect-src")).toContain("ws://localhost:*");
    expect(directive(dev, "script-src")).toContain("'unsafe-eval'");
  });

  it("ignores a missing or malformed room server instead of widening the policy", () => {
    expect(directive(buildCsp({ nonce: "n", roomServer: "javascript:alert(1)" }), "connect-src")).toBe("connect-src 'self'");
    expect(directive(buildCsp({ nonce: "n" }), "connect-src")).toBe("connect-src 'self'");
  });

  it("lets https images load (ENS avatars) but no other scheme", () => {
    expect(directive(csp, "img-src")).toBe("img-src 'self' data: https:");
  });

  it("ships the other headers", () => {
    expect(STATIC_SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
    expect(STATIC_SECURITY_HEADERS["Referrer-Policy"]).toBeTruthy();
  });
});
