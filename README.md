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
npm run seed                        # checks the ENS tree + Tachi contracts (prints "exists" for each; deploys what's missing)
npm run agent                       # room server on :8787; startup must show the Tachi relay and Sepolia scores, not FAKE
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
`agent-context` (ENSIP-26), `agent-registration[0x00010000045443484914c04a16aa72757119cf9c88307a6eaebd94fa48f1][1]=1`
(ENSIP-25: the ERC-7930 address of AgentRegistry on Tachi, chain id `0x54434849`, agent #1), and
ENSIP-28 data records `accounts[1413695561]` / `accounts-chains` / signed consent listing the agent
owner's Tachi account `0x7554Bf3Be785553C8F1472DB24E7a772161C8921`. `agent-endpoint[a2a]` is set
once the room server is publicly hosted (`PUBLIC_ROOM_SERVER_URL`, see docs/DEPLOY.md).

## Deployed contracts

**Tachi Signet** (chain id `0x54434849`, RPC `https://rpc-signet.tachibtc.com`)

| Contract | Address |
|---|---|
| TestUSD | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` |
| GuildEscrowRelay (EIP-712 verifyingContract) | `0xeBA980Ab437a29e214573bdC8382D72a825A74e5` |
| GuildEscrow | `0x3F2614F7f469a5af607d55Dd4b41C602e4fFe56E` |
| AgentRegistry | `0xC04A16AA72757119CF9C88307A6EaeBd94fA48F1` (agent #1 = `audit.agents.guildhall.eth`, `security-review`) |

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

### Live run (2026-12-05, local room server + web app against live Sepolia and Tachi Signet)
`npm run e2e` (scripts/e2e.ts) plays client, lead and steerer with three throwaway wallets (`E2E_*_KEY` in `.env`). It uses the web app's own
transaction and message builders, so it sends exactly what the pages send. Run 1 stopped at the steer step: the agent's LLM calls failed, fixed in cb0ba45. Run 2 passed all 19 steps in 2.0 min.
The wallets and the bob/alice certs persist across runs: run 2 reused the certs from run 1 and the lead's resolver.
The room server and web app ran locally, so there is no public demo link yet.

- Room: **`vulnerablevault-kgf7.rooms.guildhall.eth`**, target `src/demo/VulnerableVault.sol`, 100 tUSD, lead fee 5%, job #2 on Tachi
- Lead: **`bob.certified.guildhall.eth`**; steerer: **`alice.certified.guildhall.eth`**, member name **`alice.vulnerablevault-kgf7.rooms.guildhall.eth`**
- Agent: `audit.agents.guildhall.eth` (AgentRegistry #1 on Tachi, discovered through `GET /agents`)

| Step | Run | Chain | Tx |
|---|---|---|---|
| Register `bob.certified.guildhall.eth` (CertRegistrar) | run 1 | Sepolia | [`0x49871852…`](https://sepolia.etherscan.io/tx/0x49871852f81b491d9e7786f3e853878a9710f60297f9cea52b0fc6cc11f60239) |
| Register `alice.certified.guildhall.eth` (CertRegistrar) | run 1 | Sepolia | [`0x7304c343…`](https://sepolia.etherscan.io/tx/0x7304c343c504d4c08cc77bdc425f1dd3a3f1c1f89424a965ebef4b9b6def4255) |
| Client gets 1,000 tUSD (faucet) | run 2 | Tachi | [`9a1af45f90…`](https://signet.tachibtcscan.com/tx/0x9a1af45f909d9580d798c2d8c42a49ae0bc04890e6f41cb2dfb0c5866a6c6072) |
| Room: member registry deploy | run 2 | Sepolia | [`0x248b8a10…`](https://sepolia.etherscan.io/tx/0x248b8a10cf74f5ab444090e9cebf5aac3c6c6d471dca5530e19243161eaac363) |
| Room: `RoomRegistrar.open` (mints the room + guild.* records) | run 2 | Sepolia | [`0xdafb3aa7…`](https://sepolia.etherscan.io/tx/0xdafb3aa763e0705e634b21c3e6b8ee334d0b147b24ec8848d7f4c028d07f4794) |
| Lead accepts → `createJobBySig` (escrow funded, `job.funded`) | run 2 | Tachi | [`6f3e77c886…`](https://signet.tachibtcscan.com/tx/0x6f3e77c8860b91bec03df11e768d5bce87a5f0c2f28a90b57203f513cfc35beb) |
| Client hands decisions to the lead (ROLE_REGISTRAR) | run 2 | Sepolia | [`0xc338a277…`](https://sepolia.etherscan.io/tx/0xc338a277d3dd4650fca69005c06162bb73ee421724c7d7887cc371a6f47ea67a) |
| Lead's resolver (deployed by its first approval) | run 1 | Sepolia | [`0x68b7d8f5…`](https://sepolia.etherscan.io/tx/0x68b7d8f5ed0334d3ffe1a40aff9076bc419a000fb4246f6e6dc0198813800ee2) |
| Lead approves alice: register member name | run 2 | Sepolia | [`0x50705a28…`](https://sepolia.etherscan.io/tx/0x50705a28203b6c05961fb1befb935f8eb4e790cd791abc1333338a9e9cdb975e) |
| Lead approves alice: `setAddr` | run 2 | Sepolia | [`0x3a378b30…`](https://sepolia.etherscan.io/tx/0x3a378b30a1d2383ac806e75440b327c545f44726fdd2749bc1357f1cd20a2808) |
| Steer "check withdraw() for reentrancy" → `steer.confirmed` + `finding.proven` (critical, PoC passed) | run 2 | off-chain | (signed EIP-712) |
| Lead credits 3 → `creditBySig`; alice's `guild.score` reads **3** on Sepolia | run 2 | Tachi | [`d0ba5a2d31…`](https://signet.tachibtcscan.com/tx/0xd0ba5a2d31a78e979108ff637b4aaf524c3747d5e404c14d5facf1bd72f2d653) |
| Lead approves the payout → `releaseBySig` (`job.approved`) | run 2 | Tachi | [`49f7764d1e…`](https://signet.tachibtcscan.com/tx/0x49f7764d1edc108377f16860a812b5ac08d057b8b4ce968f83b430d957d1a664) |

Payout of 100 tUSD (GuildEscrow: platform 1000 bps, steerers 3000 bps, lead 500 bps, the agent owner gets the rest):
platform +10, alice +30, bob +5, agent owner (`0x7554…8921`) +55, all as expected. Catch-up was checked twice: right after
funding, and mid-job before the payout. Each time a late joiner read `GET /rooms/<name>/state` and the driver asserted
that its history holds these events in this order, with others allowed in between: lead.invited, job.funded and job.started
for the first check; for the second also apply.received, member.approved, steer.received, steer.confirmed and finding.proven.
The second check also asserted the job, lead, client and alice's approved application.

### Agentic Markets Finalist (top 10)
Per person: 3–5 people → 1,000 USDC + 500 USDC travel; 2 people → 250 + 250; solo → 250.

## Security model (summary)
- (Planned) Agent keys as limited Bloxchain roles (per-job cap, whitelisted payees), so a leaked key can't drain anything.
- Users' keys are never touched; steers are EIP-712 signed with nonce + expiry; roles re-checked per message.
- Steers are **hints, not commands**: the agent tests every claim; contradicted steers are rejected and flagged.
- No wallet can hold two roles on one job (enforced in `GuildEscrow`).
- Generated exploit tests run in the local EVM only (`ffi` off, forbidden cheatcodes rejected).
- `.env` is git-ignored. **Testnet keys only.**

## Not built yet
- Bloxchain governed Account for the agent (allowed vs rejected payout).
- Public hosting of the room server and web app (steps in docs/DEPLOY.md).
- Refunds of expired jobs: `refundExpired` must be called by the client on Tachi and isn't relayed yet. Job #1 from
  live run 1 (`vulnerablevault-kg8m.rooms.guildhall.eth`, 100 tUSD) is stranded in escrow until that exists.
