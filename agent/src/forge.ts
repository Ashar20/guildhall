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
 *  2. No network, at two levels. vm.createSelectFork / vm.rpc make outbound HTTP requests from forge
 *     itself, and `--offline` does not stop them (it only stops compiler downloads).
 *     a. OS level (`osIsolation`): forge runs under `sandbox-exec` with `(deny network*)` on macOS, or
 *        `unshare -rn` (new user + net namespace, no interfaces) on Linux. No socket can leave, however
 *        the request is built. Probed once at first use and cached.
 *     b. Proxy level, always on: the child's HTTP(S)_PROXY / ALL_PROXY point at a closed local port, so
 *        proxy-honouring requests fail to connect. This alone does NOT stop a client that ignores the proxy.
 *     FORGE_SANDBOX picks (a): `os` requires it (throws if unavailable), `auto` (default) uses it when
 *     available and otherwise falls back to (b) with one warning, `proxy` opts out explicitly.
 *  3. No shell, no files: `ffi = false` (Foundry's default, and FOUNDRY_FFI=false here) and no
 *     fs_permissions in foundry.toml.
 *  4. A source check (`rejectReason`): forbidden cheatcodes, the cheatcode address, and imports other
 *     than forge-std and ../../src/. This is defence in depth only: a test can build a cheatcode call
 *     from string pieces, which no regex catches. Points 1-3 are what hold.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const CONTRACTS_DIR = path.resolve(process.env.CONTRACTS_DIR ?? path.join(import.meta.dirname, "../../contracts"));
const GEN_DIR = path.join(CONTRACTS_DIR, "test", "generated");

export type PocResult = { passed: boolean; output: string; file: string };

export type SandboxSetting = "os" | "auto" | "proxy";
export type OsTool = "sandbox-exec" | "unshare";
export type SandboxPlan = { mode: "os" | "proxy"; tool: OsTool | null; warning?: string };

const SB_PROFILE = "(version 1)(allow default)(deny network*)";

/** Argv prefix that runs a command with no network, per tool. */
export function wrapCommand(tool: OsTool | null, cmd: string, args: string[]): { cmd: string; args: string[] } {
  if (tool === "sandbox-exec") return { cmd: "/usr/bin/sandbox-exec", args: ["-p", SB_PROFILE, cmd, ...args] };
  if (tool === "unshare") return { cmd: "unshare", args: ["-rn", cmd, ...args] };
  return { cmd, args };
}

export function parseSandboxSetting(v: string | undefined): SandboxSetting {
  const s = (v ?? "auto").trim().toLowerCase();
  if (s === "os" || s === "auto" || s === "proxy") return s;
  throw new Error(`FORGE_SANDBOX must be os, auto or proxy (got "${v}")`);
}

/** Pure mode selection from the setting and what the platform offers. Throws for `os` with nothing available. */
export function selectSandbox(setting: SandboxSetting, available: OsTool | null): SandboxPlan {
  if (setting === "proxy") return { mode: "proxy", tool: null };
  if (available) return { mode: "os", tool: available };
  if (setting === "os") throw new Error("FORGE_SANDBOX=os but no OS network isolation is available (needs sandbox-exec on macOS, or unshare -rn with unprivileged user namespaces on Linux)");
  return { mode: "proxy", tool: null, warning: "forge sandbox: no OS network isolation available, falling back to proxy-only (set FORGE_SANDBOX=os to require it)" };
}

/** Probe the platform with a trivial command under each wrapper. */
export function probeOsIsolation(platform: string = process.platform): OsTool | null {
  const tool: OsTool | null = platform === "darwin" ? "sandbox-exec" : platform === "linux" ? "unshare" : null;
  if (!tool) return null;
  const w = wrapCommand(tool, "true", []);
  try {
    execFileSync(w.cmd, w.args, { stdio: "ignore", timeout: 5000 });
    return tool;
  } catch {
    return null;
  }
}

let plan: SandboxPlan | undefined;
/** The active sandbox plan, resolved once from FORGE_SANDBOX and the probe. Throws for an unmet `os`. */
export function sandboxPlan(): SandboxPlan {
  if (!plan) {
    const setting = parseSandboxSetting(process.env.FORGE_SANDBOX);
    const p = selectSandbox(setting, setting === "proxy" ? null : probeOsIsolation());
    if (p.warning) console.warn(p.warning);
    plan = p;
  }
  return plan;
}

/** One line for the startup log. */
export function forgeSandboxMode(): string {
  const p = sandboxPlan();
  return p.mode === "os" ? `os (${p.tool}, network denied) + proxy block` : "proxy-only (no OS network isolation)";
}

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
  const w = wrapCommand(sandboxPlan().tool, "forge", ["test", "--offline", "--match-path", file, "-vv"]);
  try {
    const { stdout, stderr } = await run(w.cmd, w.args, {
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
