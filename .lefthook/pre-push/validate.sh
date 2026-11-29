#!/usr/bin/env bash
# Pre-push gate: lefthook script, runs on every push (see lefthook.yml).
set -euo pipefail
# One stream, so the lines of a lane keep their order whatever Lefthook does with stderr.
exec 2>&1

# The lanes check the checkout: refuse an update that pushes another object, whatever the
# selector reports. Git writes `<local ref> <local object> <remote ref> <remote object>`, and
# only the local ref, the source as typed, may hold spaces.
updates="$(cat)"
checkout="$(git rev-parse --verify 'HEAD^{commit}')"
while IFS= read -r update; do
  [ -n "$update" ] || continue
  read -ra fields <<<"$update"
  if [ "${#fields[@]}" -lt 4 ]; then
    echo "pre-push: refusing push: unreadable update: ${update}"
    exit 2
  fi
  object="${fields[${#fields[@]} - 3]}"
  [ "$object" != 0000000000000000000000000000000000000000 ] || continue
  pushed="$(git rev-parse --verify --quiet --end-of-options "${object}^{commit}")" || pushed=
  if [ "$pushed" != "$checkout" ]; then
    echo "pre-push: refusing push: ${object} is not the checked-out commit, which the lanes check"
    exit 2
  fi
done <<<"$updates"

# The selector reads the checkout before a lane starts: a lane writes there while it runs.
# It skips the tooling lane only with status 3 and the line `tooling lane: skip`, and refuses
# the push with 2. Any other outcome, such as Bun's 1 for a selector that cannot load or that
# throws, is no decision: the lane runs.
selection=0
decision="$(bun scripts/kit/select-tooling.ts --pre-push "$1" <<<"$updates")" || selection=$?
[ -z "$decision" ] || printf '%s\n' "$decision"
if [ "$selection" -eq 2 ]; then
  exit 2
fi
if [ "$selection" -ne 0 ] && { [ "$selection" -ne 3 ] || [ "$decision" != 'tooling lane: skip' ]; }; then
  echo "pre-push: tooling selector exit ${selection} without a decision: the tooling lane runs"
  selection=0
fi

full() {
  bun run validate:full
}

tooling() {
  bun run validate:tooling
}

full_status=0
tooling_status=0
if [ "$selection" -eq 0 ]; then
  # Both lanes at once take the processors for it: pinned to four, a test of `validate:full` ran
  # out of time beside the tooling lane. Under eight, or when the count cannot be read, one lane
  # after the other.
  processors="$(bun -e 'console.log(require("node:os").availableParallelism())' </dev/null)" ||
    processors=
  case "$processors" in
    '' | *[!0-9]*) processors='not read' ;;
  esac
  if [ "$processors" != 'not read' ] && [ "$processors" -ge 8 ]; then
    echo "pre-push: processor count ${processors}: both lanes at once"
    # The tooling lane writes to a file, printed once `validate:full` has ended: each lane comes
    # as one block, and both run to their end whatever the other returns.
    held="$(mktemp)"
    trap 'rm -f "$held"' EXIT
    tooling >"$held" 2>&1 &
    tooling_pid=$!
    full </dev/null || full_status=$?
    wait "$tooling_pid" || tooling_status=$?
    cat "$held"
  else
    echo "pre-push: processor count ${processors}: one lane after the other"
    full </dev/null || full_status=$?
    tooling </dev/null || tooling_status=$?
  fi
  echo "pre-push: validate:full exit ${full_status}, validate:tooling exit ${tooling_status}"
else
  full </dev/null || full_status=$?
fi
if [ "$full_status" -ne 0 ]; then
  exit "$full_status"
fi
exit "$tooling_status"
