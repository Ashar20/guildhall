import { readdir } from "node:fs/promises";
import path from "node:path";
import { CONTRACTS_DIR } from "./forge.js";

/** Audit targets: Solidity files in contracts/src/demo, as paths relative to contracts/. */
export async function listTargets(): Promise<string[]> {
  const dir = path.join(CONTRACTS_DIR, "src", "demo");
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".sol")).sort().map((n) => `src/demo/${n}`);
}

/** True only for an exact entry of listTargets(); no normalisation, so traversal and absolute paths fail. */
export async function isTarget(p: string): Promise<boolean> {
  return (await listTargets()).includes(p);
}
