# Spike: ENSv2 on Sepolia

Script: `scripts/spike/ens-v2.ts` (`npm run spike:ens`). It is idempotent: a second run spends 0 ETH and prints `skip ... (already done)` for each step.
Helpers: `packages/ens/src/v2.ts`. viem 2.58.10 is installed. The docs list viem >= 2.35.0 as ENSv2-ready, so no upgrade was needed.

## Result

| Step | Result |
| --- | --- |
| 0. register `guildhall.eth` to the deployer (ETHRegistrar commit/reveal) | OK |
| a. `getEnsAddress("guildhall.eth")` | OK, returns the deployer |
| b. UserRegistry for `certified.guildhall.eth` + `setSubregistry` | OK |
| c. mint `spike.certified.guildhall.eth` to a throwaway wallet, set addr + `guild.score=0` | OK |
| d. grant `ROLE_REGISTRAR` to a second EOA, mint from it, revoke, then another mint reverts | OK, reverts with `EACUnauthorizedAccountRoles` |
| e. `getEnsText` / `getEnsAddress` / `getEnsName` read-back | OK (`0`, throwaway address, `spike.certified.guildhall.eth`) |

No step failed, so the spec's fallbacks are not needed:

1. Subname registry + mint: confirmed. The call is `register(label, owner, registry, resolver, roleBitmap, expiry)` on the UserRegistry. `ROLE_REGISTRAR = 1 << 0`, on the registry root. The minter chooses `owner`, so a self-registration can mint to the caller. Fallback 1 (platform mints on a signed request) is not needed.
2. Registrar role granted to an EOA after `initialize`, then revoked: confirmed with `grantRootRoles` / `revokeRootRoles`. Fallback 2 (lead signs approvals) is not needed.
3. viem resolves ENSv2 names: confirmed for `getEnsText`, `getEnsAddress` and `getEnsName`, with no upgrade.

## Addresses (Sepolia)

| What | Address |
| --- | --- |
| VerifiableFactory | `0xda70306c98e97ece36f997a21368e53298572991` |
| UserRegistryImpl | `0x0822d199699f0a9d378617817a1439663234a126` |
| PermissionedResolverImpl | `0x115eb53f0c60696633855f90b138178fb40b2b2c` |
| ETHRegistrar / ETHRegistry | `0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3` / `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4` |
| UniversalHelper (`findParentRegistry`) | `0xd453e5bdb62cc3bea84341b1e306319c8ffd7dfe` |
| MockUSDC (payment token, open `mint`) | `0x240b0316df57887dbbe58b586508b19e633a14aa` |
| v1 ReverseRegistrar (primary-name writes) | `0xA0a1AbcDAe1a2a4A2EF8e9113Ff0e02DD81DC0C6` |
| Deployer (owns `guildhall.eth`) | `0x6c32c052217752B9d4F625073527C3749B9c514f` |
| Deployer's PermissionedResolver | `0x1Bc5504BDE0e36Be991daBc88af776323f238cBE` |
| `guildhall.eth` UserRegistry | `0x78E5f302781BA7b37aaE84015B8f0Ca2b0e8cf8F` |
| `certified.guildhall.eth` UserRegistry | `0xDe4657A67E103568D95AD92Fd493B671b51c2624` |
| Throwaway (owns `spike.certified...`) | `0xd2fcD56152c736c3aB58EfC33C97e4666da61773` |
| Second EOA (`AGENT_OWNER`, minted `spike2`) | `0x1E8b6b1B7eF16efd257c1699584DB657bd462ff5` |

## Calls that worked

- **Registering a .eth name:** `ETHRegistrar.makeCommitment(label, owner, secret, subregistry, resolver, duration, referrer)` → `commit` → wait more than `MIN_COMMITMENT_AGE` (60 s) → `register(label, owner, secret, subregistry, resolver, duration, paymentToken, referrer)`. Payment is ERC20: approve MockUSDC first. `MIN_REGISTER_DURATION` is 28 days (2419200 s) and costs 613701 MockUSDC units (0.61 USDC). The registrar accepts `subregistry` directly, so `guildhall.eth` was registered already pointing at its UserRegistry. The registrant gets `REGISTRATION_ROLE_BITMAP` (set subregistry/resolver and their admins, plus can-transfer).
- **Factory proxies:** `VerifiableFactory.deployProxy(impl, salt, initData)`. The address is `predictProxyAddress(sender, salt)`, which the script uses as its idempotency check (code at that address means already deployed).
  - UserRegistry: salt `keccak256(abi.encode(keccak256("UserRegistry"), namehash(name), 0))`, init `initialize((address,uint256)[] grants)`.
  - PermissionedResolver: salt `keccak256(abi.encode(keccak256("OwnedResolver"), owner, 0))`, init `initialize((address,uint256)[] grants, bytes[] calls)`.
  - Grants are `ALL_ROLES = 0x1111…1111` (every role plus every admin) for the deployer.
- **Subregistry:** `setSubregistry(uint256 anyId, address registry)` on the registry that holds the name. `anyId` can be the plain `labelhash(label)`. Find the holding registry with `UniversalHelper.findParentRegistry(dnsName)` (exposed as `ENS_V2.rootRegistryOf`).
- **Mint:** `UserRegistry.register(label, owner, subregistry, resolver, roleBitmap, expiry)`. `certified` was minted with the owner roles. `spike` was minted with `roleBitmap = 0` and `expiry = 2^64-1`, so the cert holder cannot repoint the resolver and forge a score.
- **Records:** `PermissionedResolver.setText(bytes dnsName, key, value)` and `setAddress(bytes dnsName, 60, addrBytes)`. Setters take the DNS-encoded name (`toHex(packetToBytes(name))`), not a namehash. One resolver per account serves every name pointed at it. Roles are resolver-wide (`ROLE_SET_TEXT = 1 << 4`, `ROLE_SET_ADDRESS = 1 << 0`) or per key via `grantSetterRoles`. They cannot be scoped to a name.
- **Registrar delegation:** `grantRootRoles(ROLE_REGISTRAR, account)` / `revokeRootRoles(ROLE_REGISTRAR, account)` on the UserRegistry. This needs `ROLE_REGISTRAR_ADMIN` (`1 << 128`), which the deployer holds through `ALL_ROLES`. After the revoke, `register` from that EOA reverts with `EACUnauthorizedAccountRoles`.
- **Primary name:** ENSv2 still writes reverse records through the v1 `ReverseRegistrar.setName(name)`, sent by the address itself. The Universal Resolver reads them through the ReverseMirror and checks that the forward address matches.

## Role bits

Registry roles: `REGISTRAR 1<<0`, `REGISTER_RESERVED 1<<4`, `SET_PARENT 1<<8`, `UNREGISTER 1<<12`, `RENEW 1<<16`, `SET_SUBREGISTRY 1<<20`, `SET_RESOLVER 1<<24`, `CAN_TRANSFER_ADMIN (1<<28)<<128`, `UPGRADE 1<<124`.
Resolver roles: `SET_ADDRESS 1<<0`, `SET_TEXT 1<<4`, `SET_CONTENTHASH 1<<8`, `LINK 1<<28`, `UPGRADE 1<<124`.
The admin of any role is `role << 128`.

## Tx hashes (first run)

| Step | Tx |
| --- | --- |
| deploy deployer PermissionedResolver | `0x9e2b90defa08aa140888d0971cdf0b778df3a7c4fcbf97798050782f5d0e92ac` |
| deploy `guildhall.eth` UserRegistry | `0xb78813c0cd09e45a110ddbbc19b8d2a83f4d6762455b9d7437e77ffee1b51f94` |
| mint MockUSDC | `0x1019b78a6b40b738a4ec1b3e5e00b3686c8da8b26cb8c7d1cc6fff9f63047b01` |
| approve MockUSDC | `0xb2414d5be3eb5eafe3fa1cce21d690bd74bbd3b7aab5d494263320d21f2d2903` |
| commit `guildhall` | `0xf6e6341518d8dcb8969f5628a5ce8c486e8d1966ee074b07dbb84c258942e6e3` |
| register `guildhall.eth` | `0xc141953359c66561eecfbf9a2bf01fc6ef8778eb90d2529376abfd75637e3acf` |
| set addr `guildhall.eth` | `0x0d6042b4d39b9f9732a43670dc1604d3fd8c6d2aa13fafdcac963d9823b6da69` |
| mint `certified.guildhall.eth` | `0x2e38d97174329b444476a999f1b7bac19421e377a585e571c0362f3ba7e113d6` |
| deploy `certified.guildhall.eth` UserRegistry | `0x7b7a79a0b782ad6651b423a9bd084c4c7483b48e61a5bbac467a125d49cfa33e` |
| setSubregistry `certified` | `0x73eb04700033062619d50ba71dde1a027b135c14d3033832d5c2f8b6a989a829` |
| mint `spike.certified.guildhall.eth` | `0x903a943efa007ac47bfced016090364defa089e6c0a929575f6692506cd04026` |
| set addr `spike…` | `0x9c23d217fcdda4d07e35bdae34061899e0fe6b2a65fada274d63fea381cae0a4` |
| set `guild.score=0` | `0x3becf69d7269eaaa47bddaec2ff0daa70361adb9426b669f8d33ede02c47ecb7` |
| fund throwaway 0.0005 ETH | `0x8ecab7ff3ccc3f972a6cbe4a39b698e7a155d31dc6502756ce5c0c782b0d3579` |
| throwaway `setName` (primary) | `0xe8665b5134ca6241118cac264969c9fe2775efbe18daced4826af7944f652879` |
| fund second EOA 0.002 ETH | `0xeaa39c47eec5767b4cf2a990b0f3cd9794f2d913c3d9a2f4ad3c0c1f2ca3be46` |
| grant `ROLE_REGISTRAR` to second | `0x2bc0c93267961b5ee8649d274e413696aae4f20ec98438179b69f140b849267d` |
| second mints `spike2` | `0x44b9d8dfb8a3b17a0c6f991fbc999a33f1a35b99baa9a88e91c67e32302f5b51` |
| revoke `ROLE_REGISTRAR` | `0xa43556e8cb7600ec90ab76645ac6b88b52152f6f7fa6d06e17fbb4fe05c15d14` |

The deployer spent 0.0025 ETH in total, including the 0.0025 ETH it sent to the other two wallets. Gas cost about 0.000003 ETH, because the Sepolia gas price was under 0.001 gwei.

## Notes for later tasks

- **`guildhall.eth` expires in 28 days** (the minimum duration, registered 2026-12-05). The 28-day grace period follows. Renew it with `ETHRegistrar.renew({label, duration, referrer}, MockUSDC)` before the demo. Subnames stop resolving if it lapses.
- `setSubregistryCalldata(parent, registry, holder?)` takes an optional third argument, which the brief's interface does not have. The holding registry of a 3LD or deeper name can't be known without a read, so pass `await ENS_V2.rootRegistryOf(parent)`. For a `.eth` 2LD it defaults to the ETH registry. `registerSubnameCalldata` also takes optional `{ roles, expiry, subregistry }`.
- EAC caps a role at **15 holders per resource**. `ROLE_REGISTRAR` on one registry root can therefore be held by at most 15 accounts at once. Revoke a lead's role when they are done.
- `setParent` (the canonical-name back-pointer) was not called. Resolution walks down through `getSubregistry` and does not need it. Call it only if marketplace-style `findCanonicalName` verification matters.
- Every name pointed at the deployer's PermissionedResolver shares its role holders. To let someone else write only some names, give those names their own resolver instance.
