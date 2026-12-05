# Bloxchain Fleet Account Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The fleet job's Sepolia authority becomes one official Bloxchain BasicAccount: the fleet bot retires agents
under on-chain rules, child funding waits for the owner's review, and out-of-rule actions are refused on chain.

**Architecture:** Pure Bloxchain helpers (constants, grant lists, state classification) live in `agent/src/blox.ts` with
node:test tests; chain-bound operations (mint, config batches, bot writes, held payments) live in `scripts/lib/blox.ts`
and are proven by the live run. `scripts/blox-setup.ts` creates and configures the account, `scripts/fleet.ts` routes
retire and child funding through it, `scripts/blox-demo.ts` records allowed and refused actions, and the room server's
`GET /fleet/account` feeds a panel on `/fleet`.

**Tech Stack:** TypeScript, viem 2.58, `@bloxchain/sdk` 2.0.2, `@bloxchain/contracts` 2.0.0, node:test (agent), vitest
(web), tsx scripts, Sepolia.

**Spec:** docs/superpowers/specs/2026-12-05-guildhall-bloxchain-fleet-account-design.md
**Research (exact selectors, grants, SDK calls, pitfalls):** docs/superpowers/research/2026-12-05-bloxchain-account.md;
every implementer reads the sections their task names.

## Global Constraints

- Packages pinned exactly: `@bloxchain/sdk` `2.0.2`, `@bloxchain/contracts` `2.0.0` (dependencies of the `agent` workspace).
- Bloxchain addresses come only from `@bloxchain/contracts/official-deployed-addresses.json` via `resolveOfficialNetwork` /
  `getOfficialBasicMint` (Sepolia, chainId 11155111, catalog `createx-v1.1.0`). Never hard-code them; BasicFactory gas from
  `basicFactorySendGasLimit(network)`.
- Account: `cloneBloxDeterministic` from the owner EOA, `index: 0n`, `timeLockPeriodSec: 86_400n`; owner = `DEPLOYER_KEY`,
  broadcaster = `BLOX_BROADCASTER_KEY`, recovery = `BLOX_RECOVERY_KEY`, custom role `FLEET_BOT` (max 1 wallet) = `FLEET_BOT_KEY`.
  Env written: `FLEET_ACCOUNT_ADDRESS`, `FLEET_BOT_ADDRESS`, `BLOX_BROADCASTER_ADDRESS`, `BLOX_RECOVERY_ADDRESS`.
- The ENS function the account calls: `setText(bytes,string,string)`, selector `0xc7279f88`; the account may write only
  `guild.status` (deployer grants it that setter role per agent resolver via `grantTextSetterCalldata`).
- Role batch = exactly the nine actions of research §2 "Role-batch contents" (bitmaps 8, 8, 1, 1, 64, 384, 54); guard batch =
  REGISTER_FUNCTION `setText` (actions SIGN_META_REQUEST_AND_APPROVE and EXECUTE_META_REQUEST_AND_APPROVE) + one
  ADD_TARGET_TO_WHITELIST per agent resolver. Guard batch mined before the role batch.
- Every config batch and every meta-tx submission is checked with `waitForTransactionAndAssertInner` (a batch that fails
  inside mines as success). Meta-txs are signed with `MetaTransactionSigner.signMetaTransactionWithWallet`, never
  `signMessage`. Sign a second meta-tx from the same signer only after the first is mined.
- Child funding: `AGENT_ETH_TOPUP` (0.002 ETH) as a held native transfer requested by the bot (`executeWithTimeLock`),
  approved by the owner's signed meta-tx (`approveTimeLockExecutionWithMetaTx`, broadcaster submits) or cancelled.
- Setup funds: broadcaster 0.003 ETH, bot 0.003 ETH, account treasury 0.005 ETH, each only when below half that amount.
- Intended rejections are sent with explicit gas and SDK simulation skipped so they mine as reverts:
  `TargetNotWhitelisted`, `NoPermission` (submitted by the bot), `BeforeReleaseTime`.
- Scripts idempotent (`exists:` / `done:` lines like `scripts/seed.ts`); keys testnet-only, never printed, logged or
  committed; `.env` stays git-ignored.
- Without `FLEET_ACCOUNT_ADDRESS`, `npm run fleet` and the room server behave exactly as today.
- Existing tests pass (`npm test`, `npm run typecheck`); commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A config batch fails inside but mines as success → setup reports the failure and stops; a re-run detects the missing
   piece (schema / whitelist entry / role / grant) and redoes only that. (Task 2)
2. `npm run fleet` re-run while a child's funding is held → no second request; the child is reported "funding held
   (payment #N)". (Task 1 pure state, Task 3)
3. The owner cancelled a child's funding → the fleet does not re-request on its own; it prints how to request again
   (`--fund <child>`). (Task 1, Task 3)
4. The account lacks ETH when a payment is approved → the payment fails inside; `--approve` reports it as failed and the
   child stays unfunded; before requesting, the fleet refuses when the account holds less than the top-up. (Task 3)
5. The room server cannot read the account (RPC error, not configured) → `GET /fleet` is unaffected; `GET /fleet/account`
   answers 404 when not configured and 502 on a read failure; the page shows nothing or "account unavailable". (Task 5)

---

### Task 1: Bloxchain core helpers (`agent/src/blox.ts`)

**Files:**
- Modify: `agent/package.json` (add the two pinned dependencies), root `package-lock.json`
- Create: `agent/src/blox.ts`
- Test: `agent/test/blox.test.ts`

**Interfaces:**
- Produces:
  - `FLEET_BOT_ROLE: Hex` (= `keccak256(toBytes("FLEET_BOT"))`), `SET_TEXT_SELECTOR: Hex` (`0xc7279f88`),
    `SET_TEXT_SIGNATURE = "setText(bytes,string,string)"`, `FLEET_TIMELOCK_SEC = 86_400n`.
  - `bits(...actions: number[]): number`.
  - `type Grant = { role: Hex; selector: Hex; bitmap: number }`; `fleetGrants(): Grant[]` (the seven grants of research §2
    rows 3–9, in that order).
  - `officialSepolia(): { factory: Address; account: Address; network: unknown; sendGasLimit: bigint }`.
  - `type HeldPayment = { txId: bigint; to: Address; value: bigint; releaseTime: bigint }`;
    `heldPayments(records: TxRecordLike[]): HeldPayment[]` — PENDING records whose execution selector is the native
    transfer selector (`TxRecordLike` = the SDK `TxRecord` fields used).
  - `type FundingState = "funded" | "held" | "cancelled" | "unfunded"`;
    `childFundingState(o: { nonce: number; balance: bigint; min: bigint; records: TxRecordLike[]; child: Address }):
    { state: FundingState; txId?: bigint }` — funded if `nonce > 0 || balance >= min` or a COMPLETED native transfer to the
    child exists; else held if a PENDING one exists; else cancelled if a CANCELLED one exists; else unfunded.

- [ ] **Step 1: Write the failing tests** in `agent/test/blox.test.ts`:
  - `fleetGrants()` bitmaps are `[8, 8, 1, 1, 64, 384, 54]` with selectors `[0xc7279f88, 0xde0df793, 0xd8cb519d, 0xe85b3c5e,
    0xc7279f88, 0xd8cb519d, 0xd8cb519d]` and roles `[FLEET_BOT×4, BROADCASTER×2, OWNER×1]` (roles from `EngineBlox`).
  - `SET_TEXT_SELECTOR === toFunctionSelector(SET_TEXT_SIGNATURE)`; the SDK's `GUARD_CONTROLLER_FUNCTION_SELECTORS`
    request-and-approve / execute-with-timelock / approve-meta selectors equal `0xde0df793` / `0xe85b3c5e` / `0x532abced`,
    and `EngineBlox.NATIVE_TRANSFER_SELECTOR === "0xd8cb519d"` (pins our reading of the SDK).
  - `officialSepolia().factory` equals the catalog's BasicFactory address read from the JSON (no literal in `src/`) and
    `sendGasLimit === 100_000_000n`.
  - `heldPayments` keeps only PENDING native transfers; `childFundingState` returns each of the four states (one case each,
    including "funded" by nonce, by balance and by a completed record; "held" carries the txId; a pending record to a
    different address does not count).
- [ ] **Step 2: Run** `cd agent && node --import tsx --test test/blox.test.ts` → FAIL (module missing).
- [ ] **Step 3: Install** `npm install -w agent --save-exact @bloxchain/sdk@2.0.2 @bloxchain/contracts@2.0.0`, then implement
  `agent/src/blox.ts`. Import the JSON with `with { type: "json" }`; if `tsc -b` cannot type the SDK's TS-6 declarations,
  record that in the report and use `skipLibCheck` only for that, never `any` casts across the module.
- [ ] **Step 4: Run** the test file → PASS; `npm test -w agent` and `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(agent): Bloxchain core helpers (grants, official addresses, held payments, funding state)`.

### Task 2: Chain operations and `npm run blox:setup`

**Files:**
- Create: `scripts/lib/blox.ts`, `scripts/blox-setup.ts`
- Modify: root `package.json` (script `"blox:setup": "node --env-file=.env --import tsx scripts/blox-setup.ts"`),
  `.env.example` (the seven new variables, empty)

**Interfaces:**
- Consumes: Task 1 exports; `deployer()`, `writeEnv()` (scripts/lib/registrar-deploy.ts); `env`, `exists`, `done` (log.ts);
  `grantTextSetterCalldata`, `AGENT_KEYS` (packages/ens).
- Produces (scripts/lib/blox.ts), all taking `b: FleetAccount`:
  - `fleetAccount(): FleetAccount` — clients and SDK wrappers (SecureOwnable, RuntimeRBAC, GuardController) bound to
    `FLEET_ACCOUNT_ADDRESS` for owner, broadcaster and bot; reads use `readAs` = bot address.
  - `whitelistedResolvers(b): Promise<Address[]>`; `addResolvers(b, resolvers: Address[]): Promise<string | undefined>`
    (owner-signed guard batch of ADD_TARGET_TO_WHITELIST for those not yet listed; returns tx hash or undefined).
  - `botSetText(b, resolver: Address, name: string, key: string, value: string): Promise<string>` (bot signs, broadcaster
    submits `requestAndApproveExecution`, inner success asserted).
  - `requestPayment(b, to: Address, value: bigint): Promise<{ hash: string; txId: bigint }>` (bot direct `executeWithTimeLock`).
  - `accountRecords(b): Promise<TxRecordLike[]>` (full history via `getTransactionHistory`).
  - `approvePayment(b, txId: bigint): Promise<string>`, `cancelPayment(b, txId: bigint): Promise<string>` (owner-signed
    meta-txs, broadcaster submits, inner success asserted — a failed payment throws "payment #<id> failed: <decoded>").
  - `accountBalance(b): Promise<bigint>`.
- `scripts/blox-setup.ts` steps, each idempotent with `exists:`/`done:`: keys (generate `BLOX_BROADCASTER_KEY`,
  `BLOX_RECOVERY_KEY`, `FLEET_BOT_KEY` into `.env` if absent, write the addresses); fund broadcaster and bot; mint (skip if
  the predicted address has code); guard batch (register `setText` if its schema is missing; whitelist every fleet agent's
  resolver — fleet members from the registry as `scripts/fleet.ts` reads them — not yet listed); role batch (only if
  `FLEET_BOT` role is missing; if the role exists but a grant or the wallet is missing, a batch of just the missing
  actions); fund the account treasury; deployer grants the account `guild.status` on every agent resolver lacking it;
  writes `FLEET_ACCOUNT_ADDRESS`. Prints the account, roles, time-lock and balance at the end.

- [ ] **Step 1:** Read research §1–§5 and §8. Implement `scripts/lib/blox.ts`, then `scripts/blox-setup.ts`.
- [ ] **Step 2: Verify** `npm run typecheck` → PASS. Do **not** run it against live chains (the controller runs it).
- [ ] **Step 3: Commit** `feat(scripts): fleet account chain operations and npm run blox:setup`.
- [ ] **Step 4 (controller, live):** `npm run blox:setup`, then a one-off `botSetText` writing generation 1's current
  `guild.status` value ("active") on its resolver; confirm inner success and the record unchanged. Re-run setup → no sends.
  This proves the account→ENS link before Task 3 builds on it. A failure here goes back to this task's implementer.

### Task 3: The fleet job uses the account

**Files:**
- Modify: `scripts/fleet.ts`, `scripts/lib/agent-name.ts` (`ProvisionOpts.topUp?: boolean`, default true; seed unchanged)

**Interfaces:**
- Consumes: Task 1 `childFundingState`, `heldPayments`; Task 2 `fleetAccount`, `botSetText`, `requestPayment`,
  `accountRecords`, `approvePayment`, `cancelPayment`, `addResolvers`, `accountBalance`.
- Behaviour when `FLEET_ACCOUNT_ADDRESS` is set:
  - retire: `botSetText(resolver, name, "guild.status", "retired")` instead of the deployer write.
  - spawn: provision with `topUp: false`; deployer grants the account the child's `guild.status`; owner whitelists the
    child's resolver (`addResolvers`); funding by state: unfunded → refuse if `accountBalance < AGENT_ETH_TOPUP` else
    `requestPayment(child, AGENT_ETH_TOPUP)`; held → print `funding held (payment #N): npm run fleet -- --approve N`;
    cancelled → print `funding cancelled by the owner; npm run fleet -- --fund <child> to request again`; funded → done.
    A child whose funding is held or cancelled is neither complete nor re-requested.
  - flags: `--held` lists held payments (id, recipient with its fleet name when known, amount, release time);
    `--approve <id>` / `--cancel <id>`; `--fund <child name>` requests again after a cancel. These act and exit.
  - the budget guard counts the account treasury for spawns instead of the deployer top-up.

- [ ] **Step 1: Write** the pure state handling through Task 1's `childFundingState` (no new pure code expected; if some
  is needed, add it to `agent/src/blox.ts` with a test first).
- [ ] **Step 2: Implement** the behaviour above; keep the no-account path byte-for-byte the same in behaviour.
- [ ] **Step 3: Verify** `npm run typecheck` and `npm test` → PASS; `npm run fleet -- --dry-run` against the live chain is
  allowed (sends nothing) and its output goes in the report.
- [ ] **Step 4: Commit** `feat(scripts): fleet retires through the account and holds child funding for the owner's review`.

### Task 4: `npm run blox:demo`

**Files:**
- Create: `scripts/blox-demo.ts`; Modify: root `package.json` (`"blox:demo"`)

**Interfaces:**
- Consumes: Task 2 exports; `ENS_V2` / the platform shared resolver address (the rooms/certs PermissionedResolver the
  deployer uses, from `deployerResolver`) as the non-whitelisted target.
- Steps (numbered OK/FAIL like `scripts/e2e.ts`, each printing tx hash and decoded error):
  1. allowed: bot rewrites generation 1's current `guild.status` through the account (inner success).
  2. refused: bot-signed `setText` on the platform resolver, broadcaster submits with explicit gas → mined revert decoded
     `TargetNotWhitelisted`.
  3. refused: bot itself submits a request-and-approve native transfer of 1 wei to itself, explicit gas → mined revert
     decoded `NoPermission`.
  4. held: bot requests 1 wei to the bot address → pending payment #N; refused: owner's direct `approveTimeLockExecution`
     → mined revert decoded `BeforeReleaseTime`; then owner cancels it with a signed meta-tx (no ETH moves).
  Ends with a `RECORD {…}` JSON (account, txs, errors) like the e2e.
- [ ] **Step 1: Implement**; decode reverts against the SDK's `ALL_ERROR_ABI` (walk the viem cause chain, as e2e's
  `revertName` does).
- [ ] **Step 2: Verify** `npm run typecheck` → PASS (no live run; the controller runs it).
- [ ] **Step 3: Commit** `feat(scripts): npm run blox:demo records the account's allowed and refused actions`.

### Task 5: `GET /fleet/account` and the `/fleet` panel

**Files:**
- Modify: `agent/src/room-server.ts`, `agent/src/server.ts`, `agent/src/config.ts` (optional `FLEET_ACCOUNT_ADDRESS`,
  `FLEET_BOT_ADDRESS`), `web/lib/post.ts`, `web/app/fleet/page.tsx`, `web/app/fleet/page.module.css`
- Create: `agent/src/fleet-account.ts` (the SDK-backed reader)
- Test: `agent/test/relay.test.ts`, `web/test/fleet.test.tsx`

**Interfaces:**
- `type FleetAccountView = { address: Address; owner: Address; broadcasters: Address[]; bot: Address; timeLockSec: number;
  balance: bigint; whitelisted: number; held: HeldPayment[] }`; dep `fleetAccount?: () => Promise<FleetAccountView>`.
- `GET /fleet/account` → 200 view (bigints as `"123n"` like the other routes, cached 30 s), 404
  `{ error: "no fleet account configured" }` without the dep, 502 `{ error: "could not read the fleet account" }` on failure.
- Web: `fetchFleetAccount()`; `/fleet` panel "Governed by a Bloxchain account" with the account address (Sepolia etherscan
  link), owner, fleet bot, broadcaster, time-lock "1 day", balance in ETH, "N agent resolvers allowed", and held payments
  ("payment #N · 0.002 ETH to <name or address> · awaiting the owner"). 404 → no panel; 502 → "Fleet account unavailable".

- [ ] **Step 1: Write failing tests**: relay tests for 200 / 404 / 502 and the 30 s cache; web tests for the panel content,
  held payment line, no panel on 404, unavailable text on 502.
- [ ] **Step 2: Run** them → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` and `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat: /fleet shows the Bloxchain account governing the fleet`.

### Task 6: Docs

**Files:** Modify `README.md`, `docs/DEPLOY.md`

- [ ] **Step 1:** README: a "Bloxchain: the governed fleet account" section (roles table from the spec, the three governed
  actions, the two-layer check with ENS, the refusals, what the deployer still holds and that Tachi is unchanged, one
  machine holds all keys in the demo, native-transfer recipients can't be whitelisted in Engine 1.1.0, the feedback form is
  the user's step); tick the Bloxchain checklist items that are met; Quick start lines for `blox:setup`, `blox:demo`,
  `fleet --held/--approve/--cancel/--fund`; a "Live run 6 (Bloxchain)" table with `TBD (filled after the live run)` cells.
  DEPLOY.md: the seven env vars and setup order (seed → blox:setup → room server with `FLEET_ACCOUNT_ADDRESS`).
- [ ] **Step 2:** Check every claim against the code of Tasks 1–5.
- [ ] **Step 3: Commit** `docs: Bloxchain governed fleet account`.
