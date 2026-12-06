```text
           .:::::::::::::::  ::::::          ::::::    :::: :::::::::::::::.      .::::::
      :+#%#%#%#%%%#%#%#%%%= *%#%%%*         +%#%%%# =%#%%%=.#%#%%%#%#%#%%%#%#%*: .#%#%#%-
     +@%@%@%@%@%@%@%@%@%@#:=@%@%@#         .@%@%@%-+@%@%@#.#@%@%@%@%@%@%@%@%@%@# +@%@%@#
    *%%%#%#+-------------:.%#%%%#=         %#%%%#* %#%%%#==@#%%%#=------*%%@#%%*.%%@#%%=
   -@%@%@%:               +%@%@%%         =%@%@%@:%%@%@%% #%@%@%*       =%@%@%%:*%@%@%%
   ##%#%#*    +%#%#%#%+. .#%#%#%=         *%#%#%*-#%#%#%:=#%#%#%       .*%#%#%+-#%#%#%.
  +%@%@%%    -@%@%@%@%@#:#@%@%@#         =@%@%@%.*@%@%@*.%@%@%@-       =@%@%@%-#@%@%@+
 :#%#%%%=    :---%%%#%%*-%%%#%#-         %%%#%%=:%%%#%%:+%%%#%*        %#%%%#+-%#%%%#:
 +@%@%@#        =%@%@%%.#%@%@%*         *%@%@%#.@%@%@%+:@%@%@%=       *%@%@%% %%@%@%*
.%#%#%#%:......+%%#%#%--%%#%#%*:.......*#%#%#%-+%%#%#%.*%%#%#%.......*#%%%#%=+#%%%#%*:.........
:%@%@%@%@%@%@%@%@%@%%= %@%@%@%@%@%@%@%@%@%@#= :#@%@%@+-%@%@%@%@%@%@%@%@%@%%= +@%@%@%@%@%@%@%@%*
 .*@#%%%#%%@#%%%#%+:   %#%%@#%%%#%%@#%%%#=.   =%#%%%= *%#%%@#%%%#%%@#%%%+:    :%#%%@#%%%#%%@#%:
   .=-=-=-=-=-=-.       :-=-=-=-=-=-=--.      =-=-.  .=-=-=-=-=-=-=-=-.         :-=-=-=-=-=-=-
```

# Guildhall

**A multiplayer marketplace where certified experts steer AI agents and share the profit.**
ETHGlobal *Agentic Markets* · Tracks: **ENS + Bloxchain (ParticleCS) + Tachi**

Clients hire AI security-audit agents. Certified experts join a live job by opening the room's ENS name,
steer the agent ("check `withdraw()` for reentrancy"), and get paid when their steer is **proven** by a
passing exploit test. A certified evaluator releases the escrow; the fee splits between the agent owner,
helpful steerers and the platform. Every proven steer becomes a lesson, so the agent gets smarter each job.

---

## Architecture

![Guildhall architecture: the wallet and web app talk to the room server, which reads and writes ENS on Sepolia, relays escrow messages to Tachi on Bitcoin Signet, relays owner approvals to the Bloxchain fleet account, and runs the audit agent that calls the Claude API. A security block under the web app, tied into the flow, covers key custody, escrow controls, the server's limits and the offline sandbox for exploit tests](docs/architecture.svg)

<sub>Also as a [PNG](docs/architecture.png). The SVG embeds its font, so it looks the same everywhere.</sub>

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
npm run fleet -- --dry-run          # the fleet plan (spawn / retire from on-chain ratings); drop --dry-run to send
npm run blox:setup                  # the fleet's Bloxchain account on Sepolia (idempotent; needs the seed's registry settings; writes FLEET_ACCOUNT_ADDRESS, FLEET_BOT_ADDRESS and the role keys to .env)
npm run blox:demo                   # records the account's allowed action and its three on-chain refusals
npm run fleet -- --held             # with the account: list held payments; --approve <id> | --cancel <id> | --fund <child name>
npm run fleet -- --found <label>    # found a new generation-1 agent <label>.agents.guildhall.eth (made like a child, no parent)
```

`forge test` covers the escrow, relay, registrars and both exploit tests: the reentrancy drain on
`VulnerableVault`, and the control showing `SafeVault` holds. `npm test` runs the TypeScript suites.
Hosting (container + Vercel) is in [docs/DEPLOY.md](docs/DEPLOY.md).

### Bloxchain: the governed fleet account

`npm run fleet` used to act on Sepolia with the deployer's single key. With `FLEET_ACCOUNT_ADDRESS` set (the room server also reads `FLEET_BOT_ADDRESS`), the fleet's Sepolia
authority is an official Bloxchain **BasicAccount** instead (one account, minted through the official Sepolia BasicFactory,
catalog `createx-v1.1.0`, time-lock 1 day). The fleet bot can retire an agent by itself, but it cannot pay anyone without
the owner's signature, and it cannot touch anything it was not given. Without the variable the fleet and the room server
behave exactly as before.

| Role in the account | Key (testnet, in `.env`) | Who it stands for |
|---|---|---|
| OWNER | `DEPLOYER_KEY` | the human operator: approves or cancels held payments, configures the account |
| BROADCASTER | `BLOX_BROADCASTER_KEY` | a relayer: submits signed meta-transactions and pays gas; cannot act alone |
| RECOVERY | `BLOX_RECOVERY_KEY` | ownership recovery (unused in the demo) |
| FLEET_BOT (custom role, 1 wallet) | `FLEET_BOT_KEY` | the automated fleet job |

Owner, broadcaster and recovery are three different addresses. **In this demo one machine holds all four keys**; a real
deployment would put them on separate machines (the bot on the job runner, the owner on the reviewer's device).

**What the account governs**
1. **Retire (immediate, rule-bound).** The bot signs a meta-transaction "account calls `setText(name, "guild.status",
   "retired")` on resolver R"; the broadcaster submits it. Two layers decide: Bloxchain checks that the bot holds that role
   grant and that R is on the account's `setText` whitelist; the ENS resolver then checks that the account holds the
   `guild.status` setter role on R. Bloxchain decides who may act, on which contract and when; ENS decides which record.
2. **Fund a new child (held for review).** The bot requests a native transfer of 0.002 ETH from the account's balance to the
   child's key; it waits in the time-lock. The owner approves it at once with a signed meta-transaction (submitted by the
   broadcaster) or cancels it (the signed approval, `approveTimeLockExecutionWithMetaTx`, skips the release time by design; a direct `approveTimeLockExecution` must wait it out): `npm run fleet -- --held`, `--approve <id>`, `--cancel <id>`. A re-run never requests the
   same funding twice, and a cancelled one is not re-requested until `--fund <child name>`.
   **The owner approves from their own wallet:** on `/fleet` the account's owner sees Approve / Cancel on each held request,
   signs the owner meta-tx in the browser, and the room server's broadcaster only relays it after checking signer, account,
   action and expiry (`POST /fleet/account/meta-tx`, agent/src/owner-relay.ts). The owner key never sits on the server, and
   routine approvals no longer need `DEPLOYER_KEY` on the operator machine; `--approve` stays for whoever holds it.
3. **Whitelisting a new agent's resolver** is the owner's act at spawn; until then the bot cannot touch that agent's records.
4. **A child's ENS setup (held for review).** The bot files time-locked requests and the account executes each after the owner
   approves: (a) `deployProxy` of the child's PermissionedResolver with its identity records (capability, generation, parent,
   status, ENSIP-25/28/31 records), the account as its admin; (b) a `multicall` of setter grants (`guild.status` to the account;
   the scoreboard keys and the profile texts alias, description, avatar, class, agent-context to the child's own key); (c) the
   name mint in `agents.guildhall.eth` to the account's owner (the account can't hold ERC-1155). The child then writes its own
   profile texts. Every pending request is compared byte for byte with what the fleet would file for that child; anything else
   is shown decoded in full and marked UNEXPECTED, and `--approve` refuses it without `--force-unexpected`. Request gas comes
   from the node's estimate (+20%), refused above Sepolia's 2^24 per-transaction cap.

**Refused on chain** (each a mined, reverted transaction, linked in Live run 6): the bot's `setText` on a resolver that is not
whitelisted (`TargetNotWhitelisted`); the bot submitting an immediate payment to itself, which it lacks the right to do (`NoPermission`: the bot's own request-and-approve transfer is refused); the owner approving a held payment
directly before its release time (`BeforeReleaseTime`).

**What the deployer still holds, and what is unchanged.** The deployer (platform admin) runs the one-time setup: `seed`,
`blox:setup` (which also hands `ROLE_REGISTRAR` on `agents.guildhall.eth` to the account and revokes its own), and the
children made before Live run 11, whose resolvers it still administers. New children are set up by the account (item 4). Agents' own keys are not under Bloxchain, and Tachi has no Bloxchain deployment:
AgentRegistry registration and sats are unchanged. **Limits:** native-transfer recipients cannot be whitelisted in Bloxchain
Engine 1.1.0, so the owner's review is the only control on payouts; handler-selector grants cannot be revoked (disabling the
bot means revoking its wallet). An approve that fails inside leaves the child unfunded, and the next fleet run requests the funding again (still held for the owner). Meta-tx batches need generous fixed gas limits (see docs/DEPLOY.md).

The Bloxchain [Builder Feedback Form](https://forms.gle/DKkTisEkeEeh7nay7) and the 2-4 minute video are the user's steps and
are not done yet.

## ENS devices: keeping a steerer's session safe

A steerer's wallet signs every steer, so a stolen browser session or a leaked key could steer in their name and take their share.
A **device** closes that: a passkey (WebAuthn) registered as an ENS name under the steerer's certification,
`laptop.alice.certified.guildhall.eth`. Once a cert name has any device, the room server refuses its wallet-signed steers
("this steerer steers from a device"). A steer then needs a device's passkey tap plus a short-lived session key.

**What it stops**
- **Hijack of a session.** Another origin's tab, or anything copied out of browser storage, can't steer: the wallet path is
  closed for a cert name with a device, the session key is non-extractable and bound to a pass, and a session key signs steers
  only (never escrow, apply or control messages). **What it does not stop:** code running in a compromised browser, or XSS on the
  Guildhall origin, can put its own session key into a pass before the user's tap. It can't steer silently, because every pass
  needs the steerer's passkey tap, and what it gets is limited to one room, one job and at most 4 hours (or the job's deadline,
  if sooner). The device is named on every steer, so the room sees it. The cert name's wallet is also still the root: whoever holds
  that key can remove the devices (and, once the room server's device-list cache expires, wallet-steer again) or add their own device.
- **Seat sharing, made visible, not impossible.** Every steer names its device (`steer.received` carries `device` and `synced`),
  and the feed shows "alice… is now steering from `laptop.alice…`" with a "(synced passkey)" tag when the passkey is backed up. Someone who lends
  their seat lends a passkey the room can see; nothing stops them.
- **Revocation.** The steerer removes the device on the Devices page, an ENS transaction from the cert name's wallet. The room
  server watches DeviceKeeper's `DeviceRemoved` events (polled every 4 s) and ends that device's session as soon as the removal
  is mined: the next steer gets "device revoked" and the room sees `device.revoked`. A fresh ENS re-check every 60 s is the
  fallback if an event is missed.

**A synced passkey covers all of the account's devices.** Most platform passkeys sync (iCloud Keychain, Google Password Manager),
so one device name can be usable from every device signed in to that account. (In Guildhall's UI a device steers from the browser that
registered it, because the credential id is kept there; the security property still holds: a synced passkey covers the account's devices.) The device's record says whether the passkey was
backed up at registration (WebAuthn BE/BS flags), and the room server also reads the flag from each assertion.

**How it works**
1. `DeviceKeeper` (contracts/src/DeviceKeeper.sol) mints device names for the cert name's owner only (`certRegistry.findOwner`),
   up to 8 per cert name. Each cert name gets its own device registry (the keeper holds only registrar and unregister roles in it), and
   all device names share one resolver the keeper owns, so the keeper can't write any cert, room or member record. A cert name
   re-issued to a different owner doesn't inherit the old owner's devices; the same owner keeps theirs.
2. The Devices page (`/devices`) adds a device: it creates a passkey, then `addDevice(certLabel, deviceLabel, pubkey, rpId, synced)`
   writes the three records ([docs/ens-device-convention.md](docs/ens-device-convention.md)). It also lists and removes devices.
3. In a room, the steer box asks for a passkey tap, which signs a **pass**: cert name, room, job id, device name, a fresh session
   public key and an expiry. The room server checks it against ENS (device exists, held by the cert name's holder, same rpId, same
   key) and shows `device.active` to the room.
4. Steers are signed by the session key (WebCrypto ECDSA P-256) over the same EIP-712 `Steer` a wallet would sign. The server
   still checks the steerer's ENS role and membership on every message, and credit goes to the cert name's address.

**Use it**
```bash
npm run deploy:device-keeper      # once, after the cert registrar; writes DEVICE_KEEPER_ADDRESS and NEXT_PUBLIC_DEVICE_KEEPER
# room server: DEVICE_KEEPER_ADDRESS, PASSKEY_RP_ID (default localhost), PASSKEY_ORIGINS (default http://localhost:3000)
# web: NEXT_PUBLIC_DEVICE_KEEPER, NEXT_PUBLIC_PASSKEY_RP_ID
```
Open `/devices`, connect the steerer's wallet, add a device (a name of 3 to 32 characters, a-z 0-9 and -). In a job room the
steer box then offers "start steering on this device". Without `DEVICE_KEEPER_ADDRESS` the room server has no devices and every
steerer steers with a wallet, exactly as before. `E2E_DEVICE=1 npm run e2e` runs the whole flow with a scripted P-256 passkey
(generated per run, never printed); see Live run 7.

**On Sepolia.** The DeviceKeeper deploy and the platform's `ROLE_SET_SUBREGISTRY` grant at the certified registry's root are done:
deploy [`0xc9fd0490…`](https://sepolia.etherscan.io/tx/0xc9fd0490c822560a0c033c7ff6f50e6a346fc1382dfb003d72b1a984c47975e9), grant
[`0x30191adf…`](https://sepolia.etherscan.io/tx/0x30191adf511562cf8db5cbbfe572dd926797490da964187bb36ef598579bf39b).

**Limits**
- **A session never outlives the pass's 4 h or the job's deadline.** The room server stores the session's expiry as the lesser of
  the pass's expiry and the job's escrow deadline (the pass itself is still accepted). A pass is also bound to one job id, and the
  server drops it when that job is released or refunded. Admin jobs without a deadline are capped by the pass only.
- **Seat sharing is visible, not impossible,** and **a synced passkey covers all of the account's devices** (above).
- **Device changes take effect when the event is seen, about 4 s after the block.** A `DeviceAdded` event closes the cert name's
  wallet path at once (for 60 s even if a lagging RPC still lists no device); a `DeviceRemoved` event ends the device's session.
- **Sessions, retired keys and replay nonces survive a restart** (saved in the room server's store); sessions restored at startup
  re-read ENS on their first steer.
- **The session key lives in memory,** so a page reload needs a new passkey tap.
- **A device is tied to a site.** Its rpId is stored in its record; moving from `localhost` to a hosted domain needs new devices.

## ENS tree (Sepolia, ENSv2)

| Name | Owner | Records / role |
|---|---|---|
| `guildhall.eth` | platform | registry `0x78E5f302781BA7b37aaE84015B8f0Ca2b0e8cf8F`; all records on the platform PermissionedResolver `0x1Bc5504BDE0e36Be991daBc88af776323f238cBE` |
| `certified.guildhall.eth` | platform | registry `0xDe4657A67E103568D95AD92Fd493B671b51c2624`; steerers self-register, with an existing member's vouch, through CertRegistrar `0x9c0A676E7cc2E1E543abaf73c43B4512f79ad505` (one cert name per wallet) |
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
`agent-context` (ENSIP-26), `agent-registration[0x0001000004544348491441183cce7d26a32fdc15d83f4a9fbb0ddfa688a9][1]=1`
(ENSIP-25: the ERC-7930 address of AgentRegistry on Tachi, chain id `0x54434849`, agent #1; the previous registry's key was cleared when it was redeployed), and
ENSIP-28 data records `accounts[1413695561]` / `accounts-chains` / signed consent listing the agent
owner's Tachi account `0x7554Bf3Be785553C8F1472DB24E7a772161C8921`. `agent-endpoint[a2a]` is set
once the room server is publicly hosted (`PUBLIC_ROOM_SERVER_URL`, see docs/DEPLOY.md).

## Deployed contracts

**Tachi Signet** (chain id `0x54434849`, RPC `https://rpc-signet.tachibtc.com`)

| Contract | Address |
|---|---|
| TestUSD | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` |
| GuildEscrowRelay (EIP-712 verifyingContract; credit attestor `0x2c5f29Dd6510f96fd000f0EE890f617fc12D9C9f`) | `0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3` |
| GuildEscrow | `0x38a3E632C18E48b9f7c5870A5988532B5fA02A63` |
| AgentRegistry | `0xCE982D9c1F5c5925451F81b75BC25790Cf74E142` (logs from height 2099083; agent #1 = `audit.agents.guildhall.eth`; the fleet migrated as #2-#5, see Live run 10) ([registry page](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142)) |

Redeployed on 2026-12-06 so credits need the room server's co-signature (Live run 10). Retired, in order: escrow
`0x0dDD82BF…`, relay `0x9CD173c8…` and AgentRegistry `0x41183CCe…` (2026-12-05, Live runs 1-9); before them `0xAb63876F…6552`
(registry) and the first escrow `0x3F2614F7…E56E`, relay `0xeBA980Ab…74e5`, registry `0xC04A16AA…48F1`; see Known limits for
the job stranded there.

**Sepolia**: CertRegistrar `0x9c0A676E7cc2E1E543abaf73c43B4512f79ad505` (one cert per wallet, a vouch from an active member with score >= 10 to register; the previous `0x6169641a…` and `0x5845F4CC…` can no longer mint), RoomRegistrar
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

### Payment preferences, agent-written records and the fleet

**Payment preference (ENSIP-31).** Each agent publishes `payment-preference`, an ENSIP-24 data record: concatenated
ERC-7930 addresses of the tokens it accepts, here TestUSD on Tachi (`eip155:0x54434849`; see `packages/ens/src/payment.ts`).
The room server reads it before it drafts an escrow. `GET /escrow/terms` returns the token and chain to use. A draft is
refused when the agent's preference does not list tUSD on Tachi, or when the agent is retired.

**The agent writes its own track record.** `guild.jobs`, `guild.findings` and `guild.rating` (average of its Tachi ratings,
`-100..100`) are written by the agent's own key after each job closes. That key holds `grantSetterRoles` for those three text
keys on its own PermissionedResolver and nothing else (`scripts/lib/agent-name.ts`), so it cannot change `description`, its
address or its payment preference. The e2e shows both sides: an allowed `guild.jobs` write by the agent key, and the same key's
`setText(description)`, which mines as a revert (`EACUnauthorizedAccountRoles`). The room server emits `agent.records` when the
write lands and `agent.records.failed` when it does not.

**Fleet records** (set by the operator): `guild.parent`, `guild.generation`, `guild.status` (`active` or `retired`),
`guild.capability`. Children are named `<label>-g<gen>.agents.guildhall.eth`, each with its own resolver and key. Generation 1,
`audit.agents.guildhall.eth`, moves to its own resolver and keeps its existing AgentRegistry registration and ratings (#1 in the current deployment).

**The fleet job.** `npm run fleet` (`scripts/fleet.ts`, run by the operator) reads every agent's ratings from AgentRegistry and
its fleet records from ENS, then plans:
- **Eligibility.** An agent is judged only once its ratings come from at least 2 distinct finished jobs with 2 distinct escrow
  clients. Each job counts once (the mean of its client's and lead's ratings); the average is over jobs. The output says why an
  agent isn't eligible yet (e.g. `needs ratings from 2 clients (has 1)`). Live runs 5 and 8 used the earlier rule (2 ratings).
- **Spawn** a child of an eligible agent averaging +50 or more. One child per parent, ever. The child gets
  a new key in the key store, a copy of the parent's playbook, a few sats from the relay key, registers itself on AgentRegistry
  and gets its own ENS name with the ENSIP-25 record.
- **Retire** an eligible agent averaging below 0: `guild.status = retired` (through the Bloxchain account when it is set up). The room
  server then hides it from `GET /agents` and refuses drafts for it.
- A budget guard stops any spawn when the deployer holds under 0.01 ETH or the relay under 10,000 sats.

`npm run fleet -- --dry-run` prints the plan and sends nothing. The job is idempotent and resumes a half-made child.

**`/fleet` page.** The web app's `/fleet` shows the tree from `GET /fleet`: each agent's generation, parent, status,
capability, Tachi ratings, its own `guild.*` records, payment preference, the agent name linked to the ENS app and the owner address linked to the Tachi explorer. Retired agents are greyed.
Each agent also lists its teachers: the steerers whose proven lessons are in its playbook, with each teacher line showing "(N inherited)" for
lessons that came from the parent (`GET /playbook?agent=<name>` serves the playbook).

## Prize tracks: requirements checklist

### ENS: Best Integration of AI Agents with ENSv2 ($5,000)
- [x] ENS clearly improves identity/discoverability (rooms, certs, member names and the agent are all names; roles are read live from ENS)
- [x] Agents act through ENS: ENSIP-31 payment preferences decide how an agent is paid, each agent writes its own track record under EAC limits (allowed and refused write in the e2e), and an operator-run fleet spawns and retires agents from on-chain ratings ([above](#payment-preferences-agent-written-records-and-the-fleet))
- [ ] Join-by-link (not exercised in the live run)
- [x] Names registered on **Sepolia or Mainnet** and resolving (bonus: Mainnet)
- [ ] Functional demo, **no hard-coded values**. The live run (below) worked. Contract addresses come from `.env` (written by the deploy scripts), room rules from ENS text records, the agent from AgentRegistry logs and the split bps from the escrow on chain. Still hard-coded: the post form's split string (`owner=60,steerers=30,platform=10`, which mirrors the escrow's immutable bps) and the fixed set of demo targets.
- [ ] **Working live demo link** (a video alone doesn't qualify)
- Docs: [ENSIP-25](https://docs.ens.domains/ensip/25) · [ENSIP-26](https://docs.ens.domains/ensip/26) ·
  [ENSIP-28](https://docs.ens.domains/ensip/28) · [ENSIP-31 Payment Preferences](https://docs.ens.domains/ensip/31) ·
  [ENSv2](https://docs.ens.domains/ensv2/overview) · [ens-cli](https://github.com/ensdomains/ens-cli) ·
  [Building with AI](https://docs.ens.domains/building-with-ai/)

### Bloxchain (ParticleCS): Best Governed Agentic App ($1,750)
- [x] Latest public `@bloxchain/contracts` 2.0.0 + `@bloxchain/sdk` 2.0.2, **official deployment addresses** (read from the package's `official-deployed-addresses.json`, never hard-coded)
- [x] Deploy on a supported network (**Sepolia is supported**) with ≥1 governed Account: the fleet account `0x20E5e5a1…264f`, minted by the official BasicFactory
- [x] Public repo with setup, architecture, explorer/tx links (below, and [Live run 6](#live-run-6-2026-12-05-bloxchain-the-governed-fleet-account))
- [ ] **2–4 min video** showing an **allowed** and a **rejected** action enforced on-chain (the user's step; the on-chain actions and links exist, see Live run 6)
- [ ] [Builder Feedback Form](https://forms.gle/DKkTisEkeEeh7nay7) + note completion in write-up (the user's step; not done yet)
- Docs: [Developer docs](https://docs.bloxchain.app/developers) · [GitHub](https://github.com/PracticalParticle/Bloxchain-Protocol) ·
  [Deployed addresses](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/official-deployed-addresses.json) ·
  [SDK](https://www.npmjs.com/package/@bloxchain/sdk) · [Contracts](https://www.npmjs.com/package/@bloxchain/contracts) · [App](https://bloxchain.app)

### Tachi: Best Agentic App on Bitcoin ($1,750)
- [x] Contract deployed on **Bitcoin Signet** via Tachi + working **end-to-end** flow
- Our angle: "Discover & hire agents"
  - [x] Register the agent on Tachi (AgentRegistry #1, `audit.agents.guildhall.eth`)
  - [x] Discover it via `GET /agents` (AgentRegistered logs)
  - [x] Hire it: an escrowed job with a designated evaluator (`GuildEscrow`, funded and paid out in the live run)
  - [x] Discover by capability: `GET /agents?capability=security-review`; the post form's **Service** list comes from the
    registry and narrows the agents offered; `npm run e2e` hires the agent it discovers for `security-review`
  - [x] Record feedback: after the job is approved or rejected, its client and its lead each rate the agent in the room
    (1-5 stars mapped onto -100..100, optional note). Their wallet signs EIP-712 `Feedback` on Sepolia; the room server checks it
    and relays it to `AgentRegistry.giveFeedbackBySig` on Tachi, which re-checks the signer is a party of a finished job done by
    this agent, once per party. The feed links the tx; `GET /agents` and the post form show each agent's rating count and
    average. `npm run e2e` rates the agent from both wallets and checks `FeedbackGiven` and the new totals
    (live: [run 4](#live-run-4-2026-12-05-agent-feedback-on-the-redeployed-registry), client `77ea7f46…` and lead `caeeb17d…` on the
    [registry page](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9))
- [x] README: [what runs where](#tachi-what-the-agent-does-on-its-own-where-tachi-is-used-what-is-mocked) and a
  [security note](#security-note) (key custody, spending controls, trusted services, known limits)
- [ ] Public repo + short demo video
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
| Lead accepts → `createJobBySig` (escrow funded, `job.funded`) | Tachi | [`5eef26dfe7…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| Steer "check withdraw() for reentrancy" → `steer.confirmed` + `finding.proven` `J1-1` (critical, PoC passed in the forge sandbox) | off-chain | (signed EIP-712) |
| Lead credits 3 for `J1-1` → `creditBySig`; alice's `guild.score` reads **6** on Sepolia (written by the scorer) | Tachi | [`de96c40870…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| A second credit for `J1-1` → refused ("this finding was already credited"), nothing relayed, score unchanged | off-chain | (none) |
| Lead approves the payout → `releaseBySig` (`job.approved`) | Tachi | [`9ab0c015b7…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |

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

### Live run 4 (2026-12-05): agent feedback on the redeployed registry
`npm run e2e`: **23/23 steps passed in 3.8 min** against live Sepolia and Tachi Signet. Room
`vulnerablevault-kslu.rooms.guildhall.eth`, job #2; the agent was discovered with `GET /agents?capability=security-review`;
alice's steer was proven (`J2-1`, critical) and credited 3 points (`guild.score` 9); the payout split matched (platform 10,
steerers 30, lead 5, agent owner 55 tUSD).

| Step | Chain | Tx (Tachi txs are listed on the [relay](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) / [registry](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9) pages) |
|---|---|---|
| Lead accepts → `createJobBySig` (job 2 funded) | Tachi | `1251bf20d1c698692785564ed2a74b486ea60d9f9751d35b0a8797f86f9246c3` |
| Lead credits 3 for `J2-1` → `creditBySig` | Tachi | `adb01cc6d886244fbca5e31e8d5588b593e638cff44473151281275e8bb8e3e4` |
| Lead approves → `releaseBySig` | Tachi | `2652400fcf06ba91909f9ad18dca87f2f9654ba1e5e88c2108dbe06b03e60e40` |
| Client rates the agent 5/5 → `giveFeedbackBySig` (`FeedbackGiven`, score 100) | Tachi | `77ea7f463251e8064b68397b3e38d3fadc1967c0b5e733bdd69e0f570d16a0db` |
| Lead rates the agent 4/5 → `giveFeedbackBySig` (score 50) | Tachi | `caeeb17d03cb432e4cecbfb0adc8eb60d2a50e19fcfe494ba1e57e8c701c9ce9` |
| Agent #1 reputation 0 → 2 ratings, score sum 150 (on chain and in `GET /agents`); a second client rating refused, nothing relayed | Tachi / off-chain | (read) |
| Room opened (member registry, `RoomRegistrar.open`) | Sepolia | [`0xd6162a00…`](https://sepolia.etherscan.io/tx/0xd6162a0048115a775a0df5753448cfbf159702fef47be14a374450639e461dd9), [`0x73f2073e…`](https://sepolia.etherscan.io/tx/0x73f2073e653309c0d76f4a63387bae18e46e01e528fc4f79c08cf8299a767f4a) |
| Hand-off to the lead; lead approves alice (name + `setAddr`) | Sepolia | [`0x546ef373…`](https://sepolia.etherscan.io/tx/0x546ef373d9f284fa1c6e9fb0b3b9414facc6185fc0d1cf83a6f872246e7d1ab6), [`0xf58a7f8d…`](https://sepolia.etherscan.io/tx/0xf58a7f8da2eb3fcc2af337441a1a8f247530cd0d70ce9ebf7e1deed2b69e1b93), [`0xf6705a79…`](https://sepolia.etherscan.io/tx/0xf6705a79257c8f4def0835f4db7f7a92d4a07e441cb8c90e5c7902ede28d0d8c) |

### Live run 5 (2026-12-05): the fleet demo
Flow: `npm run seed` moves generation 1 to its own resolver; `npm run e2e` hires it, approves the job and rates it 5/5 and
4/5; `npm run fleet` spawns a child; `E2E_AGENT=audit-g2.agents.guildhall.eth E2E_OUTCOME=reject E2E_STARS=1,1 npm run e2e`
hires the child, rejects its job and rates it 1/5 twice; `npm run fleet` retires it. Run A passed **27/27 steps in 4.1 min**,
run B **25/25 in 3.0 min**. A re-run of seed and of the fleet job after each step sent nothing. The room server picked up the
child's key from the key store without a restart. This shows the mechanism, not that children are better.

| Step | Chain | Result / tx |
|---|---|---|
| Seed: deploy generation 1's own resolver, point `audit.agents.guildhall.eth` at it (`0xb955F232…`) | Sepolia | [`0xe603e3c3…`](https://sepolia.etherscan.io/tx/0xe603e3c3fdcc26bce52d5c75b9660b17c3f31b1e04f7bc12f40d96a6f205eb56), [`0xe99dc4e9…`](https://sepolia.etherscan.io/tx/0xe99dc4e974a4ef851ff2886abce3f9947c900948a9671cbf40f90da9d5dd2d32) |
| Seed: ENSIP-31 `payment-preference` (tUSD on Tachi) | Sepolia | [`0x4d48b00c…`](https://sepolia.etherscan.io/tx/0x4d48b00ceb6edeee1fc9ad61eed4e2d07e2d64800dc39c108673e7c7366b1a75) |
| Seed: the agent key may set `guild.jobs`, `guild.findings`, `guild.rating` only | Sepolia | [`0x74f31350…`](https://sepolia.etherscan.io/tx/0x74f31350f7524381332608f178135f700cef34fd9490f2b91d4c42cf33b13bff), [`0x2646ed10…`](https://sepolia.etherscan.io/tx/0x2646ed10940b279f86807b3b39497bd61538938998862a49e588dc902ad0364e), [`0xb87f3a9b…`](https://sepolia.etherscan.io/tx/0xb87f3a9b714fbfe4199900c29cc8c3c960bcbedc7e50c966ffc4c0285ee0cdd3) |
| Run A: job 3 in `vulnerablevault-kwxk.rooms.guildhall.eth`, approved → `releaseBySig` | Tachi | `4498fc82a30300d59f77f67f383862e96920f635bd7cd049bdcb1ef07f35928c` |
| Run A: generation 1 writes `guild.jobs`/`guild.findings` from its own key (allowed) | Sepolia | [`0xe19aaa0d…`](https://sepolia.etherscan.io/tx/0xe19aaa0ddbd7c1f2fa47a5e94f2ce6c31e5dd0a8adfc0a6c0fc67fecb853c656), [`0x4be0d961…`](https://sepolia.etherscan.io/tx/0x4be0d96126e9669633fc1805c53d98a4dcbe2852248eae61fd0fa65641638ff5) |
| Run A: client 5/5 and lead 4/5 → `giveFeedbackBySig`; agent #1 at 4 ratings, avg +75 | Tachi | `25010b94a77fea7083c4eebe6779d02abbe6ef5fa8f3e16fb31a949a34137158`, `2debe21798691ad4bbeb2b3462ac3d04e9938094f12980abcd4f281ee30b4006` |
| Run A: generation 1 writes `guild.rating` = 75 | Sepolia | [`0xbbb60cee…`](https://sepolia.etherscan.io/tx/0xbbb60cee59575da57690d603a4877bfee37ed03c1c77a6172dc30702bf1924aa) |
| Run A: the same key tries `setText(description)` → mined and **reverted** (`EACUnauthorizedAccountRoles`) | Sepolia | [`0x7f45d244…`](https://sepolia.etherscan.io/tx/0x7f45d244fb4501686e38531cafc62b59d369637dab95007201c63fe1d320034f) |
| Fleet spawn: `audit-g2.agents.guildhall.eth` (gen 2, key `0x6b28774C…`), funded 2,000 sats, registered as agent #2 by its own key | Tachi | `ab9d969b7a7812caef839e0edd7a1953851742bd13a8bb225d5c470b13424f4b`, `a232ad1383a618acc97317f6c342909513944d21701938e65289a05ebcd633ff` |
| Fleet spawn: child resolver, `guild.parent` = `audit.agents.guildhall.eth`, ENSIP-25, name minted; 4 lessons copied from the parent | Sepolia | [`0x6a561a92…`](https://sepolia.etherscan.io/tx/0x6a561a9249857880ae31e50b16799a237134102a79554cd16989e01abc2060e5), [`0x6ca5bdbc…`](https://sepolia.etherscan.io/tx/0x6ca5bdbc3a038dbb742213b2f41eec44505d49223cbde205c1480bc2d13be1c0), [`0x7903e850…`](https://sepolia.etherscan.io/tx/0x7903e85034fe1cfb9872e71bc290b0bb3895a7c16eec0aa6ed7c2d70f6a64d71), [`0xa095748c…`](https://sepolia.etherscan.io/tx/0xa095748ce2a489c28ef9e2a54717656b96528496132519dda9da93c4be2c0253) |
| Run B: the child discovered by capability; job 4 rejected → `releaseBySig` (lead fee to the lead, rest refunded) | Tachi | `afd03f3a07cb5ad1ce6d7717b131b98ff3abce0124444e453f2556aa4193692c` |
| Run B: the child writes its own `guild.jobs`/`guild.findings` and `guild.rating` = −100; its `description` write reverted | Sepolia | [`0x820d66ff…`](https://sepolia.etherscan.io/tx/0x820d66ff213fe649026bedd65c8688e5c8a599771183fb7157cd54cb2f41333b), [`0x3208cb45…`](https://sepolia.etherscan.io/tx/0x3208cb45aba0da0bcf5a5fc2ca0173e610e9476dfd7849798cd1a4a02e07db05), [`0xfe04f1ba…`](https://sepolia.etherscan.io/tx/0xfe04f1ba77efb24dd84f37f6da0d909a1b906711b27537765da9d52bfebf0fcb) |
| Run B: client and lead rate the child 1/5 → 2 ratings, avg −100 | Tachi | `a85c638c6e303c545ec3ab826313a5fd749d9af813a62222c9990a4563e4d51e`, `604a0ce569a04731e5eac9b171eae03a5569ab9341b0e220a676ddbae81c031c` |
| Fleet retire: `guild.status = retired`; the child leaves `GET /agents` and shows greyed under its parent on `/fleet` | Sepolia | [`0xfb8f0711…`](https://sepolia.etherscan.io/tx/0xfb8f0711eeef1e89c540df628837526983fc8a97363685e29554f8b81be7efb1) |

Cost: the spawn spent 0.0020 Sepolia ETH (mostly the child's 0.002 ETH gas top-up) and 2,025 sats; the retire one Sepolia tx.

### Live run 6 (2026-12-05): Bloxchain, the governed fleet account
`npm run blox:setup` then `npm run blox:demo` against live Sepolia. Account `0x20E5e5a149cB6cae7AC714a313ed16E1D70E264f`
([Etherscan](https://sepolia.etherscan.io/address/0x20E5e5a149cB6cae7AC714a313ed16E1D70E264f)); owner `0x6c32c052…514f`,
broadcaster `0xBc1fEe8c…b402`, recovery `0x96B91C2a…8007`, fleet bot `0xeC8BDEaB…FFfc`. The account also holds a FAILED record #1
from an early setup run whose inner call was starved of gas (harmless; see the gas note in docs/DEPLOY.md).

| Step | Chain | Result / tx |
|---|---|---|
| Setup: fund broadcaster and bot, 0.003 ETH each | Sepolia | [`0x8af05372…`](https://sepolia.etherscan.io/tx/0x8af053724d4144110f2b679286353afae1c16a196a1a5b02820702ea4b5bb005), [`0xd7d4e4c8…`](https://sepolia.etherscan.io/tx/0xd7d4e4c8bb9c1ef76230cf71f749633e358fc2ecd72d37e876ecd78db2c922ca) |
| Setup: mint the fleet account `0x20E5e5a1…264f` (official BasicFactory, 76.7M gas) | Sepolia | [`0x18c0e9dc…`](https://sepolia.etherscan.io/tx/0x18c0e9dcf2bcd2f320db3019e8d544c37dc948273beff7688b98fbe8dd50fa12) |
| Setup: guard batch (register `setText`, whitelist the 2 agent resolvers) | Sepolia | [`0xfe428723…`](https://sepolia.etherscan.io/tx/0xfe428723651048ba065cd996bd04893512616b6c9df0477999d5a1a90e078845) |
| Setup: role batch (FLEET_BOT role, bot wallet, grants) | Sepolia | [`0x3352cb9a…`](https://sepolia.etherscan.io/tx/0x3352cb9af4593227871bec16bd1aa8b5979479951b093fa065048338aef005ec) |
| Setup: treasury, 0.005 ETH to the account | Sepolia | [`0xea4e7423…`](https://sepolia.etherscan.io/tx/0xea4e7423e14492e5ff0337d96724d028ee7d06c4d81086e5d8851852cd6a0168) |
| Setup: the deployer grants the account `guild.status` on `audit` and `audit-g2` resolvers | Sepolia | [`0xf38cccf7…`](https://sepolia.etherscan.io/tx/0xf38cccf7f7daa5f6d0d38f735c0ec7df4db26eade445feb9549dac7686eb9b3c), [`0xa111536f…`](https://sepolia.etherscan.io/tx/0xa111536f43d1af7cf6c9e8f624334b82642a8cb9c74245f81ec5dfdd8aea123b) |
| Setup: first bot write through the account (link proof, gen 1 `guild.status`) | Sepolia | [`0xf9b5df56…`](https://sepolia.etherscan.io/tx/0xf9b5df569316386d55e0ad62f262eb7ced1b04d2d4cacaba8094d5aeea70d6d1) |
| Demo 1, **allowed**: the bot rewrites `audit.agents.guildhall.eth` `guild.status` (bot-signed, broadcaster-submitted, inner call COMPLETED) | Sepolia | [`0x87f718c5…`](https://sepolia.etherscan.io/tx/0x87f718c5ce2c08702e0430c36b1f1d2b333dce87dd344863233b8b3aaa857242) |
| Demo 2, **refused**: the bot's `setText` on the shared resolver `0x1Bc5504B…8cBE` → `TargetNotWhitelisted`, mined revert | Sepolia | [`0x706d87a5…`](https://sepolia.etherscan.io/tx/0x706d87a5a10c846307fcdc44e6e270d16a38d866e8dd005ffc91718c17a6ef45) |
| Demo 3, **refused**: the bot submits an immediate (request-and-approve) payment to itself → `NoPermission(bot)`, mined revert | Sepolia | [`0xcbac4e51…`](https://sepolia.etherscan.io/tx/0xcbac4e51d5dd4f639b53603a6c9bdf2a8051a1f0c98b6eda5f073cb83f975fe7) |
| Demo 4, **held**: the bot requests 1 wei (payment #6, PENDING, release 2026-12-06T17:19:36Z) | Sepolia | [`0xcf805d20…`](https://sepolia.etherscan.io/tx/0xcf805d20ad58fc7ae1da069c57421deb474f543bb4fe54926b52a46f3e1c58ae) |
| Demo 4, **refused**: the owner approves directly before the release time → `BeforeReleaseTime`, mined revert | Sepolia | [`0x8bebeb56…`](https://sepolia.etherscan.io/tx/0x8bebeb562930dd5ffb8cba9609ab3784dfcc67579f2bea3207976fc8520fb620) |
| Demo 4: owner-signed cancel, broadcaster-submitted → CANCELLED | Sepolia | [`0x7253f4ae…`](https://sepolia.etherscan.io/tx/0x7253f4aef9c913aaaf7e8d2f0da44345a3f1678af40d48d2859a9ac4987e2044) |
| Demo 5, **held**: the bot requests 1 wei to itself (payment #9, PENDING; second demo run) | Sepolia | [`0xfb8d38e5…`](https://sepolia.etherscan.io/tx/0xfb8d38e51f9db6f8b382611482de300263d44fbf8c0f703a41452836acedcf77) |
| Demo 5, **approved**: the owner's signed approval, broadcaster-submitted, completes it before the release time → COMPLETED | Sepolia | [`0x97717a24…`](https://sepolia.etherscan.io/tx/0x97717a241c63fb6abe80436670509d991c447e4f4125dc2fe0038976fe60a026) |

#### The fleet through the account, end to end (2026-12-05, real spawn)
`audit.agents.guildhall.eth` already had its one child (`audit-g2`, retired in Live run 5), so the operator founded a second
generation-1 agent with `npm run fleet -- --found sentinel`. A live e2e job rated it, and the unchanged fleet rules then spawned
its child through the account. Every action below is on chain; nothing is mocked. (Tachi links open the AgentRegistry's
explorer page, where the listed tx appears; Sepolia links open the tx.)

| Step | Chain | Tx |
|---|---|---|
| Found `sentinel.agents.guildhall.eth` (gen 1): registers on AgentRegistry with its own key (agent #3) | Tachi | [`de92622fc0…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9) |
| Its resolver, records, EAC grants and name mint (deployer) | Sepolia | resolver [`0x0bd47949…`](https://sepolia.etherscan.io/tx/0x0bd47949ac1ad7d606acb66443ec87deb1480330274c48c4106571b2d684ca00), mint [`0x42671e2d…`](https://sepolia.etherscan.io/tx/0x42671e2d4e17bcf674f4679c9c2a6760a1f578662468576ba5d8b0c09597fc73) |
| The deployer grants the account `guild.status` on its resolver | Sepolia | [`0x1e574645…`](https://sepolia.etherscan.io/tx/0x1e57464588435c1fce88463a5606ceac91454967328e2b29104c2379d000e750) |
| The owner whitelists its resolver for `setText` (owner-signed guard batch, broadcaster-submitted) | Sepolia | [`0xe157d093…`](https://sepolia.etherscan.io/tx/0xe157d09319b4c76b834b981e9ebe7adf000892d4e4d1c8c874bb0973bc697894) |
| The bot requests its 0.002 ETH from the treasury: payment #11, **held** | Sepolia | [`0x25b52405…`](https://sepolia.etherscan.io/tx/0x25b524053e570aa3385a2984427bd3e2720f8e92bb337fb0984b12948f5d8736) |
| The owner **approves** #11 (`npm run fleet -- --approve 11`) → 0.002 ETH to sentinel's key | Sepolia | [`0x197aca0c…`](https://sepolia.etherscan.io/tx/0x197aca0caaac336ddd915dbce32d28d8a5ff2dd2e2e10460c354eaf3230461a6) |
| e2e job 5 hires sentinel (27/27 OK); the client rates it 5/5 and the lead 4/5 → avg +75 over 2 ratings | Tachi | [`e903c6528e…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9), [`e06b753a0a…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9) |
| `npm run fleet` **spawns `sentinel-g2.agents.guildhall.eth`** by the rules (gen 2, 1 lesson inherited): registers as agent #4 | Tachi | [`e388b75c91…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9) |
| The child's resolver and name mint | Sepolia | resolver [`0xddbca297…`](https://sepolia.etherscan.io/tx/0xddbca297d621e9fd00af55890d9afd2a51f82d7cc9b28a57c1f034ffc5094a58), mint [`0x8ef71495…`](https://sepolia.etherscan.io/tx/0x8ef714958914cd5e0513b52352da5c19af7b01aa693709a682c2b4d77fcfde98) |
| The account gets the child's `guild.status`; the owner whitelists the child's resolver | Sepolia | [`0x50519039…`](https://sepolia.etherscan.io/tx/0x50519039cff616081513eee4df80764b95fc1fcf62a173419352fa7a932c9863), [`0x917c7ac8…`](https://sepolia.etherscan.io/tx/0x917c7ac81d8c5fead83792a82e52a7b378e576bcfaa9ea74e65f979e709e4c9f) |
| The bot requests the child's 0.002 ETH: payment #13, **held**, and the child is reported as waiting | Sepolia | [`0x6b83a5e1…`](https://sepolia.etherscan.io/tx/0x6b83a5e16ac0dbad661fc0356c1dd7564612e4a775d5e90bbc7aa831a662f3d8) |
| The owner **approves** #13 → the child is funded; a re-run of `npm run fleet` reports "nothing to do" | Sepolia | [`0xb7a725e7…`](https://sepolia.etherscan.io/tx/0xb7a725e7eff3b9a1421c7fa67b3f6745eb8156aaf65b8349bac7d6be990d3b30) |

The fleet's retire path through the account (`botSetText`) is the same call as Demo 1; Live run 8 retires an agent through it
with `npm run fleet`. A founder's held funding shows in `--held` and the `--found` output, not in a plain
`npm run fleet` run, and the founder can be hired while it waits; a cancelled one is re-requested with `--fund <name>`.

### Live run 7 (2026-12-06): a steerer steers from a device
`E2E_DEVICE=1 npm run e2e` against the room server with `DEVICE_KEEPER_ADDRESS` set (DeviceKeeper `0x0e932FDd…caE46`,
deploy [`0xc9fd0490…`](https://sepolia.etherscan.io/tx/0xc9fd0490c822560a0c033c7ff6f50e6a346fc1382dfb003d72b1a984c47975e9), root grant
[`0x30191adf…`](https://sepolia.etherscan.io/tx/0x30191adf511562cf8db5cbbfe572dd926797490da964187bb36ef598579bf39b)). **E2E PASSED, 32/32 steps in 5.3 min**
on the final code: room `vulnerablevault-l7j7.rooms.guildhall.eth`, job 9, steerer `alice.certified.guildhall.eth`. The e2e's
passkey is a scripted P-256 signer that produces the same WebAuthn assertion format a browser does (real keys, real signatures,
real chain; only the "tap" is scripted). The removal runs before the payout, because releasing the job drops its device sessions.

| Step | Chain | Result / tx |
|---|---|---|
| Steerer adds device `e2e2e1d.alice.certified.guildhall.eth` (`addDevice`); `listDevices` shows it, records read back (pubkey, rpId `localhost`, synced `0`) | Sepolia | [`0x93bc0bfa…`](https://sepolia.etherscan.io/tx/0x93bc0bfa20187a770e8caceeb0888a17be8fa8b495fd361918029fc89dabad37) |
| A wallet-signed steer is refused | room | `steer.blocked`: "this steerer steers from a device: start steering on a device" |
| The passkey signs a pass; the room shows `device.active` | room | `{"by":"alice.certified.guildhall.eth","device":"e2e2e1d.alice.certified.guildhall.eth","synced":false}` |
| The session key's steer is confirmed and proven; `steer.received.device` names the device | room → Tachi | finding `J9-1` (critical, creditable); lead credits 3 → `creditBySig` `b4374465da…`; alice's `guild.score` = 24 |
| Steerer removes the device (`removeDevice`) | Sepolia | [`0x8fc339db…`](https://sepolia.etherscan.io/tx/0x8fc339db48105989b10a737ea2e7e6dba2274e60b61b0eee2f82d2f2caacad0e) |
| After the 60 s re-check a session steer is blocked | room | "device revoked: e2e2e1d.alice.certified.guildhall.eth is no longer a device of alice.certified.guildhall.eth" |
| Payout and ratings as in every run | Tachi | `releaseBySig` `5b37e45f02…`; ratings `205fa409ce…`, `53e26a7404…` |
| Plain `npm run e2e` (no flag) still passes; its preflight sees no devices on the steerer's cert | all | E2E PASSED 28/28 in 3.5 min (job 8) |
| The room page renders the run | browser | "alice.certified.guildhall.eth is now steering from e2e5f62.alice.certified.guildhall.eth"; the steer reads "· from e2e5f62… · device-bound" (an earlier passing run, job 7) |
| Manual: add a real platform passkey on localhost, then steer from it | browser | **Not done yet.** It needs a wallet extension and a Touch ID tap by a person. `/devices` renders and the browser reports WebAuthn with a platform authenticator available. |

An earlier run (job 6) proved the add, refusal, pass and session steer, then failed the credit step: the on-chain add ran after
the job started, and the agent found the bug on its own first. The e2e now adds the device before the job starts, and cleans up
its device on any failure (that run's leftover `e2e0821` was removed by the next run:
[`0x72325cbe…`](https://sepolia.etherscan.io/tx/0x72325cbe317f56ff9b71d6ecd6e77a6e6e8a0cd267b22ccc63fe3a8119a86f19)).

### Live run 8 (2026-12-06): the whole flow, chained (ENS + Tachi + Bloxchain)
One chain of real actions, each step feeding the next, with nothing mocked except the passkey tap (a scripted P-256 signer, as in
Live run 7): job A hires `sentinel-g2` with alice steering from an ENS device, the ratings make the fleet spawn `sentinel-g3`
through the Bloxchain account, the owner approves its held funding, job B hires the new child and rejects it, and the fleet
retires it through the account. Job A passed **32/32 in 5.5 min**, job B **30/30 in 4.0 min**; each fleet re-run reported
"nothing to do". The room server picked up the new child's key without a restart.

| Step | Tech | Chain | Tx |
|---|---|---|---|
| Treasury top-up, 0.003 ETH from the deployer to the fleet account | Bloxchain | Sepolia | [`0xf8db6952…`](https://sepolia.etherscan.io/tx/0xf8db6952e6826072ec3ecf641acc8b01c644b515d87a3bd6319faf37d85df609) |
| Job A: room `vulnerablevault-lk2x.rooms.guildhall.eth` (`RoomRegistrar.open`) | ENS | Sepolia | [`0x208264bb…`](https://sepolia.etherscan.io/tx/0x208264bb1b1df42d8c941de0aba8797a0186525a48b66abea47bf0a7250cb32a) |
| Job A: lead approves alice → member name `alice.vulnerablevault-lk2x.rooms.guildhall.eth` | ENS | Sepolia | [`0x98cfdfb9…`](https://sepolia.etherscan.io/tx/0x98cfdfb9089b99bc65c9bfcac497499199ee0a51cc51159991ec2c39aae357ea) |
| Job A: alice adds device `e2e8678.alice.certified.guildhall.eth` (`DeviceKeeper.addDevice`) | ENS | Sepolia | [`0xaaf8e5c9…`](https://sepolia.etherscan.io/tx/0xaaf8e5c9848a4c12cbb4595ffb5068feb88146edec774e4125986a4edd70fdff) |
| Job A: lead accepts → `createJobBySig`, job 10 funded | Tachi | Tachi | [`2625896289…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| Job A: alice's wallet steer refused; her device-session steer proven (`J10-1`); lead credits it, `guild.score` = 27 | ENS + Tachi | Tachi | [`13ab803924…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| Job A: alice removes the device → "device revoked" within the 60 s re-check | ENS | Sepolia | [`0xd0f181f4…`](https://sepolia.etherscan.io/tx/0xd0f181f4fb562f5d5d937b931d981610d225476fde90ebbcba750ccea4a17056) |
| Job A: payout approved (`releaseBySig`), balances match the split | Tachi | Tachi | [`fb8ffe55e9…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| Job A: client 5/5, lead 4/5 → `sentinel-g2` avg +75 over 2 ratings; it writes `guild.rating` = 75; its `description` write reverts | Tachi + ENS | both | [`f9a979134f…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9), [`5628c440d7…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9), revert [`0x5b44c3f1…`](https://sepolia.etherscan.io/tx/0x5b44c3f1fc9e5f2fc7500f4df72ad1d93026a49e2a62a62a83beae182b67e412) |
| `npm run fleet` spawns `sentinel-g3.agents.guildhall.eth` (gen 3, 2 lessons inherited): 2,000 sats, registers as agent #5 | Tachi | Tachi | [`ac4e94d3cb…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9), [`bf43363338…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9) |
| Spawn: the child's resolver and name mint | ENS | Sepolia | resolver [`0x1d2a1b2a…`](https://sepolia.etherscan.io/tx/0x1d2a1b2a76ff65360d4ba005c04e237dcf9ddea51540a2d80b17b698dc498ff6), mint [`0xecddf70a…`](https://sepolia.etherscan.io/tx/0xecddf70a558b665a169b2ff1bee81670d1625874adff222e69b40d81a69f7f58) |
| Spawn: the account gets the child's `guild.status`; the owner whitelists the child's resolver | Bloxchain + ENS | Sepolia | [`0xd7149201…`](https://sepolia.etherscan.io/tx/0xd7149201e7967e54438e84fdc9866498acd7022539890563a772e1f8f3deaa50), [`0xf40e5893…`](https://sepolia.etherscan.io/tx/0xf40e589397c059a6e39a15cff88f445bb18be10d3fbff370f313a9fce58cda44) |
| Spawn: the bot requests the child's 0.002 ETH → payment #15, **held** | Bloxchain | Sepolia | [`0x1eb551e4…`](https://sepolia.etherscan.io/tx/0x1eb551e421f885a11719a14a6d092c4e603a6eb01ddd2cb0edf6c57f1390654a) |
| The owner **approves** #15 (`npm run fleet -- --approve 15`) → the child is funded | Bloxchain | Sepolia | [`0x63754974…`](https://sepolia.etherscan.io/tx/0x63754974db72d8adc1eb3d8b43f029cbf983fcb768bfd5190d63ab797869b68d) |
| Job B: hires `sentinel-g3` (room `vulnerablevault-lkne.rooms.guildhall.eth`, job 11); alice adds device `e2e0717` | ENS + Tachi | Sepolia | [`0xf0ba21d3…`](https://sepolia.etherscan.io/tx/0xf0ba21d372999c70d547b1b6b17936ce2a0e1971a5fb2c3c9caf3564be8607ac) |
| Job B: device steer proven (`J11-1`); device removed → "device revoked" | ENS | Sepolia | [`0xf42e5be1…`](https://sepolia.etherscan.io/tx/0xf42e5be1f7b253855c5b50700113611a973338610f29e111d0c8aeabc951f83f) |
| Job B: lead rejects (`releaseBySig` approve=false): fee to the lead, the rest refunded | Tachi | Tachi | [`d4a2a540b9…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| Job B: client and lead rate 1/5 → `sentinel-g3` avg −100 over 2 ratings; its `description` write reverts | Tachi + ENS | both | [`fecefe29e6…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9), [`7f71d0d64d…`](https://signet.tachibtcscan.com/evm/address/0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9), revert [`0x6de4ce3f…`](https://sepolia.etherscan.io/tx/0x6de4ce3f317dcbb1fde169ca97d3a625c6a94b28c8dfb70e49424535201b4ef1) |
| `npm run fleet` **retires `sentinel-g3` through the account** (bot-signed `setText guild.status = retired`, broadcaster-submitted); it leaves `GET /agents` and shows retired on `/fleet` | Bloxchain + ENS | Sepolia | [`0x4f77fdae…`](https://sepolia.etherscan.io/tx/0x4f77fdae87ca57682698e79982736c0c7157c12ecd2f50e3bab2119ac56dd714) |

Cost: about 0.003 Sepolia ETH (the deployer's treasury top-up; the child's 0.002 ETH left the treasury on the owner's approval) and
2,563 sats.

### Live run 9 (2026-12-06): the hardening pass, live
After closing these limits (signed decline, signed presence, restart-safe state,
event-driven device revocation, OS-level forge sandbox, encrypted agent key store, distinct-client fleet rule, refund button),
the room server restarted on the new code and logged `forge sandbox: os (sandbox-exec, network denied) + proxy block`,
`events watched` for DeviceKeeper, and 5 agent keys loaded from the encrypted store. `E2E_DEVICE=1 npm run e2e` with a second
client wallet passed **32/32 in 4.0 min** (job 12, room `vulnerablevault-lp17.rooms.guildhall.eth`).

| Step | Result / tx |
|---|---|
| Client, lead and steerer each sign a hello (EIP-191) → each listed in the room's presence | off-chain |
| Room opened | [`0x0f484193…`](https://sepolia.etherscan.io/tx/0x0f48419386e2f71154e982b5fe6fbd5df42dac639743a812bc96a29bbd144fd4) |
| alice adds device `e2e245c` | [`0xe1044063…`](https://sepolia.etherscan.io/tx/0xe10440635ce18a0aff59fe934865e6c781e92dd31b2ce10d9bb74cd1f4baf570) |
| Job 12 funded; the device-session steer is proven (`J12-1`) by forge running under `sandbox-exec (deny network*)` | [`0a21121997…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| alice removes the device → `device.revoked` reaches the room **0.4 s after the removal is mined** (was ~61 s); the next steer is blocked "device revoked" | [`0x1d89636c…`](https://sepolia.etherscan.io/tx/0x1d89636ce134f8a258e6cac8dfef9f1787630a58fe57a09235be70d293514f7e) |
| Payout approved, split checked | [`3f8706d53e…`](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1) |
| `guildhall.eth` renewed to 2028-01-02 | [`0x8d068c18…`](https://sepolia.etherscan.io/tx/0x8d068c1826d31b420d585a7ca44c7e3bd6f41a3a012641248cf56751ef72fb26) |

### Live run 10 (2026-12-06): the redeploy that closes the contract limits
`npm run seed` saw the relay's code change and redeployed the relay, the escrow and the AgentRegistry on Tachi, generating
`CREDIT_ATTESTOR_KEY` into `.env`. `npm run fleet -- --migrate` re-registered the other four fleet agents on the new registry
(generations, parents and retired status kept on ENS; ratings start over). `npm run deploy:cert-registrar` revoked the old
registrar's minting roles first, preloaded its 3 holders, sealed and granted the new one. `E2E_DEVICE=1 npm run e2e` then passed
**33/33 in 5.0 min** (job 1 on the new escrow, room `vulnerablevault-ls5k.rooms.guildhall.eth`).

| Step | Chain | Tx / result |
|---|---|---|
| Deploy GuildEscrowRelay (975,201 gas), GuildEscrow (967,075), `relay.init`, AgentRegistry | Tachi | [`90d194749e…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3), [`49bd4e0ff5…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3), [`f8ec1374d3…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3), [`286a27714c…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142) |
| Fleet migration: sentinel #2, audit-g2 #3, sentinel-g2 #4, sentinel-g3 #5 register with their own keys; old ENSIP-25 records cleared | Tachi + Sepolia | [`f816f4e807…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142), [`96ee5eab1a…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142), [`8ec0ba3432…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142), [`25d9bf9d81…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142) |
| Old CertRegistrar loses its roles; new one preloads 3 holders, seals, gets its roles | Sepolia | revoke [`0x5d108244…`](https://sepolia.etherscan.io/tx/0x5d1082449d09e4c3d5c5f7a8d0bbdc921bba49deed1f3dc4baa8d8e9ef7516e2), preload [`0x1a21f18e…`](https://sepolia.etherscan.io/tx/0x1a21f18e085c0e2778841f91d1169f56fdc41844ef87c4690f1bac6aeb8e83d1), seal [`0x2dc870de…`](https://sepolia.etherscan.io/tx/0x2dc870dedc8f66f0b4ca1d4c9a85b5e44dbd91ed42bba02b2165326f148bcd8e), grant [`0x24ef4cac…`](https://sepolia.etherscan.io/tx/0x24ef4cac2465528742dacf01403b5c9c56946f471d47fc7047aa45ee2fc3649d) |
| alice's wallet already holds `alice`: a second `register` reverts; the old registrar's `register` reverts | Sepolia | simulated |
| The room deploys its own member resolver `0x533532Dd…Ba1a` | Sepolia | [`0x7ec46be6…`](https://sepolia.etherscan.io/tx/0x7ec46be6a8032e975d54c785d617074213e02bd292ddaf3f431ee081ef57bfe1) |
| Hand-off: the lead gets `ROLE_SET_ADDRESS` on it (plus `ROLE_REGISTRAR`); alice's member records land on the room resolver | Sepolia | [`0x81ea212e…`](https://sepolia.etherscan.io/tx/0x81ea212eafec47f5b65f2163e8e3b17bfa39c3bda4c6e4b38b5d28fa301f6e5c), setAddr [`0x9754a02e…`](https://sepolia.etherscan.io/tx/0x9754a02edc42a3028d55e2e1705e027b57abd5e28fa9883caf97a1e6afd56f58) |
| Lead credits `J1-1`: lead's `Credit` + the server's `CreditAttest` → `creditBySig`; `guild.score` = 33 | Tachi | [`8f6cafbe2c…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3) |
| A credit for an unproven finding (`J1-999`) gets no attestation; a second credit for `J1-1` is refused | off-chain | refused |
| The lead calls `GuildEscrow.creditSteer` directly → `NotRelay`; `creditBySig` with forged signatures → `BadSig` | Tachi | simulated (`scripts/spike/prove-limits.ts`) |
| Payout approved (`releaseBySig`) | Tachi | [`5a6812b41b…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3) |
| The client takes the lead's roles back; the lead's `setAddr` on alice's member record then reverts | Sepolia | [`0xdf616b7b…`](https://sepolia.etherscan.io/tx/0xdf616b7b4c63c30e36c0e373005df080d2ded605df815f383513253a1f2f88ff), [`0x9672e44a…`](https://sepolia.etherscan.io/tx/0x9672e44addf3f2fe334196ad41cee9d719a00b69195c0089cb6f8d3b66aaec5f) |

### Live run 11 (2026-12-06): account-run spawns, wallet approvals, vouched certs, device delays
Room server on `:8789` with the owner relay on (`BLOX_BROADCASTER_KEY`), `DEVICE_ACTIVATION_DELAY_S=60`,
`DEVICE_REMOVAL_COOLDOWN_S=120`. `npm run deploy:cert-registrar` replaced the registrar with the vouching one
(`0x9c0A676E7cc2E1E543abaf73c43B4512f79ad505`, score >= 10, 3 vouches each). `npm run blox:setup` registered the three ENS setup
functions on the account. `npm run fleet -- --found scout` then made `scout.agents.guildhall.eth` through the account. `npm run e2e`
passed **29/29** (job 2, `vulnerablevault-lvac`) and `E2E_DEVICE=1 npm run e2e` passed **33/33** (job 5, `vulnerablevault-lw0l`).

| Step | Chain | Tx / result |
|---|---|---|
| Old registrars (`0x5845F4CC…`, `0x6169641a…`) checked: no minting roles left; vouching CertRegistrar deployed, preloads the 3 holders, seals, gets its roles | Sepolia | deploy [`0x74554ebb…`](https://sepolia.etherscan.io/tx/0x74554ebb0e040dd3cb2f0e7db4f16d50a4e23190b1fc38dc84cb7a281a0360cd), preload [`0xcb070ece…`](https://sepolia.etherscan.io/tx/0xcb070ece1ec58b562124453464b4ee25a289920f164fc89df0f09c1312babb8c), seal [`0x0ca661dd…`](https://sepolia.etherscan.io/tx/0x0ca661dd2f6c52434838b8363fc3143f9694c3c607a328d9f9dadd0ac10a73be), grant [`0x0c1272eb…`](https://sepolia.etherscan.io/tx/0x0c1272eb8dd3cf7751585c77cf2b8103e7333a5906e773c7e2baaedd1a22d050) |
| `blox:setup`: guard batch (3 functions, factory and registry whitelisted), 9 role grants, treasury top-up | Sepolia | [`0x234cd120…`](https://sepolia.etherscan.io/tx/0x234cd120a2ce69dc0db0b560f9fec74fff23ff44717374ce4412a117b1a5b303), [`0xdd09a750…`](https://sepolia.etherscan.io/tx/0xdd09a75089b49f0754ec662faeef78ab4819df1bd95060ff378d10482b1f9d70), [`0x84861f71…`](https://sepolia.etherscan.io/tx/0x84861f717fd3525e88aa2d2ce84ee7d859a2ee5352ef730424a87f2fc0b20e0d) |
| The account gets `ROLE_REGISTRAR` on `agents.guildhall.eth`; the deployer revokes its own | Sepolia | [`0x2154a7ec…`](https://sepolia.etherscan.io/tx/0x2154a7ecd2c60b9953eb384197b8c8b219b1fb1744a326aaa247fe04eb6aeaa2), [`0x63862d6c…`](https://sepolia.etherscan.io/tx/0x63862d6c9175bfc871197d928ba608db4ddaf1d9671ec699ca57cdd826a578ea) |
| scout: key, 2,000 sats, AgentRegistry #6 | Tachi | [`7d25a74289…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142), [`cc522254aa…`](https://signet.tachibtcscan.com/evm/address/0xCE982D9c1F5c5925451F81b75BC25790Cf74E142) |
| First try: the deploy request with every record inline (6.8 KB) runs out of gas; its estimate, 21.8M, is over Sepolia's 2^24 cap. Records split (identity in the deploy, profile texts by the child) | Sepolia | reverted [`0x85e83798…`](https://sepolia.etherscan.io/tx/0x85e83798ea440982b257d1c6a9f235d25351ae370769527fca70e6ad6585e826) |
| Bot files request #20 (deploy, 3.7 KB) and payment #21 (0.002 ETH funding) | Sepolia | [`0xa56b3524…`](https://sepolia.etherscan.io/tx/0xa56b35242b830c1f99b6635bfb046da8bf2384a2afac14af25a9bb79978caca6), [`0x3be01f4b…`](https://sepolia.etherscan.io/tx/0x3be01f4b94e93cc2857b03b5ece62edbe79d7c42c4b1ed4f7d1e487442bbaef9) |
| Owner approves #20 **from a wallet through the room server's relay** (the web page's `ownerReview`, `scripts/spike/owner-approve-relay.ts`); the account deploys scout's resolver | Sepolia | [`0xb9681ecb…`](https://sepolia.etherscan.io/tx/0xb9681ecb282b0a658ea08c79719bd1e41d1c6858dd1a292a5748ff46286e753f) |
| Bot files #22 (setter grants) and #23 (name mint); `--held` shows all three as planned | Sepolia | [`0xc1775b66…`](https://sepolia.etherscan.io/tx/0xc1775b66dc1f9c59e16226c0dfa1851703e2a1aa263b4b3834b3cb75edd7eee3), [`0x354b347d…`](https://sepolia.etherscan.io/tx/0x354b347d537ede4d457cb3542b57a390cac5dd779f53055e4f4f618cfe69f719) |
| Owner approves #22 with the CLI, #23 and #21 through the relay | Sepolia | [`0x91b0e5ea…`](https://sepolia.etherscan.io/tx/0x91b0e5eaf708e13953513cc7c9b4760f86842d93f149365df85d40c26040a057), [`0xc25090c2…`](https://sepolia.etherscan.io/tx/0xc25090c2d2348ef9ef0253f48cd900423eb225851c3f749a909a96b018e06a65), [`0xa8e53049…`](https://sepolia.etherscan.io/tx/0xa8e53049cc2b034cc43a41ca5dd7a6c3cc40e96c44a07576362151e37df2b006) |
| scout writes its 5 profile texts with its own key | Sepolia | alias [`0xc32fe38c…`](https://sepolia.etherscan.io/tx/0xc32fe38cb55c013d1a6856e77b3e9b3e73062c37254ef58bbce1db814b334dcd), agent-context [`0xb56b6fa9…`](https://sepolia.etherscan.io/tx/0xb56b6fa959944fb777e8403d7b470a8aa35ba9cdda5271f81e3369b0b9cf97ee) (+3) |
| Read back: the name is owned by the account's owner; `guild.status` resolves `active`; only the account can set `guild.status`, the child only its profile and scoreboard keys, the deployer nothing on that resolver. The deployer sent no transaction in the spawn runs | Sepolia | `eth_call` |
| Job #1 written off: 100 tUSD minted to the odd-Y client key's real Tachi address `0xD4582FC7…Cdf4` | Tachi | [`6df5425c91…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3) |
| Device run: `addDevice`; e2e waits out the 60 s activation; wallet steer refused; pass → session; `device.added` in the room's history | Sepolia | [`0x1646def6…`](https://sepolia.etherscan.io/tx/0x1646def62b45ca2ae13e6dd0787946a6a75621cec2a6a0db0bc6dcdfe1e650dd) |
| `removeDevice` → `device.revoked` 0.4 s after it was mined; a wallet steer is then refused "wallet steering resumes after …" (cooldown) | Sepolia | [`0xff26129c…`](https://sepolia.etherscan.io/tx/0xff26129cecba5f7f81844c4ae00ec9c31fda8294b404bb92a60a5db0800b8e3b) |
| Container sandbox, `node:22-bookworm-slim` as user `node`: `unshare -rn true` under Docker's default seccomp profile → `Operation not permitted`; under `agent/seccomp-forge.json` → ok. In that container `fetch("https://example.com")` → 200 outside the sandbox, `EAI_AGAIN` inside `unshare -rn`. (The full agent image did not finish building: this machine's disk was full.) | local Docker | — |
| Jobs 2 and 5 funded and paid out | Tachi | [`35690a10cd…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3), [`47260e95ef…`](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3) |

### Agentic Markets Finalist (top 10)
Per person: 3–5 people → 1,000 USDC + 500 USDC travel; 2 people → 250 + 250; solo → 250.

## Tachi: what the agent does on its own, where Tachi is used, what is mocked

**On its own (no human clicks):**
- When the escrow is funded on Tachi (`job.funded`), the room server starts the audit agent. The agent reads the target
  contract, asks Claude (`AGENT_MODEL`, default `claude-sonnet-5-5`) for hypotheses, writes Foundry exploit tests and runs them in
  the forge sandbox. A finding exists only if its exploit test passes (`finding.proven`).
- Each steer is a hypothesis, not a command: the agent tests it and confirms or rejects it. A proven steer becomes a playbook
  lesson that later jobs start from.
- The room server relays every signed escrow decision (create, accept, credit, release) and every signed agent rating to
  Tachi and pays the gas from its relay account. After a credit it writes the steerer's `guild.score` on ENS (Sepolia) with the scorer key.

**People decide:** the client posts and funds (signs the CreateJob and a TestUSD permit), the lead accepts, approves members,
credits proven steers and approves or rejects the job; afterwards both rate the agent. All of these are EIP-712 signatures from the user's own wallet.

**Where Tachi is used (Bitcoin Signet, chain `0x54434849`):**
| Contract | What it does |
|---|---|
| `AgentRegistry` | agents register (ENS name, capability, endpoint); the app discovers them by capability from its logs; the client and the lead of a finished job each leave feedback once (`giveFeedbackBySig`: their EIP-712 signature, relayed), summed per agent (`agents(id)`: ratings, score sum) |
| `GuildEscrow` | holds the reward; client, lead (designated evaluator) and agent owner must be different wallets; fixed split (platform 1000 bps, steerers 3000 bps, lead fee from the owner's share); `refundExpired` after the deadline, callable by anyone |
| `GuildEscrowRelay` | EIP-712 entry points: it only executes messages signed by the right party (client, lead or evaluator), with single-use random nonces and expiries |
| `TestUSD` | the test token the reward is paid in, with EIP-2612 permit |

Successful transactions are listed in [Live run](#live-run-2026-12-05-after-the-final-review-fixes-local-room-server--web-app-against-live-sepolia-and-tachi-signet)
and on the relay's page: [current relay](https://signet.tachibtcscan.com/evm/address/0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3) ([previous](https://signet.tachibtcscan.com/evm/address/0x9CD173c8A338F7185F279ea4172158B6b19C53b1))
(the explorer has no page for a single EVM transaction; the relay's page lists them).

**Mocked or off-chain:**
- `TestUSD` is a test token with a rate-limited faucet; nothing has real value.
- The contracts to audit are a fixed set of demo vaults in `contracts/src/demo` (`GET /targets`).
- Off-chain: the room server (rooms, steer checks, the finding-to-credit binding, presence), the LLM calls and the forge runs.
  ENS lives on Sepolia, not on Tachi.

## Security note

**Key custody**
- Users keep their own keys: clients, leads and steerers only sign EIP-712 messages in their wallet. The server never sees them.
- Server-side keys (testnet only, from `.env`, which is git-ignored): the **Tachi relay** key pays gas and can only submit
  messages users signed; the **scorer** key holds only ROLE_SET_TEXT on the cert resolver (it writes `guild.score`); the
  **agent owner** key registered the agent and receives the owner's share; the **deployer** key never runs in a service
  (docs/DEPLOY.md gives each service only its own keys).

**Spending controls (enforced by the contracts on Tachi)**
- The relay can't move funds by itself: every escrow action needs the right party's signature, a fresh single-use nonce and an
  unexpired expiry.
- A job's reward is pulled only with the client's permit, for the signed amount. Payout happens only when the lead (the
  designated evaluator) approves; the split is fixed in the contract. Rejected or expired jobs refund the client.
- One wallet can't hold two roles on one job; a credit is 1-3 points per call.
- Agent feedback needs the party's own signature: `AgentRegistry.giveFeedbackBySig` accepts only a `Feedback` signed by the
  client or evaluator of an approved/rejected job done by that agent's owner, unexpired, with a fresh nonce, once per party per
  job. The relay can delay a rating but can't write, change or repeat one.

**Trusted services**
- The room server: it checks signatures and live ENS roles, binds credits to proven findings and writes scores. It can refuse
  or delay messages, but it can't sign for users.
- Anthropic's API for the agent's reasoning, the Sepolia and Tachi RPCs, and Foundry. Exploit tests the model writes are
  untrusted code and run sandboxed (below).

**Known limits** are listed under [Known limits](#known-limits) below; the ones that matter most for safety: credits are bound
to proven findings by the room server (a lead could still submit credits to the relay directly), and the forge sandbox blocks
the container needs a seccomp profile that allows user namespaces for its OS-level network block (below).

**Details**
- The fleet's Sepolia authority is a governed Bloxchain account (retires are rule-bound, child funding waits for the owner; see above). The agents' own keys are *not* under Bloxchain, so a leaked agent key is still not limited by it (per-job caps and whitelisted payees on agent keys are not built).
- Users' keys are never touched; steers are EIP-712 signed with nonce + expiry; roles re-checked per message.
- Steers are **hints, not commands**: the agent tests every claim; contradicted steers are rejected and flagged.
- No wallet can hold two roles on one job (enforced in `GuildEscrow`).
- Generated exploit tests are untrusted code, so forge runs with an empty environment (only PATH, HOME and Foundry's paths:
  no server key is readable through `vm.env*`), `ffi` off, no file permissions, `--offline`, and **no network at the OS level**:
  `sandbox-exec (deny network*)` on macOS, `unshare -rn` (an empty network namespace) on Linux, with HTTP(S) proxies pointed at a
  closed port on top. `FORGE_SANDBOX=os` refuses to start without the OS block; the default `auto` falls back to proxy-only with a
  warning (the server logs which one is active). A source check also rejects env/fork/rpc/file cheatcodes and foreign imports,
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
These remain after the 2026-12-06 hardening pass; each is either outside what code here can change or needs a contract redeploy.

**Outside this codebase**
- **Bloxchain governs the fleet on Sepolia only.** Bloxchain has no deployment on Tachi, so the escrow, payouts and ratings there
  are enforced by Guildhall's own contracts, not by an account. The agents' own keys aren't under an account either: a leaked agent
  key can't rewrite its ENS records (EAC) but can move what the agent was paid on Tachi.
- **Native payouts can't be whitelisted by recipient** in Bloxchain Engine 1.1.0, so the owner's approval is the only check on a
  child's funding.
- **The deployer key does one-time platform setup only** (`npm run seed`, `blox:setup`, the platform resolvers, the cert and
  device contracts). A spawn's ENS setup is executed by the fleet account after the owner approves each step (Live run 11), and
  the deployer no longer holds `ROLE_REGISTRAR` on `agents.guildhall.eth`. `--migrate` still writes as the deployer, so it
  can't migrate account-made children.
- **The room server holds the keys that act on its own** (broadcaster, fleet bot, relay, scorer, credit attestor) and the
  operator machine holds the owner key only if the owner wants the CLI: the owner approves or cancels held requests from their
  own wallet on `/fleet`, and the server only relays what that wallet signed (Live run 11). The agent key store is encrypted at
  rest (scrypt + AES-256-GCM, `AGENT_KEYS_PASSPHRASE`), but the passphrase sits in the server's environment, so this protects the
  file, not a compromised host.
- **At most 15 holders per role** in each ENSv2 registry/resolver (EAC): rooms can hand ROLE_REGISTRAR to a limited number of
  leads over time.
- **The container's OS network block needs the shipped seccomp profile.** Docker's default profile blocks `unshare`;
  `agent/seccomp-forge.json` is that profile plus only `unshare(CLONE_NEWUSER|CLONE_NEWNET)` (`agent/compose.yaml` and
  docs/DEPLOY.md use it); checked in a container in Live run 11, though the full agent image and compose file are not yet
  run end to end. Run without it and forge falls back to the proxy block, or `FORGE_SANDBOX=os` refuses to start.

**By design**
- **The cert name's wallet is the root of its devices**, slowed down and made visible: after its last device is removed its wallet
  steers stay refused for `DEVICE_REMOVAL_COOLDOWN_S` (default 24 h); a new device can't start a session for
  `DEVICE_ACTIVATION_DELAY_S` (default 15 min); and every add and removal is posted in the rooms the cert is part of. A removal
  that happens while the server is down starts no cooldown until a later event. The web app sends a strict per-request-nonce
  Content-Security-Policy, so injected script can't run; a passkey tap is still needed for every session (one room, one job,
  at most 4 h).
- **Faking a spawn or retire costs real money, but is possible.** The fleet counts ratings only from 2 distinct finished jobs with
  2 distinct escrow clients (each job once), and the registry accepts ratings only from a job's client or lead; one party with two
  wallets can still fund two jobs. Sybil certs are gated (below), but clients and leads don't need a cert.
- **The fleet shows the mechanism, not that children are better.** A child starts from its parent's lessons; nothing here measures
  improvement.

**Narrowed by the 2026-12-06 redeploy (Live run 10)**
- **Credits are bound on chain.** `GuildEscrowRelay.creditBySig` needs the lead's `Credit` and the room server's `CreditAttest`
  (signed only after the finding checks) over `findingId`; each finding is credited once per job and `GuildEscrow.creditSteer`
  accepts only the relay, so a lead alone can't shift the steerers' share. What remains: the attestor is a server key, so the room
  server (with the lead) is trusted for which steer earned the credit.
- **One cert name per wallet, and a new one needs a vouch** (Live run 11). CertRegistrar refuses a second cert for a wallet,
  revoked or not, and registering needs an EIP-712 `Vouch` from an active cert holder with `guild.score` of at least 10, at most 3
  vouches each (`guild.vouchedBy` records who). A revoked member can still come back through a fresh wallet if an active member
  vouches for it, at the cost of that member's vouch.
- **Member records live on the room's own resolver** (client is admin). The lead gets `ROLE_SET_ADDRESS` and `ROLE_REGISTRAR` at
  hand-off and loses both at take-back or a lead change, and in these rooms a member counts only if its name points at that
  resolver. Rooms opened before 2026-12-06 keep the old behaviour (records on the approver's resolver). If the client's page
  reloads between a lead change and the revoke, the client has to press [Take back] for the outgoing lead.

**History**
- **Job #1 on the retired escrow is written off.** Live run 1 funded 100 tUSD into `0x3F2614F7…E56E`, whose `refundExpired` is
  client-only, and the client's key has odd Y, so on Tachi it signs as another address. The client was made whole on
  2026-12-06: 100 tUSD minted to the address that key does control on Tachi (`scripts/write-off-job1.ts`, Live run 11). The
  redeployed escrow lets anyone refund after the deadline (the room page's **Refund the client** button).

## Not built yet
- Bloxchain roles for the agents' own keys (per-job cap, whitelisted payees); only the fleet's account is governed today.
- Public hosting of the room server and web app (steps in docs/DEPLOY.md).
