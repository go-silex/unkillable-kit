// The entrypoint preserves the destination proof and scrubs Git's hook environment.
export const wrapperSource = `#!/usr/bin/env bash
set -euo pipefail
# The hook's Git environment points to the real repository; fixtures can write to it.
git_local_env=$(git rev-parse --local-env-vars)
# shellcheck disable=SC2086 # variable names, no spaces
unset $git_local_env
unset BUN_OPTIONS "\${!BUN_CONFIG_@}"
exec bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/pre-push-validate.ts "$@"
`
