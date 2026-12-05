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
It writes each new address into `.env` right after that deploy, so a crash can't cause a second
deploy.

**Tachi Signet.** The signer is `TACHI_RELAY_KEY`. The bytecode comes from
`FOUNDRY_PROFILE=tachi forge build` (`contracts/out-tachi/`), because the default profile is over
Tachi's 1,000,000-gas-per-tx cap. Every EIP-712 domain uses chain id `11155111` (Sepolia, where
users' wallets sign) and salt `TACHI_SALT = keccak256("tachi-signet")`. The `"sepolia"` default in
`Deploy.s.sol` is for the Sepolia mirror only.

1. `TestUSD(11155111, TACHI_SALT)`
2. `GuildEscrowRelay(11155111, TACHI_SALT)`
3. `GuildEscrow(TestUSD, PLATFORM_ADDRESS, 1000, 3000, relay)`. That is 10% to the platform and 30%
   to steerers. The relay is immutable in the escrow.
4. `relay.init(escrow)`. This binds once and also sets `relay.token()`.
5. `AgentRegistry(escrow)`. `AGENT_REGISTRY_FROM_HEIGHT` is set to the Tachi tip just before this
   deploy.
6. The seed funds the agent owner's Tachi key with 2,000 sats. This is a plain VTXO output added to a
   no-op relay TxCall. The agent owner then calls
   `register(namehash, "audit.agents.guildhall.eth", "security-review", PUBLIC_ROOM_SERVER_URL or "")`.

Each step checks the receipt status. On a re-run, a contract counts as existing only if its
`DOMAIN_SEPARATOR` matches the salted domain (TestUSD and the relay) or its wiring matches
(`token`, `relay`, `platform`, `escrow`).

> **Agent owner address on Tachi.** Tachi's `msg.sender` for a key is the Ethereum address of the
> key's **even-Y** (BIP-340) form. `AGENT_OWNER_KEY`'s public point has odd Y, so on Tachi it acts
> as `0x7554Bf3Be785553C8F1472DB24E7a772161C8921`, the Ethereum address of `n − key`. It does not
> act as `AGENT_OWNER_ADDRESS` (`0x1E8b…2ff5`). The registered owner, and so the escrow's
> `agentOwner`, is therefore `0x7554…8921`. The seed writes it to `.env` as
> `AGENT_OWNER_TACHI_ADDRESS`. The same secret controls it: as a BIP-340 key on Tachi, or as
> `n − key` for ECDSA.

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
| `agent-registration[0x00010000045443484914c04a16aa72757119cf9c88307a6eaebd94fa48f1][1]` (ENSIP-25) | `1` |
| `agent-endpoint[a2a]` (ENSIP-26) | **Not set yet.** It is written only when `PUBLIC_ROOM_SERVER_URL` is set (see step 4 below). |
| data `accounts[1413695561]` (ENSIP-28) | `abi.encode(0x7554Bf3Be785553C8F1472DB24E7a772161C8921)`, the agent owner's Tachi account |
| data `accounts-chains` | `abi.encode(uint256 1413695561)` |
| data `accounts[1413695561][0x7554bf3be785553c8f1472db24e7a772161c8921]` | `abi.encode(uint256 1830297600, bytes sig)`. `sig` is the account's EIP-712 `Consent{node, accountChainId, account, expiresAt}` under the domain `{name: "ENS Name Owned Accounts", version: "1", chainId: 11155111}`. It expires 2028-01-01. |

The ENSIP-28 records are ENSIP-24 *data* records. They are written with `setData(dnsName, key,
value)` and read with `resolve(dnsName, data(node, key))`. Their chain id is decimal: Tachi's chain id
`0x54434849` ("TCHI") is `1413695561`.

### ERC-7930 address of the AgentRegistry (ENSIP-25)

`0x00010000045443484914c04a16aa72757119cf9c88307a6eaebd94fa48f1`

| Bytes | Field | Meaning |
|---|---|---|
| `0001` | Version | 1 |
| `0000` | ChainType | eip155 (EVM) |
| `04` | ChainReferenceLength | 4 bytes |
| `54434849` | ChainReference | chain id 0x54434849 = 1413695561, big-endian, leading zeros dropped (CAIP-350 eip155) |
| `14` | AddressLength | 20 bytes |
| `c04a16aa72757119cf9c88307a6eaebd94fa48f1` | Address | AgentRegistry on Tachi, lowercase |

The agent id is `1`, so the full key is
`agent-registration[0x00010000045443484914c04a16aa72757119cf9c88307a6eaebd94fa48f1][1]`.

## What is deployed

**Tachi Signet** (RPC `https://rpc-signet.tachibtc.com`, chain id `0x54434849`)

| Contract | Address | Deploy tx |
|---|---|---|
| TestUSD | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` | `716045dee22cb8bdb5129dfa3bc4a3b439af7a53e9eb131ac070ae68955754c4` |
| GuildEscrowRelay (EIP-712 verifyingContract) | `0xeBA980Ab437a29e214573bdC8382D72a825A74e5` | `ec9ac78bba809ef45e6997867acb179fb2fbbf5f3917eccb9d0a1b417f0b1771` |
| GuildEscrow | `0x3F2614F7f469a5af607d55Dd4b41C602e4fFe56E` | `c53ac5afdc52a3ef933b28daea04bef84a5b64a47592e0e2943bb653b9c05bba` |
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
| CertRegistrar | `0x5845F4CCC7e72bC204822538CEfD0aC65521508f` |
| RoomRegistrar | `0x7c3b150a398bEe7B51c62Da688873a1046a17CD5` |
| mint `agents.guildhall.eth` | `0x045705ef1e28d7ab6fd0f8d977976b666bba56e567e2356806befaa2cdd6266d` |
| deploy `agents.guildhall.eth` UserRegistry | `0x2be1a8ab4759942884892538d72d90f33a1a47994f12b480116636eabebb6394` |
| setSubregistry `agents.guildhall.eth` | `0xfc6ffdfb8848ae59cc8e3e2bb0f40fddfbed35e741d0a77c7f062386931879cf` |
| mint `audit.agents.guildhall.eth` | `0x2cd78e7dc35cf355a833dfc5698987cb5706a88ea224c11bb82e6a25c983e680` |

The full hashes for each record write are in the seed's output. Look them up on
`https://sepolia.etherscan.io/address/0x1Bc5504BDE0e36Be991daBc88af776323f238cBE`.

**Renewal (not automated).** `guildhall.eth` was registered for the 28-day minimum and expires around
**2027-01-02**. The 28-day grace period follows. Renew it before then with
`ETHRegistrar.renew` (see `docs/superpowers/spikes/ens-v2.md`). If it lapses, every subname stops
resolving.

## 2. Room server container

The build runs from the repo root, because the image needs `packages/` and `contracts/`:

```bash
docker build -f agent/Dockerfile -t guildhall-room .
docker run --env-file .env -e PORT=8787 -p 8787:8787 -v guildhall-data:/data guildhall-room
```

What the image contains: Node 22, Foundry v1.5.1, forge-std v1.17.0 and a pre-built `contracts/`. The
agent proves findings with `forge test`. The room store (`/data/rooms.json`) and the agent's playbook
(`/data/playbook.json`) live on a volume, so a restart keeps rooms and lessons. No secret is baked
into the image (`.dockerignore` excludes every `.env*` except `.env.example`). Pass the environment at run time.
The container runs as the unprivileged `node` user, because it executes LLM-generated Foundry tests
next to the relay, deployer and Anthropic keys. A named volume picks up `/data`'s `node` ownership
automatically. A bind-mounted host directory must be writable by uid 1000.

**Environment for the room server** (set these as secrets on the host):

| Variable | Needed for |
|---|---|
| `ANTHROPIC_API_KEY`, `AGENT_MODEL` | the audit agent |
| `SEPOLIA_RPC_URL`, `STEER_CHAIN_ID=11155111`, `CERT_PARENT`, `ROOMS_PARENT` | ENS reads |
| `DEPLOYER_KEY` | writing `guild.score`. If it is missing, startup prints `scores: FAKE`. |
| `TACHI_RPC_URL`, `TACHI_RELAY_KEY`, `ESCROW_RELAY_ADDRESS` | the real escrow relay. If any is missing, startup prints `escrow relay: FAKE`. |
| `AGENT_REGISTRY_ADDRESS`, `AGENT_REGISTRY_FROM_HEIGHT` | `GET /agents` |
| `PORT` | listen port. Most hosts inject their own value. |

At startup the server prints which relay and score writer are live. Check for
`escrow relay: Tachi (…)` and `scores: guild.score on Sepolia`, not `FAKE`.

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
| `NEXT_PUBLIC_ESCROW_RELAY` | `0xeBA980Ab437a29e214573bdC8382D72a825A74e5` |
| `NEXT_PUBLIC_ESCROW` | `0x3F2614F7f469a5af607d55Dd4b41C602e4fFe56E` |
| `NEXT_PUBLIC_USD` | `0xEb0B2ab920f8f63759EAcF65b2018C3163404E12` |
| `NEXT_PUBLIC_AGENT_REGISTRY` | `0xC04A16AA72757119CF9C88307A6EaeBd94fA48F1` |
| `NEXT_PUBLIC_CERT_PARENT` | `certified.guildhall.eth` |
| `NEXT_PUBLIC_ROOMS_PARENT` | `rooms.guildhall.eth` |
| `NEXT_PUBLIC_CERT_REGISTRAR` | `0x5845F4CCC7e72bC204822538CEfD0aC65521508f` |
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
  - `curl "https://rpc-signet.tachibtc.com/tachi_evmLogs?address=<registry>&topic0=<AgentRegistered topic>&from_height=2086902&to_height=<h>"`
    returns registry events.
  - The running room server's `GET /agents` returns the decoded registry.
