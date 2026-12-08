# Kazini Local Docker Setup Report

## Summary
- **Build fix:** Updated `infra/docker/node-service.Dockerfile` to pass `--filter "@kazini/link-core"` alongside `--filter "@kazini/${SERVICE}..."` with `--prod=false` so workspace `devDependencies` (`@types/node`) are available during TypeScript compilation.
- **Environment:** Configured root `.env` with Docker Compose internal service hosts (`postgres:5432`, `redis:6379`), secrets (`KZ_INTERNAL_TOKEN`, `SESSION_SECRET`, `KZ_ENCRYPTION_KEY`), and `SEED_OWNER_PASSWORD` (8+ characters).
- **Database & migrations:** Synced the Postgres `kazini` password and `.env` URLs, ran migrations `0001_init.sql` through `0017_handsfree.sql`, and started `postgres`, `redis`, `connectors`, `api`, `runtime`, and `web`.
- **Verification:** Confirmed `web` on `http://localhost:3000` and `api` on `http://localhost:4000`, with seeded accounts (`owner@kazini.local`, `member@kazini.local`).

## Routine Commands
- Start stack: `docker compose up -d`
- Stop stack (preserve volume): `docker compose stop` or `docker compose down`
- Rebuild after code changes: `docker compose up -d --build`
