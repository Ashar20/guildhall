import type { Address } from "viem";

export type Config = {
  roomServer: string;
  /** GuildEscrowRelay: the EIP-712 verifyingContract for escrow signatures. */
  escrowRelay: Address;
  usd: Address;
  agentRegistry: Address;
  certParent: string;
  roomsParent: string;
};

// Next inlines NEXT_PUBLIC_* only for literal `process.env.NEXT_PUBLIC_X` accesses, so each is spelled out.
function read(): Record<keyof Config, string | undefined> {
  return {
    roomServer: process.env.NEXT_PUBLIC_ROOM_SERVER,
    escrowRelay: process.env.NEXT_PUBLIC_ESCROW_RELAY,
    usd: process.env.NEXT_PUBLIC_USD,
    agentRegistry: process.env.NEXT_PUBLIC_AGENT_REGISTRY,
    certParent: process.env.NEXT_PUBLIC_CERT_PARENT,
    roomsParent: process.env.NEXT_PUBLIC_ROOMS_PARENT,
  };
}

const ENV_NAME: Record<keyof Config, string> = {
  roomServer: "NEXT_PUBLIC_ROOM_SERVER",
  escrowRelay: "NEXT_PUBLIC_ESCROW_RELAY",
  usd: "NEXT_PUBLIC_USD",
  agentRegistry: "NEXT_PUBLIC_AGENT_REGISTRY",
  certParent: "NEXT_PUBLIC_CERT_PARENT",
  roomsParent: "NEXT_PUBLIC_ROOMS_PARENT",
};

/** Reads the environment on every call; throws naming the first missing variable. */
export function getConfig(): Config {
  const raw = read();
  for (const k of Object.keys(ENV_NAME) as (keyof Config)[]) {
    if (!raw[k]) throw new Error(`Missing environment variable ${ENV_NAME[k]} (see .env.example)`);
  }
  return raw as Config;
}

/** Lazy: nothing is read (so `next build` works without env) until a field is first accessed. */
export const config: Config = new Proxy({} as Config, {
  get: (_t, key) => getConfig()[key as keyof Config],
});
