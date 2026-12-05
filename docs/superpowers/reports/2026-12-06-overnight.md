# Overnight report, 2026-12-06: ENS steer devices

## Where it stands
- The steer-devices feature is built, reviewed and proven live. All 6 plan tasks are done, plus a final review of the whole branch on
  the most capable model and one fix wave. It was merged into `main` locally; nothing was pushed.
- `npm test` passes across all workspaces (3 runs in a row after the last fix), `npm run typecheck` is clean, and `forge test` for
  DeviceKeeper passes (17/17, plus a fork test of 2).

## End-to-end, no mocks (Sepolia + Tachi, real room server, real agent)
| Run | Result |
|---|---|
| `E2E_DEVICE=1 npm run e2e`, job 6 | Add, wallet refusal, pass and session steer passed. It then failed the credit step: the agent found the bug before the steer arrived, because the on-chain add ran after the job started. Fixed by adding the device before the job starts. It also left a device behind; cleanup is now automatic. |
| `E2E_DEVICE=1 npm run e2e`, job 7 | **PASSED 32/32** (6.1 min). It removed the leftover device first. |
| Plain `npm run e2e`, job 8 | **PASSED 28/28** (3.5 min). The wallet steering path is unchanged, and the preflight saw no devices left on the steerer. |
| `E2E_DEVICE=1 npm run e2e` on the final code, job 9 | **PASSED 32/32** (5.3 min). This is README "Live run 7": addDevice `0x93bc0bfa…`, removeDevice `0x8fc339db…`, "device revoked" within the 60 s re-check. |
| Browser (in-app, localhost) | `/devices` renders and the header links it. The room page renders the device run: "… is now steering from e2e5f62.alice…", and the steer reads "· from … · device-bound". The console shows no errors. |

The e2e's passkey is a scripted P-256 signer. The keys, signatures, WebAuthn assertion format, chain txs and server checks are all
real; only the "tap" is scripted.

## Gaps, most important first
1. **No real-passkey click-through yet (your step).** The in-app browser has no wallet extension, and a platform passkey needs your
   Touch ID. To do it: run `npm run dev -w web` with the root `.env`'s NEXT_PUBLIC_* values and the room server on 8789 with
   `DEVICE_KEEPER_ADDRESS`. Then open `/devices` in your own browser, connect alice's wallet, add a device, and steer from it in a
   job room. Live run 7 marks this row "Not done yet".
2. **Hosting changes the passkey origin.** `PASSKEY_RP_ID` / `PASSKEY_ORIGINS` (and `NEXT_PUBLIC_PASSKEY_RP_ID`) default to
   localhost. A hosted demo must set them to its domain, and devices registered on localhost won't work there: re-add them on the
   hosted site.
3. **The cert's wallet is still the root.** A stolen main wallet key can remove devices and wallet-steer again, or add its own
   device. This is by design and the README says so.
4. **Same-origin compromise.** XSS on the Guildhall origin can swap in its own session key before the user's tap. It still needs
   the tap, and the session is limited to one room, one job and at most 4 h or the job deadline. The README says so.
5. **Timing windows.**
   - Revocation takes effect within 60 s, not instantly.
   - After a device is added, the wallet path stays open until its first accepted pass, at most 60 s.
6. **In-memory sessions.** After a room-server restart, a replaced pass can be re-sent within its validity. Documented.
7. **DeviceKeeper re-entrancy leftover (not fixed, contract is deployed).** A contract that owns a cert and calls `removeDevice`
   from inside its own mint hook ends up with records for a device that doesn't exist. This is harmless, because readers check the
   registry first.
8. **Cosmetic room-server minors, parked.**
   - A pass arriving after the job deadline is accepted but its session is born expired.
   - Retired-key replay protection ends at the deadline.
   - The retired-key check scans every key on each pass.
   - Cache keys from unauthenticated cert names aren't bounded.
9. **Pre-existing, not from this branch:**
   - The agent's playbook gains a near-duplicate reentrancy lesson on every e2e run (6 copies now).
   - A different web test flaked once earlier in the session and didn't repeat.

## Your steps (unchanged)
- The manual passkey check (gap 1).
- The Bloxchain Builder Feedback Form and the 2–4 min video.
- A public repo and hosting.
- Renew `guildhall.eth` before about 2027-01-02.

## Calls made on your behalf (each with what it costs if wrong)
1. A fork test that skips without env, run by the controller. Cost: a fork failure found late.
2. Device registries are found through `DeviceKeeper.registryOf`, not `getSubregistry`. Cost: none known.
3. A cert re-issued to the same owner keeps that owner's devices. Cost: that owner's wallet steers stay refused until they remove
   the old devices.
4. The controller fixed the deploy script's malformed-address guard directly (2 lines, reviewed later in the final review).
5. Tasks 3, 5 and 6 each started while the previous task's review ran, on disjoint files. Cost: possible rework, none happened.
6. The e2e removes the device before the payout, because the payout drops the job's sessions.
7. The e2e balance guard follows the live gas fee: 4M gas at the current fee, and the device top-up is 0.001 ETH. A live add used
   about 2.7M gas. Cost: an add can fail for gas, and the guard says why.
8. The DeviceKeeper re-entrancy guard was not added, because the contract is deployed and the effect is harmless (gap 7).
9. The controller fixed a flaky web test: Add was clicked before the device list loaded. It was a test-only fix.
10. The branch was merged into `main` locally without asking, following your earlier "merge to main locally" choice for the
    previous branch. Nothing was pushed. `main` was at `7fd27f1` before; the branch `feat/ens-devices` is kept, so to undo: `git checkout main && git reset --hard 7fd27f1`.

## Running processes left on
- Room server on :8789 (with devices). Its env file is a copy of some `.env` values (including the relay, scorer and Anthropic keys) in the session's temporary scratchpad, outside the repo.
- Web dev server on :3000.

Stop both with Ctrl-C, or ask me to stop them.
