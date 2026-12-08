#!/bin/sh
# Live smoke test for an imported-agent source against the real service. Needs YOUR credentials; fails loudly.
#   AgentCore:      SMOKE_AGENTCORE_ARN=arn:aws:bedrock-agentcore:... AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... sh scripts/smoke-agent-source.sh agentcore
#   Copilot Studio: SMOKE_COPILOT_TOKEN_ENDPOINT=https://... (or SMOKE_COPILOT_DIRECTLINE_SECRET=...) sh scripts/smoke-agent-source.sh copilot-studio
#   Vertex:         SMOKE_VERTEX_RESOURCE=projects/p/locations/l/reasoningEngines/1 SMOKE_GOOGLE_SA_JSON="$(cat key.json)" sh scripts/smoke-agent-source.sh vertex
#   Agentspace:     SMOKE_AGENTSPACE_ENGINE=projects/p/locations/global/collections/default_collection/engines/e [SMOKE_AGENTSPACE_AGENT_ID=...] \
#                   SMOKE_GOOGLE_SA_JSON="$(cat key.json)" sh scripts/smoke-agent-source.sh agentspace
# (SMOKE_GOOGLE_ACCESS_TOKEN works instead of SMOKE_GOOGLE_SA_JSON.) Exit 0 only if describe AND invoke both succeed.
set -eu
cd "$(dirname "$0")/.."
[ $# -ge 1 ] || { echo "usage: sh scripts/smoke-agent-source.sh <agentcore|copilot-studio|vertex|agentspace>" >&2; exit 2; }
exec pnpm --filter @kazini/connectors exec tsx scripts/smoke-agent-source.ts "$@"
