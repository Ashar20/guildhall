/**
 * Runs a generated proof-of-concept test with Foundry. A finding is PROVEN only if its test passes.
 *
 * Generated tests are untrusted code (an LLM wrote them from untrusted contract source and steers),
 * and they run next to the server's secrets. The sandbox, in order of what it relies on:
 *
 *  1. Minimal environment. forge is spawned with only PATH, HOME, the Foundry/solc install paths and
 *     FOUNDRY_PROFILE (see `forgeEnv`), never process.env. env cheatcodes (vm.envString, envOr, …)
 *     need no permission, so this is what keeps TACHI_RELAY_KEY, SCORER_KEY, ANTHROPIC_API_KEY etc.
 *     out of reach. It also stops FOUNDRY_* variables from changing forge's config (ffi, fs_permissions).
 *  2. No network. vm.createSelectFork / vm.rpc make outbound HTTP requests from forge itself, and
 *     `--offline` does not stop them (it only stops compiler downloads). The child's HTTP(S)_PROXY /
 *     ALL_PROXY point at a closed local port, so every such request fails to connect.
 *  3. No shell, no files: `ffi = false` (Foundry's default, and FOUNDRY_FFI=false here) and no
 *     fs_permissions in foundry.toml.
 *  4. A source check (`rejectReason`): forbidden cheatcodes, the cheatcode address, and imports other
 *     than forge-std and ../../src/. This is defence in depth only: a test can build a cheatcode call
 *     from string pieces, which no regex catches. Points 1-3 are what hold.
 */
import { execFile } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const CONTRACTS_DIR = path.resolve(process.env.CONTRACTS_DIR ?? path.join(import.meta.dirname, "../../contracts"));
const GEN_DIR = path.join(CONTRACTS_DIR, "test", "generated");

export type PocResult = { passed: boolean; output: string; file: string };

/** A closed port: requests through this "proxy" fail with connection refused. */
const DEAD_PROXY = "http://127.0.0.1:9";

/**
 * The whole environment forge gets. Only what it needs to find itself and solc: PATH, HOME (solc
 * lives in ~/.svm, forge in ~/.foundry unless FOUNDRY_DIR says otherwise), FOUNDRY_DIR / SVM_HOME
 * when set, and the default profile (the size-optimised `tachi` profile compiles much slower).
 */
export function forgeEnv(from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {
    FOUNDRY_PROFILE: "default",
    FOUNDRY_FFI: "false",
    FOUNDRY_OFFLINE: "true",
  };
  for (const k of ["PATH", "HOME", "FOUNDRY_DIR", "SVM_HOME", "TMPDIR"] as const) {
    const v = from[k];
    if (v) out[k] = v;
  }
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) out[k] = DEAD_PROXY;
  return out;
}

// Cheatcodes that read the environment or files, run commands, or reach the network.
const FORBIDDEN = [
  "ffi", "tryFfi", "setEnv", "envOr", "envExists",
  "envString", "envUint", "envInt", "envBool", "envAddress", "envBytes32", "envBytes",
  "rpc", "rpcUrl", "rpcUrls", "rpcUrlStructs", "createFork", "createSelectFork", "selectFork", "rollFork", "transact",
  "readFile", "readFileBinary", "readLine", "readDir", "readLink", "writeFile", "writeFileBinary", "writeLine",
  "writeJson", "writeToml", "removeFile", "removeDir", "copyFile", "createDir", "fsMetadata", "isFile", "isDir",
  "projectRoot", "prompt", "promptSecret", "promptSecretUint", "promptAddress", "promptUint",
];
/** A call, or a signature string such as "envString(string)". */
const FORBIDDEN_RE = new RegExp(`\\b(${FORBIDDEN.join("|")})\\s*\\(`);
/** Imports a PoC may use: forge-std, and the contracts under test (from contracts/test/generated/). */
const IMPORT_OK = /^(forge-std\/[\w./-]+\.sol|\.\.\/\.\.\/src\/[\w/-]+\.sol)$/;

/** Why a generated test is refused before it runs, or null. Defence in depth (see the header). */
export function rejectReason(solidity: string): string | null {
  const bad = FORBIDDEN_RE.exec(solidity);
  if (bad) return `forbidden cheatcode or name "${bad[1]}"`;
  if (/7109709ecfa91a80626ff3989d68f67f5b1dd12d/i.test(solidity) || /hevm cheat code/i.test(solidity)) return "direct cheatcode address";
  for (const m of solidity.matchAll(/\bimport\b[^;]*?["']([^"']+)["']/g)) {
    const p = m[1]!;
    if (!IMPORT_OK.test(p) || p.includes("..", 6)) return `import not allowed: ${p}`;
  }
  return null;
}

export async function runPoc(id: string, solidity: string): Promise<PocResult> {
  const reason = rejectReason(solidity);
  if (reason) return { passed: false, output: `rejected: ${reason}`, file: "" };
  await mkdir(GEN_DIR, { recursive: true });
  const file = path.join(GEN_DIR, `${id.replace(/[^a-zA-Z0-9_]/g, "_")}.t.sol`);
  await writeFile(file, solidity);
  return runForge(file);
}

/** forge test on one file, sandboxed (see the header). Exported for the sandbox test only. */
export async function runForge(file: string): Promise<PocResult> {
  try {
    const { stdout, stderr } = await run("forge", ["test", "--offline", "--match-path", file, "-vv"], {
      cwd: CONTRACTS_DIR,
      env: forgeEnv(),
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
