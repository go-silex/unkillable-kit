// The entrypoint preserves the destination proof and scrubs Git's hook environment.
export const wrapperSource = `#!/usr/bin/env bash
set -euo pipefail
# The hook's Git environment points to the real repository; fixtures can write to it.
git_local_env=$(git rev-parse --local-env-vars)
dest_clean=0
before_url=""
remote=\${1-}
if [[ "$remote" =~ ^[A-Za-z0-9._-]+$ && "$remote" != -* ]] &&
  [[ -z "\${GIT_CONFIG_PARAMETERS:-}\${GIT_CONFIG_COUNT:-}\${GIT_CONFIG:-}\${GIT_CONFIG_GLOBAL:-}\${GIT_CONFIG_SYSTEM:-}\${GIT_CONFIG_NOSYSTEM:-}" ]]; then
  if before_url=$(git --no-replace-objects remote get-url --push --all -- "$remote" 2>/dev/null && printf .); then
    dest_clean=1
  fi
fi
# shellcheck disable=SC2086 # variable names, no spaces
unset $git_local_env
unset BUN_OPTIONS "\${!BUN_CONFIG_@}"
if [ "$dest_clean" -eq 1 ]; then
  after_url=$(git --no-replace-objects remote get-url --push --all -- "$remote" 2>/dev/null && printf .) || after_url=""
  [ "$before_url" = "$after_url" ] || dest_clean=0
  [[ "$before_url" != *'@'* ]] || dest_clean=0
fi
KIT_LOCAL_PUSH_DEST_CLEAN="$dest_clean" exec bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/pre-push-validate.ts "$@"
`
