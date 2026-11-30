#!/usr/bin/env bash
unset BUN_OPTIONS "${!BUN_CONFIG_@}"
exec bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/deny-upstream-push.ts "$@"
