import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkConfig, deviceConfig, keyStoreMustBeEncrypted, UNUSED_SECRETS } from "../src/config.js";

const FULL = {
  TACHI_RPC_URL: "https://tachi.test", TACHI_RELAY_KEY: "k", ESCROW_RELAY_ADDRESS: "0x0000000000000000000000000000000000000001", CREDIT_ATTESTOR_KEY: "k",
  SCORER_KEY: "k", SEPOLIA_RPC_URL: "https://sepolia.test",
  AGENT_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000002", AGENT_REGISTRY_FROM_HEIGHT: "1",
  ANTHROPIC_API_KEY: "k",
};

test("a partial config refuses to start unless ALLOW_FAKE=1", () => {
  assert.deepEqual(checkConfig(FULL).fake, []);
  const { SCORER_KEY: _s, ...noScorer } = FULL;
  assert.throws(() => checkConfig(noScorer), /refusing to start with fake scores: missing SCORER_KEY/);
  const { TACHI_RELAY_KEY: _t, ...noRelay } = FULL;
  assert.throws(() => checkConfig({ ...noRelay, DEPLOYER_KEY: "k" }), /fake relay/);
  // credits need the attestor's co-signature on chain: no attestor key, no real relay
  const { CREDIT_ATTESTOR_KEY: _a, ...noAttestor } = FULL;
  assert.throws(() => checkConfig(noAttestor), /refusing to start with fake relay: missing CREDIT_ATTESTOR_KEY/);
  assert.deepEqual(checkConfig({ ...noScorer, ALLOW_FAKE: "1" }).fake, ["scores"]);
  assert.throws(() => checkConfig({ ...FULL, SCORER_KEY: "  " }), /SCORER_KEY/);
});

test("the server never needs the deployer, platform, agent-owner, e2e, recovery or fleet-bot keys", () => {
  for (const k of ["DEPLOYER_KEY", "PLATFORM_KEY", "AGENT_OWNER_KEY", "E2E_CLIENT_KEY", "BLOX_RECOVERY_KEY", "FLEET_BOT_KEY"]) assert.ok(UNUSED_SECRETS.test(k), k);
  // BLOX_BROADCASTER_KEY is kept: it relays the owner's browser-signed approvals (owner-relay.ts).
  for (const k of ["SCORER_KEY", "TACHI_RELAY_KEY", "CREDIT_ATTESTOR_KEY", "ANTHROPIC_API_KEY", "BLOX_BROADCASTER_KEY"]) assert.ok(!UNUSED_SECRETS.test(k), k);
});

/** Starts agent/src/server.ts with exactly `env` (plus PATH/HOME); resolves with its exit code and output. */
function boot(env: Record<string, string>, ms = 20_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "../src/server.ts")], {
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
      cwd: path.join(import.meta.dirname, ".."),
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; if (/room server on :/.test(out)) child.kill(); });
    child.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => child.kill(), ms);
    child.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

test("server.ts exits at startup on a partial config, and boots with ALLOW_FAKE=1", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cfg-"));
  const base = { PORT: "0", ROOM_STORE_FILE: path.join(dir, "rooms.json"), SEPOLIA_RPC_URL: "http://127.0.0.1:9" };
  const bad = await boot({ ...base, DEPLOYER_KEY: `0x${"11".repeat(32)}` });
  assert.notEqual(bad.code, 0);
  assert.match(bad.out, /refusing to start with fake/);
  assert.match(bad.out, /DEPLOYER_KEY is not used by the room server/);
  const ok = await boot({ ...base, ALLOW_FAKE: "1" });
  assert.match(ok.out, /escrow relay: FAKE \(ALLOW_FAKE=1\)/);
  assert.match(ok.out, /Guildhall room server on :/);
});

test("device steering is configured only by DEVICE_KEEPER_ADDRESS; rpId and origins have local defaults", () => {
  assert.equal(deviceConfig({}), undefined);
  const keeper = "0x00000000000000000000000000000000000000d1";
  assert.deepEqual(deviceConfig({ DEVICE_KEEPER_ADDRESS: keeper }), { keeper, rpId: "localhost", origins: ["http://localhost:3000"] });
  assert.deepEqual(
    deviceConfig({ DEVICE_KEEPER_ADDRESS: keeper, PASSKEY_RP_ID: "guildhall.example", PASSKEY_ORIGINS: "https://guildhall.example, https://www.guildhall.example" }),
    { keeper, rpId: "guildhall.example", origins: ["https://guildhall.example", "https://www.guildhall.example"] },
  );
  assert.throws(() => deviceConfig({ DEVICE_KEEPER_ADDRESS: "0x123" }), /not an address/);
});

test("the encrypted key store is required only outside ALLOW_FAKE and only with a key file or a passphrase", () => {
  assert.equal(keyStoreMustBeEncrypted({}, false), false, "no fleet keys: the server starts without a passphrase");
  assert.equal(keyStoreMustBeEncrypted({}, true), true, "a key file must be encrypted");
  assert.equal(keyStoreMustBeEncrypted({ AGENT_KEYS_PASSPHRASE: "p" }, false), true);
  assert.equal(keyStoreMustBeEncrypted({ AGENT_KEYS_PASSPHRASE: "  " }, false), false);
  assert.equal(keyStoreMustBeEncrypted({ ALLOW_FAKE: "1" }, true), false);
});
