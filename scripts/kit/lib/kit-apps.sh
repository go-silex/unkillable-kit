#!/usr/bin/env bash
# Sourced by check-banned-strings.sh until that gate migrates; resolve before its cwd changes.
KIT_APPS_LIB="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
kit_app_names() {
  bun --no-env-file --config="${KIT_APPS_LIB}/../../../config/kit/bunfig.gates.toml" --no-install "${KIT_APPS_LIB}/kit-apps.ts" "$1"
}
