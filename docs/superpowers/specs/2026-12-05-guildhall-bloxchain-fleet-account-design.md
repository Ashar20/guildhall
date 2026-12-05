# The fleet runs through a governed Bloxchain account — design

Approved direction from the user on 2026-12-05: "A: fleet account". Target: Bloxchain prize "Best Governed Agentic App with
Bloxchain Protocol" ($1,750). Research behind every mechanism below: `docs/superpowers/research/2026-12-05-bloxchain-account.md`
(SDK 2.0.2 / contracts 2.0.0 source, docs; nothing there was run on chain yet).

## Intent
Today `npm run fleet` acts on Sepolia with the deployer's single key: it retires agents (`guild.status = retired`) and funds new
children with ETH. One automated key with unchecked control is exactly what the prize asks builders to replace. After this
change the fleet's Sepolia authority is a **Bloxchain BasicAccount**: the fleet bot can do routine work under on-chain rules,
money waits for a human reviewer, and anything outside the rules is refused on chain. Pitch: "the fleet bot can retire an agent
by itself, but it cannot pay anyone without a human's signature, and it cannot touch anything it was not given."

## Prize requirements → how they are met
- Latest public `@bloxchain/contracts` 2.0.0 + `@bloxchain/sdk` 2.0.2, official Sepolia catalog `createx-v1.1.0`
  (BasicFactory `0xd0b7fb73518a6f02a06213c909ecb9f410c48da8` → BasicAccount), addresses read from the package's
  `official-deployed-addresses.json` via `resolveOfficialNetwork` / `getOfficialBasicMint`, never hard-coded.
- At least one governed Account on an official network: one BasicAccount on Sepolia ("the fleet account").
- An allowed and a rejected action enforced on chain, with explorer links in the README; the video is the user's step.
- Feedback form: the user's step (README notes it).

## Actors (four keys, testnet only, in `.env`)
| Role in the account | Key | Who it stands for |
|---|---|---|
| OWNER | `DEPLOYER_KEY` (existing) | the human operator; approves or cancels held payments; configures the account |
| BROADCASTER | `BLOX_BROADCASTER_KEY` (new) | a relayer that submits signed meta-transactions and pays gas; can't act alone |
| RECOVERY | `BLOX_RECOVERY_KEY` (new) | recovery of ownership (unused in the demo) |
| FLEET_BOT (custom role, 1 wallet) | `FLEET_BOT_KEY` (new) | the automated fleet job |

Owner, broadcaster and recovery are three different addresses. In this demo one operator machine holds all keys; the README says
so and says what a real deployment would separate.

## What the account governs
1. **Retire (immediate, rule-bound).** The fleet bot signs a meta-transaction "account calls `setText(name, "guild.status",
   "retired")` on resolver R"; the broadcaster submits it (`requestAndApproveExecution`). Bloxchain checks the bot's role grant
   on `setText` and that R is on the account's whitelist for `setText`. The resolver (ENS EAC) checks that the account holds the
   `guild.status` setter role on R. Two layers: Bloxchain decides **who may act, on which contract, now or after review**; ENS
   decides **which record**.
2. **Fund a new child (held for review).** The fleet bot requests a native transfer of `AGENT_ETH_TOPUP` (0.002 ETH) from the
   account's balance to the child's key (`executeWithTimeLock`, the bot sends it directly and pays its own gas). It waits
   (account time-lock 1 day, the BasicAccount minimum). The OWNER approves it at once with a signed meta-transaction
   (`approveTimeLockExecutionWithMetaTx`, which skips the release time by design) submitted by the broadcaster, or cancels it.
   The account's ETH is the fleet's Sepolia treasury (topped up by the deployer at setup).
3. **Whitelisting a new agent's resolver** is the owner's act: at spawn, the owner signs a guard-config batch adding the child's
   resolver to the `setText` whitelist; the broadcaster submits it. Until then the bot cannot touch the child's records.

Stays with the deployer (platform admin, as today): deploying agent resolvers, static records, EAC grants, minting names, and
the Tachi side (Tachi has no Bloxchain deployment: AgentRegistry registration and sats stay as they are). The README says this
plainly.

## Rejected on chain (each a mined, reverted tx, sent with explicit gas past the SDK's simulation)
- The bot's signed `setText` on a resolver that is not whitelisted (the platform's shared PermissionedResolver) →
  `TargetNotWhitelisted(target, selector)`.
- The bot's attempt to pay immediately (request-and-approve of a native transfer) → `NoPermission(...)`.
- Approving the held payment directly before the time-lock ends (`approveTimeLockExecution`) → `BeforeReleaseTime`.
  (Shown once by the demo script; the real flow uses the owner's signed approval.)

## Decisions
1. **Setup script `npm run blox:setup`** (idempotent, prints `exists:`/`done:` like seed): generates the three new keys into
   `.env` if absent (never printed); funds broadcaster and bot with a little Sepolia ETH; mints the account
   (`cloneBloxDeterministic`, owner EOA, index 0, time-lock 1 day, gas from `basicFactorySendGasLimit`); guard batch
   (REGISTER_FUNCTION `setText(bytes,string,string)` with sign + execute actions, whitelist every existing agent resolver); role
   batch (create FLEET_BOT with max 1 wallet, add the bot wallet, the grants the research lists for bot/broadcaster/owner);
   funds the account with ETH for child top-ups; deployer grants the account the `guild.status` setter role on every agent
   resolver. Every batch is checked with `waitForTransactionAndAssertInner` (a failed batch mines as success). Writes
   `FLEET_ACCOUNT_ADDRESS` to `.env`.
2. **`npm run fleet` uses the account** when `FLEET_ACCOUNT_ADDRESS` is set: retire goes through the bot + broadcaster;
   spawn's ETH funding becomes a held request (not sent by the deployer); spawn also has the owner whitelist the child's
   resolver and the deployer grant the account the child's `guild.status` role. Without the variable it behaves as today.
   A pending held request for the same child is never requested twice (idempotent); a child counts as funded once the request
   completed (or balance/nonce, as today).
3. **Review commands:** `npm run fleet -- --held` lists held payments (id, recipient, amount, release time);
   `--approve <id>` / `--cancel <id>` sign as owner and submit via the broadcaster. A spawned child stays pending until its
   funding is approved, so a re-run after approval finishes nothing more (or only what is missing).
4. **Demo script `npm run blox:demo`**: performs and records the three rejections above and one allowed bot write (the bot sets
   a harmless whitelisted-key write: re-writing an agent's current `guild.status` value, which changes nothing), printing tx
   hashes with decoded errors, like the e2e's ENS limits step.
5. **Fleet page:** `GET /fleet` adds the account: address, owner/bot/broadcaster addresses, time-lock, ETH balance, whitelisted
   resolvers count, held payments (pending, with recipient and amount). `/fleet` shows a "Governed by Bloxchain account" panel
   with explorer links. Reads use the SDK with a role-holder `readAs` (role-gated views).
6. **README**: a Bloxchain section (roles table, the three governed actions, the rejections, what the deployer still holds and
   why, the feedback-form note), the prize checklist ticked, and a "Live run 6" table filled after the live run.

## Goals
- One governed account on Sepolia that the real fleet job uses for its real actions.
- An allowed action (bot retires an agent; owner-approved payout to a child) and rejected actions, all on chain with links.
- No single key can both decide and pay: the bot proposes, the owner approves money, the broadcaster only relays.

## Non-goals
- Tachi actions under Bloxchain (not deployed there); moving tUSD payouts under the account.
- A web UI for the owner's approval (CLI for now); extending the Account contract.
- Separating the keys across machines (the demo holds them on one machine; documented).

## Anti-goals
- Claiming the account controls things it doesn't (the deployer still deploys resolvers and mints names; Tachi is unchanged).
- A bot that can pay without review, or write outside its whitelist.
- Hard-coded Bloxchain addresses (read from the official addresses file).

## Constraints
- Sepolia gas is cheap now (~0.002 gwei; the ~77M-gas mint ≈ 0.0002 ETH); the deployer holds ≈ 0.041 ETH; account treasury
  0.005 ETH is enough for two child top-ups.
- BasicAccount time-lock is 1–90 days; only the owner's signed approval is instant.
- Native-transfer recipients cannot be whitelisted in Engine 1.1.0: the owner's review is the only control on payouts (stated).
- Handler-selector grants can't be revoked; disabling the bot = revoke its wallet.
- Existing tests and the e2e keep passing; keys never printed or committed.

## Approaches considered
- **Chosen: A, the fleet runs through one governed account** (above).
- B, one account per agent: a fleet of accounts, but most of what they'd govern ENS already enforces; costs more, shows less.
- Platform fee treasury under an account: fees live on Tachi, where Bloxchain isn't deployed; it would be artificial.

## Calls made after the builder check (controller's calls; correct any)
- **Prove the risky link first.** The account calling `setText` on an ENS resolver is unconfirmed (research [U]). The plan's
  first live step is setup + one bot write on a test agent's resolver before the fleet integration is built on it.
- **Seed keeps its deployer top-up.** `provisionAgentName` gets an option so only the fleet path replaces the ETH top-up with a
  held request; `npm run seed` funds generation 1 from the deployer as today.
- **"Pay immediately" rejection is submitted by the bot itself,** so the revert names the bot (`NoPermission(bot)`), not the
  broadcaster.
- **A spawned child has a third state, "funding held":** registered and recorded, payment requested and pending. A re-run
  neither re-requests nor counts it complete; after the owner approves, the next run sees it funded.

## Left to the builder
File layout (`scripts/lib/blox.ts` etc.), how the room server reads the account (SDK vs direct ABI), exact gas caps for
explicit-gas sends, the demo's output format, test strategy for chain-bound code (pure helpers unit-tested; the live run proves
the rest).
