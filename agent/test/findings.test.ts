import { test } from "node:test";
import assert from "node:assert/strict";
import { findingKey, functionName, vulnClass } from "../src/findings.js";

test("function names drop arguments, contract prefixes and case", () => {
  for (const fn of ["withdraw()", "withdraw", "Vault.withdraw(uint256)", " WITHDRAW (address) "]) assert.equal(functionName(fn), "withdraw");
});

test("same function + same vulnerability class = same finding; a different class or function = a different one", () => {
  assert.equal(findingKey("Reentrancy in withdraw()", "withdraw()"), findingKey("withdraw re-entrancy drains the vault", "VulnerableVault.withdraw"));
  assert.notEqual(findingKey("Reentrancy in withdraw()", "withdraw"), findingKey("Missing access control on withdraw", "withdraw"));
  assert.notEqual(findingKey("Reentrancy in withdraw()", "withdraw"), findingKey("Reentrancy in deposit()", "deposit"));
  assert.equal(vulnClass("Integer Overflow in mint"), "overflow");
  assert.equal(vulnClass("Weird thing!"), "weirdthing");
});
