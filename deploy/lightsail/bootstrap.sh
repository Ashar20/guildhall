#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu Lightsail instance for the Guildhall room server.
#   bash bootstrap.sh <repo-url> [branch]
# Adds swap (the image build compiles native modules and runs `forge build`, which can run a small instance out of
# memory), installs Docker, and clones the repo. It does not create server.env or start anything.
set -euo pipefail
REPO_URL="${1:?usage: bootstrap.sh <repo-url> [branch]}"
BRANCH="${2:-main}"

if ! swapon --show | grep -q .; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
  echo "Docker installed. Log out and back in (or prefix docker with sudo) so the group applies."
fi

[ -d guildhall ] || git clone --branch "$BRANCH" "$REPO_URL" guildhall

cat <<'MSG'

Next, in ./guildhall:
  1. create server.env (deploy/lightsail/server.env.example lists the variables), then chmod 600 server.env
  2. export ROOM_DOMAIN=room.example.com   # its A record must point at this instance's static IP
  3. docker compose -f agent/compose.yaml -f deploy/lightsail/compose.caddy.yaml up -d --build
MSG
