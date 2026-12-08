#!/bin/sh
# Live smoke test: a REAL model call through YOUR LiteLLM (LITELLM_BASE_URL, LITELLM_API_KEY, model LITELLM_MODEL),
# then the REAL OpenCode CLI doing a small task through Kazini's sandbox, tool bridge and egress proxy.
#   LITELLM_BASE_URL=https://litellm.example.com/v1 LITELLM_API_KEY=sk-... [LITELLM_MODEL=claude-sonnet-5-5] \
#   [OPENCODE_BIN=/path/to/opencode] sh scripts/smoke-litellm.sh
# Also runs the Handsfree harness (needs freehand 0.1.3 on PATH or HANDSFREE_BIN; HANDSFREE_PROVIDER=auto|anthropic|openai-chat).
# Optional: OPENCODE_LITELLM_VIRTUAL_KEYS=1 also mints and revokes a per-run virtual key. Costs a few cents of tokens.
set -eu
cd "$(dirname "$0")/.."
: "${LITELLM_BASE_URL:?set LITELLM_BASE_URL}" "${LITELLM_API_KEY:?set LITELLM_API_KEY}"
MODEL="${LITELLM_MODEL:-claude-sonnet-5-5}"
BASE="${LITELLM_BASE_URL%/}"
echo "1) chat completion through LiteLLM ($MODEL)"
BODY=$(curl -sS --fail-with-body -m 60 "$BASE/chat/completions" -H "Authorization: Bearer $LITELLM_API_KEY" -H "content-type: application/json" \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with the single word: pong\"}]}") || { echo "FAIL LiteLLM call: $BODY" >&2; exit 1; }
echo "$BODY" | grep -qi "pong" || { echo "FAIL the model did not answer: $BODY" >&2; exit 1; }
echo "ok   model answered"
echo "2) OpenCode through the Kazini harness"
pnpm --filter @kazini/runtime build >/dev/null
node services/runtime/scripts/opencode-live-smoke.mjs
echo "3) Handsfree (Freehand) through the Kazini harness"
[ -n "${HANDSFREE_BIN:-}" ] || command -v freehand >/dev/null || { echo "FAIL freehand is not installed and HANDSFREE_BIN is not set; Handsfree was NOT run" >&2; exit 2; }
exec node services/runtime/scripts/handsfree-live-smoke.mjs
