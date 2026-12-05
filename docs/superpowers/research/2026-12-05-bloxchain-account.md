# Bloxchain Protocol: answers for the Sepolia fleet-authority plan

Sources read: the five docs in this folder, plus meta-transactions.md, account-pattern.md and five-things-the-revert-will-teach-you.md (curled from GitHub main). Also SDK 2.0.2 dist and type declarations, contracts 2.0.0 Solidity, addrs.json (byte-identical to the contracts package's official-deployed-addresses.json). EngineBlox `VERSION = "1.1.0"`.

Marking: **[C]** = confirmed in Solidity source or SDK code. **[D]** = docs only. **[U]** = unconfirmed or my inference. Nothing was run on a chain, and I had no RPC. I did not verify that the bytecode deployed at the catalog addresses equals this source.

## 0. Contradictions with the plan (read first)

1. **Native-transfer destinations are not whitelisted in 1.1.0 [C].**
   - `EngineBlox._validateTargetWhitelist` returns early for `NATIVE_TRANSFER_SELECTOR`.
   - `ADD_TARGET_TO_WHITELIST` under that selector reverts `NotSupported`. Inside a guard batch that fails the whole batch (inner FAILED).
   - Drop the whitelist step for native transfers. A new child address needs no setup.
   - The bot can request a transfer to ANY non-zero address. The OWNER review is the only control.
2. **BasicAccount timelock is 1 day to 90 days [C].** `_validateTimeLockBounds` runs on `initialize`. The only instant approval is the meta-tx approval. The direct `approveTimeLockExecution` only works after `releaseTime = request time + timelock`.
3. **The plan's grants are incomplete [C].** The bot needs grants on the handler selectors as well as the execution selectors (see section 4.4). Default OWNER and BROADCASTER permissions do NOT cover `setText` or `NATIVE_TRANSFER` approval. The role batch must also grant to the protected OWNER and BROADCASTER roles. That is allowed: `ADD_FUNCTION_TO_ROLE` works on protected roles; only wallet add/revoke is blocked.
4. **The bot cannot submit its own immediate meta-tx under a single role grant [C].**
   - A single grant cannot hold both a SIGN_META_* bit and an EXECUTE_META_* bit (`ConflictingMetaTxPermissions`).
   - Nothing stops one wallet sitting in two roles (see 4.2). That would make one key both signer and submitter, which defeats the two-party design. [U] not tested.
5. **The docs disagree on signing [D vs C].**
   - guard-controller.md, runtime-rbac.md and meta-transactions.md sections show `walletClient.signMessage({message:{raw: metaTx.message}})`.
   - getting-started.md, meta-transactions.md line 38, and EngineBlox (raw `ecrecover` over the EIP-712 digest, no EIP-191) say signMessage does NOT work.
   - Use `new MetaTransactionSigner(publicClient, signerWallet, account, sepolia).signMetaTransactionWithWallet(unsigned)`. It uses `signTypedData` and self-verifies. Local keys can use `signMetaTransaction(unsigned, addr, pk)`, which uses `account.sign({hash})`.
6. **The "rejected on chain" cases are whole-tx reverts [C], and the SDK blocks them by default.**
   - `executeWriteContract` runs `simulateContract` first (`simulationMode` defaults to `'strict'`), so the SDK throws and nothing is sent.
   - To get a mined reverted tx, pass `{ from, gas: <explicit>, simulationMode: 'skip' }`.
   - With explicit `gas`, viem also skips `eth_estimateGas`.
7. **Stale or wrong snippets in runtime-rbac.md [C].** Do not copy these:
   - `CREATE_ROLE` encoded as `['string','uint256','tuple[]']`. The contract decodes `(string roleName, uint256 maxWallets)`.
   - `keccak256('ROLE_CONFIG_BATCH')` on a plain string. Use `RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH`.
   - `actionType: 'CREATE_ROLE'` strings. Use the numeric enum.
   - Use `encodeCreateRole` and the other SDK encoders.
8. **Sepolia mint gas is ~76.7M observed, 100M limit [D, from addrs.json].** Sepolia is a Glamsterdam-style net where EIP-7825 (2^24) does not bind. On other nets the mint is ~16.1M. Public RPCs may cap `eth_call` gas or reject large send gas (getting-started.md). If so, use `simulationMode:'skip'` for the mint, or a different RPC.
9. **A mined receipt is not success for config batches [C].**
   - A batch that fails inside (for example ADD_FUNCTION_TO_ROLE before REGISTER_FUNCTION) mines with `status: success`, burns gas, and applies nothing.
   - Always use `waitForTransactionAndAssertInner`.
10. **The whitelist is `(target, selector)` only [D, C].** The guard never decodes args. The bot can set any name, key or value on a whitelisted resolver. Resolver-side authorisation of the account (ENS PermissionedResolver roles) is outside Blox and not covered by any source here [U]. The `setText(bytes,string,string)` signature is taken from the brief. I could not confirm it against ENS sources.

---

## 1. Minting

### Addresses (Sepolia, chainId 11155111, catalog createx-v1.1.0) [C: addrs.json]

| Contract | Address |
|---|---|
| BasicFactory | 0xd0b7fb73518a6f02a06213c909ecb9f410c48da8 |
| BasicAccount (clone template; never operate it) | 0xcd82b509a099b69e612ebc8c20bbe9f900b17402 |
| RuntimeRBACDefinitions | 0xebf95ea80e5a5576f49b1458babbe5694e01c895 |
| GuardControllerDefinitions | 0xc3978841885f8c6f7b408b7264c63842d66d0b2c |
| SecureOwnableDefinitions | 0x45daf8a1ad56f9d6095df38e562dddcdbc2652e7 |
| EngineBlox | 0x3500b5a7b73d691b32cec7bb7346dc16e78808a3 |

The SDK encoders take a `definitionAddress` argument but ignore it. They are pure local ABI encoders [C: `_definitionAddress` is unused in the JS]. Only `getRoleConfigActionSpecs` and `getGuardConfigActionSpecs` read it.

### Solidity [C]

```
cloneBloxDeterministic(address initialOwner, address broadcaster, address recovery,
                       uint256 timeLockPeriodSec, uint256 index, bytes32 salt) returns (address)
predictClone(address deployer, address initialOwner, uint256 index, bytes32 salt) view returns (address)
```
- create2Salt = `keccak256(abi.encode(msg.sender, initialOwner, index, salt))`.
- It reverts `RestrictedOwner(caller, owner)` unless `initialOwner == msg.sender`.
- All three addresses must be non-zero.
- `timeLockPeriodSec` must be 86400 to 7776000 (`InvalidTimeLockPeriod` otherwise).
- It reverts `ItemAlreadyExists(addr)` if that address is already minted. Use a new `index` or `salt`.

### SDK: `BasicFactory.cloneBloxDeterministic(params: BasicDeterministicCloneParams, options: TransactionOptions)`

```ts
import official from '@bloxchain/contracts/official-deployed-addresses.json' with { type: 'json' };
import { BasicFactory, resolveOfficialNetwork, assertNetworkIsOfficial,
         getOfficialBasicMint, basicFactorySendGasLimit, assertOwnedAccount } from '@bloxchain/sdk';

const network = resolveOfficialNetwork(official, 11155111);
assertNetworkIsOfficial(network);
const { factory: factoryAddress } = getOfficialBasicMint(network);
const sendGas = basicFactorySendGasLimit(network);            // 100_000_000n on Sepolia overlay

const factory = new BasicFactory(publicClient, ownerWallet, factoryAddress, sepolia, sendGas);
const predicted = await factory.predictClone({ deployer: owner, initialOwner: owner, index: 0n });
const res = await factory.cloneBloxDeterministic(
  { initialOwner: owner, broadcaster, recovery, timeLockPeriodSec: 86_400n, index: 0n /*, salt: '0x00..'*/ },
  { from: owner /*, gas: 100_000_000n, simulationMode: 'skip' (if the RPC caps eth_call gas)*/ },
);
const receipt = await res.wait();
const account = factory.cloneAddressFromReceipt(receipt);       // BloxCloned log; null if absent
await assertOwnedAccount(publicClient, account!, owner);
```
- The wrapper throws before any RPC if `options.from !== params.initialOwner`.
- The mint must be a direct EOA call. No Safe, 4337 account or multicall on cap-enforcing nets.
- Plain `cloneBlox(params, options)` is also available (new address per call, no index/salt).

### Gas overlay for Sepolia [D: addrs.json]
- `networks.sepolia.gas.BasicFactory`: `cloneBloxObserved: 76742295`, `sendWithGasLimit: 100000000`, `maxTxGas: 100000000`.
- Note: "Glamsterdam Sepolia ... SDK simulate+send must use this sendWithGasLimit."
- The catalog default (other nets) is 16,777,216; observed ~16.16M used, ~16.67M needed.
- `basicFactorySendGasLimit(network)` returns 100000000n for Sepolia.
- Simulation inside the wrapper uses the same gas as the send.

### Can owner, broadcaster and recovery be three different EOAs? Yes.
- Constraints [C]:
  - `initialOwner == msg.sender` (the minter).
  - All three non-zero.
  - Timelock in [1 day, 90 days].
- `EngineBlox.initialize` has NO distinctness check, so identical addresses would be allowed. Using three different keys is simply the sane config. Distinctness is enforced only later, when adding a broadcaster via SecureOwnable (`ItemAlreadyExists` if the wallet already holds BROADCASTER).
- Owner must be an ECDSA EOA for meta-tx signing (no ERC-1271).

### Wallet capacity per role [C: `EngineBlox.initialize`]
- OWNER_ROLE: maxWallets 1.
- RECOVERY_ROLE: maxWallets 1.
- BROADCASTER_ROLE: maxWallets 3.
- Custom roles: whatever you pass to `CREATE_ROLE` (>0). There is no protocol cap. `MAX_ROLES` = 1000.
- Protected roles cannot be changed through RuntimeRBAC (`CannotModifyProtected`).
  - Extra broadcasters are added through SecureOwnable: `updateBroadcasterRequest(newBroadcaster, address(0))`, a time-delay workflow [C: the function exists; the full flow was not inspected].
  - Owner and recovery change through SecureOwnable flows.

---

## 2. Custom role FLEET_BOT

Role hash = `keccak256(bytes(roleName))`. FLEET_BOT = `0xccd5540f3cf446bd304bcb7a1789bc33a3d2f2b81217a4b125245aa5dd0883ff` (computed locally). Use `keccak256(toBytes('FLEET_BOT'))` in code. In viem, `keccak256` of a plain string throws, so use `toBytes`.

### RuntimeRBAC batch action types [C: enum `RoleConfigActionType`; SDK exports the same numbers]

| # | Action | `data` encoding | SDK encoder |
|---|---|---|---|
| 0 | CREATE_ROLE | (string roleName, uint256 maxWallets) | `encodeCreateRole(client, rbacDefs, name, maxWallets)` |
| 1 | REMOVE_ROLE | (bytes32 roleHash) | `encodeRemoveRole(client, rbacDefs, roleHash)` |
| 2 | ADD_WALLET | (bytes32 roleHash, address wallet) | `encodeAddWallet(client, rbacDefs, roleHash, wallet)` |
| 3 | REVOKE_WALLET | (bytes32 roleHash, address wallet) | `encodeRevokeWallet(...)` |
| 4 | ADD_FUNCTION_TO_ROLE | (bytes32 roleHash, (bytes4 functionSelector, uint16 grantedActionsBitmap, bytes4[] handlerForSelectors)) | `encodeAddFunctionToRole(client, rbacDefs, roleHash, {functionSelector, grantedActionsBitmap, handlerForSelectors?})` |
| 5 | REMOVE_FUNCTION_FROM_ROLE | (bytes32 roleHash, bytes4 functionSelector) | `encodeRemoveFunctionFromRole(...)` |

- Wrapper: `roleConfigBatchExecutionParams(client, rbacDefs, actions: {actionType, data}[]): Hex`.
  - This is `abi.encode((uint8,bytes)[])`, the payload of `executeRoleConfigBatch((uint8,bytes)[])`.
  - It is a pure local function.
- Batch size is at most 200 (`MAX_BATCH_SIZE`).
- Ordering: CREATE_ROLE before ADD_WALLET and ADD_FUNCTION_TO_ROLE for that role.
- Omitting `handlerForSelectors` defaults it to `[functionSelector]`. Use `resolveHandlerForSelectors(reader, selector)` to read the schema.

### TxAction values [C]
- 0 EXECUTE_TIME_DELAY_REQUEST
- 1 EXECUTE_TIME_DELAY_APPROVE
- 2 EXECUTE_TIME_DELAY_CANCEL
- 3 SIGN_META_REQUEST_AND_APPROVE
- 4 SIGN_META_APPROVE
- 5 SIGN_META_CANCEL
- 6 EXECUTE_META_REQUEST_AND_APPROVE
- 7 EXECUTE_META_APPROVE
- 8 EXECUTE_META_CANCEL

Bitmap = `1 << action`. In the SDK `TxAction` is a const object, not an enum.

### Who signs and who submits [C]
- `roleConfigBatchRequestAndApprove(MetaTransaction)` calls `_validateBroadcaster(msg.sender)`. A BROADCASTER_ROLE wallet MUST submit and pay gas.
- Signer: the OWNER, who holds `SIGN_META_REQUEST_AND_APPROVE` on both the handler and the execution selector by default.
- Meta-tx fields:
  - handlerContract = account.
  - handlerSelector = `roleConfigBatchRequestAndApprove` = `0xdfcd4035`.
  - action = 3.
  - target = account.
  - value = 0.
  - executionSelector = `executeRoleConfigBatch` = `0xb8fa7b40`.
  - operationType = `RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH`.
  - requester = owner.
  - executionParams = `roleConfigBatchExecutionParams(...)`.
- Payment must be empty.
- The signed `txId` must be 0 for request-and-approve. The contract-generated unsigned meta-tx handles this.
- Nonce is per signer and sequential. Generate and sign the second batch only AFTER the first is mined. Two unsigned meta-txs built at once share a nonce.
- Deadline: `createMetaTxParams(..., deadlineDuration, ...)` takes a DURATION in seconds. Use `await metaTxDeadlineFor(publicClient, 600n)`.

### Transaction count
- One role-config batch can do create role, add wallet and all grants. That is 1 tx for this section.
- Dependency: the `setText` grants need the schema to exist first (the guard batch of section 3 must be mined first). Otherwise `ADD_FUNCTION_TO_ROLE` fails with `ResourceNotFound` inside, and the whole batch silently does nothing.

### Role-batch contents for the plan (all in one batch, in this order)

| # | Role | Selector | Bits | Bitmap |
|---|---|---|---|---|
| 1 | CREATE_ROLE("FLEET_BOT", 1n) | | | |
| 2 | ADD_WALLET(FLEET_BOT, bot) | | | |
| 3 | FLEET_BOT | setText `0xc7279f88` | 3 | 8 |
| 4 | FLEET_BOT | requestAndApproveExecution `0xde0df793` | 3 | 8 |
| 5 | FLEET_BOT | NATIVE_TRANSFER `0xd8cb519d` | 0 | 1 |
| 6 | FLEET_BOT | executeWithTimeLock `0xe85b3c5e` | 0 | 1 |
| 7 | BROADCASTER | setText | 6 | 64 |
| 8 | BROADCASTER | NATIVE_TRANSFER | 7, 8 | 384 |
| 9 | OWNER | NATIVE_TRANSFER | 1, 2, 4, 5 | 54 |

- Grant 3 is the immediate path. Grant 4 is the handler for the immediate path.
- Grants 5 and 6 are the review request path. Grant 6 is the handler for requests.
- Grant 7 is needed because the broadcaster submits `setText`.
- Grants 8 and 9 cover approval and cancel of the held native transfer.
- Handler-selector grants (4 and 6) have `isGrantRevocable: false`: they can never be removed from a role. To disable the bot, use REVOKE_WALLET.

```ts
import { RoleConfigActionType as R, TxAction as T, EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as G,
         RUNTIME_RBAC_FUNCTION_SELECTORS as RB, RUNTIME_RBAC_OPERATION_TYPES, encodeCreateRole, encodeAddWallet,
         encodeAddFunctionToRole, roleConfigBatchExecutionParams, metaTxDeadlineFor,
         MetaTransactionSigner } from '@bloxchain/sdk';
import { keccak256, toBytes, encodeAbiParameters, parseAbiParameters } from 'viem';

const FLEET_BOT_ROLE = keccak256(toBytes('FLEET_BOT'));
const SET_TEXT = '0xc7279f88';                 // cast sig "setText(bytes,string,string)"
const NATIVE = EngineBlox.NATIVE_TRANSFER_SELECTOR;               // 0xd8cb519d
const bit = (...a: number[]) => a.reduce((m, x) => m | (1 << x), 0);
const grant = (role: Hex, sel: Hex, bitmap: number) => ({
  actionType: R.ADD_FUNCTION_TO_ROLE,
  data: encodeAddFunctionToRole(publicClient, rbacDefs, role, { functionSelector: sel, grantedActionsBitmap: bitmap }),
});
const actions = [
  { actionType: R.CREATE_ROLE, data: encodeCreateRole(publicClient, rbacDefs, 'FLEET_BOT', 1n) },
  { actionType: R.ADD_WALLET,  data: encodeAddWallet(publicClient, rbacDefs, FLEET_BOT_ROLE, bot) },
  grant(FLEET_BOT_ROLE, SET_TEXT, bit(T.SIGN_META_REQUEST_AND_APPROVE)),
  grant(FLEET_BOT_ROLE, G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, bit(T.SIGN_META_REQUEST_AND_APPROVE)),
  grant(FLEET_BOT_ROLE, NATIVE, bit(T.EXECUTE_TIME_DELAY_REQUEST)),
  grant(FLEET_BOT_ROLE, G.EXECUTE_WITH_TIMELOCK_SELECTOR, bit(T.EXECUTE_TIME_DELAY_REQUEST)),
  grant(EngineBlox.BROADCASTER_ROLE, SET_TEXT, bit(T.EXECUTE_META_REQUEST_AND_APPROVE)),
  grant(EngineBlox.BROADCASTER_ROLE, NATIVE, bit(T.EXECUTE_META_APPROVE, T.EXECUTE_META_CANCEL)),
  grant(EngineBlox.OWNER_ROLE, NATIVE, bit(T.EXECUTE_TIME_DELAY_APPROVE, T.EXECUTE_TIME_DELAY_CANCEL,
                                           T.SIGN_META_APPROVE, T.SIGN_META_CANCEL)),
];
const executionParams = roleConfigBatchExecutionParams(publicClient, rbacDefs, actions);

const params = await runtimeRBAC.createMetaTxParams(account, RB.ROLE_CONFIG_BATCH_META_SELECTOR,
  T.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(publicClient, 600n), 0n, owner);
const unsigned = await runtimeRBAC.generateUnsignedMetaTransactionForNew(owner, account, 0n, 0n /*0 = forward all gas*/,
  RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH, RB.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams, params);
const signed = await new MetaTransactionSigner(publicClient, ownerWallet, account, sepolia).signMetaTransactionWithWallet(unsigned);
const asBroadcaster = new RuntimeRBAC(publicClient, broadcasterWallet, account, sepolia);
const r = await asBroadcaster.roleConfigBatchRequestAndApprove(signed, { from: broadcaster, gas: 4_000_000n });
await asBroadcaster.waitForTransactionAndAssertInner(r);           // throws if the batch failed inside
```
- The reader (`runtimeRBAC` used for the reads and `createMetaTxParams`) needs a wallet client or `readAs`. Registry reads are role-gated (`NoPermission(0x0)` otherwise).
- All grants are valid by schema [C]:
  - NATIVE supports all 9 actions.
  - `requestAndApproveExecution` supports bits 3 and 6.
  - `executeWithTimeLock` supports bit 0.
  - `setText` supports whatever you register (section 3).
- Each (role, selector) grant may not mix sign and execute meta bits. None of the grants above do.

---

## 3. Registering `setText` and whitelisting a target

### REGISTER_FUNCTION [C]
- `GuardConfigActionType`: 0 ADD_TARGET_TO_WHITELIST, 1 REMOVE_TARGET_FROM_WHITELIST, 2 REGISTER_FUNCTION, 3 UNREGISTER_FUNCTION.
- `data` for REGISTER_FUNCTION = `abi.encode(string functionSignature, string operationName, TxAction[] supportedActions)`, i.e. `(string,string,uint8[])`.
- SDK: `encodeRegisterFunction(client, guardDefs, 'setText(bytes,string,string)', 'ENS_SET_TEXT', [T.SIGN_META_REQUEST_AND_APPROVE, T.EXECUTE_META_REQUEST_AND_APPROVE])`.
- Schema stored by `GuardController._registerGuardedFunction`:
  - `functionSignature`; `functionSelector = bytes4(keccak256(signature))` (here `0xc7279f88`).
  - `operationType = keccak256(bytes(operationName))` (not caller-chosen).
  - `supportedActionsBitmap` from the array: [3, 6] gives `0x48` = 72.
  - `enforceHandlerRelations = true`, `handlerForSelectors = [self]`.
  - `isProtected = false` (unregisterable), `isGrantRevocable = true`.
  - The batch format has no field to change the last two.
- The bitmap constrains later grants: a role grant may only use bits the schema supports. Registering only [3, 6] means nobody can ever be granted time-delay actions on `setText`. That is a useful lock for "immediate only".
- Grants on a self-registered selector must have `handlerForSelectors = [self]`. Otherwise `HandlerForSelectorMismatch(0x0, handler)`. The SDK defaults to this.
- Registering an existing selector fails with `ResourceAlreadyExists`.

### ADD_TARGET_TO_WHITELIST [C]
- `data` = `(bytes4 functionSelector, address target)`. SDK: `encodeAddTargetToWhitelist(client, guardDefs, SET_TEXT, resolver)`.
- Order inside one batch: REGISTER_FUNCTION first (the whitelist add reverts `ResourceNotFound` for an unregistered selector).
- The whitelist is **per execution selector, global, not per role** [C: `functionTargetWhitelist[selector]`]. Permission to call (role grants) and the allowed target (whitelist) are separate. Any role that holds an action on `setText` is limited to the same target list.
- It is checked at request time and again at approval time.
- `target == address(this)` is always allowed once the selector is registered. Zero address is always rejected.
- There is no per-address cap. The doc notes `REMOVE_TARGET_FROM_WHITELIST` while txs are pending blocks their approval.

### Adding a new target later
- It is another guard-config batch: `guardConfigBatchRequestAndApprove(metaTx)` [C].
  - The BROADCASTER submits (`_validateBroadcaster`).
  - The OWNER signs with action 3. The owner holds sign grants on `GUARD_CONFIG_BATCH_META_SELECTOR` (`0xc696bdee`) and `GUARD_CONFIG_BATCH_EXECUTE_SELECTOR` (`0x0be9292f`) by default.
  - Operation type `GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH`.
  - NO time-lock. It is applied immediately once the broadcaster submits.

```ts
import { GuardConfigActionType as GA, encodeRegisterFunction, encodeAddTargetToWhitelist,
         guardConfigBatchExecutionParams, GUARD_CONTROLLER_OPERATION_TYPES } from '@bloxchain/sdk';
const guardActions = [
  { actionType: GA.REGISTER_FUNCTION, data: encodeRegisterFunction(publicClient, guardDefs,
      'setText(bytes,string,string)', 'ENS_SET_TEXT',
      [T.SIGN_META_REQUEST_AND_APPROVE, T.EXECUTE_META_REQUEST_AND_APPROVE]) },
  { actionType: GA.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(publicClient, guardDefs, SET_TEXT, resolver) },
];
const executionParams = guardConfigBatchExecutionParams(publicClient, guardDefs, guardActions);
const params = await guardController.createMetaTxParams(account, G.GUARD_CONFIG_BATCH_META_SELECTOR,
  T.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(publicClient, 600n), 0n, owner);
const unsigned = await guardController.generateUnsignedMetaTransactionForNew(owner, account, 0n, 0n,
  GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH, G.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams, params);
const signed = await new MetaTransactionSigner(publicClient, ownerWallet, account, sepolia).signMetaTransactionWithWallet(unsigned);
const g = new GuardController(publicClient, broadcasterWallet, account, sepolia);
await g.waitForTransactionAndAssertInner(await g.guardConfigBatchRequestAndApprove(signed, { from: broadcaster, gas: 2_000_000n }));
```
guardDefs = GuardControllerDefinitions 0xc3978841885f8c6f7b408b7264c63842d66d0b2c (ignored by the pure encoders).

---

## 4. Immediate execution by the bot

### 4.1 The path
`GuardController.requestAndApproveExecution(MetaTransaction)` [C]:
- The BOT signs an EIP-712 meta-tx.
- The BROADCASTER submits it and pays gas.

Meta-tx fields:
- handlerContract = account.
- handlerSelector = `0xde0df793` (`GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR`).
- action = 3.
- signer = bot.
- requester = bot (any non-zero address works; it is not compared to the signer).
- target = resolver.
- value = 0.
- gasLimit = positive cap for the inner call (suggest 300k to 500k [U]).
- operationType = `keccak256(toBytes('ENS_SET_TEXT'))`.
- executionSelector = `0xc7279f88`.
- executionParams = `encodeAbiParameters(parseAbiParameters('bytes, string, string'), [name, key, value])`. This is the args only, WITHOUT the selector.
- Payment must be empty (BasicAccount requires it).

```ts
const botParams = await guardController.createMetaTxParams(account, G.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
  T.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(publicClient, 600n), 0n, bot);
const unsigned = await guardController.generateUnsignedMetaTransactionForNew(bot, resolver, 0n, 400_000n,
  keccak256(toBytes('ENS_SET_TEXT')), SET_TEXT,
  encodeAbiParameters(parseAbiParameters('bytes, string, string'), [name, 'url', 'https://...']), botParams);
const signed = await new MetaTransactionSigner(publicClient, botWallet, account, sepolia).signMetaTransactionWithWallet(unsigned);
const asB = new GuardController(publicClient, broadcasterWallet, account, sepolia);
const res = await asB.requestAndApproveExecution(signed, { from: broadcaster });
const receipt = await asB.waitForTransactionAndAssertInner(res);       // inner status
// optionally: readInnerOutcomes(receipt) and require a COMPLETED outcome (assertInner passes when there are no terminal logs)
```

### 4.2 Can the bot submit its own meta-tx?
- Contract: `requestAndApproveExecution` has NO `_validateBroadcaster` check [C]. The only requirement on `msg.sender` is `EXECUTE_META_REQUEST_AND_APPROVE` (bit 6) on BOTH the execution selector and the handler selector.
- In this design the bot holds only SIGN bits, so the bot cannot submit (`NoPermission(bot)`).
- Giving the bot bit 6 in the same grant fails (`ConflictingMetaTxPermissions`). A second role holding bit 6 for the bot would pass [U: from source; `hasActionPermission` ORs across a wallet's roles; not tested]. It defeats the two-party design. The broadcaster is the intended submitter.
- Guard and role batches DO require a BROADCASTER_ROLE submitter. Request-and-approve execution does not strictly require the broadcaster role, only the bit-6 grants. BROADCASTER_ROLE already holds bit 6 on the handler selector by default.

### 4.3 Is there a direct non-meta immediate path? No [C].
- `executeWithTimeLock` always creates a PENDING record.
- `approveTimeLockExecution` enforces `releaseTime` (at least 1 day on BasicAccount).
- Instant execution only exists via meta-tx: `requestAndApproveExecution` (new) or `approveTimeLockExecutionWithMetaTx` (existing).

### 4.4 Exact permission bits
Both selectors are checked, for both parties [C: `_validateExecutionAndHandlerPermissions`, `_verifyMetaTxCommon`].

| Party | Selector | Bit | Needed | Provided by default? |
|---|---|---|---|---|
| Bot (signer) | setText `0xc7279f88` | 3 SIGN_META_REQUEST_AND_APPROVE | yes | no; added |
| Bot (signer) | requestAndApproveExecution `0xde0df793` | 3 | yes | no; added |
| Broadcaster (msg.sender) | setText | 6 EXECUTE_META_REQUEST_AND_APPROVE | yes | no; added |
| Broadcaster (msg.sender) | requestAndApproveExecution | 6 | yes | yes (BROADCASTER_ROLE default) |

Failure modes:
- A missing bot grant on either selector gives `SignerNotAuthorized(bot)`.
- A missing broadcaster grant gives `NoPermission(broadcaster)`.
- The handler schema `requestAndApproveExecution` has `enforceHandlerRelations=false`, so there is no handler-to-execution relation check for it.
- The plan's "bot has SIGN on setText" alone is insufficient. It also needs the handler-selector sign grant, and the broadcaster needs bit 6 on `setText`.

---

## 5. Review path (held native ETH transfer)

### 5.1 Request: `executeWithTimeLock(address target, uint256 value, bytes4 functionSelector, bytes params, uint256 gasLimit, bytes32 operationType) returns (uint256 txId)` [C]
- SDK: `guardController.executeWithTimeLock(target, value, NATIVE, '0x', gasLimit, opType, { from: bot })`.
  - The bot is `msg.sender`. It calls directly and pays its own gas. It signs nothing.
  - `target` = recipient; `value` = wei; `functionSelector` = `0xd8cb519d`; `params` = `0x` (must be empty or `NotSupported`).
  - `gasLimit`: use a positive cap (for example 50,000 [U]). 0 forwards `gasleft()`.
  - operationType: `GUARD_CONTROLLER_OPERATION_TYPES.NATIVE_TRANSFER` = `keccak256("NATIVE_TRANSFER")` (= `EngineBlox.NATIVE_TRANSFER_OPERATION`). It is not validated against the schema, but use it.
- Requires `EXECUTE_TIME_DELAY_REQUEST` (bit 0) on BOTH `NATIVE_TRANSFER` and `executeWithTimeLock`, as granted above.
- The record is PENDING with `releaseTime = now + timeLockPeriodSec` (at least 1 day).
- Get the txId from `txIdFromReceipt(receipt)` (exported), from the `TransactionEvent` log, or from `getPendingTransactions()` (role-gated read; give the reader a role wallet or `readAs`).
- The account must hold enough ETH at approval time. If not, the call fails and the record becomes FAILED (inner failure), with outer status success.

### 5.2 Owner approves instantly: `approveTimeLockExecutionWithMetaTx(MetaTransaction)` [C]
- OWNER signs; BROADCASTER submits and pays.
- Meta-tx: build with `generateUnsignedMetaTransactionForExisting(txId, metaTxParams)`.
  - handlerSelector = `0x532abced` (`APPROVE_TIMELOCK_EXECUTION_META_SELECTOR`).
  - action = 4 (SIGN_META_APPROVE); signer = owner.
- Permissions:
  - OWNER: bit 4 on `0x532abced` (default) and on NATIVE (added, grant 9).
  - BROADCASTER: bit 7 on `0x532abced` (default) and on NATIVE (added, grant 8).

```ts
const p = await guardController.createMetaTxParams(account, G.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR,
  T.SIGN_META_APPROVE, await metaTxDeadlineFor(publicClient, 600n), 0n, owner);
const unsigned = await guardController.generateUnsignedMetaTransactionForExisting(txId, p);
const signed = await new MetaTransactionSigner(publicClient, ownerWallet, account, sepolia).signMetaTransactionWithWallet(unsigned);
await asB.waitForTransactionAndAssertInner(await asB.approveTimeLockExecutionWithMetaTx(signed, { from: broadcaster }));
```
- Note: the unsigned-existing signature binds the real stored txId and requires status PENDING.

### 5.3 Cancel [C]
- Direct: `cancelTimeLockExecution(txId, { from: owner })`.
  - Needs bit 2 (EXECUTE_TIME_DELAY_CANCEL) on NATIVE (added, grant 9) and on `0x97b292fa` (default for owner).
  - Works any time while PENDING; the owner pays gas.
- Meta: `cancelTimeLockExecutionWithMetaTx`.
  - Handler `0x4420bbdc`, action 5 (SIGN_META_CANCEL); owner signs and the broadcaster submits.
  - Needs broadcaster bit 8 on NATIVE (added, grant 8).
- Cancel does not re-check the whitelist or the release time.
- Direct approval `approveTimeLockExecution(txId)` (`0x805f14ab`, owner bit 1 on NATIVE) reverts `BeforeReleaseTime(releaseTime, now)` before the delay. Useful as a demo of the time lock itself.

### 5.4 releaseTime skipped on meta-approval: CONFIRMED [C]
EngineBlox.sol, `_txApprovalWithMetaTx` NatSpec, around lines 549-557: "@custom:security TIMELOCK: The releaseTime (timelock) is intentionally NOT enforced on this path." The function body has no `validateReleaseTime`. `txDelayedApproval` (the direct path) does call `SharedValidation.validateReleaseTime`. The docs say the same (guard-controller.md; five-things "Meta-approve is not the timelock"). Both paths still re-check the whitelist (open for native), permissions, and signature.

### 5.5 Registered schema and recipient whitelist
- No registration is needed [C]: `GuardControllerDefinitions.getFunctionSchemas()` registers the `NATIVE_TRANSFER` pseudo-schema at init (`"__bloxchain_native_transfer__()"`, all 9 actions, `isGrantRevocable: true`).
- No recipient whitelist exists or is possible in 1.1.0 (see section 0, item 1).
- Do not pass native payees to `flowReadiness` targets.
- Deployed 1.0.0 accounts used a destination whitelist. The official Sepolia catalog is `createx-v1.1.0` / Engine 1.1.0, so this does not apply. [U: not checked against deployed bytecode]
- Attached payment (`executeWithPayment`) is disabled on BasicAccount (`NotSupported`).

### 5.6 Receiving ETH [C]
- `receive() external payable` emits `EthReceived(sender, value)`. A plain ETH send from an EOA works.
- `fallback()` reverts `NotSupported`, so any calldata (even with value) reverts.
- The clone is an EIP-1167 proxy. Contract callers using `transfer` or `send` (2300 stipend) fail because a cold implementation access costs more. EOAs sending a normal tx (let viem estimate, or set ~100k gas) are fine.
- Outgoing ETH leaves only via the guarded workflows above.

---

## 6. Rejections

### (a) `setText` on a non-whitelisted target
- Error: `TargetNotWhitelisted(address target, bytes4 selector)` [C: `SharedValidation`].
- Raised in `_txRequest` -> `_validateTargetWhitelist`, inside `requestAndApprove`, after the signature checks but BEFORE the external call or any record creation.
- Kind: whole-tx REVERT.
  - Mined receipt `status: 'reverted'` if sent with explicit gas and the simulation skipped.
  - No TxRecord, and the signer nonce is not consumed (state reverts).
  - `assertInnerSuccess` / `waitForTransactionAndAssertInner` do not detect it as an inner failure. The latter throws a plain `Transaction ... reverted` error.
- If the target is whitelisted but the resolver itself reverts, the result is an inner failure instead: TxStatus FAILED (6) and outer success. That is not the rejection case.

### (b) Immediate native transfer without permission
- Attempt 1: the bot signs `requestAndApprove` with `NATIVE_TRANSFER`, and the broadcaster submits.
  - Error: `NoPermission(broadcaster)`. The `msg.sender` check on the execution selector runs first, and the broadcaster has no bit 6 on NATIVE in this design.
  - Only if the broadcaster were granted bit 6 on NATIVE would the bot's missing SIGN grant surface as `SignerNotAuthorized(bot)`.
- Attempt 2 (best for attribution to the bot): the bot itself sends `requestAndApproveExecution(botSignedMetaTx)`.
  - Error: `NoPermission(bot)`, because the bot lacks bit 6 on NATIVE.
  - Same for `approveTimeLockExecution` or any other direct call by the bot.
- Kind: whole-tx REVERT in all cases. `NoPermission` is raised in `_validateExecutionAndHandlerPermissions` before any state change.

### Sending them so they mine as reverts
```ts
const hash = await asB.requestAndApproveExecution(signedBad, {
  from: broadcaster, gas: 1_500_000n, simulationMode: 'skip' });   // 'strict' default would throw before sending
const rcpt = await publicClient.waitForTransactionReceipt({ hash: hash.hash });   // status 'reverted'
```
- The receipt carries no revert data.
- To name the error, first capture the strict-simulation failure with `explainError(e, { abi: ALL_ERROR_ABI })` (it never throws; returns `errorName` and `args`). Or replay with `publicClient.call` at the block before.
- `ALL_ERROR_ABI` is exported from `@bloxchain/sdk/abi`.

---

## 7. Gas

| Item | Figure | Source |
|---|---|---|
| BasicFactory mint, Sepolia | observed 76,742,295; `sendWithGasLimit` = `maxTxGas` = 100,000,000 | addrs.json overlay [D] |
| BasicFactory mint, elsewhere | ~16.14M used, ~16.67M needed, send 16,777,216 (2^24) | getting-started [D] |
| Guard config batch | `GAS_ENVELOPE.guardConfigBatch` = 1,000,000 | SDK gas.d.ts, "observed order of magnitude" [D] |
| Role config batch | `GAS_ENVELOPE.roleConfigBatch` = 2,000,000 | same [D] |
| `requestAndApproveExecution` (outer) | NOT documented | n/a |
| Inner `gasLimit` in TxParams (doc samples) | 200,000 / 300,000 (ERC-20 transfer) | caps the inner call only; 0 means forward all |

- Not documented: any measured gas for `requestAndApproveExecution`, `executeWithTimeLock` or the meta-approve. Do not trust these figures for them.
- My rough guess [U]: a requestAndApprove with a small `setText` is ~300-500k outer gas. Size it with `estimateContractGas` and a `stateOverride`, or send an explicit generous limit.
- My 9-action role batch [U]: probably around or above the 2M "order of magnitude" figure. Send 4M or more, with the inner `gasLimit` = 0, and confirm with `waitForTransactionAndAssertInner`.
- If the inner `gasLimit` is too low, the inner call runs out of gas and the record becomes FAILED (outer success).
- BasicFactory Sepolia gas limit: **100,000,000** (`basicFactorySendGasLimit(network)`).

---

## 8. Minimal sequence from nothing

| # | Tx | Sender | Signer | Notes |
|---|---|---|---|---|
| 0 | Fund keys | any | | Fund owner (mint gas), broadcaster (all later txs), bot (gas for `executeWithTimeLock`), and the account (ETH for the transfer). Plain ETH transfers, not governance. |
| 1 | `BasicFactory.cloneBloxDeterministic` | OWNER EOA (direct), gas 100M | | `initialOwner = owner`, broadcaster, recovery, timelock 86400+ |
| 2 | `guardConfigBatchRequestAndApprove` | BROADCASTER | OWNER (EIP-712) | REGISTER_FUNCTION setText [3,6], ADD_TARGET_TO_WHITELIST(setText, resolver) |
| 3 | `roleConfigBatchRequestAndApprove` | BROADCASTER | OWNER (EIP-712) | the 9 actions of section 2 |

- That is 3 governance transactions: mint, guard batch, role batch.
- Tx 2 must be mined first (schema must exist for the `setText` grants). Sign tx 3 only after tx 2 is mined (nonce).
- The two batches cannot merge: different handler selectors and entry points.
- After that:
  - Immediate: bot signs, broadcaster submits `requestAndApproveExecution` (section 4).
  - Review: bot sends `executeWithTimeLock`, then owner signs and broadcaster submits `approveTimeLockExecutionWithMetaTx` (section 5).
- Check before use: `flowReadiness(guardController, { selector: SET_TEXT, targets: [resolver], roles: [{ role: FLEET_BOT_ROLE, actions: [T.SIGN_META_REQUEST_AND_APPROVE] }, { role: BROADCASTER_ROLE, actions: [T.EXECUTE_META_REQUEST_AND_APPROVE] }], accountAddress })`.
- Also verify with `getActiveRolePermissions(FLEET_BOT_ROLE)`. The reader needs a role wallet or `readAs`.
