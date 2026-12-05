# Steer devices on ENS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A steerer can name each device under their cert name (`laptop.alice.certified.guildhall.eth`), holding a
passkey key. Once they have a device, they steer only through a per-room, per-job session pass signed by that passkey.
They can revoke a device with one transaction, effective within 60 s.

**Architecture:** A new `DeviceKeeper` contract on Sepolia:
- gives each cert name its own device UserRegistry (deployed through the VerifiableFactory);
- mints and deletes device subnames, keeping the device list;
- writes key records on a resolver DeviceKeeper owns.

`@guildhall/steer` gains WebAuthn pass verification, session-key steers, and a scripted authenticator for tests and the
e2e. `@guildhall/ens` gains device reads and calldata. The room server accepts a pass, then session-signed steers, after
a fresh ENS check. The web app gets a Devices page and a "Start steering on this device" step.

**Tech Stack:** Solidity 0.8.28 + Foundry (Sepolia fork test); TypeScript, viem, `@noble/curves` p256 and `@noble/hashes`
sha256; WebAuthn and WebCrypto in the browser; Next.js (web); node:test (agent, packages) and vitest (web).

**Spec:** `docs/superpowers/specs/2026-12-05-guildhall-steer-devices-design.md`. Read the "Decisions after the builder check"
and "Calls made after the builder check" sections. They override the earlier text where they differ.

## Global Constraints
- **ENS:** ENSv2 on Sepolia. Deployed implementations: certified registry → UserRegistryImpl `0x0822d199699f0a9d378617817a1439663234a126`; resolver impl `0x115eb53f0c60696633855f90b138178fb40b2b2c`; VerifiableFactory `0xda70306c98e97ece36f997a21368e53298572991` (all in `ENS_V2` in `packages/ens/src/v2.ts`; never hard-code them elsewhere). Verified sources: `.superpowers/ensv2-src/` (git-ignored; read them, don't commit them).
- **Grant:** the deployer grants DeviceKeeper `ROLE_SET_SUBREGISTRY` (`1<<20`) at the certified registry's **root** (`grantRootRoles`), never per name, because a per-name grant regenerates the cert's token id.
- **DeviceKeeper's own powers:** it holds no role on the platform resolver. Device names point at DeviceKeeper's own resolver. In each device registry DeviceKeeper holds only ROLE_REGISTRAR and ROLE_UNREGISTER, with no upgrade role.
- **Registry salt:** the per-cert registry salt mixes the cert name's namehash with the owner, so a re-issued cert name never inherits devices.
- **Device records**, on the device resolver under the device name:
  - data `guild.device.pubkey` = 65-byte uncompressed P-256 key (`0x04‖x‖y`);
  - text `guild.device.rpid`;
  - text `guild.device.synced` = `"1"` or `"0"`.
  - Delete clears all three.
- **Device labels:** `SubnameLabels.valid` (3–32 chars, a-z 0-9 -). At most **8** devices per cert name.
- **Who may act:** DeviceKeeper acts only when `certRegistry.findOwner(certLabel) == msg.sender`.
- **Pass:**
  - fields: certName, room, jobId, device (ENS name), sessionKey (65-byte uncompressed P-256), expiry;
  - expiry at most **4 h** (14 400 s) from now;
  - signed by the passkey (WebAuthn assertion whose challenge = sha256 of the pass's canonical bytes);
  - requires the user-presence (UP) flag;
  - the rpId and origin come from config: `PASSKEY_RP_ID` (default `localhost`) and `PASSKEY_ORIGINS` (comma list, default `http://localhost:3000`).
- **Session steers:** session steers sign the same EIP-712 Steer digest the wallet signs (room, jobId, textHash, nonce, expiry). The signature is ECDSA P-256 / SHA-256 over the 32 digest bytes, in IEEE P1363 `r‖s` (WebCrypto's format). Session keys sign nothing else. The server accepts them only for `steer`.
- **Room server checks:**
  - It re-resolves a live pass's device at most 60 s apart.
  - Device existence is checked in the cert's device registry (`findOwner`), never by resolving records alone (records outlive delete; resolution falls back to the parent's resolver).
  - One live device per steerer per room: a new pass replaces the old one.
  - A certName with ≥1 device may not steer with its wallet.
  - Role, member and conflict checks use the cert name's address.
- **Display:** `steer.received` carries `device` (the device's ENS name) and `synced` (boolean). The room sees `device.active`, rendered as "alice is now steering from laptop.alice.certified.guildhall.eth".
- **Docs:** the docs say plainly that seat sharing is made visible, not impossible, and that a synced passkey covers the account's devices.
- **Project rules:** testnet keys only; `.env` is git-ignored and keys are never printed or committed. Existing tests and the live e2e keep passing. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push.

## Review Focus
1. **Replay:** a pass replayed in another room or job, or after expiry, is refused.
2. **Revocation:** a device deleted mid-session gets its session steers refused once the 60 s re-check runs.
3. **Replacement:** a second pass for the same certName and room replaces the first; steers from the first session key are refused.
4. **Opt-in:** a steerer with no devices still steers with the wallet (the existing e2e); one with a device is refused a wallet steer.
5. **Bad assertions:** an assertion from a wrong origin or rpId, without UP, with a tampered challenge, or for a pass whose device isn't under the claimed certName is refused.

---

### Task 1: DeviceKeeper contract

**Files:**
- Create: `contracts/src/DeviceKeeper.sol`
- Modify: `contracts/src/ENSv2.sol` (add interfaces only)
- Test: `contracts/test/DeviceKeeper.t.sol` (unit tests with mocks)
- Test: `contracts/test/DeviceKeeper.fork.t.sol` (Sepolia fork)
- Mocks: `contracts/test/mocks/ENSv2Mocks.sol`, extended as needed

**Interfaces:**
- Produces:
  - `constructor(IUserRegistry certRegistry, address factory, address userRegistryImpl, address resolverImpl, bytes certParentDns)`. It deploys DeviceKeeper's own PermissionedResolver through the factory, with DeviceKeeper as admin. The init encoding is the same as `deployResolverCalldata` in `packages/ens/src/v2.ts`.
  - `addDevice(string certLabel, string deviceLabel, bytes pubkey, string rpId, bool synced)`.
  - `removeDevice(string certLabel, string deviceLabel)`.
  - Views:
    - `devicesOf(string certLabel) returns (string[])`;
    - `registryOf(string certLabel) returns (address)`, for the current owner and 0 if none;
    - `deviceResolver() returns (address)`;
    - `MAX_DEVICES = 8`.
  - Events: `DeviceAdded(string certLabel, string deviceLabel, address indexed owner)` and `DeviceRemoved(string certLabel, string deviceLabel, address indexed owner)`.
  - Errors: `NotCertOwner`, `InvalidLabel`, `DeviceExists`, `NoSuchDevice`, `TooManyDevices`, `BadPubkey`.
- addDevice on the first device for (certLabel, owner):
  1. deploys a UserRegistry via `factory.deployProxy(userRegistryImpl, salt(certNamehash, owner), init)`, with DeviceKeeper granted `ROLE_REGISTRAR | ROLE_UNREGISTER` at root;
  2. calls `certRegistry.setSubregistry(<cert token/resource id>, registry)`;
  3. then `register(deviceLabel, msg.sender, address(0), deviceResolver, 0, type(uint64).max)` on it, and writes the three records.
  The exact registry and resolver function signatures come from `.superpowers/ensv2-src/`. Read `PermissionedRegistry.sol` for `setSubregistry`, `register`, `unregister` and how a label maps to its token id.
- `BadPubkey`: the key must be 65 bytes and start with 0x04.

- [ ] **Step 1:** Unit tests in `DeviceKeeper.t.sol` with mocks. Assert each of:
  - a non-owner reverts `NotCertOwner`;
  - an invalid label reverts `InvalidLabel`;
  - the 9th device reverts `TooManyDevices`;
  - a duplicate reverts `DeviceExists`;
  - removing an unknown device reverts `NoSuchDevice`;
  - `devicesOf` lists labels in add order and drops a removed one;
  - add and remove emit their events;
  - a non-65-byte key reverts `BadPubkey`.
- [ ] **Step 2:** Run `cd contracts && forge test --mc DeviceKeeperTest`. Expected: FAIL (no contract).
- [ ] **Step 3:** Implement DeviceKeeper. Keep the device list in `mapping(bytes32 => string[])` keyed by `keccak256(certLabel, owner)`, and the registry in a mapping with the same key.
- [ ] **Step 4:** Fork test `DeviceKeeper.fork.t.sol`. It runs only with `SEPOLIA_RPC_URL` and skips otherwise. It:
  1. deploys DeviceKeeper on a Sepolia fork;
  2. `vm.prank`s the certified registry's root admin (read the holder of the `ROLE_SET_SUBREGISTRY` admin on-chain, or take it from env `DEPLOYER_ADDRESS`) to call `grantRootRoles(1<<20, keeper)`;
  3. as an existing cert name's owner (`findOwner`), adds `laptop`.

  Assert:
  - the cert's `getSubregistry` equals `registryOf`;
  - the device registry's `findOwner("laptop")` equals the cert owner;
  - the device resolver's `data(dns("laptop.<cert>"), "guild.device.pubkey")` equals the key;
  - after `removeDevice`, `findOwner("laptop") == 0` and the data record is empty;
  - the cert name's own `guild.score` text is unchanged;
  - a stranger's `addDevice` reverts.
- [ ] **Step 5:** Run `forge test --mc DeviceKeeper` (unit tests pass) and `forge test --mc DeviceKeeperFork --fork-url $SEPOLIA_RPC_URL` (passes). The implementer may run the fork test, which sends nothing.
- [ ] **Step 6:** Commit with message `feat(contracts): DeviceKeeper mints device names under cert names`.

### Task 2: Deploy DeviceKeeper, and the ENS device helpers

**Files:**
- Create: `scripts/deploy-device-keeper.ts` (`npm run deploy:device-keeper`)
- Create: `packages/ens/src/devices.ts`, exported from `packages/ens/src/index.ts`
- Modify: `package.json`, `.env.example`
- Test: `packages/ens/test/devices.test.ts`, or the package's existing test location

**Interfaces:**
- Consumes: Task 1's ABI (`contracts/out/DeviceKeeper.sol/DeviceKeeper.json`).
- Produces, in `packages/ens/src/devices.ts`:
  - `DEVICE_KEYS = { pubkey: "guild.device.pubkey", rpId: "guild.device.rpid", synced: "guild.device.synced" }`;
  - `deviceKeeperAbi`;
  - `addDeviceCalldata(keeper: Address, certLabel: string, deviceLabel: string, pubkey: Hex, rpId: string, synced: boolean): Call`;
  - `removeDeviceCalldata(keeper: Address, certLabel: string, deviceLabel: string): Call`;
  - `deviceLabelError(label: string): string | null`, the same rule as `SubnameLabels.valid`;
  - `splitDeviceName(device: string, certName: string): string | null`. It returns the device label when `device === "<label>." + certName` with a valid label, else null;
  - `readDevice(c: PublicClient, device: string, certName: string): Promise<{ exists: boolean; owner: Address | null; pubkey: Hex | null; rpId: string; synced: boolean }>`. It walks the cert's registry `getSubregistry(certLabel)`, then `findOwner(deviceLabel)` and `getResolver(deviceLabel)` on that registry, then reads the records from that resolver. `exists = owner !== 0`;
  - `listDevices(c: PublicClient, keeper: Address, certName: string): Promise<string[]>`, which returns full device names.
- `deploy-device-keeper.ts` is idempotent, like `deploy-cert-registrar.ts`:
  1. deploys from the forge artifact, skipping when `DEVICE_KEEPER_ADDRESS` has code with the same constructor wiring;
  2. writes `DEVICE_KEEPER_ADDRESS` and `NEXT_PUBLIC_DEVICE_KEEPER` to `.env` at once;
  3. grants root `ROLE_SET_SUBREGISTRY` on the certified registry when it is missing;
  4. prints `exists:` / `done:` lines.

- [ ] **Step 1:** Tests for the pure helpers. They assert:
  - `splitDeviceName("laptop.alice.certified.guildhall.eth","alice.certified.guildhall.eth") === "laptop"`;
  - `splitDeviceName` returns null for `"a.b.alice.certified.guildhall.eth"`, `"laptop.bob.certified.guildhall.eth"`, `"la.alice.certified.guildhall.eth"` and the cert name itself;
  - `deviceLabelError` matches the contract rule on `"ab"`, `"a--b"` at positions 3-4, uppercase, and 33 chars;
  - `addDeviceCalldata` decodes back to its args with `deviceKeeperAbi`.
- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3:** Implement `devices.ts` and the deploy script. Add the npm script and the `.env.example` lines (`DEVICE_KEEPER_ADDRESS=`, `NEXT_PUBLIC_DEVICE_KEEPER=`, `PASSKEY_RP_ID=localhost`, `PASSKEY_ORIGINS=http://localhost:3000`, `NEXT_PUBLIC_PASSKEY_RP_ID=localhost`).
- [ ] **Step 4:** `npm test` and `npm run typecheck` pass.
- [ ] **Step 5:** Commit with message `feat: deploy DeviceKeeper; ENS device reads and calldata`.
- **Controller live step after the review:**
  1. run `npm run deploy:device-keeper` on Sepolia;
  2. run it again: expect only `exists:` lines;
  3. record the tx hashes in the ledger.

### Task 3: Passes, session steers and a scripted authenticator in @guildhall/steer

**Files:**
- Create: `packages/steer/src/device.ts`, exported from `packages/steer/src/index.ts`
- Modify: `packages/steer/package.json` (add `@noble/curves` and `@noble/hashes` deps)
- Test: `packages/steer/test/device.test.ts`, or the package's existing test location

**Interfaces:**
- Produces:
  - `type DevicePass = { certName: string; room: string; jobId: bigint; device: string; sessionKey: Hex; expiry: bigint }`.
  - `passBytes(p: DevicePass): Uint8Array`: canonical UTF-8 JSON with keys in that order, bigints as decimal strings.
  - `passChallenge(p): Uint8Array`, which is `sha256(passBytes(p))`.
  - `MAX_PASS_SECONDS = 14_400n`.
  - `type PasskeyAssertion = { authenticatorData: Hex; clientDataJSON: string; signature: Hex /* DER, as WebAuthn returns */ }`.
  - `verifyPass(p, a, opts: { devicePubkey: Hex; rpId: string; origins: string[]; now?: number }): PassCheck`.
    - It checks: `clientData.type === "webauthn.get"`; the challenge (base64url) equals `passChallenge(p)`; the origin is in `origins`; `authData[0..32] === sha256(rpId)`; the UP flag (bit 0) is set; `p256.verify(sig, sha256(authData ‖ sha256(clientDataJSON)), pubkey)`; `expiry > now` and `expiry ≤ now + MAX_PASS_SECONDS`; `sessionKey` is 65 bytes starting 0x04.
    - It returns `{ ok: true } | { ok: false; reason: "bad-client-data" | "wrong-challenge" | "wrong-origin" | "wrong-rp" | "no-user-presence" | "bad-signature" | "expired" | "expiry too far" | "bad-session-key" }`.
  - `type SessionSteer = SignedSteer & { session: { sessionKey: Hex; signature: Hex /* r‖s, 64 bytes */ } }`.
    - `verifySessionSteer(s, opts: { chainId: number; room: string; seenNonce: (keyId: string, nonce: bigint) => boolean; now?: number }): SessionSteerCheck`.
    - It runs the same text-hash, expiry, room and nonce checks as `verifySteer`, but verifies `p256.verify(r‖s, sha256(hashTypedData(Steer)), sessionKey)`.
    - The nonce key is the lowercase session key.
    - It returns `{ ok: true; sessionKey: Hex } | { ok: false; reason }`.
  - `flagsOf(authData: Hex): { up: boolean; uv: boolean; backupEligible: boolean; backedUp: boolean }`, from bits 0, 2, 3 and 4.
  - `publicKeyFromSpki(spki: Uint8Array): Hex`, the uncompressed 65-byte P-256 key from WebAuthn's `getPublicKey()`.
  - `scriptedAuthenticator(privateKey: Hex, opts: { rpId: string; origin: string; synced?: boolean })`. It returns `{ publicKey: Hex; assert(challenge: Uint8Array): PasskeyAssertion }` and builds real authenticatorData, clientDataJSON and a DER signature. It is for tests and the e2e; it is never used by the web app.
  - `signSessionSteer(sessionPrivateKey: Hex, steer: SignedSteer, chainId: number): SessionSteer`, a node helper for tests and the e2e.

- [ ] **Step 1:** Write the failing tests. Each uses `scriptedAuthenticator`.
  - A valid pass verifies, and so does a session steer signed by its session key.
  - `verifyPass` gives the matching reason for each of: origin `http://evil.test`, rpId `other.test`, UP flag cleared, a pass altered after signing (`wrong-challenge`), expired, and expiry > 4 h.
  - `verifySessionSteer` rejects: a steer signed by a different key (`bad-signature`), a replayed nonce, a wrong room, and a tampered text.
  - `flagsOf` reads the synced bits that `scriptedAuthenticator({synced:true})` sets.
  - `publicKeyFromSpki` round-trips a WebCrypto-exported SPKI (generate a P-256 key with `crypto.subtle` in the test).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement `device.ts`.
- [ ] **Step 4:** Tests and typecheck pass.
- [ ] **Step 5:** Commit with message `feat(steer): device passes and session-key steers`.

### Task 4: The room server accepts device passes and session steers

**Files:**
- Modify: `packages/steer/src/room.ts`:
  - ClientMsg: `{ type: "device.pass"; pass: DevicePass; assertion: PasskeyAssertion }`; the `steer` message may carry a `SessionSteer`.
  - ServerEvent: `device.active { by: string; device: string; synced: boolean }`, `device.blocked { reason: string }`, and `steer.received` gains optional `device?: string; synced?: boolean`.
- Modify: `agent/src/room-server.ts`, `agent/src/config.ts`, `agent/src/server.ts`
- Test: `agent/test/devices.test.ts`, in the style of `agent/test/relay.test.ts`, with injected deps

**Interfaces:**
- Consumes: Task 2's `readDevice`, `listDevices` and `splitDeviceName`; Task 3's `verifyPass`, `verifySessionSteer` and `flagsOf`.
- Produces: a new room-server dep, `devices?: { list(certName: string): Promise<string[]>; read(device: string, certName: string): Promise<DeviceRecord> ; rpId: string; origins: string[] }`. Without it the server behaves as today.
  - `server.ts` wires it from `DEVICE_KEEPER_ADDRESS`, `PASSKEY_RP_ID` and `PASSKEY_ORIGINS`.
  - `list` and `read` are cached at most 60 s.
- `onPass` refuses with `device.blocked` (sender only) when:
  - the device isn't `<label>.<certName>` (`splitDeviceName`);
  - the device doesn't exist, or its owner isn't the cert name's address;
  - the device's rpId isn't the configured rpId;
  - `verifyPass` fails;
  - the room or job doesn't match;
  - the cert's address fails the conflict, role or member checks.
  On success it stores the session `{ certName, device, sessionKey, expiry, synced, checkedAt }` under `room|certName`, replacing any earlier one, and broadcasts `device.active`.
- `onSteer`:
  - With `session`: the session must match the stored one for `room|certName` (same key, not expired). Otherwise "start steering on this device" (no session) or "this session was replaced" (key differs). Re-read the device when `checkedAt` is older than 60 s; if it's gone, drop the session with "device revoked". Then `verifySessionSteer`. The signer for the conflict, role, member and rate checks and for `steerer:` on findings is the cert name's address. `steer.received` gets `device` and `synced`.
  - Without `session`: refuse "this steerer steers from a device: start steering on a device" when `devices.list(certName)` is non-empty.

- [ ] **Step 1:** Failing tests in `agent/test/devices.test.ts`, using `scriptedAuthenticator`, a fake `devices` dep and a fake clock. Cover:
  - a pass, then a session steer, is accepted, and `steer.received` has `device` and `synced`;
  - a wallet steer from a certName with a device gets `steer.blocked` saying it steers from a device;
  - a certName without devices still steers with the wallet;
  - a second pass replaces the first, and the first key's steer is blocked "replaced";
  - the device is deleted (the fake `read` returns `exists:false`): steers keep working until 60 s pass, then are blocked "device revoked";
  - passes are refused for: a device under another cert, a wrong room, a wrong job, a wrong origin, and a device whose owner isn't the cert address;
  - the conflict rule still holds when the cert address is the room's client;
  - a session steer with a replayed nonce is blocked.
- [ ] **Step 2:** Run `cd agent && node --import tsx --test test/devices.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` (all workspaces) and `npm run typecheck` pass.
- [ ] **Step 5:** Commit with message `feat(agent): room server accepts device passes and session-key steers`.

### Task 5: Web: the Devices page and steering from a device

**Files:**
- Create: `web/app/devices/page.tsx`, `web/app/devices/page.module.css`, `web/lib/passkey.ts`
- Modify: the room page `web/app/[room]/page.tsx` (its SteerBox), `web/lib/steer-sign.ts`, `web/lib/config.ts`, the site header (link "Devices")
- Test: `web/test/devices.test.tsx`, plus additions to the room page test

**Interfaces:**
- Consumes:
  - Task 2's `addDeviceCalldata`, `removeDeviceCalldata`, `listDevices`, `readDevice` and `deviceLabelError`;
  - Task 3's `passChallenge`, `publicKeyFromSpki`, `flagsOf` and the `DevicePass` / `PasskeyAssertion` types;
  - Task 4's messages.
- Produces, in `web/lib/passkey.ts`:
  - `createDevicePasskey(rpId: string, certName: string, deviceLabel: string): Promise<{ credentialId: string; publicKey: Hex; synced: boolean }>`. It calls `navigator.credentials.create` with an ES256 public-key credential and `rp.id = rpId`, then reads `publicKeyFromSpki(response.getPublicKey())` and `flagsOf(authenticatorData).backedUp`;
  - `signPass(rpId: string, credentialId: string, pass: DevicePass): Promise<PasskeyAssertion>`, which calls `navigator.credentials.get` with `challenge = passChallenge(pass)` and `allowCredentials = [credentialId]`;
  - `newSessionKey(): Promise<{ key: CryptoKey; publicKey: Hex }>`, a non-extractable WebCrypto ECDSA P-256 key;
  - `signSessionSteerWeb(key: CryptoKey, steer: SignedSteer, chainId: number): Promise<SessionSteer>`.
  - It stores only the credential id per device name in `localStorage` (`guildhall.device.<deviceName>`), never a secret.
- **Devices page:** visible to a wallet that holds a cert name. Lists devices with "synced passkey" or "device-bound". "Add this device" asks for a label, runs the passkey prompt, then sends the `addDevice` tx from the wallet. "Remove" sends the `removeDevice` tx.
- **Room:** when the connected steerer's certName has devices and this browser holds one of their credential ids, the SteerBox shows "Start steering on this device". That step makes a session key, signs the pass (expiry = now + 4 h), and sends `device.pass`; the steer box unlocks on `device.active`. When the certName has devices but this browser holds none, the box says "Add this device on the Devices page to steer here". Steers show "from `<device>`" and "synced passkey".

- [ ] **Step 1:** Failing tests with `navigator.credentials` and `crypto.subtle` mocked to the Task 3 scripted authenticator. Cover:
  - the Devices page lists devices and their synced flag;
  - add calls create and then the tx with the extracted key;
  - the room shows "Start steering on this device" only when the browser holds a credential;
  - after `device.active` the box unlocks, and steers are sent with `session`;
  - "from laptop.alice…" renders on a `steer.received` with `device`.
- [ ] **Step 2:** Run `cd web && npx vitest run`. Expected: FAIL.
- [ ] **Step 3:** Implement, within the site's existing visual tokens.
- [ ] **Step 4:** `npm test` and `npm run typecheck` pass.
- [ ] **Step 5:** Commit with message `feat(web): Devices page and steering from a device`.

### Task 6: e2e device run and docs

**Files:**
- Modify: `scripts/e2e.ts` (opt-in device steps with `E2E_DEVICE=1`)
- Modify: `README.md`, `docs/DEPLOY.md`
- Create: `docs/ens-device-convention.md`

**Interfaces:**
- Consumes: Tasks 2–4. The steerer's device key comes from `scriptedAuthenticator`, with a P-256 key generated per run and never printed.
- With `E2E_DEVICE=1`, after the steerer is approved and before the steer, the e2e:
  1. sends `addDevice` from the steerer wallet (label `e2e<hex4>`) and asserts it is in `listDevices`;
  2. asserts that a wallet steer is now blocked ("steers from a device");
  3. sends a pass and gets `device.active`;
  4. steers with the session key; the existing steer step uses the session path and asserts `steer.received.device`;
  5. after the payout, sends `removeDevice`, waits for the 60 s re-check, and asserts that a session steer attempt is blocked "device revoked" (the job is still in the room).
  Without the flag, the e2e is unchanged.
- **Docs:**
  - **README:** an "ENS devices: keeping a steerer's session safe" section covering what it stops (hijack; seat sharing made visible, not impossible), the synced-passkey note, how to use it, the limits, and a "Live run 7" table with `TBD (filled after the live run)` cells.
  - **DEPLOY.md:** the env vars and order (`deploy:device-keeper` after the cert registrar; room server `DEVICE_KEEPER_ADDRESS`, `PASSKEY_RP_ID`, `PASSKEY_ORIGINS`).
  - **`docs/ens-device-convention.md`:** the convention another app can read: device names under a person's name, the three records and their encodings, the pass format and challenge, the session-steer signature, and the existence check through the registry.

- [ ] **Step 1:** Implement the e2e steps and the docs.
- [ ] **Step 2:** `npm run typecheck` passes. Check every doc claim against Tasks 1–5.
- [ ] **Step 3:** Commit with message `feat: e2e device run; ENS device convention and docs`.
- **Controller live step after the review:**
  1. run `E2E_DEVICE=1 npm run e2e` against the room server with the device dep;
  2. run the plain e2e again;
  3. do one manual browser check: add a real passkey device on localhost, then steer from it;
  4. fill Live run 7.
