import type { Address } from "viem";

export type Config = {
  roomServer: string;
  /** GuildEscrowRelay: the EIP-712 verifyingContract for escrow signatures. */
  escrowRelay: Address;
  /** GuildEscrow on Tachi: the TestUSD permit's spender and the rooms' guild.escrow. */
  escrow: Address;
  usd: Address;
  agentRegistry: Address;
  certParent: string;
  roomsParent: string;
  /** CertRegistrar (Sepolia): steerer self-registration under certParent. */
  certRegistrar: Address;
  /** RoomRegistrar (Sepolia): clients open <slug>.<roomsParent>. */
  roomRegistrar: Address;
};

// Next inlines NEXT_PUBLIC_* only for literal `process.env.NEXT_PUBLIC_X` accesses, so each is spelled out.
function read(): Record<keyof Config, string | undefined> {
  return {
    roomServer: process.env.NEXT_PUBLIC_ROOM_SERVER,
    escrowRelay: process.env.NEXT_PUBLIC_ESCROW_RELAY,
    escrow: process.env.NEXT_PUBLIC_ESCROW,
    usd: process.env.NEXT_PUBLIC_USD,
    agentRegistry: process.env.NEXT_PUBLIC_AGENT_REGISTRY,
    certParent: process.env.NEXT_PUBLIC_CERT_PARENT,
    roomsParent: process.env.NEXT_PUBLIC_ROOMS_PARENT,
    certRegistrar: process.env.NEXT_PUBLIC_CERT_REGISTRAR,
    roomRegistrar: process.env.NEXT_PUBLIC_ROOM_REGISTRAR,
  };
}

const ENV_NAME: Record<keyof Config, string> = {
  roomServer: "NEXT_PUBLIC_ROOM_SERVER",
  escrowRelay: "NEXT_PUBLIC_ESCROW_RELAY",
  escrow: "NEXT_PUBLIC_ESCROW",
  usd: "NEXT_PUBLIC_USD",
  agentRegistry: "NEXT_PUBLIC_AGENT_REGISTRY",
  certParent: "NEXT_PUBLIC_CERT_PARENT",
  roomsParent: "NEXT_PUBLIC_ROOMS_PARENT",
  certRegistrar: "NEXT_PUBLIC_CERT_REGISTRAR",
  roomRegistrar: "NEXT_PUBLIC_ROOM_REGISTRAR",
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

/** Absolute URL of a room server path, e.g. serverUrl("/targets"). */
export const serverUrl = (path: string) => `${config.roomServer.replace(/\/$/, "")}${path}`;

/** Explorer bases: optional, never part of getConfig's required set. Read on every call. */
export function explorers(): { sepolia: string; tachi: string } {
  return {
    sepolia: (process.env.NEXT_PUBLIC_SEPOLIA_EXPLORER || "https://sepolia.etherscan.io").replace(/\/+$/, ""),
    tachi: (process.env.NEXT_PUBLIC_TACHI_EXPLORER || "https://signet.tachibtcscan.com").replace(/\/+$/, ""),
  };
}

/**
 * Steer devices: optional, never part of getConfig's required set. `keeper` is DeviceKeeper on Sepolia
 * (unset: devices are not configured and the room behaves as before); `rpId` is the passkey relying party.
 */
export function deviceConfig(): { keeper: Address | undefined; rpId: string } {
  return {
    keeper: (process.env.NEXT_PUBLIC_DEVICE_KEEPER || undefined) as Address | undefined,
    rpId: process.env.NEXT_PUBLIC_PASSKEY_RP_ID || "localhost",
  };
}
