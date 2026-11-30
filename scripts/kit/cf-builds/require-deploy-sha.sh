#!/usr/bin/env bash
# Product deploy script compatibility, run or sourced (require_deploy_sha <ROOT>); remove in go-silex/unkillable-kit#308.
require_deploy_sha() { env WORKERS_CI="${WORKERS_CI-}" WORKERS_CI_COMMIT_SHA="${WORKERS_CI_COMMIT_SHA-}" bun --no-env-file --config="$1/config/kit/bunfig.gates.toml" "$1/scripts/kit/cf-builds/require-deploy-sha.ts" || exit; }
[[ "${BASH_SOURCE[0]}" != "$0" ]] || require_deploy_sha "$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
