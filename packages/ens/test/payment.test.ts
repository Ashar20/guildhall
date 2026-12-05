import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { acceptsToken, encodePaymentPreference, erc7930, parsePaymentPreference } from "../src/index.js";

const TUSD = "0x1111111111111111111111111111111111111111";
const SEPOLIA_USDC = "0x240b0316df57887dbbe58b586508b19e633a14aa";

test("round-trips one Tachi tUSD option", () => {
  const hex = encodePaymentPreference([{ chainId: 0x54434849n, token: TUSD }]);
  assert.equal(hex, erc7930(0x54434849, TUSD));
  assert.deepEqual(parsePaymentPreference(hex), [{ chainId: 0x54434849n, token: getAddress(TUSD) }]);
});

test("two concatenated options parse in order", () => {
  const opts = [
    { chainId: 0x54434849n, token: TUSD as `0x${string}` },
    { chainId: 11155111n, token: SEPOLIA_USDC as `0x${string}` },
  ];
  const hex = encodePaymentPreference(opts);
  assert.equal(hex, `${erc7930(0x54434849, TUSD)}${erc7930(11155111, SEPOLIA_USDC).slice(2)}`);
  assert.deepEqual(parsePaymentPreference(hex), opts.map((o) => ({ ...o, token: getAddress(o.token) })));
});

test("malformed records are ignored as a whole", () => {
  const good = encodePaymentPreference([{ chainId: 0x54434849n, token: TUSD }]);
  const other = `0x00010001${good.slice(10)}`; // chain type 0x0001 (not eip155)
  const noRef = `0x00010000${"00"}${good.slice(22)}`; // ref length 0
  const badAddrLen = `${good.slice(0, 20)}13${good.slice(22)}`;
  for (const bad of [good.slice(0, -2), `${good}00`, `0x0002${good.slice(6)}`, "0x", other, noRef, badAddrLen, `${good}${good.slice(2, 8)}`]) {
    assert.equal(parsePaymentPreference(bad as Hex), null, bad);
  }
});

test("a good entry followed by a bad one invalidates the whole record", () => {
  const good = encodePaymentPreference([{ chainId: 0x54434849n, token: TUSD }]);
  assert.equal(parsePaymentPreference(`${good}0002${good.slice(6)}` as Hex), null);
});

test("acceptsToken matches chain and token case-insensitively; false for null", () => {
  const opts = [{ chainId: 0x54434849n, token: getAddress(TUSD) }];
  assert.equal(acceptsToken(opts, 0x54434849, TUSD.toUpperCase().replace("0X", "0x") as `0x${string}`), true);
  assert.equal(acceptsToken(opts, 0x54434849n, TUSD), true);
  assert.equal(acceptsToken(opts, 11155111, TUSD), false);
  assert.equal(acceptsToken(opts, 0x54434849, SEPOLIA_USDC), false);
  assert.equal(acceptsToken(null, 0x54434849, TUSD), false);
});
