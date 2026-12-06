# Guildhall room server + audit agent (Node 22 + Foundry).
# Build from the repo root (the agent needs packages/ and contracts/):
#   docker build -f agent/Dockerfile -t guildhall-room .
#   docker run --env-file server.env -p 8787:8787 -v guildhall-data:/data guildhall-room
# Secrets come from the environment at run time; nothing secret is baked into the image. Pass only the
# room server's own variables (docs/DEPLOY.md), never DEPLOYER_KEY.
# Runs as the unprivileged `node` user: the agent executes LLM-generated Foundry tests in the same
# container that holds TACHI_RELAY_KEY, SCORER_KEY and ANTHROPIC_API_KEY. forge gets an empty
# environment (PATH, HOME, FOUNDRY_DIR) and no network (agent/src/forge.ts), the latter enforced by
# `unshare -rn` (util-linux). That needs unprivileged user namespaces, which Docker's default seccomp
# profile blocks. agent/seccomp-forge.json is that default profile plus exactly one allowance,
# unshare(CLONE_NEWUSER|CLONE_NEWNET); no capability is added and seccomp stays on. Run with it:
#   docker run --env-file server.env --security-opt seccomp=agent/seccomp-forge.json -e FORGE_SANDBOX=os \
#     -p 8787:8787 -v guildhall-data:/data guildhall-room
# or `docker compose -f agent/compose.yaml up -d --build` (read-only root fs, cap_drop ALL, FORGE_SANDBOX=os).
# FORGE_SANDBOX=os refuses to start without the block; =proxy opts out (proxy-only, weaker).
FROM node:22-bookworm-slim

# python3, make, g++: node-gyp builds for native optional deps (utf-8-validate) that ship no linux/arm64 prebuilds.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git util-linux python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# Foundry: the agent proves findings by running generated exploit tests with `forge test`.
ENV FOUNDRY_DIR=/opt/foundry
ENV PATH=/opt/foundry/bin:$PATH
RUN curl -fsSL https://foundry.paradigm.xyz | bash \
 && foundryup --install v1.5.1 \
 && chmod -R a+rX /opt/foundry \
 && forge --version

# /app (sources, contracts/out, cache, test/generated) and /data (rooms, playbook) belong to `node`.
RUN mkdir -p /app /data && chown node:node /app /data
USER node

WORKDIR /app

# Dependencies first (cached while only sources change). npm ci needs every workspace's package.json.
COPY --chown=node:node package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY --chown=node:node packages/steer/package.json packages/steer/
COPY --chown=node:node packages/ens/package.json packages/ens/
COPY --chown=node:node agent/package.json agent/
COPY --chown=node:node web/package.json web/
RUN npm ci --workspace @guildhall/agent --workspace @guildhall/steer --workspace @guildhall/ens --include-workspace-root

COPY --chown=node:node packages packages
COPY --chown=node:node agent agent
COPY --chown=node:node contracts contracts

# forge-std (contracts/lib is git-ignored) and a warm build cache, so the first PoC test runs fast.
# Built as `node`, so solc lands in /home/node/.svm and out/ + cache/ stay writable at run time.
RUN cd contracts \
 && forge install foundry-rs/forge-std@v1.17.0 --no-git \
 && forge build

# @guildhall/steer and @guildhall/ens resolve to their dist/; the server itself runs from src via tsx.
RUN npx tsc -b agent

# Room store and the agent's playbook live on a volume so a restart keeps rooms and lessons.
ENV NODE_ENV=production \
    PORT=8787 \
    ROOM_STORE_FILE=/data/rooms.json \
    PLAYBOOK_FILE=/data/playbook.json \
    CONTRACTS_DIR=/app/contracts
VOLUME /data
EXPOSE 8787

CMD ["node", "--import", "tsx", "agent/src/server.ts"]
