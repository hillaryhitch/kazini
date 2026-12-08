FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/web ./apps/web
# Rewrites are resolved at build time, so the API address must be known here.
ARG API_URL=http://api:4000
ENV API_URL=${API_URL} NEXT_PUBLIC_KZ_MOCK=0
RUN pnpm install --frozen-lockfile --filter "@kazini/web..." && pnpm --filter @kazini/shared build && pnpm --filter @kazini/web build

FROM node:22-bookworm-slim AS run
ENV NODE_ENV=production
RUN corepack enable && useradd --uid 10001 --create-home kazini
WORKDIR /repo
COPY --from=build --chown=kazini:kazini /repo ./
USER 10001
EXPOSE 3000
CMD ["pnpm", "--filter", "@kazini/web", "start"]
