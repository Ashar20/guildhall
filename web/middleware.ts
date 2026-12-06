import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, STATIC_SECURITY_HEADERS } from "./lib/csp";

// Literal NEXT_PUBLIC_* accesses so Next inlines them (the middleware runs on the edge runtime).
const ROOM_SERVER = process.env.NEXT_PUBLIC_ROOM_SERVER;
const SEPOLIA_RPC = process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";

/** A fresh nonce per request, handed to Next through the request's CSP header (it stamps its scripts) and to the layout as x-nonce. */
export function middleware(req: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp({ nonce, dev: process.env.NODE_ENV !== "production", roomServer: ROOM_SERVER, sepoliaRpc: SEPOLIA_RPC });
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", csp);
  for (const [k, v] of Object.entries(STATIC_SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

export const config = {
  matcher: [{ source: "/((?!_next/static|_next/image|favicon.ico).*)", missing: [{ type: "header", key: "next-router-prefetch" }, { type: "header", key: "purpose", value: "prefetch" }] }],
};
