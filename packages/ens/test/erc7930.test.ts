import { test } from "node:test";
import assert from "node:assert/strict";
import { TACHI_CHAIN_ID, agentRegistrationKey, erc7930 } from "../src/erc7930.js";

test("erc7930: Tachi (0x54434849) AgentRegistry vector", () => {
  // 0001 version | 0000 eip155 | 04 ref length | 54434849 chain id | 14 address length | address
  assert.equal(
    erc7930(TACHI_CHAIN_ID, "0xC04A16AA72757119CF9C88307A6EaeBd94fA48F1"),
    "0x0001" + "0000" + "04" + "54434849" + "14" + "c04a16aa72757119cf9c88307a6eaebd94fa48f1",
  );
  assert.equal(TACHI_CHAIN_ID, 1413695561);
});

test("erc7930: ERC-7930 / ENSIP-25 mainnet examples (1-byte chain reference)", () => {
  assert.equal(erc7930(1, "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"), "0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045");
  assert.equal(erc7930(1, "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"), "0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432");
});

test("erc7930: chain id with an odd hex length is left-padded (Sepolia 0xaa36a7)", () => {
  assert.equal(erc7930(11155111, "0x0000000000000000000000000000000000000001"), "0x0001000003aa36a7140000000000000000000000000000000000000001");
});

test("erc7930: rejects bad input; agentRegistrationKey builds the ENSIP-25 key", () => {
  assert.throws(() => erc7930(0, "0x0000000000000000000000000000000000000001"));
  assert.throws(() => erc7930(1, "0x1234" as `0x${string}`));
  assert.equal(
    agentRegistrationKey(TACHI_CHAIN_ID, "0xC04A16AA72757119CF9C88307A6EaeBd94fA48F1", 1n),
    "agent-registration[0x00010000045443484914c04a16aa72757119cf9c88307a6eaebd94fa48f1][1]",
  );
});
