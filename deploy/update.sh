#!/bin/sh
# The machine updates itself; this does the same for what's inside the
# containers. A failed download or build leaves the running ones alone.
set -eu
cd "$(dirname "$0")/.."
docker compose pull --quiet caddy
docker compose build --pull --quiet blesus
docker compose up -d
docker image prune -f >/dev/null
