# Changelog

## Unreleased

### Added
- Handsfree, a second agent harness on Freehand 0.1.3, selectable per agent (hire flow, agent page, Settings > Agent settings). OpenCode remains the default. API: nullable `hires.harness` override (migration 0017), `GET /v1/harnesses`, org setting `harness.strongModels`, env `STRONG_MODELS`, `HANDSFREE_*`.
- Handsfree runner: pre_bash policy hook with approval pause and resume, Kazini tool bridge over `freehand mcp call`, per-run virtual key, turn/wall-clock limits, call trace exported to the trail.
- Report format checks for Researcher, Competitor Analyst and Simulator on both harnesses.
- Runtime image installs the pinned Freehand; compose egress override and Kubernetes NetworkPolicy for both harnesses; `docs/NETWORK-POLICY.md`.
- Scripts that fail loudly when they cannot run: `build-images.sh`, `verify-handsfree-litellm.mjs`, `verify-egress.sh`, `ci-handsfree-smoke.sh`, `services/runtime/scripts/handsfree-live-smoke.mjs` (via `smoke-litellm.sh`).
- `THIRD_PARTY_NOTICES.md` with the Freehand MIT licence and Microsoft copyright.

### Fixed
- Failed runs now persist `output.stopReason`.

### Security
- `pnpm audit` and `pnpm audit --prod`: no known vulnerabilities (re-run, not assumed).
