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
| Identity & rooms | **ENS v2, Sepolia** | Rooms (`demo.guildhall.eth`), members, certifications (`alice.certified.guildhall.eth`), agents (`audit.agents.guildhall.eth`) |
| Marketplace & escrow | **Tachi EVM, Bitcoin Signet** | `AgentRegistry` (discover, feedback) + `GuildEscrow` (designated evaluator, profit split) |
| Agent guardrails | **Bloxchain, Sepolia** | Each agent operates from a governed Account: capped spending, payees whitelisted, big moves held for review |
| Agent | Node + Foundry | Writes and runs exploit tests; treats steers as hypotheses; keeps a playbook of verified lessons |
| Live room | WebSocket server | Signed EIP-712 steers; ENS role re-checked on every message |

```
contracts/        Foundry: GuildEscrow, AgentRegistry, TestUSD, demo vaults + exploit PoC
packages/steer/   EIP-712 steer signing + verification (nonce, expiry, room, text hash)
packages/ens/     Room rules, certifications, roles, read from ENS records
agent/            Audit agent + room server (WebSocket)
web/              (next) Next.js room UI: join by ENS link, live feed, steer box
```

## Quick start

```bash
cp .env.example .env               # fill in keys (testnet only!)
npm install
cd contracts && forge install foundry-rs/forge-std --no-git && forge test -vv && cd ..
npm run agent                      # room server on :8787
# start a job
curl -X POST localhost:8787/jobs -H 'content-type: application/json' \
  -d '{"room":"demo.guildhall.eth","jobId":"12","target":"src/demo/VulnerableVault.sol"}'
```

`forge test` should show the escrow tests and both exploit tests passing: the reentrancy drain on
`VulnerableVault`, and the control showing `SafeVault` holds.

## ENS records

**Room** `demo.guildhall.eth`

| Key | Example |
|---|---|
| `guild.view` | `public` |
| `guild.join` | `open` / `invite` / `stake:10` |
| `guild.steer` | `certified:security` |
| `guild.evaluate` | `certified:security+score>=80` |
| `guild.split` | `owner=60,steerers=30,platform=10` |
| `guild.vault` | Bloxchain Account (Sepolia) |
| `guild.escrow` | GuildEscrow (Tachi Signet) |
| `class` (ENSIP-27) | `Workgroup` |

**Certification** `alice.certified.guildhall.eth`: address = Alice's wallet, `guild.skills=security,defi`,
`guild.score=94`, `guild.status=active|revoked`, `class=Person`.

**Agent** `audit.agents.guildhall.eth`: `agent-context`, `agent-endpoint[a2a]` (ENSIP-26),
`agent-registration[<registry>][<id>]=1` (ENSIP-25), `payment-preference` (ENSIP-31), `class=Agent`.

Create subnames and set records with ENS's agent CLI (outputs unsigned calldata to sign):
```bash
npm i -g "https://pkg.pr.new/ensdomains/ens-cli/@ensdomains/cli@main"
ens --llms                                  # command manifest
ens subname create ...  --chain sepolia     # see `ens subname create --help`
ens set text ... --chain sepolia
```

## Deploying

**Sepolia (escrow mirror / local testing):**
`forge script script/Deploy.s.sol --rpc-url sepolia --broadcast --private-key $DEPLOYER_KEY`

**Tachi Signet:** Tachi uses its own RPC methods (gas paid in sats from VTXOs, `getEvmNonce`), so deploy the
`FOUNDRY_PROFILE=tachi forge build` bytecode with the Tachi SDK (npm `@tachibtc`). Notes:
- `evm_version = "cancun"` is already set (Prague not supported).
- **1,000,000 gas max per tx, deploy included.** Build the Tachi bytecode with the size-optimised profile
  (`via_ir`, `optimizer_runs = 1`, no CBOR metadata): `FOUNDRY_PROFILE=tachi forge build` (artifacts in
  `contracts/out-tachi/`), and check it with `FOUNDRY_PROFILE=tachi forge test --mt test_deployGasUnderTachiCap`
  (skipped under the default profile, which stays non-IR so generated PoC tests compile fast). The
  signature entry points live in `GuildEscrowRelay` (the EIP-712 `verifyingContract` for escrow messages)
  so each deploy fits. With a relay bound, `createJob`/`setEvaluator` only run through it (the lead must accept).
  Deploy order: TestUSD, GuildEscrowRelay, GuildEscrow(..., relay), `relay.init(escrow)`, AgentRegistry,
  with chain id 11155111 and salt `keccak256("tachi-signet")` for TestUSD and the relay.
- No native value in contracts → everything uses `TestUSD` (ERC-20).
- A reverted tx still costs gas and a nonce: check receipt `status`.

## Prize tracks: requirements checklist

### ENS: Best Integration of AI Agents with ENSv2 ($5,000)
- [ ] ENS clearly improves identity/discoverability (rooms, certs, agents all names; join-by-link)
- [ ] Names registered on **Sepolia or Mainnet** and resolving (bonus: Mainnet)
- [ ] Functional demo, **no hard-coded values**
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
- [ ] Contract deployed on **Bitcoin Signet** via Tachi + working **end-to-end** flow
- [ ] Our angle: "Discover & hire agents" (register, discover by capability, invoke, record feedback)
      + stretch goal: **escrow with a designated evaluator** (= `GuildEscrow`)
- Docs: [Tachi EVM](https://docs.tachibtc.com/evm) · [Tutorial](https://docs.tachibtc.com/tutorial) ·
  [Remix on Tachi](https://remix.tachibtc.com/) · [Tachi MCP](https://mcp-signet.tachibtc.com/) ·
  [Signet faucet](https://faucet.tachibtc.com/signet) · [npm](https://www.npmjs.com/org/tachibtc) ·
  [Explorer](https://signet.tachibtcscan.com/) · [Telegram](https://t.me/+hyoDQk1mUxxjMTgy)

### Agentic Markets Finalist (top 10)
Per person: 3–5 people → 1,000 USDC + 500 USDC travel; 2 people → 250 + 250; solo → 250.

## Security model (summary)
- Agent keys are limited Bloxchain roles (per-job cap, whitelisted payees): a leaked key can't drain anything.
- Users' keys are never touched; steers are EIP-712 signed with nonce + expiry; roles re-checked per message.
- Steers are **hints, not commands**: the agent tests every claim; contradicted steers are rejected and flagged.
- No wallet can hold two roles on one job (enforced in `GuildEscrow`).
- Generated exploit tests run in the local EVM only (`ffi` off, forbidden cheatcodes rejected).
- `.env` is git-ignored. **Testnet keys only.**

## Roadmap after the core
1. `web/`: Next.js room page at `/<ens-name>`: read rules, connect wallet, role badge, live feed, steer box
2. Bloxchain governed Account for the agent (allowed vs rejected payout) + leaked-key demo
3. Tachi deploy script with the Tachi SDK; wire evaluator → `creditSteer` / `approve`
4. Certification issue/revoke flow (ens-cli calldata) and score updates
5. Demo polish: countdown, red flash on proven critical, money-flow animation, QR join
