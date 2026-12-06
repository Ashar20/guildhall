/**
 * Security headers for every page (middleware.ts). The Content-Security-Policy is built per request with a fresh
 * nonce: scripts run only from this origin or with that nonce, so markup injected into a page can't run its own
 * script (nor, with it, put its own session key into a steering pass). connect-src lists the only hosts the app
 * talks to from the browser: the room server (http and ws), the Sepolia RPC, and this origin. The wagmi config uses
 * injected wallets only, so no WalletConnect relay or other wallet endpoint is allowed.
 */

export type CspInput = {
  nonce: string;
  /** Next dev needs eval (React refresh) and a HMR websocket. */
  dev?: boolean;
  /** NEXT_PUBLIC_ROOM_SERVER, e.g. https://rooms.example or http://localhost:8787 */
  roomServer?: string;
  /** The Sepolia RPC URL (NEXT_PUBLIC_SEPOLIA_RPC_URL or the default). */
  sepoliaRpc?: string;
};

const originOf = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
};

/** The ws(s) twin of an http(s) origin. */
const wsOrigin = (origin: string) => origin.replace(/^http/, "ws");

export function buildCsp({ nonce, dev = false, roomServer, sepoliaRpc }: CspInput): string {
  const hosts = new Set<string>();
  const room = originOf(roomServer);
  if (room) {
    hosts.add(room);
    hosts.add(wsOrigin(room));
  }
  const rpc = originOf(sepoliaRpc);
  if (rpc) hosts.add(rpc);
  const connect = ["'self'", ...hosts, ...(dev ? ["ws://localhost:*", "ws://127.0.0.1:*"] : [])];
  const directives: [string, string[]][] = [
    ["default-src", ["'self'"]],
    ["script-src", ["'self'", `'nonce-${nonce}'`, ...(dev ? ["'unsafe-eval'"] : [])]],
    // React style attributes and Next's injected CSS need inline styles; scripts are the strict part.
    ["style-src", ["'self'", "'unsafe-inline'"]],
    // ENS avatars (Identity.tsx) are https URLs on arbitrary hosts (IPFS gateways, NFT metadata images).
    ["img-src", ["'self'", "data:", "https:"]],
    ["font-src", ["'self'", "data:"]],
    ["connect-src", connect],
    ["frame-ancestors", ["'none'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'none'"]],
    ["form-action", ["'self'"]],
  ];
  return directives.map(([k, v]) => `${k} ${v.join(" ")}`).join("; ");
}

/** The headers besides CSP. Passkeys (WebAuthn) stay allowed for this origin only. */
export const STATIC_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)",
  "X-Frame-Options": "DENY",
};
