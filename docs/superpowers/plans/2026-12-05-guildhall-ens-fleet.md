# ENS agents that pay, report and evolve — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ENS tells clients how to pay each agent (ENSIP-31), each agent writes its own track record under EAC limits, and an operator-run fleet job spawns children of well-rated agents and retires badly rated ones, shown on a /fleet page with each agent's teachers.

**Architecture:** `@guildhall/ens` gains the record formats (payment preference, agent keys, setter-role grants, agent profile read). The room server gets per-agent playbooks, a per-agent key store, escrow terms, ENS-driven filtering, agent-written records and `GET /fleet`. Scripts share Tachi/ENS provisioning helpers; `seed` moves generation 1 onto its own resolver and `npm run fleet` spawns/retires. Web reads it all: post form (payment preference, split from chain) and `/fleet`.

**Tech Stack:** TypeScript, viem, node:test (packages, agent), vitest (web), Next.js 15, Tachi SDK, ENSv2 on Sepolia.

**Spec:** `docs/superpowers/specs/2026-12-05-guildhall-ens-fleet-design.md`

## Global Constraints

- Keys are testnet only; never printed, logged or committed. The agent key store and per-agent playbooks are git-ignored files (`agent/agent-keys.json`, `agent/playbooks/`); the key store is written with mode `0o600`.
- No hard-coded agents, addresses, splits or tokens in `web/`: everything comes from the room server, ENS or env config.
- Scripts are idempotent: a re-run with nothing new to do spends nothing; every on-chain step prints `exists:` or `done:` like `scripts/seed.ts`.
- ENSv2 Sepolia deployed resolver impl `0x115eb53f0c60696633855f90b138178fb40b2b2c`: per-key text roles via `grantSetterRoles(bytes setter, address account)` where `setter = setText(bytes,string,string)` calldata for that key (name `0x`, value `""`); `decodeSetter(bytes) → (bytes arg, uint256 resource, uint256 roleBitmap)`. Roles are per key across every name on that resolver, so every agent has its own resolver. ≤ 15 holders per role per resource.
- Tachi: 1,000,000 gas cap per call; EIP-712 domains use chainId 11155111 + `TACHI_SALT`; an agent key's Tachi address is its even-Y (BIP-340) form, so every agent key is stored **already normalised to even Y** and its EVM address is the same on Sepolia and Tachi.
- Fleet thresholds: at least **2** ratings; spawn when average ≥ **+50** and the agent has no child yet (retired children count; one child per parent, ever); retire when average **< 0**. Average = `scoreSum / jobs` from `AgentRegistry.agents(id)`.
- Agent self-reported text keys (the only ones its key may write): `guild.jobs`, `guild.findings`, `guild.rating`. Fleet/static keys written by the deployer: `guild.parent`, `guild.generation`, `guild.status` (`active` | `retired`), `guild.capability`, plus alias, description, avatar, class, agent-context, ENSIP-25, ENSIP-28, ENSIP-31.
- ENSIP-31: data record `payment-preference` = concatenated ERC-7930 v1 interoperable addresses; a record that does not parse completely is ignored as a whole (treated as "no preference").
- A retired agent finishes jobs already created and drafts already posted; it is hidden from `GET /agents`, the post form, and new drafts.
- Existing tests keep passing (`npm test`, `npm run typecheck`); commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. An ENS read fails (RPC error) while checking an agent's status → the agent stays listed (never hidden by an outage); while checking its payment preference at posting → the server answers 502 "could not read the agent's ENS payment preferences" and the form shows that and does not post. (Task 4, Task 9)
2. A malformed `payment-preference` (wrong version, truncated entry, trailing bytes) → ignored as a whole → posting refused with "<agent> does not list tUSD on Tachi in its ENS payment preferences". (Task 1, Task 4)
3. An agent with no key in the key store (other operator, legacy) → its jobs run normally; the records step broadcasts `agent.records.failed { reason: "no key for <name>" }` and nothing crashes. (Task 5)
4. `npm run fleet` crashed mid-spawn (child key saved, maybe registered on Tachi, ENS not finished) → the next run resumes that child under the same name and key; no second key, no second registration. (Task 3, Task 8)
5. Two ratings for one agent land close together → its `guild.rating` writes run in order and the last written value reflects both ratings (fresh reputation read per write). (Task 5)

---

### Task 1: ENS record formats in `@guildhall/ens`

**Files:**
- Create: `packages/ens/src/payment.ts`, `packages/ens/src/agent-profile.ts`
- Modify: `packages/ens/src/v2.ts` (resolver ABI + data/setter helpers), `packages/ens/src/index.ts` (extend `AGENT_KEYS`, re-export new modules)
- Test: `packages/ens/test/payment.test.ts`, `packages/ens/test/agent-profile.test.ts`

**Interfaces:**
- Produces:
  - `PAYMENT_PREFERENCE_KEY = "payment-preference"`
  - `type PaymentOption = { chainId: bigint; token: Address }`
  - `encodePaymentPreference(opts: PaymentOption[]): Hex` (concatenated `erc7930(chainId, token)`)
  - `parsePaymentPreference(data: Hex): PaymentOption[] | null` (null = invalid or empty; only CAIP-350 `eip155` entries with 20-byte addresses are valid; any other chain type, bad version, length overrun or trailing bytes → null)
  - `acceptsToken(opts: PaymentOption[] | null, chainId: number | bigint, token: Address): boolean`
  - `AGENT_KEYS` gains `parent: "guild.parent"`, `generation: "guild.generation"`, `status: "guild.status"`, `capability: "guild.capability"`, `jobs: "guild.jobs"`, `findings: "guild.findings"`, `rating: "guild.rating"`; `AGENT_SELF_KEYS = ["guild.jobs", "guild.findings", "guild.rating"] as const`
  - v2.ts: `resolverAbi` gains `setData`, `grantSetterRoles`, `decodeSetter`, `hasRoles`, `multicall(bytes[])`; `readDataFrom(resolver, name, key, client?): Promise<Hex>` (ENSIP-10 `resolve(dns, data(node,key))`, like `readTextFrom`); `setDataCalldata(resolver, name, key, value: Hex): Call`; `textSetter(key: string): Hex` (setText calldata with name `0x`, value `""`); `grantTextSetterCalldata(resolver, key, account): Call`; `canSetText(resolver, key, account, client?): Promise<boolean>` (decodeSetter → hasRoles(resource, ROLE_SET_TEXT, account)); `setResolverCalldata(registry, label, resolver): Call`
  - agent-profile.ts: `type AgentStatus = "active" | "retired"`; `type AgentProfile = { name: string; resolver: Address | null; parent: string | null; generation: number; status: AgentStatus; capability: string | null; jobs: number | null; findings: number | null; rating: number | null; payment: PaymentOption[] | null }`; `readAgentProfile(client: PublicClient, name: string): Promise<AgentProfile>` (no resolver → defaults: generation 1, status active, nulls; status is `retired` only when the record equals `retired`; generation defaults to 1 when absent or not a positive integer; numeric self keys parse with `Number`, non-finite → null). Throws on RPC failure.

- [ ] **Step 1: Write the failing tests**

`payment.test.ts`:
```ts
const TUSD = "0x1111111111111111111111111111111111111111";
test("round-trips one Tachi tUSD option", () => {
  const hex = encodePaymentPreference([{ chainId: 0x54434849n, token: TUSD }]);
  assert.equal(hex, erc7930(0x54434849, TUSD));
  assert.deepEqual(parsePaymentPreference(hex), [{ chainId: 0x54434849n, token: getAddress(TUSD) }]);
});
test("two concatenated options parse in order", ...); // Tachi then Sepolia (11155111)
test("malformed records are ignored as a whole", () => {
  const good = encodePaymentPreference([{ chainId: 0x54434849n, token: TUSD }]);
  for (const bad of [good.slice(0, -2), `${good}00`, `0x0002${good.slice(6)}`, "0x"]) assert.equal(parsePaymentPreference(bad as Hex), null);
});
test("acceptsToken matches chain and token case-insensitively; false for null", ...);
```
`agent-profile.test.ts`: a fake `PublicClient` whose `readContract` answers `findParentRegistry`, `getResolver`, and `resolve` for text/data by key (pattern of `packages/ens/test/ens.test.ts`):
```ts
test("reads fleet, self-reported and payment records", async () => { /* expect { parent: "audit.agents.guildhall.eth", generation: 2, status: "active", capability: "security-review", jobs: 3, findings: 4, rating: 75, payment: [{chainId: 0x54434849n, token}] } */ });
test("missing records default to generation 1, active, nulls", ...);
test("status is retired only for the exact value 'retired'", ...); // "Retired " → active
test("textSetter encodes setText('0x', key, '')", () => assert.equal(textSetter("guild.jobs"), encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: ["0x", "guild.jobs", ""] })));
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm test -w packages/ens`
Expected: FAIL (modules / exports missing)

- [ ] **Step 3: Implement the interfaces above**

- [ ] **Step 4: Run to verify they pass**

Run: `npm test -w packages/ens && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit** — `feat(ens): ENSIP-31 payment preference, agent fleet keys, per-key setter grants, agent profile read`

---

### Task 2: Per-agent playbooks and the agent key store

**Files:**
- Modify: `agent/src/playbook.ts`, `.gitignore` (add `agent/agent-keys.json`, `agent/playbooks/`)
- Create: `agent/src/agent-keys.ts`
- Test: `agent/test/playbook.test.ts`, `agent/test/agent-keys.test.ts`

**Interfaces:**
- Produces (playbook.ts):
  - `Lesson` gains `inheritedFrom?: string` (the parent agent's ENS name it was copied from)
  - `PLAYBOOK_DIR` = `process.env.PLAYBOOK_DIR ?? agent/playbooks`; a named agent's file is `<PLAYBOOK_DIR>/<ensName>.json`; with no name, the legacy `PLAYBOOK_FILE` (unchanged behaviour)
  - `loadPlaybook(agent?: string): Promise<Lesson[]>`, `addLesson(l, agent?: string)`, `recordHit(id, agent?: string)`, `playbookHash(agent?: string)`
  - `copyPlaybook(from: string, to: string): Promise<number>` — writes `to`'s file only if it does not exist; every lesson keeps rule, learnedFrom, jobId, pocFile, status, hits, and gets `inheritedFrom: from`; returns the count copied
  - `type Teacher = { certName: string; lessons: number; inherited: number }`; `teachersOf(book: Lesson[]): Teacher[]` — grouped by `learnedFrom`, `inherited` = lessons with `inheritedFrom`, sorted by `lessons` desc then name
- Produces (agent-keys.ts):
  - `AGENT_KEYS_FILE` = `process.env.AGENT_KEYS_FILE ?? agent/agent-keys.json`
  - `type AgentKeyEntry = { key: Hex; parent?: string; generation: number }`; `type AgentKeyStore = Record<string /* ensName */, AgentKeyEntry>`
  - `evenY(key: Hex): Hex` — `key` if its public key has even Y, else `n − key` (32-byte hex)
  - `newAgentKey(): Hex` — random, already even-Y
  - `loadAgentKeys(file = AGENT_KEYS_FILE): Promise<AgentKeyStore>` (missing file → `{}`); `saveAgentKey(name, entry, file = AGENT_KEYS_FILE): Promise<void>` (merge, write with mode 0o600, refuses to overwrite a different key for an existing name)
  - `agentAddress(key: Hex): Address`

- [ ] **Step 1: Write the failing tests**
```ts
test("named playbooks are separate files; no name uses the legacy file", ...); // PLAYBOOK_DIR/PLAYBOOK_FILE set to a tmp dir before import
test("copyPlaybook marks inherited lessons and never overwrites", async () => { /* 2 lessons copied, inheritedFrom = parent; second copy returns 0 and leaves the file */ });
test("teachersOf groups by steerer and counts inherited", () => assert.deepEqual(teachersOf(book), [{ certName: "alice.certified.guildhall.eth", lessons: 2, inherited: 1 }, { certName: "bob.certified.guildhall.eth", lessons: 1, inherited: 0 }]));
test("evenY returns n-key for an odd-Y key and the same address on both forms' even point", ...); // schnorr x-only pubkey of evenY(k) === x of k; secp256k1 point of evenY(k) has even y
test("newAgentKey is even-Y", ...);
test("saveAgentKey writes 0600, merges, and refuses a different key for an existing name", ...);
```

- [ ] **Step 2: Run to verify they fail** — `npm test -w agent` → FAIL

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run to verify they pass** — `npm test -w agent && npm run typecheck` → PASS

- [ ] **Step 5: Commit** — `feat(agent): per-agent playbooks with inherited lessons and teachers; even-Y agent key store`

---

### Task 3: Fleet planner (pure)

**Files:**
- Create: `agent/src/fleet.ts`
- Test: `agent/test/fleet.test.ts`

**Interfaces:**
- Produces:
  - `FLEET = { minRatings: 2, spawnAvg: 50, retireBelow: 0 } as const`
  - `type FleetMember = { agentId: bigint; ensName: string; owner: Address; capability: string; generation: number; parent: string | null; status: "active" | "retired"; jobs: number; scoreSum: number }`
  - `type PendingChild = { ensName: string; parent: string; generation: number }` (from the key store: a child whose key exists but which is not yet a registered, fully named member)
  - `type FleetAction = { kind: "spawn"; parent: FleetMember; child: string; generation: number; resume: boolean } | { kind: "retire"; agent: FleetMember }`
  - `childName(parentName: string, generation: number, taken: Set<string>): string` — base = parent's first label with a trailing `-g<digits>` removed; `<base>-g<generation>.<rest of parent name>`; if taken, `<base>-g<generation>-2`, `-3`, …
  - `planFleet(members: FleetMember[], pending: PendingChild[]): FleetAction[]` — per active member, in agentId order: retire if `jobs ≥ 2 && scoreSum / jobs < 0`; else spawn if `jobs ≥ 2 && scoreSum / jobs ≥ 50` and no member or pending child has `parent === ensName`. A pending child yields a spawn action for its parent with `resume: true` and the stored name/generation (even if the parent no longer qualifies). Child generation = parent's + 1.

- [ ] **Step 1: Write the failing tests**
```ts
test("spawns at exactly +50 with 2 ratings; not with 1 rating", ...);
test("retires below 0; average exactly 0 stays", ...);
test("one child per parent, ever: a retired child blocks a second spawn", ...);
test("retired members get no action", ...);
test("a pending child resumes under its stored name", () => assert.deepEqual(planFleet([gen1Low], [{ ensName: "audit-g2.agents.guildhall.eth", parent: gen1Low.ensName, generation: 2 }]), [{ kind: "spawn", parent: gen1Low, child: "audit-g2.agents.guildhall.eth", generation: 2, resume: true }]));
test("childName strips -gN and avoids taken names", () => { assert.equal(childName("audit.agents.guildhall.eth", 2, new Set()), "audit-g2.agents.guildhall.eth"); assert.equal(childName("audit-g2.agents.guildhall.eth", 3, new Set()), "audit-g3.agents.guildhall.eth"); assert.equal(childName("audit.agents.guildhall.eth", 2, new Set(["audit-g2.agents.guildhall.eth"])), "audit-g2-2.agents.guildhall.eth"); });
```

- [ ] **Step 2: Run to verify they fail** — `npm test -w agent` → FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run to verify they pass** — `npm test -w agent` → PASS
- [ ] **Step 5: Commit** — `feat(agent): fleet planner (spawn at avg >= +50, retire below 0, one child per parent, resume)`

---

### Task 4: Room server — escrow terms, agent-aware drafts, retired filtering, per-agent playbooks

**Files:**
- Modify: `agent/src/relay.ts` (EscrowRelay + fakeRelay), `agent/src/tachi-relay.ts`, `agent/src/room-server.ts`, `agent/src/store.ts`, `agent/src/audit.ts`, `agent/src/server.ts`
- Test: `agent/test/server.test.ts`, `agent/test/tachi-relay.test.ts`

**Interfaces:**
- Consumes: Task 1 `readAgentProfile`, `acceptsToken`, `TACHI_CHAIN_ID`; Task 2 `loadPlaybook/addLesson(…, agent)`
- Produces:
  - `EscrowRelay.terms(): Promise<{ token: Address; platformBps: number; steererBps: number }>` — tachiRelay reads `escrow().token/platformBps/steererBps` once and caches; fakeRelay returns configurable values (default token `0x…0dEaD`-style test address set in the fake, 1000, 3000)
  - `RoomServerDeps.profiles?: (ensName: string) => Promise<AgentProfile>` — default `readAgentProfile(ens, name)` cached ≤ 30 s (`cached` from `@guildhall/ens`)
  - `RoomState.agentName?: string` and `FinishedJob.agentName?: string` (set from the registry entry whose owner is the draft's `agentOwner`)
  - `AgentRunner.audit(jobId, target, emit, waitIfPaused, agentName?: string)`, `checkSteer(…, waitIfPaused, agentName?: string)`, `addLesson(l, agentName?: string)` — the room's `agentName` is passed; `audit()`/`checkSteer()` load that agent's playbook
  - `GET /escrow/terms` → `{ token, platformBps, steererBps }` (503 without relay)
  - `GET /agents[?capability=]` omits agents whose profile status is `retired`; a profile read that fails keeps the agent
  - `GET /playbook?agent=<ensName>` → that agent's lessons (shape unchanged); no param → legacy behaviour
  - `POST /jobs/draft` additionally, after the signature checks: finds the registry entry with owner = `req.agentOwner` (400 "agentOwner is not a registered agent"); its profile status `retired` → 400 "<name> is retired and takes no new jobs"; payment: `acceptsToken(profile.payment, TACHI_CHAIN_ID, terms.token)` false → 400 "<name> does not list tUSD on Tachi in its ENS payment preferences"; profile read failure → 502 "could not read the agent's ENS payment preferences". The draft is read with a fresh (uncached) profile. Without `deps.agents` (tests, ALLOW_FAKE runs) the agent checks are skipped and `agentName` stays unset, so existing draft tests keep passing; the payment check needs `deps.relay` for terms and is skipped without it.

- [ ] **Step 1: Write the failing tests** (server.test.ts, existing fake deps pattern; `profiles` injected)
```ts
test("GET /agents hides retired agents and keeps agents whose profile read fails", ...);
test("GET /escrow/terms returns the relay's token and bps", ...);
test("draft refused when the agent's payment preference lacks the escrow token", ...); // 400, message names the agent
test("draft refused when the payment preference is unreadable (502) or the agent is retired (400)", ...);
test("draft accepted when tUSD on Tachi is listed; room records agentName", ...);
test("a funded job runs with its agent's playbook and its proven steer lands in that playbook", ...); // fake runner records agentName args
test("GET /playbook?agent= returns that agent's lessons", ...);
```
tachi-relay.test.ts: `terms()` reads the three views once (second call makes no evmCall).

- [ ] **Step 2: Run to verify they fail** — `npm test -w agent` → FAIL
- [ ] **Step 3: Implement** (document the new routes in the room-server.ts header comment)
- [ ] **Step 4: Run to verify they pass** — `npm test -w agent && npm run typecheck` → PASS
- [ ] **Step 5: Commit** — `feat(agent): ENS payment preferences gate drafts; retired agents hidden; per-agent playbooks; escrow terms route`

---

### Task 5: Agents write their own ENS records

**Files:**
- Create: `agent/src/agent-records.ts`
- Modify: `agent/src/room-server.ts`, `agent/src/server.ts`, `agent/src/config.ts` (document `AGENT_KEYS_FILE`; optional, not in `DEPS`), `packages/steer/src/room.ts` (two events)
- Test: `agent/test/agent-records.test.ts`, `agent/test/server.test.ts`

**Interfaces:**
- Consumes: Task 1 `AGENT_SELF_KEYS`, `nameResolver`, `readTextFrom`, `setTextCalldata`; Task 2 `loadAgentKeys`, `agentAddress`
- Produces:
  - `interface AgentRecordWriter { hasKey(ensName: string): boolean; read(ensName: string, key: string): Promise<string>; write(ensName: string, records: [key: string, value: string][]): Promise<string[] /* tx hashes */> }`
  - `ensAgentRecords(o: { client: PublicClient; keys: AgentKeyStore; rpcUrl?: string }): AgentRecordWriter` — sends each `setText` from that agent's own key (viem wallet on Sepolia) to the resolver its name points at, waits for success; throws before sending if a key is not in `AGENT_SELF_KEYS` or the agent has no key; one queue per agent so writes never interleave
  - `fakeAgentRecords(keys?: string[]): AgentRecordWriter & { writes: [string, [string, string][]][]; values: Map<string, string>; fail?: string }`
  - `RoomServerDeps.agentRecords?: AgentRecordWriter` (server.ts: built from `AGENT_KEYS_FILE` when the file has entries; otherwise absent and logged)
  - Events: `agent.records { agent: string; records: Record<string, string>; txs: string[] }`, `agent.records.failed { agent: string; reason: string }`
  - After a successful release (approve or reject) for a room with `agentName`: `guild.jobs` = current + 1; `guild.findings` = current + this job's proven findings without `duplicateOf` (current read via `read`, empty → 0). After a relayed feedback: `guild.rating` = `Math.round(scoreSum / jobs)` from a fresh `relay.reputation(agentId)` read inside the agent's queue. No writer → `agent.records.failed { reason: "unavailable" }`; no key → `reason: "no key for <name>"`; write error → its message. Never blocks or fails the release/feedback reply.

- [ ] **Step 1: Write the failing tests**
```ts
// agent-records.test.ts
test("write refuses a key outside guild.jobs/findings/rating without sending", ...);
test("write refuses an agent with no key", ...);
// server.test.ts
test("after release the agent writes guild.jobs +1 and guild.findings + proven (non-duplicate) findings", ...);
test("after feedback the agent writes guild.rating from a fresh reputation read", ...);
test("two ratings in a row: writes ordered, last guild.rating reflects both", ...); // fake reputation changes between calls
test("no key: agent.records.failed names the agent, release still succeeds", ...);
```

- [ ] **Step 2: Run to verify they fail** — `npm test -w agent` → FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run to verify they pass** — `npm test -w agent && npm test -w packages/steer && npm run typecheck` → PASS
- [ ] **Step 5: Commit** — `feat(agent): agents write guild.jobs, guild.findings and guild.rating with their own keys`

---

### Task 6: `GET /fleet`

**Files:**
- Modify: `agent/src/room-server.ts`
- Test: `agent/test/server.test.ts`

**Interfaces:**
- Consumes: Task 1 profiles, Task 2 `loadPlaybook(name)`, `teachersOf`, reputation cache (`withReputation`)
- Produces: `GET /fleet` → `FleetEntry[]` sorted by generation then agentId:
  `{ agentId: bigint; ensName: string; owner: Address; capability: string; generation: number; parent: string | null; status: "active" | "retired" | "unknown"; jobs?: number; scoreSum?: number; selfReported: { jobs: number | null; findings: number | null; rating: number | null }; payment: { chainId: bigint; token: Address }[] | null; resolver: Address | null; teachers: Teacher[] }`.
  A profile read failure gives `status: "unknown"` with nulls (the entry is still listed). `[]` without a registry; 502 when the registry read fails.

- [ ] **Step 1: Write the failing tests**
```ts
test("GET /fleet joins registry, ENS profile, reputation and teachers", ...); // parent/child pair; child teachers inherited count
test("GET /fleet lists an agent whose profile read fails as status unknown", ...);
```
- [ ] **Step 2: Run to verify they fail** — FAIL
- [ ] **Step 3: Implement** (header comment updated)
- [ ] **Step 4: Run to verify they pass** — `npm test -w agent` → PASS
- [ ] **Step 5: Commit** — `feat(agent): GET /fleet with ENS tree, ratings, self-reported records and teachers`

---

### Task 7: Shared provisioning helpers; seed moves generation 1 to its own resolver

**Files:**
- Create: `scripts/lib/tachi-tx.ts` (moved out of seed: `tachiKey`, `sats`, `sendEvm`, `view`, `hasCode`, artifact helpers; same behaviour), `scripts/lib/agent-name.ts`
- Modify: `scripts/seed.ts`, `.env.example` (`AGENT_KEYS_FILE`, `PLAYBOOK_DIR`), `docs/DEPLOY.md`

**Interfaces:**
- Produces (agent-name.ts):
  - `AGENT_ETH_TOPUP = parseEther("0.002")`, `AGENT_ETH_MIN = parseEther("0.001")`
  - `agentResolverAddress(d: Deployer, agent: Address): Promise<Address>` = `predictProxy(deployer, resolverSalt(agent))`
  - `ownedAccountRecords(name: string, agentKey: Hex): Promise<[key: string, value: Hex][]>` — the three ENSIP-28 data records with the consent signed by the agent key (moved from seed; same type-hash guard, `CONSENT_EXPIRES_AT`)
  - `provisionAgentName(d: Deployer, o: { name: string; agentKey: Hex; agentsRegistry: Address; texts: [string, string][]; datas: [string, Hex][] }): Promise<void>` — idempotent, in this order: (1) deploy the agent's resolver from the deployer with grants `[{ deployer, ALL_ROLES }]` if missing; (2) write each text/data on it when different; (3) `grantTextSetterCalldata` for each of `AGENT_SELF_KEYS` to the agent address when `canSetText` is false; (4) mint the label to the deployer with `OWNER_ROLES` and this resolver if unregistered, else `setResolver` when it points elsewhere; (5) send the agent address `AGENT_ETH_TOPUP` when its balance is below `AGENT_ETH_MIN`. Records are written before the name points at the resolver, so the name never resolves empty.
  - `agentTexts(o: { name; capability; generation; parent: string | null; status: "active"; registration: [key: string, value: string] }): [string, string][]` — alias, description, avatar, class, agent-context (moved from seed; children get alias `Guildhall Audit Agent (gen N)`), `guild.capability`, `guild.generation`, `guild.status`, `guild.parent` (omitted for gen 1), the ENSIP-25 pair, and `agent-endpoint[a2a]` when `PUBLIC_ROOM_SERVER_URL` is set
  - `paymentPreferenceRecord(usd: Address): [string, Hex]` = `[PAYMENT_PREFERENCE_KEY, encodePaymentPreference([{ chainId: BigInt(TACHI_CHAIN_ID), token: usd }])]`
- seed.ts changes: generation 1's key = `evenY(AGENT_OWNER_KEY)` saved to the key store as `{ generation: 1 }` (its address must equal `AGENT_OWNER_TACHI_ADDRESS`, else throw); copy `agent/playbook.json` to `PLAYBOOK_DIR/audit.agents.guildhall.eth.json` when the latter is missing; `provisionAgentName` for `audit.agents.guildhall.eth` with `agentTexts` + `ownedAccountRecords` + `paymentPreferenceRecord(USD_ADDRESS)`. The guild.split record for rooms is no longer the seed's concern. The old records on the platform resolver are left in place (the name no longer points there).

- [ ] **Step 1: Move the Tachi helpers into `scripts/lib/tachi-tx.ts` without behaviour change; seed imports them**
- [ ] **Step 2: Verify** — `npm run typecheck` → PASS
- [ ] **Step 3: Implement `scripts/lib/agent-name.ts` and the seed changes above**
- [ ] **Step 4: Verify** — `npm run typecheck && npm test` → PASS (the live seed runs in the controller's live step, not here)
- [ ] **Step 5: Commit** — `feat(seed): generation 1 on its own resolver with payment preference, fleet records and agent-key text grants`

---

### Task 8: `npm run fleet`

**Files:**
- Create: `scripts/fleet.ts`
- Modify: `package.json` (`"fleet": "node --env-file=.env --import tsx scripts/fleet.ts"`)

**Interfaces:**
- Consumes: Task 3 `planFleet`, `childName`; Task 2 key store + `copyPlaybook`; Task 7 helpers; `agentDirectory`; `AgentRegistry.agents(id)` view
- Behaviour:
  1. Read registry members (logs) and, per member, its ENS profile and `agents(id)` reputation; members are the agents whose name ends in `.agents.guildhall.eth`. Pending children = key store entries with a `parent` whose name is not yet a registered member with an ENSIP-25 record.
  2. `planFleet` → print each action (`spawn <child> (gen N) from <parent>: avg A over J ratings` / `retire <agent>: avg A over J ratings`); `--dry-run` stops here; no actions → `nothing to do` and exit 0 without sending anything.
  3. Budget guard before any spawn: deployer Sepolia balance ≥ `0.01` ETH and relay ≥ `10_000` sats, else throw naming the shortfall.
  4. Spawn (each step skipped when already done): new key via `newAgentKey()` unless the pending entry has one, saved to the key store **first** (`{ key, parent, generation }`); `copyPlaybook(parent, child)`; fund the child's Tachi key with `2_000` sats from the relay key (as seed funds the owner); the child key registers `(namehash(child), child, parent.capability, PUBLIC_ROOM_SERVER_URL ?? "")` on AgentRegistry unless a registration with that owner and node exists; `provisionAgentName` with `agentTexts({ generation, parent: parent.ensName, status: "active", registration: [agentRegistrationKey(...), "1"] })`, `ownedAccountRecords`, `paymentPreferenceRecord`.
  5. Retire: deployer `setText(guild.status, "retired")` on the agent's resolver.
  6. Print every tx (Tachi hashes and Sepolia hashes) and the deployer/relay balances spent.

- [ ] **Step 1: Implement**
- [ ] **Step 2: Verify** — `npm run typecheck` → PASS; `npm run fleet -- --dry-run` against the live env prints a plan and sends nothing (controller runs this in the live step if the implementer has no env)
- [ ] **Step 3: Commit** — `feat(scripts): npm run fleet spawns and retires agents from on-chain ratings (idempotent, --dry-run, budget guard)`

---

### Task 9: Post form — ENS payment preference and the split from chain

**Files:**
- Modify: `web/lib/post.ts`, `web/app/post/page.tsx`
- Test: `web/test/post.test.tsx`

**Interfaces:**
- Consumes: Task 1 `readAgentProfile`/`acceptsToken`, `TACHI_CHAIN_ID`; Task 4 `GET /escrow/terms`
- Produces:
  - `SPLIT` constant removed; `type EscrowTerms = { token: Address; platformBps: number; steererBps: number }`; `fetchEscrowTerms(): Promise<EscrowTerms>`; `splitRecord(t: EscrowTerms): string` → `"owner=60,steerers=30,platform=10"` for 1000/3000 (owner = 100 − the other two, whole percent); `splitText(t: EscrowTerms, leadFeePct: number): string` → `"Agent owner 60% (the lead's 5% fee comes out of it) · steerers 30% · platform 10%"`
  - Post page: shows the split line from terms; for the chosen agent reads its ENS profile with `browserEnsClient()` and shows `Paid in tUSD on Tachi — from <agent>'s ENS payment preferences` when `acceptsToken(payment, TACHI_CHAIN_ID, config.usd)`; otherwise an alert `<agent> does not list tUSD on Tachi in its ENS payment preferences` and Post disabled; while reading, Post disabled; read failure → alert `Could not read <agent>'s ENS payment preferences` and Post disabled; terms failure → load error, Post disabled. The room's `guild.split` record uses `splitRecord(terms)`.

- [ ] **Step 1: Write the failing tests** (post.test.tsx mocks; ENS profile read mocked at the module boundary)
```ts
test("splitRecord and splitText come from escrow bps", () => { expect(splitRecord({ token, platformBps: 1000, steererBps: 3000 })).toBe("owner=60,steerers=30,platform=10"); expect(splitRecord({ token, platformBps: 500, steererBps: 2500 })).toBe("owner=70,steerers=25,platform=5"); });
test("shows the ENS payment line when the agent lists tUSD on Tachi", ...);
test("blocks posting when the agent's payment preference lacks tUSD", ...);
test("blocks posting when the payment preference can't be read", ...);
test("the room's guild.split record is built from the escrow terms", ...); // roomTxs receives splitRecord(terms)
```
- [ ] **Step 2: Run to verify they fail** — `npm test -w web` → FAIL
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run to verify they pass** — `npm test -w web && npm run typecheck` → PASS
- [ ] **Step 5: Commit** — `feat(web): post form reads the agent's ENS payment preference; split comes from the escrow`

---

### Task 10: `/fleet` page

**Files:**
- Create: `web/app/fleet/page.tsx`, `web/app/fleet/page.module.css`
- Modify: `web/lib/post.ts` (`FleetEntry` type + `fetchFleet()`), `web/components/site/SiteHeader.tsx` (nav item `{ href: "/fleet", label: "Fleet" }` after Tasks)
- Test: `web/test/fleet.test.tsx`

**Interfaces:**
- Consumes: Task 6 `GET /fleet`; `explorers()`; site visual system (`globals.css` tokens, SiteHeader/SiteFooter as on `/tasks`)
- Produces: the tree as nested lists by `parent` (roots = `parent === null` or a parent not in the list). Each agent card: ENS name (link to `https://sepolia.app.ens.domains/<name>`), `gen N`, status (retired greyed with the word "Retired"; unknown shows "status unavailable"), capability, rating `avg ±A · J ratings` (or "no ratings yet"), self-reported jobs/findings/rating labelled "reported by the agent on ENS", payment line `Paid in tUSD on Tachi` when the payment list has the Tachi chain, owner link to the Tachi explorer address page, and **Teachers**: each `certName · N lessons` with `(K inherited)` when K > 0, or "No lessons yet". Loading and error states like `/tasks`.

- [ ] **Step 1: Write the failing tests**
```ts
test("renders parent and child nested, with generation and status", ...);
test("retired agents are marked Retired", ...);
test("teachers list lesson counts and inherited counts", ...); // "alice.certified.guildhall.eth · 2 lessons (1 inherited)"
test("shows an error when the room server is unreachable", ...);
test("header links to /fleet", ...);
```
- [ ] **Step 2: Run to verify they fail** — `npm test -w web` → FAIL
- [ ] **Step 3: Implement** (follow frontend-design / existing site look; no hard-coded agents)
- [ ] **Step 4: Run to verify they pass** — `npm test -w web && npm run typecheck` → PASS
- [ ] **Step 5: Commit** — `feat(web): /fleet page shows the agent tree, ratings, ENS records and teachers`

---

### Task 11: e2e — target an agent, reject path, ENS allowed/refused writes

**Files:**
- Modify: `scripts/e2e.ts`

**Interfaces:**
- Env: `E2E_AGENT` (ENS name to hire; default the first agent `GET /agents?capability=` returns), `E2E_OUTCOME` = `approve` (default) | `reject`, `E2E_STARS` = `"<client>,<lead>"` (default `5,4`).
- New/changed steps:
  - after discovery: pick `E2E_AGENT` (fail if not listed, e.g. retired); read its ENS profile; assert its payment preference accepts `GET /escrow/terms`.token on Tachi; log it.
  - `reject` outcome: skip the credit steps; the release step sends `approve: false`; balances assert the lead fee to the lead and the rest refunded to the client (GuildEscrow `_reject`).
  - after release: wait (≤ 90 s) for `agent.records`; assert `guild.jobs` on the agent's resolver went up by 1 and the tx's `from` is the agent's address (key store); record the tx.
  - after ratings: wait for the `guild.rating` `agent.records` and assert it equals `Math.round(scoreSum / jobs)` from `AgentRegistry.agents`.
  - **ENS limits:** with the agent's key, send `setText(description, "hijacked")` on its resolver with an explicit gas limit of 120000 → assert the receipt status is `reverted` and a simulation of the same call fails with `EACUnauthorizedAccountRoles`; simulate `setAddress(name, 60, <agent address>)` → assert the same error; record the reverted tx. Check that `description` is unchanged.
  - the run record gains `agent.ensName`, `outcome`, `records` txs and `refused` tx.

- [ ] **Step 1: Implement**
- [ ] **Step 2: Verify** — `npm run typecheck` → PASS (live runs happen in the controller's live step)
- [ ] **Step 3: Commit** — `feat(e2e): hire a named agent, reject path, agent-written records and a refused ENS write`

---

### Task 12: Docs

**Files:**
- Modify: `README.md` (ENS section: payment preferences, agent-written records with the allowed/refused pair, the fleet and `/fleet`, teachers; Known limits: retire threshold counts ratings not distinct raters, agent keys control what they receive on Tachi while EAC limits cover ENS records only, the demo shows the mechanism and not that children are better; how to run `npm run fleet`), `docs/DEPLOY.md` (key store, `PLAYBOOK_DIR`, `AGENT_KEYS_FILE`, fleet run)
- Live tx tables are filled by the controller after the live runs.

- [ ] **Step 1: Write the docs**
- [ ] **Step 2: Commit** — `docs: ENS payment preferences, agent-written records and the fleet`
