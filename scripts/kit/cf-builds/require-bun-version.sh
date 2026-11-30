#!/usr/bin/env bash
# Product build command and Product script compatibility, run or sourced; remove in go-silex/unkillable-kit#308.
# Sourced: package_bun_version <ROOT> prints the package.json#packageManager Bun version without needing Bun (a
# script installs that Bun when none is on PATH); require_bun_version <ROOT> refuses unless `bun --version` is it.
package_bun_version() {
  local root="$1" spec grammar='^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$'
  spec="$(sed -n 's/^[[:space:]]*"packageManager"[[:space:]]*:[[:space:]]*"bun@\([^"]*\)".*/\1/p' "${root}/package.json")"
  if [[ ! "${spec}" =~ ${grammar} ]]; then
    echo "error: package.json#packageManager names no bun@<version> (bun@<x.y.z>, optional -pre or +metadata; got '${spec}') — refusing to guess the Bun version." >&2
    exit 1
  fi
  printf '%s\n' "${spec%%+*}"
}
require_bun_version() { bun --no-env-file --config="$1/config/kit/bunfig.gates.toml" "$1/scripts/kit/cf-builds/require-bun-version.ts" || exit; }
[[ "${BASH_SOURCE[0]}" != "$0" ]] || require_bun_version "$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
