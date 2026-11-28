#!/usr/bin/env bash
# Pre-push gate: lefthook script, runs on every push (see lefthook.yml).
set -euo pipefail
# Lefthook holds the stdout of a script until it ends, and hands a script that reads stdin its
# stderr as it comes. Merged, the output of the lane comes as one block, like the other scripts.
exec 2>&1
status=0
bun scripts/kit/select-tooling.ts --pre-push "$1" || status=$?
if [ "$status" -eq 0 ]; then
  bun run validate:tooling
elif [ "$status" -ne 1 ]; then
  exit "$status"
fi
