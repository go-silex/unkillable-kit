#!/usr/bin/env bash
# Product deploy script compatibility, sourced (require_deploy_branch <ROOT> <verb>); remove in go-silex/unkillable-kit#308.
require_deploy_branch() { env WORKERS_CI_BRANCH="${WORKERS_CI_BRANCH-}" CF_PAGES_BRANCH="${CF_PAGES_BRANCH-}" bun --no-env-file --config="$1/config/kit/bunfig.gates.toml" "$1/scripts/kit/cf-builds/require-deploy-branch.ts" "$2" || exit; }
