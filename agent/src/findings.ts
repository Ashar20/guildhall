/**
 * Finding identity, for the credit rule: a steer earns credit only for a finding the agent had not
 * already proven on its own in the same job.
 *
 * Two proven findings are the same when they are in the same function AND are the same kind of bug.
 *   function: the finding's `fn`, lowercased, without arguments or a "Contract." prefix
 *             ("withdraw()", "Vault.withdraw(uint256)" and "withdraw" are all "withdraw")
 *   kind:     the first vulnerability class whose keywords appear in the title (reentrancy, access
 *             control, overflow, ...); a title that names none of them is its own kind, compared as
 *             lowercase letters and digits only
 * So "Reentrancy in withdraw()" and "withdraw re-entrancy drains the vault" (both fn withdraw) are the
 * same finding; a reentrancy and an access-control bug in withdraw are two.
 */
const CLASSES: [string, RegExp][] = [
  ["reentrancy", /re-?entr/],
  ["access-control", /access control|unauthori[sz]ed|missing (owner|auth|access)|only ?owner|privilege|permission/],
  ["overflow", /overflow|underflow/],
  ["oracle", /oracle|price manipulation/],
  ["front-running", /front-?run|sandwich/],
  ["signature", /signature|replay|ecrecover/],
  ["denial-of-service", /denial of service|\bdos\b|griefing|unbounded loop/],
  ["rounding", /rounding|precision|truncat/],
  ["delegatecall", /delegatecall/],
  ["tx-origin", /tx\.origin/],
  ["selfdestruct", /selfdestruct/],
  ["uninitialized", /uninitiali[sz]ed|initiali[sz]er/],
];

export function functionName(fn: string): string {
  const base = fn.toLowerCase().replace(/\(.*$/s, "").trim();
  return (base.split(".").pop() ?? "").replace(/[^a-z0-9_]/g, "");
}

export function vulnClass(title: string): string {
  const t = title.toLowerCase();
  return CLASSES.find(([, re]) => re.test(t))?.[0] ?? t.replace(/[^a-z0-9]/g, "");
}

export const findingKey = (title: string, fn: string) => `${functionName(fn)}|${vulnClass(title)}`;
