#!/usr/bin/env bash
# Exercise the early preflight without Bun or installed dependencies.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
unset "${!GIT_@}"
export XDG_RUNTIME_DIR="$fixture" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
source "$ROOT/scripts/kit/lib/hermetic-git.sh"

mkdir -p "$fixture/bin" "$fixture/work/config/product"
ln -s "$(command -v node)" "$fixture/bin/node"
ln -s "$(command -v git)" "$fixture/bin/git"
git -C "$fixture/work" init -q
git -C "$fixture/work" -c user.name=preflight -c user.email=preflight@example.invalid \
  commit -q --allow-empty -m 'inheritance preflight fixture'
SHA="$(git -C "$fixture/work" rev-parse HEAD)"
[[ "$(git -C "$fixture/work" config --get maintenance.auto)" == false ]]
[[ "$(git -C "$fixture/work" config --get gc.auto)" == 0 ]]

run_preflight() {
  (cd "$fixture/work" && PATH="$fixture/bin" /bin/bash "$ROOT/scripts/kit/inheritance-preflight.sh")
}
refuse() {
  if run_preflight >/dev/null 2>&1; then
    echo "preflight unexpectedly accepted $1" >&2
    exit 1
  fi
}

run_preflight
printf '{"upstreamCommit":" %s "}\n' "$SHA" > "$fixture/work/config/product/inheritance.json"
run_preflight
printf '{"upstreamCommit":"%040d"}\n' 0 > "$fixture/work/config/product/inheritance.json"
refuse 'an unknown commit'
printf '{}\n' > "$fixture/work/config/product/inheritance.json"
refuse 'a missing upstreamCommit'
printf '{broken\n' > "$fixture/work/config/product/inheritance.json"
refuse 'invalid JSON'
echo 'inheritance preflight fixtures passed'
