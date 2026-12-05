# Guildhall

**A multiplayer marketplace where certified experts steer AI agents and share the profit.**
ETHGlobal *Agentic Markets* · Tracks: **ENS + Bloxchain (ParticleCS) + Tachi**

Clients hire AI security-audit agents. Certified experts join a live job by opening the room's ENS name,
steer the agent ("check `withdraw()` for reentrancy"), and get paid when their steer is **proven** by a
passing exploit test. A certified evaluator releases the escrow; the fee splits between the agent owner,
helpful steerers and the platform. Every proven steer becomes a lesson, so the agent gets smarter each job.

---

## Architecture

| Layer | Where | What |
|---|---|---|
| Identity & rooms | **ENSv2, Sepolia** | Rooms (`<slug>.rooms.guildhall.eth`), members (`alice.<slug>.rooms.guildhall.eth`), certifications (`alice.certified.guildhall.eth`), the agent (`audit.agents.guildhall.eth`) |
| Marketplace & escrow | **Tachi EVM, Bitcoin Signet** | `AgentRegistry` (discover & hire, feedback), `GuildEscrow` (designated evaluator, profit split) behind `GuildEscrowRelay` (EIP-712 entry points), `TestUSD` (permit) |
| Agent | Node + Foundry | Writes and runs exploit tests; treats steers as hypotheses; keeps a playbook of verified lessons |
| Room server | Node, HTTP + WebSocket | Signed EIP-712 steers, ENS roles re-checked on every message, relays users' signed escrow decisions to Tachi (pays gas in sats), writes `guild.score` |
| Web | Next.js | `/register` (mint a cert name), `/post` (open a room + fund the escrow), `/<room ens name>` (live room) |

```
                    browser wallet (Sepolia)
             signs: steers, escrow msgs, TestUSD permit
          ┌─────────────────┴──────────────────┐
          ▼                                    ▼
   web/ (Next.js) ── HTTP / wss ──► agent/ room server ──► audit agent (forge test)
          │                            │            │
          │ ENS reads + room/cert txs  │ guild.score│ relayed escrow txs (Schnorr key, sats gas)
          ▼                            ▼            ▼
   ENSv2 on Sepolia  ◄─────────────────┘     Tachi Signet: GuildEscrowRelay → GuildEscrow,
   (names, records, registrars)              TestUSD, AgentRegistry
```

Users never need a Tachi wallet: escrow messages are signed on Sepolia with `chainId = 11155111`,
`verifyingContract` = the Tachi contract and `salt = keccak256("tachi-signet")`, and the room server
submits them on Tachi.

```
contracts/        Foundry: GuildEscrow(+Relay), AgentRegistry, TestUSD, Cert/RoomRegistrar, demo vaults + exploit PoC
packages/steer/   EIP-712 steer + escrow message signing and verification
packages/ens/     Room rules, certifications, roles, ENSv2 write calldata
agent/            Audit agent + room server (HTTP + WebSocket); agent/Dockerfile
web/              Next.js app
scripts/          seed.ts (idempotent deploy/seed), registrar deploys, spikes
```

## Quick start

```bash
cp .env.example .env                # testnet keys only; deployed addresses are in docs/DEPLOY.md
npm install
cd contracts && forge install foundry-rs/forge-std --no-git && forge test && cd ..
npm run seed                        # checks the ENS tree + Tachi contracts (prints "exists" for each; deploys what's missing or outdated)
npm run setup:scorer                # the room server's score wallet: SCORER_KEY, funded, ROLE_SET_TEXT on the cert resolver
npm run agent                       # room server on :8787; refuses to start on a partial config (ALLOW_FAKE=1 for local fakes)
npm run dev -w web                  # web app on :3000
```

`forge test` covers the escrow, relay, registrars and both exploit tests: the reentrancy drain on
`VulnerableVault`, and the control showing `SafeVault` holds. `npm test` runs the TypeScript suites.
Hosting (container + Vercel) is in [docs/DEPLOY.md](docs/DEPLOY.md).

## ENS tree (Sepolia, ENSv2)

| Name | Owner | Records / role |
|---|---|---|
| `guildhall.eth` | platform | registry `0x78E5f302781BA7b37aaE84015B8f0Ca2b0e8cf8F`; all records on the platform PermissionedResolver `0x1Bc5504BDE0e36Be991daBc88af776323f238cBE` |
| `certified.guildhall.eth` | platform | registry `0xDe4657A67E103568D95AD92Fd493B671b51c2624`; steerers self-register through CertRegistrar `0x5845F4CCC7e72bC204822538CEfD0aC65521508f` |
| `alice.certified.guildhall.eth` | steerer | address = steerer's wallet, `guild.skills`, `guild.score` (written by the platform after a proven steer), `guild.status=active\|revoked` |
| `rooms.guildhall.eth` | platform | registry `0x505bde9f57596327149299dA564F4F6b7fbCf3a2`; clients open rooms through RoomRegistrar `0x7c3b150a398bEe7B51c62Da688873a1046a17CD5` |
| `<slug>.rooms.guildhall.eth` | client | the room: `guild.*` rules below; its own member registry (client = admin + registrar; the lead gets the registrar role on hand-off) |
| `alice.<slug>.rooms.guildhall.eth` | steerer | membership: minted on approval, resolves to the member's wallet |
| `agents.guildhall.eth` | platform | registry `0xf14097a4699CeE2937d44390AB580F4ba094aF2A` |
| `audit.agents.guildhall.eth` | platform | the agent, see below |

**Room** `<slug>.rooms.guildhall.eth`

| Key | Example |
|---|---|
| `guild.view` | `public` |
| `guild.join` | `open` / `invite` / `stake:10` |
| `guild.steer` | `certified:security` |
| `guild.evaluate` | `certified:security+score>=80` |
| `guild.split` | `owner=60,steerers=30,platform=10` |
| `guild.escrow` | GuildEscrow (Tachi Signet) |
| `guild.target` | `src/demo/VulnerableVault.sol` |

**Agent** `audit.agents.guildhall.eth`: `alias`, `description`, `avatar` (inline SVG), `class=Agent`,
`agent-context` (ENSIP-26), `agent-registration[0x00010000045443484914ab63876fbeeb1f855498ff15659f3912e3856552][1]=1`
(ENSIP-25: the ERC-7930 address of AgentRegistry on Tachi, chain id `0x54434849`, agent #1), and
ENSIP-28 data records `accounts[1413695561]` / `accounts-chains` / signed consent listing the agent
owner's Tachi account `0x7554Bf3Be785553C8F1472DB24E7a772161C8921`. `agent-endpoint[a2a]` is set
once the room server is publicly hosted (`PUBLIC_ROOM_SERVER_URL`, see docs/DEPLOY.md).

## Deployed contracts

**Tachi Signet** (chain id `0x54434849`, RPC `https://rpc-signet.tachibtc.com`)

| Contract | Address |
|---|---|
| TestUSD | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` |
| GuildEscrowRelay (EIP-712 verifyingContract) | `0x9CD173c8A338F7185F279ea4172158B6b19C53b1` |
| GuildEscrow | `0x0dDD82BFECFca2c6c8b2ddDF33AF5A62bBFA01b9` |
| AgentRegistry | `0xAb63876FbeEb1f855498Ff15659F3912E3856552` (agent #1 = `audit.agents.guildhall.eth`, `security-review`) |

Redeployed on 2026-12-05 after the final review (permissionless `refundExpired`, credit points 1-3). The first
escrow `0x3F2614F7…E56E`, its relay `0xeBA980Ab…74e5` and AgentRegistry `0xC04A16AA…48F1` are retired; see
Known limits for the job stranded there.

**Sepolia**: CertRegistrar `0x5845F4CCC7e72bC204822538CEfD0aC65521508f`, RoomRegistrar
`0x7c3b150a398bEe7B51c62Da688873a1046a17CD5`, plus the registries above. Tx hashes for every deploy
and record are in [docs/DEPLOY.md](docs/DEPLOY.md).

**Explorers**
- Sepolia: [etherscan](https://sepolia.etherscan.io/address/0x1Bc5504BDE0e36Be991daBc88af776323f238cBE)
  (`/tx/<hash>`, `/address/<address>`).
- Tachi Signet: [signet.tachibtcscan.com](https://signet.tachibtcscan.com/) (search a tx hash or
  address), or the RPC directly: `curl "https://rpc-signet.tachibtc.com/tachi_evmReceipt?hash=<tx>"`.

## Deploying

`npm run seed` (`scripts/seed.ts`) deploys and wires everything that is missing and is a no-op
otherwise. Tachi uses its own RPC methods (gas paid in sats from VTXOs, `getEvmNonce`), so contracts
go out through the Tachi SDK with the `FOUNDRY_PROFILE=tachi` bytecode:
- **1,000,000 gas max per tx, deploy included.** The tachi profile (`via_ir`, `optimizer_runs = 1`,
  no CBOR metadata) fits; check with `FOUNDRY_PROFILE=tachi forge test --mt test_deployGasUnderTachiCap`.
  The signature entry points live in `GuildEscrowRelay` so each deploy fits.
- Order: TestUSD, GuildEscrowRelay, GuildEscrow(..., relay), `relay.init(escrow)`, AgentRegistry,
  with chain id 11155111 and salt `keccak256("tachi-signet")`.
- `evm_version = "cancun"` (Prague not supported). No native value in contracts: everything is `TestUSD`.
- A reverted tx still costs gas and a nonce: every send checks receipt `status`.

The Sepolia mirror (local testing only) still deploys with
`forge script script/Deploy.s.sol --rpc-url sepolia --broadcast --private-key $DEPLOYER_KEY`.

Room server container, Vercel and the post-hosting ENS step: [docs/DEPLOY.md](docs/DEPLOY.md).

## Prize tracks: requirements checklist

### ENS: Best Integration of AI Agents with ENSv2 ($5,000)
- [x] ENS clearly improves identity/discoverability (rooms, certs, member names and the agent are all names; roles are read live from ENS)
- [ ] Join-by-link (not exercised in the live run)
- [x] Names registered on **Sepolia or Mainnet** and resolving (bonus: Mainnet)
- [ ] Functional demo, **no hard-coded values**. The live run (below) worked. Contract addresses come from `.env` (written by the deploy scripts), room rules from ENS text records, the agent from AgentRegistry logs and the split bps from the escrow on chain. Still hard-coded: the post form's split string (`owner=60,steerers=30,platform=10`, which mirrors the escrow's immutable bps) and the fixed set of demo targets.
- [ ] **Working live demo link** (a video alone doesn't qualify)
- Docs: [ENSIP-25](https://docs.ens.domains/ensip/25) · [ENSIP-26](https://docs.ens.domains/ensip/26) ·
  [ENSIP-28](https://docs.ens.domains/ensip/28) · [ENSIP-31 Payment Preferences](https://docs.ens.domains/ensip/31) ·
  [ENSv2](https://docs.ens.domains/ensv2/overview) · [ens-cli](https://github.com/ensdomains/ens-cli) ·
  [Building with AI](https://docs.ens.domains/building-with-ai/)

### Bloxchain (ParticleCS): Best Governed Agentic App ($1,750)
- [ ] Latest public `@bloxchain/contracts` + `@bloxchain/sdk`, **official deployment addresses**
- [ ] Deploy on a supported network (**Sepolia is supported**) with ≥1 governed Account
- [ ] Public repo with setup, architecture, explorer/tx links
- [ ] **2–4 min video** showing an **allowed** and a **rejected** action enforced on-chain
- [ ] [Builder Feedback Form](https://forms.gle/DKkTisEkeEeh7nay7) + note completion in write-up
- Docs: [Developer docs](https://docs.bloxchain.app/developers) · [GitHub](https://github.com/PracticalParticle/Bloxchain-Protocol) ·
  [Deployed addresses](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/official-deployed-addresses.json) ·
  [SDK](https://www.npmjs.com/package/@bloxchain/sdk) · [Contracts](https://www.npmjs.com/package/@bloxchain/contracts) · [App](https://bloxchain.app)

### Tachi: Best Agentic App on Bitcoin ($1,750)
- [x] Contract deployed on **Bitcoin Signet** via Tachi + working **end-to-end** flow
- Our angle: "Discover & hire agents"
  - [x] Register the agent on Tachi (AgentRegistry #1, `audit.agents.guildhall.eth`)
  - [x] Discover it via `GET /agents` (AgentRegistered logs). The live run takes the first entry and does no capability filtering
  - [x] Hire it: an escrowed job with a designated evaluator (`GuildEscrow`, funded and paid out in the live run)
  - [ ] Discover by capability
  - [ ] Record feedback for the agent in AgentRegistry (steer credits are recorded, agent feedback is not)
- Docs: [Tachi EVM](https://docs.tachibtc.com/evm) · [Tutorial](https://docs.tachibtc.com/tutorial) ·
  [Remix on Tachi](https://remix.tachibtc.com/) · [Tachi MCP](https://mcp-signet.tachibtc.com/) ·
  [Signet faucet](https://faucet.tachibtc.com/signet) · [npm](https://www.npmjs.com/org/tachibtc) ·
  [Explorer](https://signet.tachibtcscan.com/) · [Telegram](https://t.me/+hyoDQk1mUxxjMTgy)

### Live run (2026-12-05, after the final-review fixes; local room server + web app against live Sepolia and Tachi Signet)
`npm run e2e` (scripts/e2e.ts) plays client, lead and steerer with three throwaway wallets (`E2E_*_KEY` in `.env`). It uses the web app's own
transaction and message builders, so it sends exactly what the pages send. This run used the redeployed escrow and a room server
in real mode (no `ALLOW_FAKE`) whose environment held only its own variables: no `DEPLOYER_KEY`; scores were written by the
scorer wallet `0xf96dE244713BE772Ec4e29b751b7dc39FF3cf2d8`. All 19 steps passed in 2.2 min. The wallets and the bob/alice certs persist
from earlier runs. The room server and web app ran locally, so there is no public demo link yet.

The steerer is approved before the lead accepts: the audit starts the moment the escrow is funded, and a steer that re-proves a bug
the agent already proved on its own earns no credit, so the steer goes in right after `job.started`. Here the steer's finding (`J1-1`)
was proven 8 s after the job started; the agent's own audit proved the same reentrancy later (`J1-2`, not creditable to anyone).

- Room: **`vulnerablevault-khxr.rooms.guildhall.eth`**, target `src/demo/VulnerableVault.sol`, 100 tUSD, lead fee 5%, job #1 on the new escrow
- Lead: **`bob.certified.guildhall.eth`**; steerer: **`alice.certified.guildhall.eth`**, member name **`alice.vulnerablevault-khxr.rooms.guildhall.eth`**
- Agent: `audit.agents.guildhall.eth` (AgentRegistry #1 on Tachi, discovered through `GET /agents`)

| Step | Chain | Tx |
|---|---|---|
| Room: member registry deploy | Sepolia | [`0x827a0bf6…`](https://sepolia.etherscan.io/tx/0x827a0bf60e0ab8d8eecc88ab9fc291e48c94ce84b18b3400bcf02698ea31fc5e) |
| Room: `RoomRegistrar.open` (mints the room + guild.* records) | Sepolia | [`0x9d6b9f2d…`](https://sepolia.etherscan.io/tx/0x9d6b9f2dac02c5f05bcf1e4d3d79cf6be0c3ef1081aff4618a36743f9761f9c6) |
| `POST /jobs/draft` (the server checks bob's certification live) → `lead.invited` | off-chain | (signed EIP-712 CreateJob + permit) |
| alice applies → `apply.received` | off-chain | (signed EIP-712) |
| Client hands decisions to the lead (ROLE_REGISTRAR) | Sepolia | [`0xd8bd649c…`](https://sepolia.etherscan.io/tx/0xd8bd649c39b3d7f06cebbbeef08ac329f147b6e48d6477c31b3cff4db5ff979a) |
| Lead approves alice: register member name | Sepolia | [`0xf21d3882…`](https://sepolia.etherscan.io/tx/0xf21d3882d1b0a3ddbd74111ca7adb2043acf6fbbe6b7df6161cce9ac3d92b402) |
| Lead approves alice: `setAddr` | Sepolia | [`0xd59ff355…`](https://sepolia.etherscan.io/tx/0xd59ff3555e76f0f5f624c199ec539a22ad5183af9a8890ab48287f3d7c221fa0) |
| Lead accepts → `createJobBySig` (escrow funded, `job.funded`) | Tachi | [`5eef26dfe7…`](https://signet.tachibtcscan.com/tx/0x5eef26dfe7fbfe7c6a5cdc8086b7eeb8e6dc290b024ae3ebc8e0237e771c519a) |
| Steer "check withdraw() for reentrancy" → `steer.confirmed` + `finding.proven` `J1-1` (critical, PoC passed in the forge sandbox) | off-chain | (signed EIP-712) |
| Lead credits 3 for `J1-1` → `creditBySig`; alice's `guild.score` reads **6** on Sepolia (written by the scorer) | Tachi | [`de96c40870…`](https://signet.tachibtcscan.com/tx/0xde96c40870d089fcdd7f09bf7fe557813d298920cbea087bd4e9c964613637b6) |
| A second credit for `J1-1` → refused ("this finding was already credited"), nothing relayed, score unchanged | off-chain | (none) |
| Lead approves the payout → `releaseBySig` (`job.approved`) | Tachi | [`9ab0c015b7…`](https://signet.tachibtcscan.com/tx/0x9ab0c015b72db4e105ce2dd1f675cdc2151c2b598fd73cc103a5460dae8d1ea1) |

Payout of 100 tUSD (GuildEscrow: platform 1000 bps, steerers 3000 bps, lead 500 bps, the agent owner gets the rest):
platform +10, alice +30, bob +5, agent owner (`0x7554…8921`) +55, all as expected. Catch-up was checked mid-job, before the payout:
a late joiner read `GET /rooms/<name>/state` and the driver asserted that its history holds lead.invited, apply.received,
member.approved, job.funded, job.started, steer.received, steer.confirmed and finding.proven in this order (others allowed in
between), plus the job, lead, client and alice's approved application.

Earlier runs (same day, before the fixes, on the retired escrow): run 1 stopped at the steer step (the agent's LLM calls failed,
fixed in cb0ba45) and left job #1 funded; run 2 passed (room `vulnerablevault-kgf7.rooms.guildhall.eth`, job #2). Their certification
txs registered bob ([`0x49871852…`](https://sepolia.etherscan.io/tx/0x49871852f81b491d9e7786f3e853878a9710f60297f9cea52b0fc6cc11f60239))
and alice ([`0x7304c343…`](https://sepolia.etherscan.io/tx/0x7304c343c504d4c08cc77bdc425f1dd3a3f1c1f89424a965ebef4b9b6def4255)), and the
lead's resolver ([`0x68b7d8f5…`](https://sepolia.etherscan.io/tx/0x68b7d8f5ed0334d3ffe1a40aff9076bc419a000fb4246f6e6dc0198813800ee2)).

### Agentic Markets Finalist (top 10)
Per person: 3–5 people → 1,000 USDC + 500 USDC travel; 2 people → 250 + 250; solo → 250.

## Security model (summary)
- (Planned) Agent keys as limited Bloxchain roles (per-job cap, whitelisted payees), so a leaked key can't drain anything.
- Users' keys are never touched; steers are EIP-712 signed with nonce + expiry; roles re-checked per message.
- Steers are **hints, not commands**: the agent tests every claim; contradicted steers are rejected and flagged.
- No wallet can hold two roles on one job (enforced in `GuildEscrow`).
- Generated exploit tests are untrusted code, so forge runs with an empty environment (only PATH, HOME and Foundry's paths:
  no server key is readable through `vm.env*`), `ffi` off, no file permissions, `--offline` and HTTP(S) proxies pointed at a
  closed port (fork and `vm.rpc` requests fail). A source check also rejects env/fork/rpc/file cheatcodes and foreign imports,
  but it is defence in depth only: a test can assemble a cheatcode call from string pieces. The sandbox is what holds; a test
  could still burn CPU for up to the 90 s timeout.
- Each service gets only its own secrets (docs/DEPLOY.md): the room server holds the Tachi relay key, the scorer key (only
  ROLE_SET_TEXT on the cert resolver) and the Anthropic key, never `DEPLOYER_KEY`; it drops unrelated keys from its environment.
- The room server refuses to start on a partial config instead of faking money or scores (`ALLOW_FAKE=1` is for tests only).
- `POST /jobs` (un-escrowed audits) needs `ADMIN_TOKEN` and can't touch a room with a client.
- Credits pay one specific proven steer once: the credit names the `finding.proven` id, which must come from that steerer's steer
  in the current job and not repeat a finding the agent proved on its own (same function and vulnerability class). On chain,
  `creditSteer` takes 1-3 points per call.
- AcceptLead binds the room, the client and the **lead fee rate** only, not the amount, deadline or agent owner: the server builds the
  lead's accept from the pending draft it shows the lead, and the escrow takes those from the client's signed CreateJob.
- `.env` is git-ignored. **Testnet keys only.**

## Known limits
- **Decline is browser-local.** [Decline] hides an application in that browser only; the server keeps it pending.
- **Member records live in the approver's resolver.** A lead who approved members (records on the lead's resolver) and is then
  replaced, or whose registrar role the client takes back, can wipe those members' address records. The client can re-approve.
- **Revocation can be sidestepped** by registering a new cert label (it starts at score 0). Rooms that care should set a score floor
  (`guild.steer` / `guild.evaluate` with `score>=N`).
- **In-memory state:** the faucet's hourly cap and the score writer's `lastWritten` cache reset on restart (the per-address faucet
  cooldown and credited findings are persisted).
- **Credits are bound off-chain.** The finding-id rule and the score write are enforced by the room server. A lead can still sign
  Credits and submit them to `GuildEscrowRelay` directly (1-3 points per call on chain), shifting the steerers' share among members;
  `guild.score` only moves through the server.
- **Presence can be spoofed:** `hello` is unsigned, so the viewer list is a hint, not an identity.
- **`guildhall.eth` expires around 2027-01-02** (28-day registration); renew it before then (docs/DEPLOY.md).
- **At most 15 holders per role** in each ENSv2 registry/resolver (EAC limit): rooms can hand ROLE_REGISTRAR to a limited number of
  leads over time, and the platform resolver's slots are shared by CertRegistrar, RoomRegistrar and the scorer.
- **Agent owner on Tachi is `0x7554Bf3Be785553C8F1472DB24E7a772161C8921`**, not `AGENT_OWNER_ADDRESS`: its key's point has odd Y,
  and Tachi uses the even-Y (BIP-340) identity (docs/DEPLOY.md).
- **Job #1 on the retired escrow is stranded.** Live run 1 (`vulnerablevault-kg8m.rooms.guildhall.eth`) funded 100 tUSD into
  `0x3F2614F7…E56E`, whose `refundExpired` is client-only; the client is a Sepolia wallet whose Tachi identity differs (odd Y), so
  nobody can refund it. The redeployed escrow lets anyone trigger the refund after the deadline (`POST /jobs/<room>/refund`).
- Drafts may set an escrow deadline at most 7 days ahead.

## Not built yet
- Bloxchain governed Account for the agent (allowed vs rejected payout).
- Public hosting of the room server and web app (steps in docs/DEPLOY.md).
- A refund button in the web app: refunds after the deadline go through `POST /jobs/<room>/refund` (no signature needed).
