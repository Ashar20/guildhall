/**
 * Startup configuration rules for the room server (server.ts). Kept apart so tests can check them
 * without starting a server.
 *
 * Real mode needs every dependency below. A partial config used to fall back to in-memory fakes
 * silently (fake escrow money, fake scores); now it refuses to start unless ALLOW_FAKE=1, which is
 * for tests and local development only.
 */
export const DEPS = {
  relay: ["TACHI_RPC_URL", "TACHI_RELAY_KEY", "ESCROW_RELAY_ADDRESS", "CREDIT_ATTESTOR_KEY"],
  scores: ["SCORER_KEY", "SEPOLIA_RPC_URL"],
  agents: ["TACHI_RPC_URL", "AGENT_REGISTRY_ADDRESS", "AGENT_REGISTRY_FROM_HEIGHT"],
  llm: ["ANTHROPIC_API_KEY"],
} as const;
/**
 * AGENT_KEYS_FILE (optional, not in DEPS): the agent key store (agent-keys.ts). When the file exists the
 * server lets each agent write its own guild.jobs/findings/rating to ENS after a job closes; else disabled.
 */
/**
 * FLEET_ACCOUNT_ADDRESS and FLEET_BOT_ADDRESS (optional, not in DEPS): the fleet's Bloxchain account and its bot.
 * Both set: GET /fleet/account reads the account on Sepolia; else it is 404.
 * BLOX_BROADCASTER_KEY (optional, with both): the account's broadcaster. Set: POST /fleet/account/meta-tx relays the
 * owner's browser-signed approve/cancel of held requests (owner-relay.ts); unset: that route is 503 (use the CLI).
 * The owner's key (DEPLOYER_KEY) is never needed by the server.
 */
/**
 * DEVICE_KEEPER_ADDRESS (optional, not in DEPS): the DeviceKeeper on Sepolia. Set: steerers may steer from
 * devices (passkey passes and session keys), and a cert name with a device may no longer steer with its
 * wallet. Unset: device passes are refused and every steerer steers with their wallet.
 * PASSKEY_RP_ID (default "localhost") and PASSKEY_ORIGINS (comma list, default "http://localhost:3000"):
 * the WebAuthn relying party and the web origins a device's passkey assertion must carry.
 */
export type DeviceConfig = { keeper: `0x${string}`; rpId: string; origins: string[] };

/** The device settings, or undefined when DEVICE_KEEPER_ADDRESS is unset. Throws on a malformed address. */
export function deviceConfig(env: NodeJS.ProcessEnv): DeviceConfig | undefined {
  const keeper = env.DEVICE_KEEPER_ADDRESS?.trim();
  if (!keeper) return undefined;
  if (!/^0x[0-9a-fA-F]{40}$/.test(keeper)) throw new Error(`DEVICE_KEEPER_ADDRESS is not an address: ${keeper}`);
  const rpId = env.PASSKEY_RP_ID?.trim() || "localhost";
  const origins = (env.PASSKEY_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  return { keeper: keeper as `0x${string}`, rpId, origins: origins.length ? origins : ["http://localhost:3000"] };
}

export type Dep = keyof typeof DEPS;

/**
 * Secrets in the shared .env that the room server never uses. server.ts deletes them from its own
 * process.env at startup, so nothing it runs (or imports) can read them.
 */
export const UNUSED_SECRETS = /^(DEPLOYER_KEY|PLATFORM_KEY|AGENT_OWNER_KEY|BLOX_RECOVERY_KEY|FLEET_BOT_KEY|E2E_\w+)$/;

export type ConfigCheck = { missing: Record<Dep, string[]>; fake: Dep[] };

/** Which dependencies are missing. Throws unless all are present or ALLOW_FAKE=1. */
export function checkConfig(env: NodeJS.ProcessEnv): ConfigCheck {
  const missing = Object.fromEntries(
    (Object.keys(DEPS) as Dep[]).map((d) => [d, DEPS[d].filter((k) => !env[k]?.trim())]),
  ) as Record<Dep, string[]>;
  const fake = (Object.keys(missing) as Dep[]).filter((d) => missing[d].length > 0);
  if (fake.length && env.ALLOW_FAKE !== "1") {
    const keys = [...new Set(fake.flatMap((d) => missing[d]))];
    throw new Error(
      `refusing to start with fake ${fake.join(", ")}: missing ${keys.join(", ")}. ` +
        "Set them all, or ALLOW_FAKE=1 for tests/local runs (in-memory escrow and scores, no money moves).",
    );
  }
  return { missing, fake };
}

/**
 * Whether startup must insist on an encrypted agent key store (assertKeyStoreEncrypted): outside ALLOW_FAKE, and
 * only when there is a key store to protect (the file exists) or a passphrase says one is meant to be used. A server
 * with no fleet keys starts without AGENT_KEYS_PASSPHRASE.
 */
export function keyStoreMustBeEncrypted(env: NodeJS.ProcessEnv, keyFileExists: boolean): boolean {
  if (env.ALLOW_FAKE === "1") return false;
  return keyFileExists || !!env.AGENT_KEYS_PASSPHRASE?.trim();
}
