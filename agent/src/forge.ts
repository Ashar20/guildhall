/**
 * Runs a generated proof-of-concept test with Foundry. A finding is PROVEN only if its test passes.
 * Safety: generated tests run in the local EVM only. Keep `ffi = false` (the Foundry default) and
 * no fs_permissions in foundry.toml, so generated code can't run shell commands or read files.
 */
import { execFile } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const CONTRACTS_DIR = path.resolve(process.env.CONTRACTS_DIR ?? path.join(import.meta.dirname, "../../contracts"));
const GEN_DIR = path.join(CONTRACTS_DIR, "test", "generated");

export type PocResult = { passed: boolean; output: string; file: string };

export async function runPoc(id: string, solidity: string): Promise<PocResult> {
  if (/\bvm\.(ffi|readFile|writeFile|envOr|setEnv)\b/.test(solidity)) {
    return { passed: false, output: "rejected: forbidden cheatcode in generated test", file: "" };
  }
  await mkdir(GEN_DIR, { recursive: true });
  const file = path.join(GEN_DIR, `${id.replace(/[^a-zA-Z0-9_]/g, "_")}.t.sol`);
  await writeFile(file, solidity);
  try {
    const { stdout, stderr } = await run("forge", ["test", "--match-path", file, "-vv"], {
      cwd: CONTRACTS_DIR,
      timeout: 90_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const output = stdout + stderr;
    return { passed: /\[PASS\]/.test(output) && !/\[FAIL/.test(output), output, file };
  } catch (e: any) {
    // forge exits non-zero when a test fails or doesn't compile: that's a "not proven", not a crash.
    return { passed: false, output: String(e.stdout ?? "") + String(e.stderr ?? e.message), file };
  }
}

export async function clearGenerated() {
  await rm(GEN_DIR, { recursive: true, force: true });
}
