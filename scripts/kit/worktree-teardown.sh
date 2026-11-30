#!/usr/bin/env bash
# Existing Product .dev/stack.yml calls this path; remove in go-silex/unkillable-kit#308.
root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)" || exit; exec bun --no-env-file --config="$root/config/kit/bunfig.gates.toml" --no-install "$root/scripts/kit/worktree-teardown.ts" "$@"
