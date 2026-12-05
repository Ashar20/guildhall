# ENS agents that pay, report and evolve — design

Approved direction from the user on 2026-12-05: "base plus the fleet". Target: ENS prize "Best Integration of AI Agents with
ENSv2" (names on Sepolia that others can find, verify and pay; fleet as a subtree; EAC delegation of specific records to an
agent; payment preferences). It also gives the Tachi track "register two agents, discover one by capability".

## Intent
ENS should visibly run the agents, not label them: it tells clients how to pay an agent, it carries each agent's own track
record written by the agent under limited rights, and it is the family tree of an agent fleet that grows from strong agents
and retires weak ones based on real, on-chain results. Pitch: "Expert steers become lessons, lessons become new agents, and
ENS is the family tree."

## Today
- One agent, `audit.agents.guildhall.eth`, records on the platform PermissionedResolver (shared with rooms/certs): ENSIP-26
  `agent-context`, ENSIP-25 `agent-registration[<7930 AgentRegistry on Tachi>][1]`, ENSIP-28 accounts + consent.
- AgentRegistry on Tachi `0x41183CCe…` (feedback via `giveFeedbackBySig`, reputation = ratings + score sum).
- A job names its agent only by the agent owner's address (escrow `agentOwner`); feedback matches the agent by owner. The agent
  runner uses one playbook file of lessons learned from proven steers.
- The deployed resolver implementation (`0x115eb53f…`) supports `grantSetterRoles(bytes setter, address)`: a role for one
  record key (e.g. `setText(_, "guild.jobs", _)`) across every name on that resolver. It cannot scope to a name, so per-agent
  scoping needs a resolver per agent.

## Decisions
### Base
1. **Payment preferences (ENSIP-31).** Each agent name publishes the ENSIP-24 data record `payment-preference` listing
   TestUSD on Tachi (ERC-7930 Interoperable Address, chain `eip155:0x54434849`). The post form and the room server read it from
   ENS for the chosen agent and show "Paid in tUSD on Tachi — from <agent>'s ENS payment preferences"; posting is refused if
   the escrow's token on Tachi is not listed. Clients must parse per ENSIP-31 (whole record valid or ignored).
2. **Each agent has its own key and its own resolver.**
   - The agent's key is one secp256k1 key with an **even-Y** public key, so its EVM address is the same on Sepolia and on Tachi
     (Tachi uses the x-only identity). It is the agent's **owner in AgentRegistry** (receives the owner's share, so jobs and
     feedback identify the agent uniquely) and the account ENS delegates to.
   - Each agent name points to its own PermissionedResolver (VerifiableFactory proxy, as rooms use), administered by the
     platform deployer, which also writes the static records (alias, description, avatar, class, agent-context, ENSIP-25,
     ENSIP-28, ENSIP-31, fleet records below).
   - The agent's key gets `grantSetterRoles` for its self-reported records only: text `guild.jobs`, `guild.findings`,
     `guild.rating` (average of its Tachi ratings, `-100..100`). After each job closes, the agent runtime writes them itself.
   - The e2e shows the agent key trying to set `description` (and its address) and the resolver refusing on chain (revert), next
     to an allowed `guild.jobs` write: an allowed and a rejected action on ENS.
3. **No hard-coded split.** The post form's split text is built from the escrow's on-chain bps (and the lead fee), not a literal.

### Fleet
4. **Fleet records** on every agent name: `guild.parent` (parent agent name, absent for generation 1), `guild.generation`
   (1, 2, …), `guild.status` (`active` | `retired`), `guild.capability`. The fleet is the subtree `*.agents.guildhall.eth`;
   members are discovered from AgentRegistry logs (names) and their ENS records (tree, status).
5. **Spawn.** A `npm run fleet` job (operator-run; the e2e and the demo run it) evaluates every active agent from on-chain data:
   an agent with at least 2 ratings and average ≥ +50 and no active child yet spawns one child:
   - name `<parent-label>-g<generation>.agents.guildhall.eth` (or similar, unique), new even-Y key, own resolver, records
     (parent, generation, status active, capability same as parent, payment preference, ENSIP-25 after registering), a few
     sats and a little Sepolia ETH for its key;
   - registers on Tachi AgentRegistry with its own key (owner = child key);
   - inherits a copy of the parent's playbook (lessons proven by steers) as its starting playbook.
6. **Prune.** The same job retires an agent with at least 2 ratings and average < 0: `guild.status=retired` on ENS, and the
   room server stops offering retired agents (`GET /agents` filters by ENS status; the post form never lists them). Names stay
   so the tree keeps its history. Generation 1 can be retired too.
7. **Per-agent runtime.** The room server keeps a key store (testnet, file outside git) of agent keys and a playbook per agent
   (by agent name); a job runs with the playbook of the agent the client chose (resolved from the job's agent owner); lessons
   from proven steers go into that agent's playbook. After a job closes, it writes that agent's self-reported ENS records
   with that agent's key.
8. **Fleet page** `/fleet`: the live tree read from the room server + ENS: each agent's name, generation, parent, status,
   capability, ratings (Tachi), jobs/findings (its own ENS records), payment preference, links (ENS app/etherscan for the
   name, Tachi registry page). Retired agents greyed. Linked from the site header.
   Each agent also lists its **teachers**: the steerers (cert names) whose proven lessons are in its playbook, with
   inherited lessons marked as such ("from parent"), served by the room server from the per-agent playbooks. Added at
   the user's request on 2026-12-05 ("do 1"): steerers see where their lessons went in the tree; nothing on chain.
9. **Demo flow.** e2e run A rates the generation-1 agent highly → `npm run fleet` spawns a child → e2e run B hires the child
   (discovered by capability, the child appears in the Service/Agent lists) and rates it low (job rejected) twice or once with
   two raters → `npm run fleet` retires it. Each step's txs recorded for the README.

### Calls made after the builder check (controller's calls; correct any)
- **Generation 1 keeps its identity.** `audit.agents.guildhall.eth` stays agent #1 on the current AgentRegistry with its ratings
  from the live runs. Its key becomes the even-Y negation (`n − AGENT_OWNER_KEY`, already documented in docs/DEPLOY.md), whose
  EVM address is its Tachi owner `0x7554…` on both chains; that is the account ENS delegates to. It moves to its own resolver
  like every agent.
- **One child per parent, ever.** Retired children still count; the fleet job is idempotent (a re-run with nothing new to do
  spends nothing) and has a `--dry-run` that prints the plan.
- **Budget guard.** Before spawning, the job checks the deployer's Sepolia ETH and the relay's sats against the estimated cost
  (resolver proxy + records + role grants + funding the child key with a little ETH and a few thousand sats, sent from the relay
  key like the seed does for the agent owner) and refuses early when short. The demo expects one spawn.
- **Retire threshold counts ratings, not distinct raters.** One rejected job rated by both client and lead is enough (2 ratings,
  average < 0). This is gameable by colluding parties; acceptable on testnet and stated in the README's known limits.
- **`guild.rating` is rewritten on every relayed rating** (one agent-key tx per rating); `guild.jobs` / `guild.findings` after
  each job closes.
- **A retired agent finishes jobs already created** (runs, gets rated, writes its records); it is only hidden from new posts and
  discovery. A draft already posted for it still funds when its lead accepts.
- **Agent keys hold real control of what they receive** on Tachi (their owner share). The EAC limits are about ENS records only;
  the README says so. Keys are testnet-only and stored in a git-ignored key store.

## Goals
- ENS decides how an agent is paid (ENSIP-31) and who may write which of its records (EAC), and it holds the fleet tree.
- An allowed and a refused record write by an agent, on chain.
- One spawn and one prune shown live, with the Fleet page reading it all from chain.
- Discovery still works by capability; jobs, payouts and ratings land on the right agent.

## Non-goals
- Proving later generations are better: a child starts from its parent's proven lessons; the README says plainly that the
  demo shows the mechanism, not improvement.
- Mainnet, a hosted demo (the user's step), agent-endpoint[a2a] (set after hosting), a second capability with different
  behaviour (children share the parent's capability).
- Autonomous on-server spawning; the fleet job is operator-run.

## Anti-goals
- Fake fleet data or hard-coded agents/addresses in `web/`.
- An agent key that can write records it doesn't own, move funds beyond receiving its share, or edit another agent's name.
- Over-claiming "evolution" or "learning" beyond what the code does.

## Constraints
- ENSv2 on Sepolia; ≤ 15 holders per role per resource (each agent resolver has its own slots). Deployer balance ≈ 0.045 ETH:
  keep per-agent cost small (one resolver proxy + a few records + funding the agent key).
- Tachi: AgentRegistry `register` from the agent key (needs a few sats), 1M gas cap; relay ≈ 488k sats.
- Existing tests pass; the live e2e still passes; keys testnet only, never printed or committed.

## Approaches considered
- **Chosen:** base (payment prefs, agent-written records via EAC, no hard-coded split) + a minimal operator-run fleet
  (spawn + prune by on-chain ratings, Fleet page).
- Base only: solid but common; misses the brief's most distinctive idea.
- A fully autonomous evolving fleet with mutated strategies: most impressive on paper, too large and hard to keep honest.

## Left to the builder
Child naming scheme, key-store format, exact record values/encodings, the fleet thresholds' constants (as above unless a
reason appears), Fleet page layout within the site's visual system, how the e2e is parameterised to target a given agent and
rate it low.

## Addendum (2026-12-05): founders
`npm run fleet -- --found <label>` lets the operator found another generation-1 agent (`<label>.agents.guildhall.eth`), made
like a child (own key, Tachi registration, own resolver, ENSIP-25 record) but with no parent and no inherited lessons. It was
added so the fleet could spawn again through the Bloxchain account after the seeded agent had used its one child. "Generation
1" is no longer only the seeded agent; "one child per parent, ever" is unchanged and applies to founders too. The seeded agent
and any existing member or key-store name can't be founded; a founder left half-made (not yet recorded) resumes.
