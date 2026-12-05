# ENS device convention

How a steerer's passkey is named in ENS and how a room checks it. Another app can read and verify devices from this
page alone. Code: `packages/ens/src/devices.ts`, `packages/steer/src/device.ts`, `contracts/src/DeviceKeeper.sol`.

## Names

A device is a subname of a certification name:

```
<device>.<certLabel>.certified.guildhall.eth        e.g. laptop.alice.certified.guildhall.eth
```

- `<device>` is 3 to 32 characters of `a-z 0-9 -`, with no `--` in the third and fourth place (the same rule as the
  registrar's labels; `deviceLabelError`).
- A cert name has at most 8 devices (`DeviceKeeper.MAX_DEVICES`). Only the cert name's current owner
  (`certRegistry.findOwner(certLabel)`) can add or remove one. `DeviceKeeper` is the only contract that does.
- Each cert name gets its own device registry (a UserRegistry the keeper deploys on the first device). The keeper holds
  only the registrar and unregister roles in it. The registry's salt mixes the cert namehash and the owner, so a cert name
  re-issued to a different owner never inherits the old owner's devices (the same owner keeps theirs).
- All device names (of every cert name) point at one resolver owned by `DeviceKeeper`, not the platform resolver.

## Records

All three live on the device name:

| Key | Kind | Encoding |
|---|---|---|
| `guild.device.pubkey` | ENSIP-24 data (`setData`) | the 65-byte uncompressed P-256 public key, `0x04 ‖ x ‖ y` (the point inside the SPKI that WebAuthn `getPublicKey()` returns, minus its 26-byte header) |
| `guild.device.rpid` | text | the WebAuthn relying-party id the passkey was created for, e.g. `localhost` |
| `guild.device.synced` | text | `"1"` if the passkey was backed up (WebAuthn BE/BS flags) at registration, else `"0"` |

`removeDevice` clears all three records. Records can still outlive a removal, and the Universal Resolver falls back to an
ancestor's resolver, so a reader must do the existence check below and never trust a record on its own.

## Existence check

Do not use the cert registry's `getSubregistry` (it can still point at a previous owner's registry). Instead:

1. `keeper` is the `DeviceKeeper`; `certRegistry = keeper.certRegistry()`.
2. `certOwner = certRegistry.findOwner(certLabel)`; `registry = keeper.registryOf(certLabel)` (follows the cert's current owner).
   A zero address for either means no device.
3. `owner = registry.findOwner(deviceLabel)`. Zero means the device does not exist (removed or never added).
4. Read the three records at the registry's `getResolver(deviceLabel)`.
5. The device is valid only if `owner == certOwner`. A device held by anyone else is not the cert name's device.

`readDevice(client, keeper, deviceName, certName)` does all of this and returns `{ exists, owner, certOwner, pubkey, rpId, synced }`.
`listDevices(client, keeper, certName)` returns the full names from `keeper.devicesOf(certLabel)`, in add order.

## Pass

A pass starts a steering session for one device in one room and job:

```
{ certName, room, jobId, device, sessionKey, expiry }
```

- `device` is the full device name and must be `<label>.<certName>`; `sessionKey` is a 65-byte uncompressed P-256 public key
  (`0x04…`); `expiry` is unix seconds, in the future and at most 14,400 s (4 h) ahead (`MAX_PASS_SECONDS`).
- Canonical bytes: the UTF-8 JSON of exactly those six keys in that order, `jobId` and `expiry` as decimal strings, no
  whitespace (`passBytes`).
- Challenge: `sha256(passBytes)` (`passChallenge`). The passkey signs a WebAuthn `get` assertion over it.
- The verifier checks: `clientDataJSON.type == "webauthn.get"`; `clientDataJSON.challenge` is the base64url of the
  challenge; the origin is one of the allowed origins; `authenticatorData[0..32] == sha256(rpId)`; the user-presence flag is
  set; the DER ECDSA signature verifies over `sha256(authenticatorData ‖ sha256(clientDataJSON))` under the device's
  `guild.device.pubkey` (low-s is not required); the pass is not expired and not more than 4 h out (`verifyPass`).
- The room server also requires the record's rpId to equal its configured one, the room and job to match the room's current job,
  and the cert name's owner to be an approved steerer or evaluator of the room.

- A session is capped at the job's escrow deadline: its stored expiry is the lesser of the pass's expiry and the deadline.
- **One live device per steerer per room.** A new accepted pass for the same cert name in the room replaces the old session
  (the old session key's steers are refused as replaced, and its pass can't be sent again). A session key belongs to one cert
  name: a pass whose key is live or retired under another cert name is refused.
- On acceptance the server broadcasts `{ "type": "device.active", "by": "<certName>", "device": "<full device name>", "synced": <boolean> }`
  to the room, except when the same session's own pass is re-sent. A refused pass answers its sender only, with
  `{ "type": "device.blocked", "reason": "…" }`. `synced` is the record's flag or the assertion's backup flag.
- Assertions with `clientDataJSON.crossOrigin == true` are refused.

## Session steer

After a pass the session key signs steers. The signed object is the same EIP-712 `Steer` a wallet would sign:

```
domain  { name: "Guildhall", version: "1", chainId }   // the server's STEER_CHAIN_ID, default 11155111 (Sepolia)
Steer   { string room, uint256 jobId, bytes32 textHash, uint256 nonce, uint64 expiry }
```

`textHash = keccak256(utf8(text))`; a steer's expiry is at most 600 s ahead. The signature is ECDSA P-256 over
`sha256(EIP-712 digest)`, 64 bytes `r ‖ s` (WebCrypto's IEEE P1363 output; `signSessionSteer`). The wire message is
`{ message, text, signature, certName, session: { sessionKey, signature } }`; `session.signature` is the session key's, and the
wallet `signature` field is not used. Nonces are tracked per session key. The server checks the session on every steer
(same key, not expired, same job) and reads the device from ENS again once its last check is 60 s old; if the device is gone,
or changed hands, the session is dropped with `device revoked`. Session keys sign steers only, never escrow, apply or control
messages, and a session steer never falls back to the wallet.

## Rule for wallets

On a server with devices enabled, a cert name that has any device cannot steer with its wallet. The server caches the device
list for this rule for 60 s.
