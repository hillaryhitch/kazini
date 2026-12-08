# Generic multi-stage build for a Kazini Node service (api | runtime | connectors).
# Build: docker build -f infra/docker/node-service.Dockerfile --build-arg SERVICE=api -t kazini-api .
FROM node:22-bookworm-slim AS base
# hadolint ignore=DL3008
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate \
 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /repo

FROM base AS build
ARG SERVICE
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/link ./apps/link
COPY services/${SERVICE} ./services/${SERVICE}
RUN pnpm install --frozen-lockfile --prod=false --filter "@kazini/${SERVICE}..." --filter "@kazini/link-core" \
 && pnpm --filter @kazini/shared build \
 && pnpm --filter @kazini/link-core build \
 && pnpm --filter "@kazini/${SERVICE}" build \
 && pnpm --filter "@kazini/${SERVICE}" deploy --prod --legacy /out

FROM node:22-bookworm-slim AS run
ARG SERVICE
# The runtime executes two harnesses (ARCHITECTURE 33, docs/HANDSFREE.md), both installed at pinned versions and checked at build time:
#  - OpenCode: npm package opencode-ai at OPENCODE_VERSION (keep in step with .env.example);
#  - Handsfree: Microsoft's Freehand (MIT), installed from the exact commit FREEHAND_COMMIT into its own virtualenv, and the build
#    fails unless `freehand --version` is HANDSFREE_VERSION and pip recorded that commit. Kazini is not affiliated with Microsoft.
# git and ripgrep are what the CLIs' own tools call. Other services get none of this.
ARG OPENCODE_VERSION=1.19.6
ARG HANDSFREE_VERSION=0.1.3
ARG FREEHAND_COMMIT=1ac2ba45d915e765b5ad701dcc50dddd1ba31b7d
ENV NODE_ENV=production
# hadolint ignore=DL3008
RUN if [ "$SERVICE" = "runtime" ]; then \
      apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates python3 python3-venv python3-pip && rm -rf /var/lib/apt/lists/* \
      && npm install -g --no-audit --no-fund "opencode-ai@${OPENCODE_VERSION}" \
      && test "$(opencode --version)" = "${OPENCODE_VERSION}" \
      && python3 -m venv /opt/freehand \
      && /opt/freehand/bin/pip install --no-cache-dir "git+https://github.com/microsoft/FreeHand.git@${FREEHAND_COMMIT}" \
      && ln -s /opt/freehand/bin/freehand /usr/local/bin/freehand \
      && test "$(freehand --version)" = "freehand ${HANDSFREE_VERSION}" \
      && grep -q "${FREEHAND_COMMIT}" /opt/freehand/lib/python3*/site-packages/freehand_ai-*.dist-info/direct_url.json \
      && apt-get purge -y python3-pip && apt-get autoremove -y ; \
    fi
RUN useradd --uid 10001 --create-home kazini
WORKDIR /app
COPY --from=build --chown=kazini:kazini /out ./
USER 10001
# Per-run scratch space for harness workspaces and Freehand's home (removed after every run; mount a tmpfs in production).
ENV OPENCODE_WORK_ROOT=/tmp/kazini-opencode OPENCODE_VERSION=${OPENCODE_VERSION} HANDSFREE_WORK_ROOT=/tmp/kazini-handsfree HANDSFREE_VERSION=${HANDSFREE_VERSION} HANDSFREE_COMMIT=${FREEHAND_COMMIT}
EXPOSE 4000 4100 4200
CMD ["node", "dist/server.js"]