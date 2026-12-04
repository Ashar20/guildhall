import { test } from "node:test";
import assert from "node:assert/strict";
import { listTargets, isTarget } from "../src/targets.js";

test("listTargets lists demo contracts", async () => {
  const t = await listTargets();
  assert.ok(t.includes("src/demo/VulnerableVault.sol"));
  assert.ok(t.includes("src/demo/SafeVault.sol"));
});

test("isTarget accepts only listed files", async () => {
  assert.equal(await isTarget("src/demo/SafeVault.sol"), true);
  assert.equal(await isTarget("src/GuildEscrow.sol"), false);
  assert.equal(await isTarget("src/demo/../GuildEscrow.sol"), false);
  assert.equal(await isTarget("/etc/passwd"), false);
  assert.equal(await isTarget(""), false);
});
