#!/usr/bin/env bash
# Product dashboard build command compatibility; remove in go-silex/unkillable-kit#308.
dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)" && exec bun --no-env-file --config="$dir/../../../config/kit/bunfig.gates.toml" "$dir/require-bun-version.ts" "$@"
