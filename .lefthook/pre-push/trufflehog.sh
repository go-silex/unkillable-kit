#!/usr/bin/env bash
exec env -u BUN_OPTIONS $(for name in "${!BUN_CONFIG_@}"; do printf -- '-u %s\n' "$name"; done) bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/trufflehog-check.ts
