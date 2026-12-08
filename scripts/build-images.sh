#!/usr/bin/env bash
# Builds the runtime image with BOTH harnesses and proves they are in it at the pinned versions. Needs a Docker daemon and network
# (it installs opencode-ai from npm and Freehand from GitHub at the pinned commit). It could NOT be run in the build sandbox, so it
# refuses loudly instead of pretending: exit 2 = could not run, 1 = built but a check failed, 0 = built and verified.
set -u
cd "$(dirname "$0")/.."
cannot() { echo "CANNOT RUN: $*" >&2; echo "No image was built or checked. The Docker image with both harnesses is UNVERIFIED." >&2; exit 2; }
command -v docker >/dev/null || cannot "docker is not installed"
docker info >/dev/null 2>&1 || cannot "no Docker daemon is reachable (docker info failed)"
OC="${OPENCODE_VERSION:-1.19.6}"; HF="${HANDSFREE_VERSION:-0.1.3}"; COMMIT="${FREEHAND_COMMIT:-1ac2ba45d915e765b5ad701dcc50dddd1ba31b7d}"
docker build -f infra/docker/node-service.Dockerfile --build-arg SERVICE=runtime --build-arg "OPENCODE_VERSION=$OC" --build-arg "HANDSFREE_VERSION=$HF" --build-arg "FREEHAND_COMMIT=$COMMIT" -t kazini-runtime:check . || { echo "FAIL: the image did not build (the Dockerfile checks both versions and the Freehand commit)" >&2; exit 1; }
fail=0
chk() { if [ "$2" = "$3" ]; then echo "PASS  $1 ($2)"; else echo "FAIL  $1: expected '$3' got '$2'" >&2; fail=1; fi; }
chk "opencode version" "$(docker run --rm --entrypoint opencode kazini-runtime:check --version)" "$OC"
chk "freehand version" "$(docker run --rm --entrypoint freehand kazini-runtime:check --version)" "freehand $HF"
chk "runs as non-root uid" "$(docker run --rm --entrypoint id kazini-runtime:check -u)" "10001"
chk "freehand home is not baked in" "$(docker run --rm --entrypoint sh kazini-runtime:check -c 'ls -A /home/kazini/.freehand 2>/dev/null | wc -l | tr -d " "')" "0"
chk "handsfree hook is in the image" "$(docker run --rm --entrypoint sh kazini-runtime:check -c 'test -f bin/handsfree-hook.mjs && echo yes')" "yes"
[ "$fail" -eq 0 ] && echo "Runtime image with OpenCode and Handsfree verified." || { echo "IMAGE CHECKS FAILED" >&2; exit 1; }
