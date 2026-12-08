#!/bin/sh
# Live smoke test of the KMS key provider against real AWS KMS. Needs YOUR AWS credentials (env, profile or role).
#   KMS_KEY_ID=alias/kazini AWS_REGION=eu-west-1 sh scripts/smoke-kms.sh
# Needs kms:GenerateDataKey, kms:Decrypt and kms:Encrypt on the key. Fails loudly; exit 0 only if every check passes.
set -eu
cd "$(dirname "$0")/.."
: "${KMS_KEY_ID:?set KMS_KEY_ID}" "${AWS_REGION:?set AWS_REGION}"
exec pnpm --filter @kazini/api exec tsx scripts/smoke-kms.ts
