# Spike: ecrecover and escrow deploy on Tachi Signet

Script: `scripts/spike/tachi.ts`. Run it with `node --env-file=.env --import tsx scripts/spike/tachi.ts` after `cd contracts && FOUNDRY_PROFILE=tachi forge build`. It is idempotent. A second run skips the deposit claim, the probe deploy and both measurement deploys. It only repeats the `recover` TxCall, which costs about 31 sats.
Probe contract: `contracts/src/spike/EcrecoverProbe.sol`.

## Result

| Step | Result |
| --- | --- |
| 0. Claim the faucet's L1 deposit onto Tachi (TxDeposit) | OK: 499,999 sats credited (fee 1 sat) |
| a. Deploy `EcrecoverProbe` | OK, gas 84,803 |
| b. `evmCall` `recover` on a digest signed by a known viem account | OK: returns the viem account's address. Prints `ecrecover OK` |
| b. The same call sent as a TxCall (exercises `buildCallTx`) | OK: same address in `return_data`, gas 26,156 |
| c1. Deploy `GuildEscrowRelay` (tachi profile) | OK, **gas 959,817** (`relay deploy gas 959817`) |
| c2. Deploy `GuildEscrow` (tachi profile, `relay` set) | OK, **gas 961,235** (`escrow deploy gas 961235`) |

- **ecrecover works on Tachi**, both in `evmCall` and in a committed TxCall. Signatures made with viem (secp256k1 ECDSA, v = 27/28) recover correctly. So the EIP-712 relay design holds.
- **No further splitting is needed.** Under `FOUNDRY_PROFILE=tachi`, the escrow and the relay each deploy under the 1,000,000 gas cap. The existing split into `GuildEscrow` + `GuildEscrowRelay` is required, though: the default profile is over the cap.
- **The headroom is thin.** The escrow has about 38.8k gas to spare and the relay about 40.2k. At 200 gas per byte of code, that is roughly 190 bytes each. Any code added to either contract needs `FOUNDRY_PROFILE=tachi forge test --mt test_deployGasUnderTachiCap` re-run.
- A 1.2× gas headroom cannot fit these deploys, so the script clamps `gasLimit` to 1,000,000. On Tachi, `evmCall` gas equalled receipt gas exactly for every tx in this spike.
- The escrow costs 240 gas more with a non-zero `relay` (961,235) than with `address(0)` (960,995 simulated). The difference is calldata zero bytes.

## Package and call sequence (for Task 8's `tachiRelay`)

- Package: **`@tachibtc/tachi-sdk-ts@0.3.0`** (https://github.com/tachibtc/tachi-sdk-ts). It has no runtime dependencies and ships as CommonJS; named ESM imports work under tsx. It is in `agent/package.json`, with `@noble/curves` for the Schnorr signer.
- Signer: `(sigHash) => schnorr.sign(sigHash, sk)`, from `@noble/curves/secp256k1.js`, where `sk` is a Uint8Array. `msg.sender` is `evmAddressFromPubKey(xOnlyHex)`, which equals the standard Ethereum address of the same key.
- Per EVM tx:
  1. `getEvmNonce(pubKeyHex)`
  2. `evmCall({ from, to?, data })` for `gas_used`. Omit `to` to simulate a deploy. Check `status === 1`.
  3. Pick a VTXO: `getAddressVtxos(pubKeyHex)`, unspent and unlocked. Set `inputs: [vtxo.id]` and `outputs: [{ owner: pubKeyHex, amount: vtxo.amount - maxGasFeeSats({ gasLimit, gasPrice }) }]`. Unused gas comes back as a separate refund VTXO.
  4. `buildDeployTx({ ..., initCode })` or `buildCallTx({ ..., to, data })`, with `gasPrice: MIN_GAS_PRICE` (1 millisat/gas; `tachi_feeEstimate` reports `min_gas_price: 1`).
  5. `signEVMTx(tx, signer)`, then `evmTxHash(signed)`.
  6. `sendEvmTx(signed)`, then check `result.code === 0` (CheckTx).
  7. Poll `getEvmReceipt(hash)` until it resolves (one or two 2-second polls in this spike). Check `status === 1`; a status-0 tx still spends its inputs and nonce. `contract_address` holds the deploy address, and `return_data` holds call output.
- Cost: gas fee in sats = gas / 1000 at the minimum price. A full escrow deploy costs about 1,000 sats reserved, about 961 sats charged.

## Funding: claiming an L1 deposit (step 0)

The faucet paid 500,000 sats on Bitcoin Signet to `TACHI_RELAY_BTC_ADDRESS`. That address is the bech32m P2TR of the untweaked x-only key. The payment was txid `36cd5ad71882ceab20fce4b571bc2faf34b4b3fd2b7243699e5e1cc07c33784a`, vout 0. SDK 0.3.0 has no deposit builder. The format comes from `@tachibtc/taurus-vault-core`'s `buildTachiTxDeposit` / `encodeTachiTx` / `tachiTxSigHash` (read from the package source, not installed), checked against committed deposits on chain:

- TxDeposit is type 4, version 1. It has one input, the L1 outpoint: `vtxoId = sha256(txid_bytes ‖ be32(vout))`, txid in display order, vout, `value_sats = 500000`, empty sigScript. It has one output to the x-only key for `500000 − fee`. Fee is 1 sat (`tachi_feeEstimate?type=deposit`: min = recommended = 1). Nonce is 0, the PSBT is empty and there is no vault payload.
- Sighash = SHA256 of that encoding with the signature empty and the input reduced to its vtxoId (txid, vout and value zeroed). Signed with BIP-340 Schnorr using `TACHI_RELAY_KEY`.
- Broadcast with `POST /tachi_txBroadcastSync {"tx": hex}`. The response gave `code 0`, and the tx committed at Tachi height 2,085,894.
- Deposit tx: **`4431b4681996f4eab93853e60dc2a431ee1e6fd6c356178bdc3a5c99d2d67808`**. VTXO `dd3ed4a393f4c82b2ca01eebada6460c36a1b3f4bf3283e6075e73ebc6479c61` holds 499,999 sats.
- Idempotency: nothing dedupes a TxDeposit, and a re-signed retry would mint again. So the script claims only when `tachi_depositStatus` is not `claimed` **and** the address has no `deposit` tx in its history.

**Open caveat:** after the commit, `tachi_depositStatus` still reports this outpoint as `claimable` / `claimed: false`. `tachi_txValidate` also accepts deposits with no input, and deposits for more than the outpoint (700,000 sats). Committed deposits from other users have no inputs. So on Signet the daemon does not seem to bind a TxDeposit to an L1 outpoint, or the claimed-index does not pick up this form. The funds are spendable either way. The script never re-claims, and it does not depend on the status flag.

## Transactions and addresses (Tachi Signet, sender `0xb24e634b1ad441a094765dee1d340c17e112f95e`)

| What | Tx hash | Gas |
| --- | --- | --- |
| TxDeposit claim | `4431b4681996f4eab93853e60dc2a431ee1e6fd6c356178bdc3a5c99d2d67808` | (fee 1 sat) |
| Deploy EcrecoverProbe → `0x1cc12b815c9432cc53e8666491f4a7f4ac1d8e6d` | `8ae2ccf447f70fee70a4e4d4d14e051ddd702f34d85b65c699c42cb5e03fe826` | 84,803 |
| TxCall `recover` (run 1) | `b19c73d0687cbf75359b36ab13bb431d866bfb42a2e4e638c29e1380cc7e7988` | 26,156 |
| TxCall `recover` (run 2) | `6e528fb84100e4ef9590970267867a0c85e44cf7a5b57878e0dd5a7a11f97a62` | 26,156 |
| Deploy GuildEscrowRelay → `0xaf6510625977767a3bdc18826c7b83e2fc46d9f7` | `e6400de7beb812963197609f8b9840044cafcc6a7370795ab90cb2ea23017dc2` | 959,817 |
| Deploy GuildEscrow → `0x103efa84d50850499ca50ec2e7e92f7e2dc6965d` | `d66e6a6a46d5bfd22105921689516d307328f6fcaee56e81e28ab203e5025013` | 961,235 |

The relay and escrow above are gas-measurement deploys only. The escrow's token is a placeholder (`0x…dEaD`), the relay is never `init`ed, and there is no TestUSD. Task 13 deploys the production set.

The ecrecover signer is the throwaway viem account `keccak256("guildhall-tachi-spike-ecrecover")` → `0x71e58d34fAF3790dC9C02944B42c2058bBc09CC1`.

Sats: 499,999 credited, **497,938 remaining** after the spike (2,061 spent on gas).
