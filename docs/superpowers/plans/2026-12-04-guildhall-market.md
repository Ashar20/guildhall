# Guildhall Market Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A client posts an audit task, experts register and apply, the client (or a lead they hand off to) approves and judges, and approved steerers steer the agent live, all from a browser on a public URL with ENS names on Sepolia and the escrow on Tachi Signet.

**Architecture:** Hybrid signing. Users sign Sepolia ENS transactions in their own wallet. Escrow decisions are EIP-712 messages, which the room server relays to Tachi with a platform key; `GuildEscrow` verifies the signer, so the server delivers decisions but never makes them. A Next.js app in `web/` talks to the existing room server (HTTP + WebSocket) and reads ENS directly with viem.

**Tech Stack:** TypeScript (npm workspaces), viem 2, wagmi 2, Next.js 15 App Router, node:test via tsx, Foundry (solc 0.8.28, cancun), Tachi TS SDK, ENSv2 on Sepolia.

**Spec:** `docs/superpowers/specs/2026-12-04-guildhall-market-design.md`

## Before Task 1: what only the user can do

- Guildhall must be its own git repository; today it sits untracked inside `~/Wrk`. Every "Commit" step assumes `git init` was done in `guildhall/` (confirm with the user first).
- Fill `.env` with testnet keys: `DEPLOYER_KEY` (platform, Sepolia), `PLATFORM_ADDRESS`, `AGENT_OWNER_KEY` (a second platform wallet), `TACHI_RELAY_KEY` (Schnorr key for Tachi), `ANTHROPIC_API_KEY`. Fund them with Sepolia ETH and Signet sats (https://faucet.tachibtc.com/signet).
- Register `guildhall.eth` on Sepolia (ENS app) to the `DEPLOYER_KEY` wallet.

## Global Constraints

- ENS and all wallet signatures: Sepolia, chain id `11155111`. Never hardcode the Universal Resolver; use viem's ENS helpers.
- Tachi: chain id `0x54434849`; at most `1,000,000` gas per transaction, deploys included; `evm_version = "cancun"`; no native value (TestUSD only); check receipt `status`, because a reverted tx still costs gas and a nonce.
- Escrow and TestUSD EIP-712 domain: `chainId = 11155111`, `verifyingContract` = the contract, `salt = keccak256("tachi-signet")` (the Sepolia mirror uses `keccak256("sepolia")`).
- Splits: platform `1000` bps, steerers `3000` bps; the lead fee `leadBps` comes out of the agent owner's share.
- Lead fee is paid on `approve` and on `reject`; nothing on `refundExpired`.
- Client ≠ evaluator ≠ agent owner; a steerer can't be any of them (existing `RoleConflict`).
- Score = sum of credited points; points per proven steer are `1` (low), `2` (medium), `3` (high/critical). Room minimum defaults to score ≥ 0.
- Audit targets: only files matching `contracts/src/demo/*.sol`.
- Role and membership caches: at most 30 s, and invalidated on `member.added`.
- No hard-coded room, cert or agent data in `web/`; everything comes from ENS, the room server or `NEXT_PUBLIC_*` config.
- Generated exploit tests: `ffi` off, no `fs_permissions` (existing rules in `agent/src/forge.ts`).
- Testnet keys only; `.env` stays git-ignored.

## Review Focus

1. **Stale membership right after approval.** A steerer approved seconds ago sends a steer → it must pass (cache invalidated on `member.added`), not be blocked for 30 s. Test in Task 7.
2. **Relay failure on Tachi.** RPC down or receipt `status` 0 → the decision shows as failed with a retry, never as done; the pending job stays pending. Test in Task 8.
3. **Room server restart mid-job.** History, pending (unaccepted) jobs and applications survive a restart. Test in Task 6.
4. **Wallet on the wrong chain.** Any sign or mint while the wallet isn't on Sepolia → a "Switch to Sepolia" prompt, never a silent failure or a signature with the wrong domain. Test in Task 9.
5. **Cert label already taken.** Registering `alice` when `alice.certified.guildhall.eth` exists → a clear error before any transaction. Test in Task 10.

---

## File Structure

```
contracts/src/TestUSD.sol              + EIP-2612 permit with the fixed domain
contracts/src/GuildEscrow.sol          + leadBps, lead fee, setEvaluator, *BySig entry points
contracts/src/EscrowSigs.sol           new: EIP-712 domain + type hashes + recover (library)
contracts/src/AgentRegistry.sol        jobs() tuple destructure updated for the new Job struct
contracts/test/GuildEscrowLead.t.sol   new: lead fee, setEvaluator
contracts/test/GuildEscrowSig.t.sol    new: BySig paths, nonces, expiry, TS cross-check fixture, deploy gas < 1M
contracts/test/TestUSDPermit.t.sol     new
scripts/spike/ens-v2.ts                new: ENSv2 Sepolia spike (Task 1)
scripts/spike/tachi.ts                 new: Tachi spike (Task 2)
scripts/seed.ts                        new: guildhall.eth tree, agent profile, AgentRegistry entry (Task 13)
docs/superpowers/spikes/*.md           spike results
packages/steer/src/escrow.ts           new: escrow typed data (TS twin of EscrowSigs.sol)
packages/steer/src/room.ts             new: Apply + RoomControl typed data, room protocol types
packages/ens/src/v2.ts                 new: ENSv2 addresses + calldata builders (from spike)
packages/ens/src/index.ts              + primaryProfile, isMember, canApproveMembers, room keys
agent/src/targets.ts                   new: demo-contract list + validation
agent/src/store.ts                     new: room state, history, applications, pending jobs (JSON file)
agent/src/relay.ts                     new: EscrowRelay interface + Tachi implementation + fake
agent/src/scores.ts                    new: Sepolia guild.score writer
agent/src/server.ts                    routes + WS handlers wired to the modules above
agent/src/audit.ts                     pause hook
web/                                   new Next.js app
```

---

### Task 1: ENSv2 spike on Sepolia

**Files:**
- Create: `scripts/spike/ens-v2.ts`, `packages/ens/src/v2.ts`, `docs/superpowers/spikes/ens-v2.md`
- Modify: root `package.json` (add `"spike:ens": "node --env-file=.env --import tsx scripts/spike/ens-v2.ts"`)

**Interfaces:**
- Produces, in `packages/ens/src/v2.ts`:
  - `ENS_V2: { factory: Address; userRegistryImpl: Address; rootRegistryOf(name: string): Promise<Address> }`
  - `deploySubregistryCalldata(parent: string, grants: { account: Address; roles: bigint }[]): { to: Address; data: Hex }`
  - `setSubregistryCalldata(parent: string, registry: Address): { to: Address; data: Hex }`
  - `registerSubnameCalldata(registry: Address, label: string, owner: Address, resolver: Address): { to: Address; data: Hex }`
  - `grantRegistrarCalldata(registry: Address, account: Address)` / `revokeRegistrarCalldata(...)`: same return shape
  - `setTextCalldata(resolver: Address, name: string, key: string, value: string)` and `setAddrCalldata(resolver, name, addr)`
  - `ROLE_REGISTRAR: bigint`, `ROLE_SET_TEXT = 1n << 4n`

- [ ] **Step 1:** Using the docs (https://docs.ens.domains/ensv2/verifiable-factory, /subnames, /permissioned-resolver, /enhanced-access-control, /learn/deployments#sepolia-ensv2), write the script to: (a) resolve `guildhall.eth` with `getEnsAddress`; (b) deploy a UserRegistry for `certified.guildhall.eth` via `VerifiableFactory.deployProxy` (Sepolia factory `0xda70306c98e97ece36f997a21368e53298572991`, impl `0x0822d199699f0a9d378617817a1439663234a126`) and `setSubregistry`; (c) mint `spike.certified.guildhall.eth` to a throwaway wallet, set its addr and `guild.score=0`; (d) grant the registrar role to a second EOA, mint from it, revoke, and confirm a third mint from it reverts; (e) read it all back with `getEnsText`, `getEnsAddress`, `getEnsName`.
- [ ] **Step 2:** Run `npm run spike:ens`. Expected: each of (a)–(e) prints `OK` or a clear `FAIL: <reason>`.
- [ ] **Step 3:** Fill `packages/ens/src/v2.ts` with the calls that worked. Write `docs/superpowers/spikes/ens-v2.md`: function names, role bits, tx hashes, and for each failure which spec fallback applies (spec "Spike first" items 1–3). If viem needed an upgrade, bump it in every `package.json`.
- [ ] **Step 4:** `npm run typecheck`. Expected: no errors.
- [ ] **Step 5:** Commit: `git commit -m "spike: ENSv2 subregistry, subname mint and registrar grant on Sepolia"`

### Task 2: Tachi spike

**Files:**
- Create: `scripts/spike/tachi.ts`, `contracts/src/spike/EcrecoverProbe.sol`, `docs/superpowers/spikes/tachi.md`
- Modify: `agent/package.json` (add the Tachi SDK; the docs link https://github.com/tachibtc/tachi-sdk-ts)

**Interfaces:**
- Produces: the confirmed SDK package name and the call sequence (`buildDeployTx`/`buildCallTx` → `signEVMTx` → `sendEvmTx` → `getEvmReceipt`) that Task 8 wraps.

- [ ] **Step 1:** `EcrecoverProbe.recover(bytes32 digest, uint8 v, bytes32 r, bytes32 s) external pure returns (address)`.
- [ ] **Step 2:** In the script, from Node with `TACHI_RELAY_KEY`: deploy the probe, `evmCall` `recover` on a digest signed by a known viem account, and compare. Then deploy the current `GuildEscrow` bytecode and print the gas used.
- [ ] **Step 3:** Run `node --env-file=.env --import tsx scripts/spike/tachi.ts`. Expected: `ecrecover OK` and `escrow deploy gas <n>`.
- [ ] **Step 4:** Record the results, package name, tx hashes and whether the split-relay fallback is needed in `docs/superpowers/spikes/tachi.md`.
- [ ] **Step 5:** Commit: `git commit -m "spike: ecrecover and escrow deploy on Tachi Signet"`

### Task 3: TestUSD permit

**Files:**
- Modify: `contracts/src/TestUSD.sol`, `contracts/script/Deploy.s.sol` (constructor args)
- Test: `contracts/test/TestUSDPermit.t.sol`

**Interfaces:**
- Produces: `constructor(uint256 sigChainId, bytes32 domainSalt)`; `permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)`; `nonces(address) returns (uint256)`; `DOMAIN_SEPARATOR() returns (bytes32)`. Domain: name `"Guildhall Test USD"`, version `"1"`, `chainId = sigChainId`, `verifyingContract = address(this)`, `salt = domainSalt`. Type: the standard EIP-2612 `Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)`.

- [ ] **Step 1: Write failing tests:** `test_permitSetsAllowance` (vm.sign by owner → `allowance == value`, `nonces(owner) == 1`); `test_revert_permitReplay` (same signature twice → revert); `test_revert_permitExpired` (deadline in the past → revert); `test_revert_permitWrongSigner`; `test_domainUsesGivenChainIdNotBlockChainId` (deploy with `11155111` while `block.chainid == 31337`; a signature over chain id 11155111 works).
- [ ] **Step 2:** `cd contracts && forge test --mt Permit -vv`. Expected: FAIL (no `permit`).
- [ ] **Step 3:** Implement. Update `Deploy.s.sol` and `GuildEscrow.t.sol` `setUp` to `new TestUSD(11155111, keccak256("sepolia"))`.
- [ ] **Step 4:** `forge test`. Expected: all pass.
- [ ] **Step 5:** Commit: `git commit -m "feat(contracts): TestUSD permit with a Sepolia-chain signing domain"`

### Task 4: GuildEscrow lead fee and lead replacement

**Files:**
- Modify: `contracts/src/GuildEscrow.sol`, `contracts/src/AgentRegistry.sol` (the `escrow.jobs()` destructure)
- Test: `contracts/test/GuildEscrowLead.t.sol`

**Interfaces:**
- Produces: `Job` gains `uint16 leadBps`. `createJob(address agentOwner, address evaluator, uint96 amount, uint64 deadline, bytes32 roomNode, uint16 leadBps)`. `setEvaluator(uint256 jobId, address evaluator)` (client only, job Open, same `RoleConflict` rules, new evaluator ≠ any credited steerer). Event `EvaluatorChanged(uint256 indexed jobId, address evaluator)`. `JobApproved` gains `toLead`; a new `JobRejected(uint256 indexed jobId, uint256 toLead, uint256 toClient)`. Constraint: `platformBps + steererBps + leadBps <= BPS`, else `revert BadBps()`.

- [ ] **Step 1: Write failing tests** (20e6 job, `leadBps = 500`):
  - `test_approvePaysLeadFromOwnerShare`: alice 3 points and bob 1 → platform `2e6`, alice `4.5e6`, bob `1.5e6`, evaluator `1e6`, agentOwner `11e6`, escrow `0`.
  - `test_rejectPaysLeadRefundsRest`: evaluator `1e6`, client `19e6`.
  - `test_refundExpiredPaysNoLead`: client gets `20e6`, evaluator `0`.
  - `test_setEvaluatorByClient`: the new evaluator can approve; the old one reverts with `NotEvaluator`.
  - `test_revert_setEvaluatorToClient` and `test_revert_setEvaluatorToCreditedSteerer`: `RoleConflict`.
  - `test_revert_leadBpsTooHigh`: `BadBps`.
- [ ] **Step 2:** `forge test --mc GuildEscrowLead`. Expected: compile failure or FAIL.
- [ ] **Step 3:** Implement; update the existing tests' `_job` to pass `leadBps = 0` so their numbers hold. Fix the `AgentRegistry` destructure.
- [ ] **Step 4:** `forge test`. Expected: all pass, including the existing 10.
- [ ] **Step 5:** Commit: `git commit -m "feat(contracts): lead fee on approve and reject, client can replace the lead"`

### Task 5: Signed escrow decisions (contract + TS twin)

**Files:**
- Create: `contracts/src/EscrowSigs.sol`, `packages/steer/src/escrow.ts`, `packages/steer/test/escrow.test.ts`
- Modify: `contracts/src/GuildEscrow.sol`, `packages/steer/src/index.ts` (re-export), `packages/steer/package.json` (`"test": "node --import tsx --test test/*.test.ts"`, devDependency `tsx`), root `package.json` (`"test": "npm test --workspaces --if-present"`)
- Test: `contracts/test/GuildEscrowSig.t.sol`

**Interfaces:**
- Produces (identical type strings in Solidity and TS):
  - `CreateJob(address agentOwner,address evaluator,uint96 amount,uint64 deadline,bytes32 roomNode,uint16 leadBps,uint256 nonce,uint64 expiry)`, signed by the client
  - `AcceptLead(bytes32 roomNode,address client,uint16 leadBps,uint256 nonce,uint64 expiry)`, signed by the lead
  - `SetEvaluator(uint256 jobId,address evaluator,uint256 nonce,uint64 expiry)`, signed by the client
  - `Credit(uint256 jobId,address steerer,uint32 points,uint256 nonce,uint64 expiry)`, signed by the evaluator
  - `Release(uint256 jobId,bool approve,uint256 nonce,uint64 expiry)`, signed by the evaluator
  - Domain: name `"Guildhall Escrow"`, version `"1"`, `chainId = sigChainId`, `verifyingContract`, `salt`. `GuildEscrow` constructor gains `uint256 sigChainId, bytes32 domainSalt`.
  - Solidity: `createJobBySig(CreateJobReq calldata req, bytes calldata clientSig, PermitSig calldata permit, bytes calldata leadSig, uint256 leadNonce, uint64 leadExpiry) returns (uint256 jobId)`; `setEvaluatorBySig(uint256 jobId, address evaluator, uint256 nonce, uint64 expiry, bytes calldata clientSig, uint256 leadNonce, uint64 leadExpiry, bytes calldata leadSig)`; `creditBySig(uint256 jobId, address steerer, uint32 points, uint256 nonce, uint64 expiry, bytes calldata sig)`; `releaseBySig(uint256 jobId, bool approve, uint256 nonce, uint64 expiry, bytes calldata sig)`. Errors `BadSig()`, `Expired()`, `NonceUsed()`. `usedNonce[signer][nonce]`.
  - TS (`packages/steer/src/escrow.ts`): `escrowDomain(verifyingContract: Address, salt: Hex, chainId = 11155111)`, `ESCROW_TYPES`, `TACHI_SALT = keccak256(toHex("tachi-signet"))`, `SEPOLIA_SALT`, types `CreateJobReq = { agentOwner: Address; evaluator: Address; amount: bigint; deadline: bigint; roomNode: Hex; leadBps: number; nonce: bigint; expiry: bigint }` and `PermitSig = { value: bigint; deadline: bigint; v: number; r: Hex; s: Hex }` (Solidity structs with the same fields), and `signCreateJob`, `signAcceptLead`, `signSetEvaluator`, `signCredit`, `signRelease`, each `(signer: WalletClient | LocalAccount, domain, msg) => Promise<Hex>`, plus matching `recover*` helpers for the server.

- [ ] **Step 1: Write the failing TS test** `escrow.test.ts`: sign each type with `privateKeyToAccount("0x01…01")` and recover the same address; fixed message → a fixed signature. Print `CreateJob` and `Credit` signatures for a fixed domain (`verifyingContract 0x00000000000000000000000000000000000000E5`, `TACHI_SALT`) as fixtures.
- [ ] **Step 2: Write failing Solidity tests** in `GuildEscrowSig.t.sol`: `test_createJobBySigLocksFunds` (client sig + permit + lead sig → job Open, escrow holds amount); `test_revert_createJobWithoutLeadAccept` (`BadSig`); `test_creditAndReleaseBySig` (same split as `test_approvePaysLeadFromOwnerShare`); `test_rejectBySig`; `test_setEvaluatorBySigNeedsNewLeadAccept`; `test_revert_nonceReplay` (`NonceUsed`); `test_revert_expired` (`Expired`); `test_revert_signatureFromWrongDomainSalt`; `test_tsFixtureRecovers` (the TS fixture signatures pasted as constants, deployed with `vm.etch`/`deployCodeTo` at `0x…E5`, recover the expected signer); `test_deployGasUnderTachiCap` (deploy in-test and assert `gasleft` delta `< 1_000_000`).
- [ ] **Step 3:** Run `npm test -w @guildhall/steer` and `forge test --mc GuildEscrowSig`. Expected: FAIL.
- [ ] **Step 4:** Implement both sides. Set `optimizer_runs = 1` in `foundry.toml`. If `test_deployGasUnderTachiCap` still fails, move the `*BySig` functions into `GuildEscrowRelay.sol`, which calls the escrow through `onlyRelay` twins of the direct functions (spec "Gas" fallback), and keep the same TS interfaces.
- [ ] **Step 5:** `forge test && npm test`. Expected: all pass.
- [ ] **Step 6:** Commit: `git commit -m "feat: EIP-712 escrow decisions relayable to Tachi, with TS signing twin"`

### Task 6: Room store: history, presence, applications, pending jobs, restart

**Files:**
- Create: `agent/src/store.ts`, `agent/src/targets.ts`, `agent/test/store.test.ts`, `agent/test/targets.test.ts`
- Modify: `agent/package.json` (`test` script as in Task 5)

**Interfaces:**
- Produces:
  - `listTargets(): Promise<string[]>` returns `src/demo/*.sol` relative paths; `isTarget(p: string): Promise<boolean>`
  - `type RoomEvent = { type: string; at: number; [k: string]: unknown }`
  - `type Application = { certName: string; wallet: Address; at: number; status: "pending" | "approved" | "declined" }`
  - `type PendingJob = { roomNode: Hex; room: string; req: CreateJobReq; clientSig: Hex; permit: PermitSig; leadAddress: Address; createdAt: number }`
  - `type RoomState = { name: string; jobId?: string; target?: string; paused: boolean; history: RoomEvent[]; applications: Application[]; pending?: PendingJob; presence: Address[] }`
  - `createStore(file: string, historyLimit = 500)`, returning `{ room(name): RoomState; push(name, e): RoomEvent; save(): Promise<void>; load(): Promise<void> }`; `presence` is not persisted

- [ ] **Step 1: Write failing tests:** `listTargets` includes `src/demo/VulnerableVault.sol` and `src/demo/SafeVault.sol`; `isTarget("src/GuildEscrow.sol")` false; `isTarget("src/demo/../GuildEscrow.sol")` false. Store: push 3 events → `history.length === 3`; the limit trims the oldest; **restart**: save, create a new store on the same file, load → history, applications and `pending` are equal and presence is empty.
- [ ] **Step 2:** `npm test -w @guildhall/agent`. Expected: FAIL.
- [ ] **Step 3:** Implement (write the JSON atomically: tmp file + rename). File path from `ROOM_STORE_FILE`, default `agent/rooms.json` (add it to `.gitignore`).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "feat(agent): persistent room store and demo-contract targets"`

### Task 7: ENS reads for membership and identity + server checks

**Files:**
- Modify: `packages/ens/src/index.ts`, `agent/src/server.ts`, `agent/src/audit.ts`
- Create: `packages/steer/src/room.ts`, `packages/ens/test/ens.test.ts`, `agent/test/server.test.ts`

**Interfaces:**
- Consumes: Task 1 `v2.ts`, Task 6 store.
- Produces:
  - `packages/ens`: `ROOM_KEYS` gains `target: "guild.target"`. `memberName(room: string, certName: string): string` (`alice.certified.guildhall.eth` → `alice.<room>`). `isMember(c, room, certName, wallet): Promise<boolean>` (the member name resolves to the wallet). `canApproveMembers(c, room, wallet): Promise<boolean>` (room owner, or holds the registrar role on the room registry). `primaryProfile(c, addr): Promise<{ name: string | null; avatar: string | null }>`. `cached` gains `.invalidate(key)`.
  - `packages/steer/src/room.ts`: `Apply(string room,string certName,uint256 nonce,uint64 expiry)`, `RoomControl(string room,string action,uint256 nonce,uint64 expiry)` with action `"pause" | "resume"` over the existing `STEER_DOMAIN(11155111)`; `ClientMsg` / `ServerEvent` unions listing every WS message in this plan.
  - Server: `GET /targets`; `GET /rooms/:name/state` (state minus nothing private); `POST /jobs` rejects `!isTarget(target)` with 400; WS `hello {address}` → presence; `apply` (signed) → application + event `apply.received`; `member.added {certName}` → invalidate caches, re-read `isMember`, mark the application approved, event `member.approved`; `control` (signed, client or evaluator only) → `paused` + event `agent.paused`/`agent.resumed`; `onSteer` additionally requires `isMember`.
  - `audit()` and `checkSteer()` take `waitIfPaused: () => Promise<void>`, awaited before each LLM call and each PoC run.

- [ ] **Step 1: Write failing tests** with a fake `PublicClient` (an object implementing `getEnsText`, `getEnsAddress`, `getEnsName`, `getEnsAvatar` from maps):
  - `memberName("demo.rooms.guildhall.eth", "alice.certified.guildhall.eth") === "alice.demo.rooms.guildhall.eth"`
  - `isMember` is true only when the member name resolves to that wallet.
  - Server (start on port 0 with injected fakes, then connect `ws`): a steer from a certified non-member → `steer.blocked` with reason `"not a member of this room"`. **Stale cache (Review Focus 1):** the same steerer is then minted (fake map updated) and `member.added` is sent → the next steer passes the membership check within the same second. A `control` pause signed by a random wallet is rejected; one signed by the client sets `paused` and the next PoC waits. `POST /jobs` with `src/GuildEscrow.sol` → 400.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Refactor `server.ts` to `createRoomServer(deps: { ens: PublicClient; store; relay: EscrowRelay; scores: ScoreWriter; now?: () => number })` so tests inject fakes; `server.ts` main wires the real ones. Until Task 8 lands, `relay` and `scores` are optional in `deps` (Task 8 makes them required).
- [ ] **Step 4:** Run the tests. Expected: PASS. `npm run typecheck` is clean.
- [ ] **Step 5:** Commit: `git commit -m "feat: room membership, applications, pause and catch-up state"`

### Task 8: Escrow relay, lead acceptance and score updates

**Files:**
- Create: `agent/src/relay.ts`, `agent/src/scores.ts`, `agent/test/relay.test.ts`
- Modify: `agent/src/server.ts`

**Interfaces:**
- Consumes: Task 2 SDK sequence, Task 5 types, Task 6 `PendingJob`.
- Produces:
  - `interface EscrowRelay { createJob(p: PendingJob, leadSig: Hex, leadNonce: bigint, leadExpiry: bigint): Promise<{ jobId: bigint; tx: string }>; setEvaluator(...): Promise<{ tx: string }>; credit(...): Promise<{ tx: string }>; release(...): Promise<{ tx: string }>; mint(to: Address, amount: bigint): Promise<{ tx: string }> }`; throws `RelayError { reason: "rpc" | "reverted" | "timeout"; tx?: string }`
  - `tachiRelay(env)` (real) and `fakeRelay(opts?: { fail?: RelayError["reason"] })` for tests
  - `interface ScoreWriter { add(certName: string, points: 1 | 2 | 3): Promise<number> }` (reads `guild.score`, writes score + points with the platform key on the `certified.guildhall.eth` resolver); `fakeScores()`
  - Routes: `POST /jobs/draft { room, req, clientSig, permit }` → verifies the client sig and target (from the room's `guild.target`), stores `pending`, event `lead.invited`. WS `lead.accept { leadSig, leadNonce, leadExpiry }` from the invited lead → relay → `jobId` → event `job.funded`, then starts `audit()`. WS `credit {sig…}` → relay → `scores.add` → events `steer.credited`, `score.updated`. WS `release {approve, sig…}` → relay → `job.approved` / `job.rejected`. WS `lead.change {...}` → relay `setEvaluator` → `lead.changed`.

- [ ] **Step 1: Write failing tests** with `fakeRelay` / `fakeScores`: a draft with a bad client sig → 400; draft → `lead.invited` → accept from a non-lead wallet rejected → accept from the lead → `job.funded` with `jobId`, `pending` cleared. Credit `3` → `scores.add("alice…", 3)` and `score.updated`. **Relay failure (Review Focus 2):** `fakeRelay({ fail: "reverted" })` → event `relay.failed { action: "createJob", reason: "reverted" }`, `pending` still present, and a second accept after the fail flag is cleared succeeds.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement `tachiRelay` with the Task 2 SDK sequence: poll `getEvmReceipt` up to 60 s → `timeout`; `status != 1` → `reverted`; decode `JobCreated` for `jobId`. `scores.ts` uses `setTextCalldata` from Task 1 with a viem wallet client on `DEPLOYER_KEY`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Manual: with `tachiRelay` and Task 2's deployed contracts, run `node --env-file=.env --import tsx scripts/spike/tachi.ts --e2e` (extend the spike: draft → accept → credit → release). Expected: four receipts with status 1.
- [ ] **Step 6:** Commit: `git commit -m "feat(agent): relay signed escrow decisions to Tachi and update scores"`

### Task 9: web/ scaffold, wallet and identity

**Files:**
- Create: `web/` (Next.js 15 App Router, TypeScript), `web/lib/config.ts`, `web/lib/wagmi.ts`, `web/lib/room-client.ts`, `web/components/Identity.tsx`, `web/components/ChainGuard.tsx`, `web/test/*.test.ts(x)` (vitest + testing-library)
- Modify: root `package.json` workspaces (`"web"`)

**Interfaces:**
- Produces:
  - `config`: `{ roomServer: string; escrow: Address; usd: Address; agentRegistry: Address; certParent: string; roomsParent: string }` from `NEXT_PUBLIC_*` (throws on start if any is missing)
  - `useRoom(name)`: fetches `/rooms/:name/state`, then opens the WS and appends events, with `{ state, send(msg: ClientMsg) }`
  - `<Identity address />`: primary name + avatar via `primaryProfile`, falling back to a short address
  - `<ChainGuard>`: wraps every action button; off Sepolia, it renders "Switch to Sepolia" (calls `switchChain(11155111)`) instead of the child
  - `useSigner()`: returns the typed-data signers from `@guildhall/steer`, bound to the wagmi wallet client; refuses (throws `WrongChain`) if the wallet's chain ≠ 11155111

- [ ] **Step 1: Write failing tests:** `<Identity>` with a mocked profile shows `alice.eth` and the avatar `img`; with none it shows `0x1234…abcd`. **Wrong chain (Review Focus 4):** `<ChainGuard>` with chain 1 renders the "Switch to Sepolia" button and not the child; `useSigner().signCredit` on chain 1 throws `WrongChain`.
- [ ] **Step 2:** `npm test -w web`. Expected: FAIL.
- [ ] **Step 3:** Implement. wagmi: Sepolia only, injected connector.
- [ ] **Step 4:** Tests pass; `npm run build -w web` succeeds.
- [ ] **Step 5:** Commit: `git commit -m "feat(web): Next.js app with wallet, ENS identity and chain guard"`

### Task 10: /register

**Files:**
- Create: `web/app/register/page.tsx`, `web/lib/register.ts`, `web/test/register.test.ts`
- Modify: `agent/src/server.ts` (`GET /certs/:address`, `POST /certs { certName, address }`, which verifies with `readCertification` before storing)

**Interfaces:**
- Produces: `labelError(label: string): string | null` (lowercase a–z, 0–9 and `-`, 3–32 characters); `checkAvailable(c, label): Promise<boolean>` (the name has no owner/address); `registerTxs(label, wallet, skills: string[]): { to; data }[]` (mint, set addr, set `guild.skills`, set `guild.score=0`, `guild.status=active`, via Task 1 builders, in the order the spike proved works; if the spike fell back, the mint step is `POST /certs/request` signed by the wallet).
- Page: connect → `<Identity>` → label (prefilled from the primary name's first label) + skills checkboxes (`security`, `defi`, `gas`) → `[Register]` sends the txs, then `POST /certs`, then shows "You're alice.certified.guildhall.eth, score 0".

- [ ] **Step 1: Write failing tests:** `labelError("Al")` → error; `labelError("alice")` → null. **Taken label (Review Focus 5):** with `checkAvailable` false, the page shows "alice.certified.guildhall.eth is taken" and `[Register]` is disabled, with no tx sent. `registerTxs` returns the txs in the expected order with `to` = the spike addresses.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Tests pass. Manual: register a second test wallet on Sepolia; `getEnsText(guild.score)` returns `0`.
- [ ] **Step 5:** Commit: `git commit -m "feat(web): steerer registration mints a certification name"`

### Task 11: / and /post

**Files:**
- Create: `web/app/page.tsx`, `web/app/post/page.tsx`, `web/lib/post.ts`, `web/test/post.test.ts`
- Modify: `agent/src/server.ts` (`GET /rooms` → open rooms with job status, for the home list; `GET /agents` → `AgentRegistered` logs from Tachi via `getEvmLogs`; `POST /faucet`)

**Interfaces:**
- Produces: `roomSlug(target: string, now: number): string` (e.g. `vulnerablevault-k3f9`); `roomTxs(slug, client, rules: { target; steer: string; split: string })` (subregistry for `<slug>.rooms.guildhall.eth` with client = admin + registrar, records `guild.view=public`, `guild.join=invite`, `guild.steer`, `guild.evaluate`, `guild.split`, `guild.target`, `guild.escrow`); `draftJob(...)` → `{ req, clientSig, permit }` via `useSigner`.
- Home: room cards (target, reward, status, client `<Identity>`) + `[Post a task]`.
- Post form: target (select from `GET /targets`), reward (tUSD, with a `[Get test tUSD]` faucet that mints via the relay), minimum skill + optional score floor (default 0), lead (an ENS name, resolved to an address and checked to hold a cert meeting the minimum, else an inline error), lead fee (default 5%, 0–10%), deadline (default 24 h) → sends the room txs → signs `CreateJob` + permit → `POST /jobs/draft` → redirects to the room ("Waiting for bob.eth to accept").
- The agent owner comes from `AgentRegistry` (read `AgentRegistered` logs via the room server `GET /agents`); one entry today, shown as a picker.

- [ ] **Step 1: Write failing tests:** `roomSlug` is deterministic for a fixed `now`; a lead without a matching cert → inline error and submit disabled; a lead equal to the client → "The lead can't be you"; `roomTxs` records include `guild.target=src/demo/VulnerableVault.sol`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement (add the faucet route `POST /faucet { address }`, relaying `TestUSD.mint` up to `FAUCET_CAP`).
- [ ] **Step 4:** Tests pass.
- [ ] **Step 5:** Commit: `git commit -m "feat(web): post a task, which creates the room name and drafts the escrow"`

### Task 12: /[room]: feed, catch-up, apply, steer, inbox, hand-off

**Files:**
- Create: `web/app/[room]/page.tsx`, `web/components/{Rules,RoleBadge,Presence,Feed,Playbook,SteerBox,Inbox,LeadControls}.tsx`, `web/lib/role.ts`, `web/test/room.test.tsx`
- Modify: `agent/src/server.ts` (`GET /playbook`)

**Interfaces:**
- Consumes: Tasks 7–9.
- Produces: `viewerRole(state, ens results, me): "client" | "lead" | "steerer" | "applicant" | "certified" | "visitor"`.
- Page: rules from `readRoom`; `<RoleBadge>`; `<Presence>` (an `<Identity>` per address); `<Feed>` renders `history`, then live events (proven findings in red); `<Playbook>` lessons with "taught by".
  - **visitor:** "Register to steer" → `/register`.
  - **certified:** `[Request to steer]` signs `Apply`.
  - **applicant:** "Waiting for approval".
  - **steerer:** `<SteerBox>` (builds the steer and sends `{type:"steer"}`, serializing bigints as `"<n>n"` the way the server parses them).
  - **client/lead:** `<Inbox>` with pending applications `[Approve]` (sends the member mint tx, then `member.added`) and `[Decline]`; lead invitation `[Accept]` (only the invited lead); proven steers `[Credit 1|2|3]` (evaluator only, preselected from severity); `[Approve payout]` / `[Reject]` (evaluator only); `[Pause]`/`[Resume]`.
  - **client only:** `<LeadControls>`: `[Hand decisions to bob.eth]` (grant the registrar role on the room registry), `[Take back]` (revoke), `[Change lead]` (new lead name → their accept → `lead.change`).

- [ ] **Step 1: Write failing tests** (feed a fake `useRoom` state): `viewerRole` covers each of the six roles; a visitor sees "Register to steer" and no steer box; history from the state renders before any live event (catch-up); a non-evaluator client sees no `[Approve payout]`; after `[Hand decisions…]`, the lead's view shows `[Approve]` on applications.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Tests pass; `npm run build -w web` succeeds.
- [ ] **Step 5:** Commit: `git commit -m "feat(web): live room with catch-up, apply, steer, decision inbox and hand-off"`

### Task 13: Seed, deploy, host, README

**Files:**
- Create: `scripts/seed.ts`, `agent/Dockerfile` (Node 22 + Foundry), `docs/DEPLOY.md`
- Modify: `README.md` (Quick start, architecture, ENS table with `rooms.guildhall.eth` and member names, explorer links), `.env.example` (all new variables)

**Interfaces:**
- Consumes: everything.

- [ ] **Step 1:** `scripts/seed.ts` (idempotent: skips what exists): subregistries for `certified.`, `rooms.`, `agents.guildhall.eth`; `audit.agents.guildhall.eth` with `alias`, `description`, `avatar`, `agent-context`, `agent-endpoint[a2a]` = the public room server URL, ENSIP-28 owned account, and ENSIP-25 `agent-registration[<ERC-7930 AgentRegistry on Tachi>][<agentId>]=1`; deploys TestUSD, GuildEscrow and AgentRegistry to Tachi via the relay key (salt `TACHI_SALT`) and registers the agent; prints all addresses for `.env` / `NEXT_PUBLIC_*`.
- [ ] **Step 2:** Run `node --env-file=.env --import tsx scripts/seed.ts` twice. Expected: the second run prints only "exists" lines.
- [ ] **Step 3:** Deploy the room server container (public `wss://` URL) and `web/` on Vercel; set the env.
- [ ] **Step 4:** Commit: `git commit -m "chore: seed ENS tree and Tachi contracts, deploy docs"`

### Task 14: End-to-end on the live URL

- [ ] **Step 1:** With three browser wallets (client, lead, steerer), on the live URL: register the lead and steerer → client posts VulnerableVault, lead `bob` 5% → lead accepts → `job.funded` → steerer applies → client hands off → lead approves → steerer sends "check withdraw() for reentrancy" → `steer.confirmed` + `finding.proven` → lead credits 3 → steerer's `guild.score` reads 3 on Sepolia → lead approves the payout → balances match the Task 4 split. Reload the room mid-job: the feed catches up.
- [ ] **Step 2:** Record tx hashes and ENS names in `README.md` under the prize checklist; tick the ENS and Tachi items that are met.
- [ ] **Step 3:** Commit: `git commit -m "docs: live demo walkthrough with tx links"`
