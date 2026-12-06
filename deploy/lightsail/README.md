# Room server on AWS Lightsail

Use a Lightsail **instance** (a VM), not Lightsail Containers: the server needs the custom seccomp profile
(`agent/seccomp-forge.json`, for the forge network block) and a persistent `/data` volume (rooms, playbook, agent
keys). See docs/DEPLOY.md for what the server is and which variables it reads.

## 1. The instance
- Lightsail console, Create instance, Linux/Unix, **OS only**, Ubuntu (22.04 LTS is the safe choice, see the note below).
- Plan: **2 GB RAM / 2 vCPU** to start, 4 GB if jobs overlap. `forge build` and `forge test` run on this machine, and
  nothing limits how many run at once.
- Networking: attach a **static IP**. Firewall: allow SSH (restrict to your IP), HTTP 80, HTTPS 443. **Do not open 8787.**
- Host name: no domain needed. [sslip.io](https://sslip.io) is a free service whose names resolve to the IP inside
  them, so once the static IP exists, `ROOM_DOMAIN` is that IP with dashes plus `.sslip.io`
  (`203.0.113.5` becomes `203-0-113-5.sslip.io`). Caddy gets a real certificate for it. Not tested here, and a shared
  free domain can hit Let's Encrypt rate limits; if it does, a domain of your own with an `A` record is the fix.
  Allocate the static IP **before** you pick the name.

## 2. Set up
```bash
ssh ubuntu@<static-ip>
curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/deploy/lightsail/bootstrap.sh -o bootstrap.sh   # or scp it
bash bootstrap.sh https://github.com/<owner>/<repo>.git main      # swap, Docker, clone (log out and in afterwards)
```

## 3. Secrets
Build `server.env` on your own machine from your `.env`, with only the variables in `server.env.example`, then copy it
over. It must never contain `DEPLOYER_KEY` or any other operator key.
```bash
scp server.env ubuntu@<static-ip>:guildhall/server.env && ssh ubuntu@<static-ip> chmod 600 guildhall/server.env
```
Set `PASSKEY_RP_ID` and `PASSKEY_ORIGINS` to the **web app's** domain and origin (they are not the room server's).

## 4. Start
```bash
cd guildhall
export ROOM_DOMAIN=203-0-113-5.sslip.io   # your static IP, dashes, then .sslip.io
docker compose -f agent/compose.yaml -f deploy/lightsail/compose.caddy.yaml up -d --build
docker compose -f agent/compose.yaml logs room | grep -E "forge sandbox|escrow relay|scores:"
curl https://$ROOM_DOMAIN/stats
```
Expect `forge sandbox: os (unshare, network denied)`, `escrow relay: Tachi (...)` and `scores: guild.score on Sepolia ...`.
The server refuses to start if the forge network block is unavailable (`FORGE_SANDBOX=os`).

## 5. Connect the web app
Set `NEXT_PUBLIC_ROOM_SERVER=https://$ROOM_DOMAIN` (no trailing slash) on the web host. To publish the agent's A2A
endpoint on ENS, rerun `npm run seed` with `PUBLIC_ROOM_SERVER_URL=https://$ROOM_DOMAIN`.

## 6. Keep it safe
- Turn on **automatic snapshots**: the `/data` volume holds the agent key store, and losing a child agent's key loses
  its ability to write its own ENS records.
- Run **one** instance only; rooms, drafts and the relay's send queue live in one process.
- Updating: `git pull && docker compose -f agent/compose.yaml -f deploy/lightsail/compose.caddy.yaml up -d --build`.

## Note on Ubuntu 24.04
24.04 restricts unprivileged user namespaces by default (AppArmor, `kernel.apparmor_restrict_unprivileged_userns=1`).
**Tested on a Lightsail `small_3_0` instance (Ubuntu 24.04.5, kernel 7.0.0-aws, restriction on):** a container started with
`agent/seccomp-forge.json` and `--cap-drop ALL` as user `node` can run `unshare -rn`, so `FORGE_SANDBOX=os` works there.
The image also builds on that instance (2 GB RAM plus the 2 GB swap from bootstrap.sh) in a few minutes.
If a future kernel or image changes this, the server refuses to start rather than falling back; relax the setting on the host
with `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, and do not use `FORGE_SANDBOX=proxy` unless you accept
the weaker block.

The instance is x86_64, so build the image on it (or with `docker buildx --platform linux/amd64`); an image built on an
Apple-silicon Mac is arm64 and will not run there.
