# Deploying Guildhall

Three parts:

1. **On-chain state.** ENSv2 names on Sepolia and contracts on Tachi Signet. This is done, and
   `npm run seed` re-checks it (see "What is deployed").
2. **The room server** (`agent/`). A Node 22 + Foundry container with a public `wss://` URL.
3. **The web app** (`web/`). Next.js on Vercel.

Parts 2 and 3 are not hosted yet. They need your own hosting accounts. The steps are below.

## 1. On-chain state: `npm run seed`

```bash
node --env-file=.env --import tsx scripts/seed.ts     # = npm run seed
```

The seed is idempotent. Anything already on chain prints as `exists: …` and costs nothing. A run
with nothing to do spends 0 ETH and 0 sats. It needs these variables in `.env`: `DEPLOYER_KEY`,
`SEPOLIA_RPC_URL`, `TACHI_RPC_URL`, `TACHI_RELAY_KEY`, `AGENT_OWNER_KEY` and `PLATFORM_ADDRESS`.
`CREDIT_ATTESTOR_KEY` (the room server's credit co-signer) is generated into `.env` if it is missing
(never printed), with its address as `CREDIT_ATTESTOR_ADDRESS`.
It writes each new address into `.env` right after that deploy, so a crash can't cause a second
deploy.

**Tachi Signet.** The signer is `TACHI_RELAY_KEY`. The bytecode comes from
`FOUNDRY_PROFILE=tachi forge build` (`contracts/out-tachi/`), because the default profile is over
Tachi's 1,000,000-gas-per-tx cap. Every EIP-712 domain uses chain id `11155111` (Sepolia, where
users' wallets sign) and salt `TACHI_SALT = keccak256("tachi-signet")`. The `"sepolia"` default in
`Deploy.s.sol` is for the Sepolia mirror only.

1. `TestUSD(11155111, TACHI_SALT)`
2. `GuildEscrowRelay(11155111, TACHI_SALT, attestor)`, where `attestor` is the address of `CREDIT_ATTESTOR_KEY`.
   A credit needs the lead's `Credit` signature and the attestor's `CreditAttest` over the same fields
   (the room server signs only after checking the finding is proven and is the steerer's), and the relay
   credits each finding id once. A relay whose `attestor()` is another address counts as stale and is
   redeployed, with a new escrow and registry.
3. `GuildEscrow(TestUSD, PLATFORM_ADDRESS, 1000, 3000, relay)`. That is 10% to the platform and 30%
   to steerers. The relay is immutable in the escrow.
4. `relay.init(escrow)`. This binds once and also sets `relay.token()`.
5. `AgentRegistry(escrow, 11155111, TACHI_SALT)` (the chain id and salt make the EIP-712 domain of
   `giveFeedbackBySig`). `AGENT_REGISTRY_FROM_HEIGHT` is set to the Tachi tip just before this deploy.
6. The seed funds the agent owner's Tachi key with 2,000 sats. This is a plain VTXO output added to a
   no-op relay TxCall. The agent owner then calls
   `register(namehash, "audit.agents.guildhall.eth", "security-review", PUBLIC_ROOM_SERVER_URL or "")`.

Each step checks the receipt status. On a re-run, a contract counts as existing only if its
`DOMAIN_SEPARATOR` matches the salted domain (TestUSD, the relay and AgentRegistry) or its wiring matches
(`token`, `relay`, `platform`, `escrow`). GuildEscrow, GuildEscrowRelay and AgentRegistry must also run the
current build: the seed compares their runtime code with `contracts/out-tachi` (immutable slots masked). After a
contract change the seed therefore redeploys cleanly: `relay.init` binds once, so a new escrow gets a new
relay; AgentRegistry is bound to the escrow, so it is redeployed too (or alone, when only its code changed)
and the agent re-registers. The old
registry is remembered in `.env` as `AGENT_REGISTRATION_PREVIOUS` and its ENSIP-25 record on Sepolia is
set to `""`. TestUSD is kept (balances survive). Update the web app's `NEXT_PUBLIC_*` addresses and
restart the room server after a redeploy.

### Generation 1 on its own resolver

After the Tachi steps, the seed treats `audit.agents.guildhall.eth` as generation 1 of the agent fleet:

- Its key is the even-Y form of `AGENT_OWNER_KEY`, saved in the key store (`AGENT_KEYS_FILE`, default
  `agent/agent-keys.json`, mode 0600, git-ignored: back it up). Its address must equal
  `AGENT_OWNER_TACHI_ADDRESS`, otherwise the seed stops. A different key already stored under the name is
  refused.
- `agent/playbook.json` is copied to `PLAYBOOK_DIR/audit.agents.guildhall.eth.json` (default
  `agent/playbooks/`) when that file is missing.
- The agent gets its own PermissionedResolver (deployed by the deployer, who keeps all roles on it). The seed
  writes its text records (including `guild.capability`, `guild.generation`, `guild.status`), the ENSIP-28
  owned-account records (consent signed by the agent's own key), and the ENSIP-31 `payment-preference`
  record (TestUSD on Tachi). It also grants the agent's key the per-key text roles for `guild.jobs`,
  `guild.findings` and `guild.rating`. Only after that does it point the name at the new resolver, so the name
  never resolves empty. The old records on the deployer's shared resolver stay in place, unused.
- The agent's address gets 0.002 Sepolia ETH from the deployer when it holds less than 0.001.

Everything is idempotent. The shared helpers are in `scripts/lib/tachi-tx.ts` and `scripts/lib/agent-name.ts`.

### The fleet: `npm run fleet`

The fleet job is run by the operator (it needs `DEPLOYER_KEY`, `TACHI_RELAY_KEY`), never by the room server. Run
`npm run fleet -- --dry-run` first: it prints the plan and sends nothing.

- Spawn: an agent with at least 2 ratings and an average of +50 or more gets one child, ever. The job writes the
  child's key to the key store before anything else, copies the parent's playbook to
  `PLAYBOOK_DIR/<child name>.json`, funds the child with a few sats from the relay key, registers it on AgentRegistry,
  and creates `<label>-g<gen>.agents.guildhall.eth` on its own resolver with the ENSIP-25 record. It needs the
  deployer to hold at least 0.01 ETH and the relay at least 10,000 sats, and stops before sending otherwise.
- Retire: an agent with at least 2 ratings and an average below 0 gets `guild.status = retired` from the deployer.
- Re-running is safe: finished steps print `exists`, and a child a crash left half-made is finished.

The room server reads the same two paths, so it must see the files the fleet job writes:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_KEYS_FILE` | `agent/agent-keys.json` | key store (mode 0600, git-ignored). Back it up; losing a child's key loses its ability to write its own records |
| `PLAYBOOK_DIR` | `agent/playbooks/` | one playbook per agent name |

With `MONGODB_URI` set, the room store and the playbooks live in MongoDB instead (collections `rooms`, `state` and
`playbooks`), so a redeploy, a lost volume or a move to another host keeps every room. On the first start against an
empty database the server imports `ROOM_STORE_FILE` and saves it to MongoDB at once; a playbook file (as `npm run seed`
writes it) is copied in the first time it is read. `npm run fleet` must then see the same `MONGODB_URI` to copy a parent's
playbook to a child. The agent key store stays a file either way.

| Variable | Default | Meaning |
|---|---|---|
| `MONGODB_URI` | empty (files) | MongoDB connection string, e.g. a MongoDB Atlas URI |
| `MONGODB_DB` | the URI's database, else `guildhall` | database name |

In the container only `/data` is a volume (`VOLUME /data`), so set `AGENT_KEYS_FILE=/data/agent-keys.json` and
`PLAYBOOK_DIR=/data/playbooks`, both writable by the container user (`node`, uid 1000). Without them the key store and
playbooks land under `/app/agent/` and are lost on restart. `npm run fleet` runs outside the container but must write the
same files: run it against the same volume, or copy the new key and playbook in. The room server re-reads the key store when it
meets a name it holds no key for (at most once every 5 s), so a child spawned after startup writes its records without
a restart.
The key store holds testnet keys only.

> **Agent owner address on Tachi.** Tachi's `msg.sender` for a key is the Ethereum address of the
> key's **even-Y** (BIP-340) form. `AGENT_OWNER_KEY`'s public point has odd Y, so on Tachi it acts
> as `0x7554Bf3Be785553C8F1472DB24E7a772161C8921`, the Ethereum address of `n − key`. It does not
> act as `AGENT_OWNER_ADDRESS` (`0x1E8b…2ff5`). The registered owner, and so the escrow's
> `agentOwner`, is therefore `0x7554…8921`. The seed writes it to `.env` as
> `AGENT_OWNER_TACHI_ADDRESS`. The same secret controls it: as a BIP-340 key on Tachi, or as
> `n − key` for ECDSA.

### The fleet account: `npm run blox:setup`

Optional. It moves the fleet's Sepolia authority into an official Bloxchain BasicAccount (README: "Bloxchain: the governed
fleet account"). Order: `npm run seed` (the agent resolvers must exist) → `npm run blox:setup` → start the room server
with `FLEET_ACCOUNT_ADDRESS` (and `FLEET_BOT_ADDRESS`) set → `npm run fleet`. The setup is idempotent and needs `DEPLOYER_KEY` (the account's owner), `SEPOLIA_RPC_URL`, and the registry settings and
agent key store that `npm run seed` writes (`AGENT_REGISTRY_ADDRESS`, `AGENT_REGISTRY_FROM_HEIGHT`, `TACHI_RPC_URL`); it generates the three new keys into `.env` (never printed),
funds them, mints the account, registers `setText`, whitelists every agent resolver, creates the `FLEET_BOT` role, funds
the account's treasury and grants it `guild.status` on each agent resolver. Re-running redoes only what is missing.

Seven variables, all written by `blox:setup` (testnet keys only, `.env` is git-ignored):

| Variable | Meaning |
|---|---|
| `BLOX_BROADCASTER_KEY`, `BLOX_BROADCASTER_ADDRESS` | relayer that submits signed meta-transactions and pays their gas |
| `BLOX_RECOVERY_KEY`, `BLOX_RECOVERY_ADDRESS` | the account's recovery role |
| `FLEET_BOT_KEY`, `FLEET_BOT_ADDRESS` | the automated fleet job (the `FLEET_BOT` role) |
| `FLEET_ACCOUNT_ADDRESS` | the account; when set, `npm run fleet` retires through the bot and holds child funding for review |

The room server reads the account (read-only, as the bot's address) for `GET /fleet/account` and the `/fleet` panel, so
give it `FLEET_ACCOUNT_ADDRESS` and `FLEET_BOT_ADDRESS`. Without them that endpoint answers 404 and everything else is
unchanged.

**The owner approves from their wallet.** Give the room server `BLOX_BROADCASTER_KEY` as well and the `/fleet` panel shows
**Approve** / **Cancel** on every held request (payments, and any other time-locked call the bot requested) to the
account's owner when their wallet is connected. The browser asks the server to prepare the owner meta-tx
(`POST /fleet/account/meta-tx/prepare`, built from the account's own views, the same builder `npm run fleet -- --approve`
uses), the owner's wallet signs its EIP-712 typed data, and `POST /fleet/account/meta-tx` relays the signed meta-tx with
the broadcaster key. The server only relays: it refuses anything that is not for this account and chain, is not an owner
approve or cancel of a request that is still pending (and matches it), has expired, or is not signed by the current owner
(agent/src/owner-relay.ts); the account checks all of it again. Both routes are rate-limited (20 per IP per minute, 30 relays
per hour). Without `BLOX_BROADCASTER_KEY` they answer 503 and the panel tells the owner to use the CLI.

So the owner key (`DEPLOYER_KEY`) never needs to be on the server, and routine approvals no longer need it on the operator
machine either: `scripts/lib/blox.ts` runs without it (bot retires, payment requests and `--held` work; owner-signed steps
throw and point at `/fleet`). `--approve <id>` / `--cancel <id>` still work wherever the owner key is. Platform setup
(`blox:setup`, `seed`, and the parts of `npm run fleet` that deploy or mint for a new agent) still needs `DEPLOYER_KEY`.

`npm run fleet -- --held` lists held payments; `--approve <id>` / `--cancel <id>` sign as the owner (needs `DEPLOYER_KEY`; or approve on `/fleet`), `--fund <child name>`
requests a cancelled child's funding again. `npm run blox:demo` records the allowed action and the three refusals.

**Gas lesson.** A Bloxchain batch or meta-tx runs its inner calls from inside the outer transaction. Under the EVM's 63/64
rule, an outer gas limit that is only just enough starves an inner call: the inner call fails (with empty revert data)
while the outer transaction still succeeds, so a batch can mine "successfully" and have done nothing. The scripts therefore
send fixed, generous gas limits (Sepolia gas is ~0.002 gwei, so this costs next to nothing) and check the inner
transaction record (`waitForTransactionAndAssertInner`), not just the receipt. The first setup run left a harmless FAILED
record #1 on the account this way.

### The score writer: `npm run setup:scorer`

```bash
node --env-file=.env --import tsx scripts/setup-scorer.ts     # = npm run setup:scorer
```

The room server writes `guild.score` with its own wallet, `SCORER_KEY`, never with `DEPLOYER_KEY`. The
script is idempotent. It generates `SCORER_KEY` / `SCORER_ADDRESS` into `.env` if missing (the key is
never printed), tops the wallet up from the deployer to enough Sepolia ETH for about 20 `setText` txs
(at least 0.001 ETH) when it is below half of that, and grants it `ROLE_SET_TEXT` on the platform
PermissionedResolver, which serves the cert names. It revokes nothing. Last, it checks with
`eth_estimateGas` that a `setText` from the scorer would succeed. The role is resolver-wide (ENSv2
resolvers grant root roles): the scorer can set any text record on that resolver, but it can't mint or
transfer names, set addresses or grant roles. It takes one of the resolver's 15 EAC slots.

Live: scorer `0xf96dE244713BE772Ec4e29b751b7dc39FF3cf2d8`, funded with 0.001 ETH
([`0xb480a1af…`](https://sepolia.etherscan.io/tx/0xb480a1af985283d3c15e682040bfd3dbf277e6a6bc502e0c41011025c137b4b6)),
`ROLE_SET_TEXT` granted ([`0x450413ca…`](https://sepolia.etherscan.io/tx/0x450413ca466f126807b6b4811aa5f41171d21250e672905caae8a505262dc21b)).

**Sepolia ENSv2.** The signer is `DEPLOYER_KEY`. Records go on the deployer's PermissionedResolver.

- `certified.guildhall.eth` and `rooms.guildhall.eth` must already have registries. The ENS spike
  and `npm run deploy:room-registrar` create them. `agents.guildhall.eth` gets its registry here.
- `audit.agents.guildhall.eth` is minted to the deployer (the platform) and gets these records:

| Record | Value |
|---|---|
| `alias` | `Guildhall Audit Agent` |
| `description` | one line |
| `avatar` | `data:image/svg+xml;base64,…`. A small inline SVG. ENSIP-12 allows `data:` URIs, so the record has no external host that could go down. |
| `class` | `Agent` |
| `agent-context` (ENSIP-26) | Markdown describing the agent, how to hire it, and which records link the rest |
| `agent-registration[0x0001000004544348491441183cce7d26a32fdc15d83f4a9fbb0ddfa688a9][1]` (ENSIP-25) | `1` |
| `agent-endpoint[a2a]` (ENSIP-26) | **Not set yet.** It is written only when `PUBLIC_ROOM_SERVER_URL` is set (see step 4 below). |
| data `accounts[1413695561]` (ENSIP-28) | `abi.encode(0x7554Bf3Be785553C8F1472DB24E7a772161C8921)`, the agent owner's Tachi account |
| data `accounts-chains` | `abi.encode(uint256 1413695561)` |
| data `accounts[1413695561][0x7554bf3be785553c8f1472db24e7a772161c8921]` | `abi.encode(uint256 1830297600, bytes sig)`. `sig` is the account's EIP-712 `Consent{node, accountChainId, account, expiresAt}` under the domain `{name: "ENS Name Owned Accounts", version: "1", chainId: 11155111}`. It expires 2028-01-01. |

The ENSIP-28 records are ENSIP-24 *data* records. They are written with `setData(dnsName, key,
value)` and read with `resolve(dnsName, data(node, key))`. Their chain id is decimal: Tachi's chain id
`0x54434849` ("TCHI") is `1413695561`.

### Steer devices: `npm run deploy:device-keeper`

```bash
npm run deploy:device-keeper     # = node --env-file=.env --import tsx scripts/deploy-device-keeper.ts
```

Run it **after the cert registrar** (`certified.guildhall.eth` must have its registry). It deploys `DeviceKeeper`
(contracts/src/DeviceKeeper.sol), has the platform grant it `ROLE_SET_SUBREGISTRY` at the certified registry's root (one of the
registry's 15 role slots), and writes `DEVICE_KEEPER_ADDRESS` and `NEXT_PUBLIC_DEVICE_KEEPER` to `.env`. It is idempotent: with
`DEVICE_KEEPER_ADDRESS` set to a keeper whose wiring matches it deploys nothing, and it refuses a malformed address or a keeper
wired to something else rather than deploy a second one. The keeper owns its own resolver and holds no role on the platform
resolver. It is deployed on Sepolia and the grant is done; the txs are in the README ("ENS devices").

Then set, on the **room server**, `DEVICE_KEEPER_ADDRESS`, `PASSKEY_RP_ID` and `PASSKEY_ORIGINS`; on the **web app**,
`NEXT_PUBLIC_DEVICE_KEEPER` and `NEXT_PUBLIC_PASSKEY_RP_ID`. The rpId must be the web app's host name (`localhost` for local
use) and `PASSKEY_ORIGINS` its full origin(s), for example `https://guildhall.example`. A device record stores its rpId, so
moving the web app to another domain needs new devices. The room server logs `devices: DeviceKeeper 0x… on Sepolia, passkeys for …`
at startup, or `devices: none` when unset.

### ERC-7930 address of the AgentRegistry (ENSIP-25)

`0x0001000004544348491441183cce7d26a32fdc15d83f4a9fbb0ddfa688a9`

| Bytes | Field | Meaning |
|---|---|---|
| `0001` | Version | 1 |
| `0000` | ChainType | eip155 (EVM) |
| `04` | ChainReferenceLength | 4 bytes |
| `54434849` | ChainReference | chain id 0x54434849 = 1413695561, big-endian, leading zeros dropped (CAIP-350 eip155) |
| `14` | AddressLength | 20 bytes |
| `41183cce7d26a32fdc15d83f4a9fbb0ddfa688a9` | Address | AgentRegistry on Tachi, lowercase |

The agent id is `1`, so the full key is
`agent-registration[0x0001000004544348491441183cce7d26a32fdc15d83f4a9fbb0ddfa688a9][1]`.

## What is deployed

**Tachi Signet** (RPC `https://rpc-signet.tachibtc.com`, chain id `0x54434849`)

| Contract | Address | Deploy tx |
|---|---|---|
| TestUSD | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` | `716045dee22cb8bdb5129dfa3bc4a3b439af7a53e9eb131ac070ae68955754c4` |
| GuildEscrowRelay (EIP-712 verifyingContract) | `0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3` | `90d194749e1348c1e4d6ae0c5441037878aea3e0fe0914ab9157f7d84d0cb563` |
| GuildEscrow | `0x38a3E632C18E48b9f7c5870A5988532B5fA02A63` | `49bd4e0ff5c934ae0b42a0410f3bbbb0d57476b1d5191ba4a4d6ab5a67ebba08` |
| `relay.init(escrow)` | | `f8ec1374d36c901bd9089fb796a3382aac63b10354ea7b2c0d8d5398f6abd372` |
| AgentRegistry (logs from height 2099083) | `0xCE982D9c1F5c5925451F81b75BC25790Cf74E142` | `286a27714c555b01f46c2519611d551508af980d2b255e93cadb4797b528c2e6` |
| register agent #1 | | `9a367a6ce0503565e0eb7a31e132b92951fb0b60d4405d66b2f723410f365d35` |

The escrow, relay and registry above were redeployed on 2026-12-06 (the relay needs the room server's `CreditAttest`; previous: escrow `0x0dDD82BFECFca2c6c8b2ddDF33AF5A62bBFA01b9`, relay `0x9CD173c8A338F7185F279ea4172158B6b19C53b1`, registry `0x41183CCe7d26a32Fdc15d83F4a9fBB0dDFa688a9`), and before that on 2026-12-05 (permissionless `refundExpired`,
credit points 1-3); the seed spent 2,442 sats and a second run spent nothing. Retired (first deploy):

| Contract | Address | Deploy tx |
|---|---|---|
| GuildEscrowRelay | `0xeBA980Ab437a29e214573bdC8382D72a825A74e5` | `ec9ac78bba809ef45e6997867acb179fb2fbbf5f3917eccb9d0a1b417f0b1771` |
| GuildEscrow (job #1 stranded here, see README Known limits) | `0x3F2614F7f469a5af607d55Dd4b41C602e4fFe56E` | `c53ac5afdc52a3ef933b28daea04bef84a5b64a47592e0e2943bb653b9c05bba` |
| `relay.init(escrow)` | | `7545bf045ee9c3277a0ea55c3e36df725b74b4b39bce9420dc15bf45afbbceef` |
| AgentRegistry (logs from height 2086902) | `0xC04A16AA72757119CF9C88307A6EaeBd94fA48F1` | `efedabb0c4710f33bbeb872094d8a7a89a2b8ede1354313459870a8780bb083a` |
| fund agent owner (2,000 sats) | | `a875ea0c9338f34e18dcecbb12d218418fdb0c862c61a82ffc7c42f0608618bf` |
| register agent #1 | | `9795b23cff20a4f9f034a59330fdda0aac3c0fa93ca07fe8d349ec902db7e042` |

Relay sender: `0xb24E634B1ad441A094765dEE1d340C17E112F95E`.

**Sepolia ENSv2**

| What | Address / tx |
|---|---|
| `guildhall.eth` UserRegistry | `0x78E5f302781BA7b37aaE84015B8f0Ca2b0e8cf8F` |
| Platform PermissionedResolver (all guildhall names) | `0x1Bc5504BDE0e36Be991daBc88af776323f238cBE` |
| `certified.guildhall.eth` registry | `0xDe4657A67E103568D95AD92Fd493B671b51c2624` |
| `rooms.guildhall.eth` registry | `0x505bde9f57596327149299dA564F4F6b7fbCf3a2` |
| `agents.guildhall.eth` registry | `0xf14097a4699CeE2937d44390AB580F4ba094aF2A` |
| CertRegistrar | `0x9c0A676E7cc2E1E543abaf73c43B4512f79ad505` (one cert per wallet; registering needs a vouch, score >= 10, 3 per voucher; previous `0x6169641aB19c554073ec8726e9D84c1FEf55c89e` and `0x5845F4CCC7e72bC204822538CEfD0aC65521508f` have no minting roles) |
| RoomRegistrar | `0x7c3b150a398bEe7B51c62Da688873a1046a17CD5` |
| mint `agents.guildhall.eth` | `0x045705ef1e28d7ab6fd0f8d977976b666bba56e567e2356806befaa2cdd6266d` |
| deploy `agents.guildhall.eth` UserRegistry | `0x2be1a8ab4759942884892538d72d90f33a1a47994f12b480116636eabebb6394` |
| setSubregistry `agents.guildhall.eth` | `0xfc6ffdfb8848ae59cc8e3e2bb0f40fddfbed35e741d0a77c7f062386931879cf` |
| mint `audit.agents.guildhall.eth` | `0x2cd78e7dc35cf355a833dfc5698987cb5706a88ea224c11bb82e6a25c983e680` |
| set the new `agent-registration[…ab63876f…][1]` = `1` (redeploy) | `0x665aa5089add29b3ecfddace67c3240e4f13a2daedb5d658817ed9e83007c429` |
| clear the retired `agent-registration[…c04a16aa…][1]` (redeploy) | `0x893532391b3a798488868bb71d516e6fc3c5904bf67840bcccb86dadf08093b7` |

The full hashes for each record write are in the seed's output. Look them up on
`https://sepolia.etherscan.io/address/0x1Bc5504BDE0e36Be991daBc88af776323f238cBE`.

**Renewal.** `guildhall.eth` was registered for the 28-day minimum on 2026-12-05 and renewed for a year on 2026-12-06
([`0x8d068c18…`](https://sepolia.etherscan.io/tx/0x8d068c1826d31b420d585a7ca44c7e3bd6f41a3a012641248cf56751ef72fb26)); it now
expires **2028-01-02**, with a 28-day grace period after. To renew again: mint MockUSDC
(`0x240b0316…14aa`, open `mint`), approve the ETHRegistrar (`0xf633e7fc…a3d3`), then call
`renew(("guildhall", <seconds>, bytes32(0)), MockUSDC)`. If it lapses, every subname stops resolving.

## 2. Room server container

The build runs from the repo root, because the image needs `packages/` and `contracts/`:

```bash
docker build -f agent/Dockerfile -t guildhall-room .
docker run --env-file server.env -e PORT=8787 -p 8787:8787 -v guildhall-data:/data guildhall-room
```

**Run it with the forge seccomp profile.** forge runs LLM-written tests under `unshare -rn` (no network), which needs an
unprivileged user namespace. Docker's default seccomp profile blocks that, so the container would silently fall back to the
weaker proxy-only block. `agent/seccomp-forge.json` is Docker's default profile plus exactly one allowance,
`unshare(CLONE_NEWUSER|CLONE_NEWNET)`; no capability is added and seccomp stays on (never use `seccomp=unconfined`).
From the repo root, with your own `server.env`:

```bash
docker run --env-file server.env -e FORGE_SANDBOX=os -e PORT=8787 -p 8787:8787 -v guildhall-data:/data \
  --security-opt seccomp=agent/seccomp-forge.json --cap-drop ALL guildhall-room
# or, with a read-only root fs, no-new-privileges and the writable forge dirs on volumes:
docker compose -f agent/compose.yaml up -d --build
```

`FORGE_SANDBOX=os` makes the server refuse to start if the block is unavailable; the startup log then says
`forge sandbox: os (unshare, network denied) + proxy block`. Without the profile, `unshare -rn` fails with
"Operation not permitted". On a hosted platform that cannot take a custom seccomp profile (most PaaS), set
`FORGE_SANDBOX=proxy` and accept the weaker block.

What the image contains: Node 22, Foundry v1.5.1, forge-std v1.17.0 and a pre-built `contracts/`. The
agent proves findings with `forge test`. The room store (`/data/rooms.json`) and the agent's playbook
(`/data/playbook.json`) live on a volume, so a restart keeps rooms and lessons. No secret is baked
into the image (`.dockerignore` excludes every `.env*` except `.env.example`). Pass the environment at run time,
and only the room server's own variables (below): build a `server.env` instead of passing the shared `.env`.
The container runs as the unprivileged `node` user, because it executes LLM-generated Foundry tests
next to the relay, scorer and Anthropic keys. forge itself runs with an empty environment (see
`agent/src/forge.ts`), so a generated test can't read those keys. A named volume picks up `/data`'s `node` ownership
automatically. A bind-mounted host directory must be writable by uid 1000.

**Environment for the room server** (set these as secrets on the host; nothing else):

| Variable | Needed for |
|---|---|
| `ANTHROPIC_API_KEY`, `AGENT_MODEL` | the audit agent |
| `SEPOLIA_RPC_URL`, `STEER_CHAIN_ID=11155111`, `CERT_PARENT`, `ROOMS_PARENT` | ENS reads |
| `SCORER_KEY` | writing `guild.score` (`npm run setup:scorer`; only `ROLE_SET_TEXT`) |
| `TACHI_RPC_URL`, `TACHI_RELAY_KEY`, `ESCROW_RELAY_ADDRESS` | the escrow relay (pays Tachi gas in sats) |
| `CREDIT_ATTESTOR_KEY` | co-signs each credit (`CreditAttest`) after the server's finding checks; its address must be `GuildEscrowRelay.attestor()` (`npm run seed` generates it and deploys the relay for it). The server warns at startup on a mismatch |
| `AGENT_REGISTRY_ADDRESS`, `AGENT_REGISTRY_FROM_HEIGHT` | `GET /agents` |
| `DEVICE_KEEPER_ADDRESS` (optional) | steer devices: enables device passes and session-key steers, and refuses wallet steers from cert names that have a device. Unset: every steerer steers with a wallet |
| `PASSKEY_RP_ID`, `PASSKEY_ORIGINS` (optional) | the WebAuthn relying party (default `localhost`) and the comma-separated origins passes may come from (default `http://localhost:3000`) |
| `ADMIN_TOKEN` (optional) | enables `POST /jobs` (un-escrowed admin audits); unset = disabled |
| `STEER_INTERVAL_MS` (optional) | per-member steer rate limit, default 30000 |
| `BLOX_BROADCASTER_KEY` (optional, with `FLEET_ACCOUNT_ADDRESS`) | relays the fleet account owner's browser-signed approve/cancel (`POST /fleet/account/meta-tx`); unset = 503, approvals via the CLI |
| `PORT`, `ROOM_STORE_FILE`, `PLAYBOOK_FILE`, `CONTRACTS_DIR` | listen port and paths (the image sets the paths) |

The server **refuses to start** unless the relay, scorer, agent registry and Anthropic variables are all
set; it used to fall back to in-memory fakes, which fake money and scores. `ALLOW_FAKE=1` allows that for
tests and local development only. `DEPLOYER_KEY`, `PLATFORM_KEY`, `AGENT_OWNER_KEY`, `BLOX_RECOVERY_KEY`,
`FLEET_BOT_KEY` and `E2E_*` are never needed (`BLOX_BROADCASTER_KEY` is kept: it relays the owner's approvals); if they are present the server deletes them from its environment and says so. At startup check for
`escrow relay: Tachi (…)` and `scores: guild.score on Sepolia, written by 0xf96d…f2d8`.

**Minimal environment per service**

| Service | Secrets | Other variables |
|---|---|---|
| Room server | `TACHI_RELAY_KEY`, `CREDIT_ATTESTOR_KEY`, `SCORER_KEY`, `ANTHROPIC_API_KEY`, `ADMIN_TOKEN` (optional), `BLOX_BROADCASTER_KEY` (optional: relays the owner's browser-signed approvals) | the table above, plus `FLEET_ACCOUNT_ADDRESS` and `FLEET_BOT_ADDRESS` (optional, read-only) |
| Web app | none | `NEXT_PUBLIC_*` only (section 3) |
| `npm run seed`, `deploy:*-registrar`, `setup:scorer` (run by the operator, not hosted) | `DEPLOYER_KEY`, `TACHI_RELAY_KEY`, `AGENT_OWNER_KEY` (seed reads or generates `CREDIT_ATTESTOR_KEY` for its address only) | RPC URLs, `PLATFORM_ADDRESS`, addresses |
| `npm run blox:setup`, `blox:demo`, `fleet` (operator) | `DEPLOYER_KEY`, `BLOX_BROADCASTER_KEY`, `BLOX_RECOVERY_KEY`, `FLEET_BOT_KEY` | `BLOX_*_ADDRESS`, `FLEET_BOT_ADDRESS`, `FLEET_ACCOUNT_ADDRESS`, RPC URLs |
| `npm run e2e` (operator) | `E2E_CLIENT_KEY`, `E2E_LEAD_KEY`, `E2E_STEERER_KEY` (`--setup` also reads `DEPLOYER_KEY` to fund them) | `E2E_ROOM_SERVER`, RPC URLs; `E2E_DEVICE=1` (device run, needs `DEVICE_KEEPER_ADDRESS`, `PASSKEY_RP_ID` and `PASSKEY_ORIGINS` matching the room server) |
| `npm run deploy:device-keeper` (operator) | `DEPLOYER_KEY` | `DEVICE_KEEPER_ADDRESS` (optional, to re-check an existing keeper), `CERT_PARENT`, RPC URL |

Locally, `npm run agent` loads the shared `.env`; the server then drops the keys it never uses. To keep
them out of the process entirely, start it from a filtered file:
`grep -E '^(ANTHROPIC_API_KEY|AGENT_MODEL|SEPOLIA_RPC_URL|STEER_CHAIN_ID|CERT_PARENT|ROOMS_PARENT|TACHI_RPC_URL|TACHI_RELAY_KEY|ESCROW_RELAY_ADDRESS|CREDIT_ATTESTOR_KEY|AGENT_REGISTRY_ADDRESS|AGENT_REGISTRY_FROM_HEIGHT|SCORER_KEY|DEVICE_KEEPER_ADDRESS|PASSKEY_RP_ID|PASSKEY_ORIGINS|ADMIN_TOKEN|FLEET_ACCOUNT_ADDRESS|FLEET_BOT_ADDRESS)=' .env > server.env`,
then `cd agent && node --env-file=../server.env --import tsx src/server.ts`.

**Refunds.** After a job's deadline anyone may call `POST /jobs/<room>/refund`; the server relays
`GuildEscrow.refundExpired(jobId)` (permissionless on chain, the fee goes only to the job's client) and the
room shows `Refunded`. Drafts may set the deadline at most 7 days ahead.

**`wss://` is required.** The web app is served over https, and browsers block `ws://` from an https
page (mixed content). Host the container behind TLS: Fly.io, Railway, Render, or any VM behind
Caddy or nginx. The host must pass WebSocket upgrades through. The web app derives the socket URL
from `NEXT_PUBLIC_ROOM_SERVER` by replacing `http` with `ws`, so an `https://` server URL gives
`wss://`. Keep a single instance: rooms, drafts and the relay's send queue live in one process.

## 3. Web app on Vercel

Import the repo and set the **Root Directory** to `web`. Vercel should detect the npm workspaces and install from
the root lockfile. The `prebuild` script builds `packages/steer` and `packages/ens`. Then set these
browser-visible variables. Next inlines them at build time, so redeploy after changing any of them.

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_ROOM_SERVER` | the room server's public `https://` URL (no trailing slash) |
| `NEXT_PUBLIC_ESCROW_RELAY` | `0x8927ae61b3Ce857FFEF1a49eb245c3fF33FaD6f3` |
| `NEXT_PUBLIC_ESCROW` | `0x38a3E632C18E48b9f7c5870A5988532B5fA02A63` |
| `NEXT_PUBLIC_USD` | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` |
| `NEXT_PUBLIC_AGENT_REGISTRY` | `0xCE982D9c1F5c5925451F81b75BC25790Cf74E142` |
| `NEXT_PUBLIC_CERT_PARENT` | `certified.guildhall.eth` |
| `NEXT_PUBLIC_ROOMS_PARENT` | `rooms.guildhall.eth` |
| `NEXT_PUBLIC_CERT_REGISTRAR` | `0x9c0A676E7cc2E1E543abaf73c43B4512f79ad505` |
| `NEXT_PUBLIC_ROOM_REGISTRAR` | `0x7c3b150a398bEe7B51c62Da688873a1046a17CD5` |
| `NEXT_PUBLIC_SEPOLIA_RPC_URL` | a Sepolia RPC that allows browser CORS, e.g. `https://ethereum-sepolia-rpc.publicnode.com` |

Never put a key in a `NEXT_PUBLIC_*` variable. They ship to every browser.

## 4. After hosting: publish the endpoint in ENS

```bash
# in .env
PUBLIC_ROOM_SERVER_URL=https://<your room server host>
npm run seed
```

The seed then sets `agent-endpoint[a2a]` on `audit.agents.guildhall.eth`. That costs one Sepolia tx,
and everything else prints `exists`. The seed accepts only `https://` URLs. Nothing is written while
the variable is empty, so ENS never holds a placeholder.

The `endpoint` string inside agent #1's `AgentRegistered` event is `""`, because the agent was
registered before hosting. The ENS record is the canonical endpoint.

## Looking things up

- **Sepolia**: `https://sepolia.etherscan.io/tx/<hash>` and `https://sepolia.etherscan.io/address/<address>`.
- **Tachi Signet**: the explorer is `https://signet.tachibtcscan.com/`. Search it by tx hash or
  address. The RPC also answers directly:
  - `curl "https://rpc-signet.tachibtc.com/tachi_evmReceipt?hash=<tx hash>"` returns the status,
    height and sender.
  - `curl "https://rpc-signet.tachibtc.com/tachi_evmLogs?address=<registry>&topic0=<AgentRegistered topic>&from_height=2090197&to_height=<h>"`
    returns registry events (the current registry's deploy height is 2090197).
  - The running room server's `GET /agents` returns the decoded registry.
