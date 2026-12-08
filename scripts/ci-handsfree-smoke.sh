#!/usr/bin/env bash
# CI gate: the Handsfree smoke test against the REAL pinned Freehand binary must RUN, not skip. A skipped smoke test is a failure here.
#   HANDSFREE_BIN=/path/to/freehand scripts/ci-handsfree-smoke.sh
set -u
cd "$(dirname "$0")/.."
[ -n "${HANDSFREE_BIN:-}" ] && [ -x "$HANDSFREE_BIN" ] || { echo "FAIL: HANDSFREE_BIN must point at the pinned freehand binary (docs/HANDSFREE.md). The smoke test would be skipped, which this gate refuses." >&2; exit 2; }
out="$(pnpm --filter @kazini/runtime exec vitest run test/handsfree-smoke.test.ts 2>&1)"; rc=$?
echo "$out" | tail -15
echo "$out" | grep -q "skipped" && { echo "FAIL: some smoke tests were skipped" >&2; exit 1; }
exit $rc
