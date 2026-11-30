#!/usr/bin/env bash
# Product validation/workflow compatibility; remove after go-silex/unkillable-kit#308.
SCRIPT_DIR="$(dirname -- "$0")"; exec bun --no-env-file --config="$SCRIPT_DIR/../../config/kit/bunfig.gates.toml" --no-install "$SCRIPT_DIR/kit-schema-sync.ts" "$@"
