# Guildhall market: post a task, register, apply, approve, hand off, steer

Date: 2026-12-04 · Status: draft for approval

## Why

Guildhall is "multiplayer AI for a market". YC's Fall 2026 *Multiplayer AI* request asks for shared
agent work that anyone can watch, steer mid-task and hand off, inside one team. Guildhall does the same
across strangers, which is why it adds identity (ENS), trust (certifications with proven scores) and
money (escrow with a profit split). Today the only way in is `curl POST /jobs`, nobody can register,
and the ENS names don't exist yet. This design turns the existing server, packages and contracts into
the full journey a judge can click through on a live link.

Prize tracks this must satisfy (README checklist): ENS names registered on Sepolia and resolving, no
hard-coded values, a working live demo link; a Tachi contract with a working end-to-end flow.

## The journey (decided with the user)

1. **Client posts a task.** Connect a wallet, pick the contract to audit from the list of bundled
   demo contracts (decided: no pasted or uploaded code this round), set the reward, set the
   minimum to apply (e.g. `certified:security`, optionally with a score floor), pick a **lead** and the lead's fee.
   This creates the task's room name, owned by the client, and funds the escrow.
2. **Steerer registers, once.** Connect, choose skills, mint `alice.certified.guildhall.eth`. No
   approval at this step. Score starts at **0** and rises only when a steer is proven.
3. **Steerer applies to a task.** Open the room link, tap *Request to steer*. The decision-maker sees
   the applicant's ENS name, avatar, skills, score and proven lessons.
4. **Client approves** (or the lead, if the client handed over). Approval = a member name
   `alice.<room>` minted under the room. Approved steerers' steer box unlocks.
5. **Hand-off to a lead.** The client can hand the decisions to an expert who will decide better:
   steerer approvals, judging whether a steer was proven (credit), and releasing the payout. The
   client can take steerer approvals back at any time before release.
6. **Steer → proof → pay.** Existing flow: signed steer, live ENS role check, agent writes an exploit
   test; a passing test is a proven finding and a playbook lesson. The lead credits the steer; at the
   end the lead releases the escrow.

Lead pay: a fixed share set by the client when posting (suggested 5–10%), taken from the agent
owner's share, paid on release whether or not anything was found, so the lead is paid for judging,
not for finding.

## Goals · non-goals · anti-goals

- **Goals:** every step above works from the browser on a public URL; ENS is the visible backbone
  (names for rooms, certs, members, agent, and primary names/avatars instead of addresses);
  every money decision traces to a person's signature.
- **Non-goals (this round):** auditing pasted, uploaded or deployed-address code (needs per-job
  sandboxes on a public server); stake-to-join (`guild.join=stake:N`), the Bloxchain governed account
  (roadmap item 2, separate), real token payments (TestUSD only), mobile polish, multi-agent swarms.
- **Anti-goals:** the server *making* decisions it should only *deliver*; any hard-coded room, cert
  or agent data in the UI; asking users to paste addresses or cert names the app can look up.

## Borrowed from YC multiplayer prior art (Linzumi, Dock, QM)

- **Decision inbox** for the client/lead: only steer requests to approve, steers to credit, payout to
  release.
- **Catch-up:** opening a room mid-job shows history (plan, findings, who steered what).
- **Presence by name:** who's in the room, as ENS name + avatar, not a count.
- **Pause:** the client (or lead) can pause and resume the agent.
- **Visible playbook:** each lesson shows who taught it.

## Approaches considered

1. **Users' wallets sign everything, on both chains.** Strongest trust story. Ruled out by research:
   Tachi transactions are signed with BIP-340 Schnorr keys through Tachi's SDK; MetaMask and other
   Ethereum wallets can't send them, and no Tachi browser wallet is documented.
2. **Hybrid (chosen).** On Sepolia, users sign their own ENS transactions in their wallet (the ENS
   track sees real ownership). On Tachi, users sign EIP-712 messages; the server relays them with a
   platform Tachi key that pays gas; `GuildEscrow` verifies the signature, so the server can deliver
   but never decide.
3. **Server does everything with the platform key.** Fastest, but fails the ENS track ("no
   hard-coded values", users owning names) and the project's own security model. Dropped.

The user said "do what's best"; the hybrid is Claude's call.

## Design

### Parts

```
web/            Next.js (App Router) + wagmi + viem. Pages: / (tasks + post), /register, /<room-name>
agent/          existing room server, extended: history, inbox, membership check, pause, Tachi relay
packages/ens    existing; + member lookup, cert lookup by wallet, write helpers (calldata builders)
packages/steer  existing; + typed messages for escrow decisions and applications
contracts/      GuildEscrow gains signature entry points, lead fee, evaluator change; TestUSD gains permit
```

### ENS layout (Sepolia, ENSv2)

| Name | Owner | Notes |
|---|---|---|
| `guildhall.eth` | platform | registered on Sepolia |
| `certified.guildhall.eth` | platform | own subname registry (VerifiableFactory); resolver owned by platform |
| `alice.certified.guildhall.eth` | steerer | minted on registration; address record = steerer's wallet; `guild.skills`, `guild.score`, `guild.status` |
| `rooms.guildhall.eth` | platform | own subname registry; issues room names to clients |
| `<slug>.rooms.guildhall.eth` | client | the room; `guild.*` rules in text records; its own subname registry for members |
| `alice.<slug>.rooms.guildhall.eth` | steerer | membership = approval |
| `audit.agents.guildhall.eth` | platform | ENSIP-26 `agent-context`, `agent-endpoint[...]`; ENSIP-25 `agent-registration[...]`; ENSIP-28 owned account; alias/description/avatar |

- **Who can write scores.** Cert names have no resolver of their own, so they are served by
  `certified.guildhall.eth`'s resolver, which the platform owns. The steerer owns the *name*; the
  platform controls the `guild.*` records on it. (ENSv2 per-key text grants are resolver-wide, so this
  is simpler and tighter than per-name grants.) The platform updates `guild.score` after a proven,
  credited steer, and sets `guild.status=revoked` to revoke.
- **Mint on registration.** The steerer's wallet submits the mint, using a registration contract or
  the platform as registrar, whichever ENSv2 allows (see Spike). The address record must equal the
  steerer's wallet, or `readCertification` rejects it.
- **Room creation.** The client's wallet deploys the room's member registry through VerifiableFactory,
  with role grants at initialize: client = admin + registrar. Hand-off grants the lead the registrar
  role on that registry; take-back revokes it.
- **Primary names.** The UI shows the reverse-resolved primary name + avatar for every address.

### Escrow on Tachi (contract changes)

- `TestUSD` gets EIP-2612 `permit`, so a client can authorize funding with a signature.
- `GuildEscrow` gains signature-authorized entry points; any caller (the relay) may submit them:
  `createJobBySig` (client sig + permit), `creditSteerBySig`, `approveBySig`, `rejectBySig`,
  `setEvaluatorBySig` (client). EIP-712 domain uses Tachi chain id `0x54434849`; per-signer nonces
  and expiry, like steers.
- `Job` gains `leadBps`, set at creation and paid to the evaluator on `approve`, out of the agent
  owner's share. Existing anti-collusion stays: client ≠ evaluator ≠ agent owner, steerers can't be any
  of them.
- **Lead and money (Claude's call).** Releasing money always needs a lead who isn't the client,
  because the existing rule stops a client from judging their own refund. So the client picks a lead
  when posting. By default the client keeps steerer approvals; *Hand decisions to an expert* gives
  the lead steerer approvals too. *Take back* returns steerer approvals to the client. The client may
  **replace** the lead while the job is open (`setEvaluatorBySig`), but can never be the evaluator.
- **Lead fee on every judgement (Claude's call, from "paid whether or not anything was found").**
  The lead's fee is paid on `approve` *and* on `reject`, so the lead has no reason to favour either:
  on reject the client gets the amount minus the lead fee. On `refundExpired` (nobody judged) the lead
  gets nothing. A clean audit with no credited steer is an `approve`: the agent owner gets the
  steerer pool too (existing behaviour, `test_noSteersMeansAgentGetsPool`).
- **Lead must accept (Claude's call).** The lead must hold a certification in the room's skill, at the
  client's chosen minimum score (default 0). The client's signed job + permit wait on the server until
  the lead signs *Accept*; only then is `createJob` relayed and the money locked. If a lead is
  replaced, the new lead must accept too.
- **Agent owner (Claude's call).** The agent is `audit.agents.guildhall.eth`, listed in
  `AgentRegistry` on Tachi; `/post` reads the agent from the registry (a picker with one entry today,
  which is the Tachi "discover & hire" step). Its owner is a separate platform wallet. The lead fee
  comes out of the owner's share, so `guild.split` keeps its meaning: platform and steerer shares are
  unchanged.
- **Signing domain (Claude's call).** Wallets refuse typed data for a chain they aren't on, and Tachi
  can't be added as a wallet network. Escrow messages and the TestUSD permit therefore use
  `chainId = 11155111` (Sepolia, where the wallet already is) with `verifyingContract` = the Tachi
  contract and a `salt` of `keccak256("tachi-signet")`. The contracts check that exact domain, so a
  signature can't be replayed on the Sepolia mirror (different contract address and salt).
- **Gas.** Tachi caps a transaction at 1,000,000 gas, deploys included, and `GuildEscrow` is already
  ~980K to deploy. Build with `optimizer_runs = 1`; if it is still over, move the signature entry
  points into a separate `GuildEscrowRelay` contract that the escrow trusts for each signer's
  verified intent.
- **Relay.** The server holds a platform Tachi key (Schnorr signer) and submits with the Tachi SDK
  (`buildCallTx` → `signEVMTx` → `sendEvmTx` → `getEvmReceipt`), checking receipt status since
  reverted txs still cost gas and a nonce.

### Room server additions

- `GET /rooms/<name>/state` → job, target, status, paused, history (last N events), presence (ENS
  names), pending applications. Events are stored in memory with history; a JSON file is fine.
- WS messages: `apply` (signed), `approve-member` (after the on-chain mint; the server re-reads ENS),
  `pause` / `resume` (signed by client or lead), `credit` / `release` / `reject` (signed EIP-712 →
  relayed to Tachi).
- Steer check adds membership: the signer's member name must exist under the room (cached ≤ 30s,
  like roles). Certification is still required for the skill/score minimum.
- `POST /jobs` stays for scripts; the UI posts via the signed `createJob` flow.
- After a credited steer: platform sets the steerer's `guild.score` on Sepolia.
- **Score rule (Claude's call).** Score = total points credited to the steerer across jobs, where the
  lead credits 1 (low), 2 (medium) or 3 (high/critical) per proven steer. Everyone starts at 0, so room
  minimums default to "certified in the skill, score ≥ 0", and demos use that; no seeded scores.
  Known gap, accepted this round: a client can name their own second wallet as lead and credit a third
  wallet. Mitigation later: count only one credit per (client, steerer) pair toward score.

### Pages

```
/                    Open tasks (room cards) · [Post a task]
/post                contract (picker over bundled demo contracts in contracts/src/demo) · reward · minimum to apply · lead (ENS name) · lead fee
                     → sign permit+job (Tachi, relayed) → create room name (Sepolia tx)
/register            connect (primary name + avatar) · skills → mint cert name (Sepolia tx)
/<room-name>         rules from ENS · role badge · presence · live feed + catch-up · playbook
                     steerer: [Request to steer] → steer box once approved
                     client/lead: decision inbox · [Pause] · [Hand decisions to an expert] / [Take back]
```

## Spike first (de-risk before building on it)

Do these on Sepolia and Tachi Signet, by script, before UI work. If one fails, use its fallback:

1. **Subname registry + mint** via VerifiableFactory for `certified.guildhall.eth`. Confirm the
   register function and the `ROLE_REGISTRAR` bit, and that a self-registration can mint to the
   caller. *Fallback:* the platform mints after a signed request from the steerer.
2. **Registrar role granted to an EOA (the lead) after initialize, then revoked.** *Fallback:* the lead
   signs approvals; the client's wallet or the platform mints the member name; membership is still in
   ENS.
3. **viem resolves ENSv2 names** on Sepolia (`getEnsText`, `getEnsAddress`, primary name) with the
   repo's viem version; upgrade if needed.
4. **`ecrecover` works on Tachi** and `GuildEscrow` with the sig entry points deploys under 1M gas.
   *Fallback:* the split relay contract described above.
5. **Tachi SDK runs in the Node server** with the platform key.

## Left to the builder

Visual design; how the server lists the demo contracts (e.g. `GET /targets` reading
`contracts/src/demo`, rejecting any other path in `POST /jobs`); the event history store; room slug format; exact EIP-712 type names; the inbox
sort order; how long to cache membership (≤ 30s); scripts to seed `guildhall.eth`, the agent profile
and a demo room; hosting (a Vercel web app + a hosted room server with a public WebSocket URL).

## Risks

- ens-cli is "experimental"; its Sepolia contract commit and the docs' don't match. Prefer the
  documented contract calls; use ens-cli only as a calldata helper.
- Tachi browser/SDK details beyond the docs are unconfirmed. The relay keeps them server-side.
- Repo: `guildhall/` sits untracked inside the `~/Wrk` git repository. The Bloxchain track asks for a
  public repo, so Guildhall likely needs its own.
