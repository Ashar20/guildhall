# Steer devices on ENS: keeping a steerer's session from being misused — design

Approach A, picked by the user on 2026-12-05 ("Do A"), made ENS-native at the user's request ("Must be
ens native"): every device is its own ENS name.

## Intent
A steerer's main wallet signs everything in Guildhall today: steers, applications and, for a lead,
escrow decisions. Whoever controls that open tab or a leaked key acts as the steerer in every way,
and the only remedy is a new wallet. The user wants to stop two kinds of session misuse:

1. **Hijack**: an outsider (stolen key, malicious tab, compromised browser) steering as the steerer.
2. **Seat sharing**: the certified steerer letting an uncertified person steer on their credentials
   and reputation.

The answer should be an ENS innovation: the steerer's ENS name says which devices may steer for
them, publicly and revocably, so ENS becomes an authorization record and not only an address lookup.

## How it works (decided)
- **Each device is an ENS name.** A device is a subname of the steerer's cert name, e.g.
  `laptop.alice.certified.guildhall.eth`, whose resolver records hold the device's public key (a text
  record `guild.device.pubkey`, or the standard `pubkey` record if the resolver supports it and the
  encoding fits a P-256 key — builder checks). The steerer adds a device by minting its name and
  revokes it by deleting the name, with their main wallet (one Sepolia tx each). Anyone can resolve a
  device name to see that it exists and which key it holds.
- **Device keys can't be copied.** A device key is a **passkey (WebAuthn, P-256)**, created in the
  browser and held by the platform authenticator. Using it needs the person's touch or biometric, so a
  hijacked tab cannot quietly use it, and the key can't be exported to another machine. *(Builder's
  call within this: library vs hand-rolled WebAuthn verification.)*
- **Session pass per room and job.** To steer, the device key signs a **pass**: certName, room, jobId,
  the device's ENS name, a fresh session public key, and expiry (at most 4 hours, and never past the job). The session key is
  a non-extractable WebCrypto key kept in memory for that tab only. Steers are signed with the session
  key, binding the same fields steers bind today (room, jobId, text hash, nonce, expiry).
- **Room server checks.** When it receives a pass, it resolves the pass's device name from ENS fresh (not
  from a cache older than 60 s), checks it is a subname of the steerer's cert name, that it exists and
  that its key verifies the passkey signature, and then
  accepts steers signed by that session key until the pass expires. The existing role check (member of
  the room, certification) still runs for the certName on every steer.
- **One live device per steerer per room.** A new pass for the same certName and room replaces the
  old one. The old session's steers are refused from then on, and the room sees
  "alice is now steering from laptop.alice.certified.guildhall.eth".
- **Device shown on steers.** Each `steer.received` carries the device's ENS name, so the lead and room
  can see which device steered.
- **Money stays with the main wallet.** Passes and session keys can never sign escrow messages,
  applications, permits or payouts. Payouts keep going to the address on the cert name.
- **Opt-in per steerer, then enforced.** A steerer with no device names steers with their wallet as
  today. Once a steerer has at least one device name, the room server refuses wallet-signed steers for
  that certName: steering must go through a device pass.
- **Revocation.** Deleting a device name kills its passes within 60 s (the server re-resolves the
  name at most 60 s apart while a pass is live).
- **Minting device names.** The holder has no roles on the cert registry or resolver by design (so
  they can't forge a score). A new contract, `DeviceKeeper`, is granted what it needs by the platform:
  the right to set a subregistry on cert names in the `certified.guildhall.eth` registry, and
  ROLE_SET_TEXT on the resolver. On a steerer's first device it gives their cert name its own subname
  registry (ENSv2 UserRegistry, as rooms do for members) controlled by DeviceKeeper; it then mints and
  deletes device subnames and writes their key record, only when called by the current owner of that
  cert name. It never writes the cert name's own records (`guild.score`, address, skills, status).
- **Screens.** A "Devices" page (add this device with a passkey prompt, list, remove), and in the room
  a "Start steering on this device" step that creates the pass before the steer box unlocks.

## Goals
- A stolen session can steer in one room, for one job, for at most 4 hours, and can never move money.
- A steerer can cut off any device with one transaction, effective within 60 s.
- Steering from someone else's device requires minting a public ENS name for it under the steerer's
  own name.
- The convention (device names under a person's name, key record, pass format) is documented so
  another app could read it.

## Non-goals
- Making seat sharing impossible (a person can hand over their unlocked laptop). The aim is that
  sharing is visible and accountable.
- Protecting against a stolen main wallet: it is the root and can add devices.
- Session keys for leads' or clients' escrow decisions.
- Hiding steer text or wallet addresses (the user ruled this out).

## Anti-goals
- A UX that asks for a passkey or wallet prompt on every steer.
- Anything that lets a pass, session key or DeviceKeeper write scores or move funds.
- Hard-coded devices, keys or addresses (project rule).

## Constraints
- ENSv2 on Sepolia, PermissionedResolver, at most 15 holders per role (DeviceKeeper takes one slot on
  each role it is granted). Existing cert names were registered with no subregistry; DeviceKeeper must
  be able to attach one without the platform re-registering names.
- Existing steer signing (packages/steer, EIP-712) and the room server's per-message role checks stay;
  device steers are an additional signer path, not a replacement for role checks.
- Browsers: passkeys need a secure context (localhost or https) and a platform authenticator.
- Existing tests keep passing; the live e2e must still work, with a device run added where feasible.

## Approaches considered
- **A. Devices as ENS subnames of the steerer's name + per-room session passes (chosen).** Handles
  hijack and seat sharing, one tx per device, none per session. The first version had one
  `guild.devices` text record listing all devices; the user asked for it to be ENS-native, so each
  device is a name.
- B. A subname per session (`s1.alice.certified…`). Most visibly ENS, but a tx and a registry per
  session and names pile up. Rejected as too heavy for hours-long sessions.
- C. Off-chain passes signed by the wallet, with ENS only as a kill switch. Cheapest, but a pass can
  be issued to a friend's key invisibly. Rejected: does little against seat sharing.

## Left to the builder
Device label rules, the key record's exact encoding, the pass message encoding, WebAuthn library
choice, the max devices per name, and the screens' layout within the site's visual
system.

## Decisions after the builder check
Answered by the user on 2026-12-05:
- **Synced passkeys are accepted and shown.** Most platform passkeys sync (iCloud Keychain, Google Password Manager), so one
  device name can cover every device on that account. The device's key record says whether its passkey is backed up
  (WebAuthn BE/BS flags at registration), and the room shows "synced passkey" next to the device name. The docs say plainly
  that seat sharing becomes visible and accountable, not impossible, and that a synced passkey covers the account's devices.
  This replaces "the key can't be exported to another machine" above for synced passkeys.
- **Origin: localhost now, configurable.** The relying-party ID and allowed origins come from config (default `localhost`
  and the local web origin). Each device record stores its rpId, so a later hosted domain needs new devices, not a migration.
  The live proof uses a real passkey in the browser; the e2e uses a scripted P-256 signer that produces the same WebAuthn
  assertion format.

## Calls made after the builder check (controller's calls; correct any)
Feasibility was checked against the verified source of the deployed ENSv2 implementations on Sepolia (certified registry
proxies UserRegistryImpl `0x0822…a126`; the platform resolver proxies PermissionedResolverImpl `0x115e…2b2c`; sources kept
in the git-ignored `.superpowers/ensv2-src/`). Feasible, with these changes:
- **Attaching device registries:** the deployer grants DeviceKeeper `ROLE_SET_SUBREGISTRY` at the certified registry's
  root (`grantRootRoles`), not per name: a per-name grant would regenerate the cert name's token id. One role slot of 15.
- **Per-cert device registry:** DeviceKeeper deploys each cert name's UserRegistry through the VerifiableFactory, holding
  only REGISTRAR and UNREGISTER on it (no upgrade role, so nobody can upgrade it). The salt mixes the cert namehash with the
  owner, so a re-issued cert name never inherits old devices.
- **Device resolver owned by DeviceKeeper:** device names point at a resolver DeviceKeeper controls, not the platform
  resolver. DeviceKeeper then holds no role on the platform resolver, and can't write any cert, room or member record. This
  replaces "ROLE_SET_TEXT on the resolver" above.
- **Key record:** the platform's resolver has no `pubkey` profile; the device key is an ENSIP-24 `data` record (or text;
  builder's call on encoding) on the device resolver, with the rpId and the backed-up flag.
- **Revocation checks the registry, not only the resolver:** records outlive `unregister`, and the Universal Resolver
  falls back to an ancestor's resolver. The room server checks the device name exists in the cert name's device registry
  (owner lookup), and DeviceKeeper clears the key record on delete.
- **Device list on chain:** registries can't enumerate names, so DeviceKeeper keeps each cert name's device labels (and
  emits events). It backs the "has at least one device, so wallet steers are refused" rule and the Devices page.
- **Owner check:** DeviceKeeper acts only when `certRegistry.findOwner(label) == msg.sender` (0 once expired).
- **Room server:** a session-key steer is credited and checked as the cert name's address (today the server uses the
  recovered signer for role checks and payouts).
- **Tests:** the repo's ENSv2 mocks don't model roles; DeviceKeeper gets a Sepolia fork test (or tests against the vendored
  implementations) in addition to unit tests.
