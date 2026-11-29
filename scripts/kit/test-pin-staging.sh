#!/usr/bin/env bash
# Play the workflow's plain push step against a bare origin (go-silex/unkillable-kit#281).
set -euo pipefail
# shellcheck source=lib/hermetic-git.sh
source "$(cd "$(dirname "$0")" && pwd -P)/lib/hermetic-git.sh"

ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
TMP="$(mktemp -d -t pin-staging.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
CONFIG=config/product/staging-pin.json

fixture() {
  local case_dir="$TMP/$1"
  origin="$case_dir/origin.git"
  work="$case_dir/work"
  runner="$case_dir/runner"
  output="$case_dir/output"
  git init -q --bare -b main "$origin"
  git clone -q "$origin" "$work" 2>/dev/null
  git -C "$work" config user.name 'Fixture'
  git -C "$work" config user.email fixture@example.com
  git -C "$work" config commit.gpgsign false
  printf 'base\n' >"$work/shared.txt"
  git -C "$work" add shared.txt
  git -C "$work" commit -qm base
  base="$(git -C "$work" rev-parse HEAD)"
  git -C "$work" push -q origin main
}

commit() {
  git -C "$work" add --all
  git -C "$work" commit -qm "$1"
}

promote() {
  git -C "$work" switch -q main
  if [[ $# -ne 0 ]]; then
    mkdir -p "$work/config/product"
    printf '%s\n' "$1" >"$work/$CONFIG"
  fi
  printf 'promoted\n' >"$work/shared.txt"
  commit 'promoted source'
  deploy="$(git -C "$work" rev-parse HEAD)"
  git -C "$work" push -q origin HEAD:refs/heads/deploy/main
}

set_staging() {
  git -C "$work" push -q origin "$1:refs/heads/staging"
}

staging() {
  git --git-dir="$origin" rev-parse --verify refs/heads/staging
}

checkout() {
  git clone -q --branch deploy/main "$origin" "$runner"
  : >"$output"
}

decide() {
  (cd "$runner" && GITHUB_OUTPUT="$output" bun --no-env-file "$ROOT/scripts/kit/pin-staging.ts")
}

assert_equal() {
  if [[ "$1" != "$2" ]]; then
    printf 'Expected %s, got %s\n' "$2" "$1" >&2
    exit 1
  fi
}

no_push() {
  local status=0 message
  message="$(decide 2>&1)" || status=$?
  assert_equal "$status" "$1"
  if [[ "$message" != *"$2"* ]]; then
    printf 'Missing diagnostic %s: %s\n' "$2" "$message" >&2
    exit 1
  fi
  if [[ $# -eq 3 && "$message" != *"$3"* ]]; then
    printf 'Missing additional diagnostic %s: %s\n' "$3" "$message" >&2
    exit 1
  fi
  assert_equal "$(<"$output")" ''
}

read_decision() {
  decide
  local oid
  local -a decision
  oid="$(git -C "$runner" rev-parse HEAD)"
  source_sha="$oid"
  mapfile -t decision <"$output"
  local pattern="^[a-f0-9]{${#oid}}$"
  [[ "${#decision[@]}" == 2 && "${decision[0]}" == push=* && "${decision[1]}" == staging=* ]]
  result="${decision[0]#push=}"
  evaluated="${decision[1]#staging=}"
  [[ "$result" =~ $pattern && "$evaluated" =~ $pattern ]]
  assert_equal "$evaluated" "$(staging)"
}

push_staging() {
  # A command-line URL rewrite must reach the nested ls-remote just like the CI header.
  git -C "$runner" remote set-url origin fixture://staging-origin
  (cd "$runner" && STAGING="$evaluated" SHA="$result" SOURCE="$source_sha" \
    bash "$ROOT/scripts/kit/push-staging.sh" -c "url.$origin.insteadOf=fixture://staging-origin")
}

push_decision() {
  read_decision
  push_staging
  assert_equal "$(staging)" "$result"
}

fixture opt-out
promote
set_staging "$base"
checkout
# A dirty checkout must not activate the Product's opt-in.
mkdir -p "$runner/config/product"
printf '{"enabled": true}\n' >"$runner/$CONFIG"
no_push 0 '::notice' "$CONFIG"
assert_equal "$(staging)" "$base"
echo 'PASS: absent declaration on deploy/main opts out even if the worktree has one'

fixture invalid
promote '{"enabled":true,"extra":true}'
set_staging "$base"
checkout
no_push 1 '::error' "$CONFIG"
assert_equal "$(staging)" "$base"
echo 'PASS: invalid declaration fails closed'

fixture malformed
# A non-JSON whitespace prefix cannot be trimmed away into a valid declaration.
promote $'\302\240{"enabled":true}'
set_staging "$base"
checkout
no_push 1 '::error' "$CONFIG"
assert_equal "$(staging)" "$base"
echo 'PASS: malformed JSON is not normalized into an opt-in'

fixture missing-staging
promote '{"enabled":true}'
checkout
no_push 1 'staging does not exist' 'Manual sync'
if staging 2>/dev/null; then exit 1; fi
echo 'PASS: missing staging fails without creating it'

fixture contained
promote '{"enabled":true}'
set_staging "$deploy"
checkout
no_push 0 '::notice' 'already contained'
printf 'later\n' >"$work/later.txt"
commit 'later staging change'
set_staging HEAD
stage="$(staging)"
runner="$TMP/contained/later-runner"
checkout
no_push 0 '::notice' 'already contained'
assert_equal "$(staging)" "$stage"
echo 'PASS: equal and strictly contained source commits do not move staging'

fixture fast-forward
promote '{"enabled":true}'
set_staging "$base"
git -C "$work" push -q origin "$base:refs/heads/zz/refs/heads/deploy/main"
checkout
push_decision
assert_equal "$result" "$deploy"
echo 'PASS: staging fast-forwards directly to deploy/main despite a suffix-matching ref'

fixture concurrent-advance
printf 'intermediate\n' >"$work/intermediate.txt"
commit 'intermediate source commit'
advanced="$(git -C "$work" rev-parse HEAD)"
promote '{"enabled":true}'
set_staging "$base"
checkout
read_decision
assert_equal "$result" "$deploy"
# The new remote tip is an ancestor of the proposed push: plain Git would accept it.
set_staging "$advanced"
stage="$(staging)"
if message="$(push_staging 2>&1)"; then
  echo 'Guarded push unexpectedly accepted a stale decision' >&2
  exit 1
fi
[[ "$message" == *'staging changed or was deleted'* ]]
assert_equal "$(staging)" "$stage"
echo 'PASS: guarded push refuses a staging tip advanced after evaluation'

fixture concurrent-deletion
promote '{"enabled":true}'
set_staging "$base"
checkout
read_decision
git -C "$work" push -q origin --delete staging
if message="$(push_staging 2>&1)"; then
  echo 'Guarded push unexpectedly recreated staging' >&2
  exit 1
fi
[[ "$message" == *'staging changed or was deleted'* ]]
if staging 2>/dev/null; then exit 1; fi
echo 'PASS: guarded push refuses to recreate staging after concurrent deletion'

fixture concurrent-promotion
promote '{"enabled":true}'
set_staging "$base"
checkout
read_decision
git -C "$work" rm -q "$CONFIG"
promote
if message="$(push_staging 2>&1)"; then
  echo 'Guarded push unexpectedly published a superseded promotion' >&2
  exit 1
fi
[[ "$message" == *'deploy/main changed after evaluation; nothing written'* ]]
assert_equal "$(staging)" "$base"
echo 'PASS: guarded push refuses a source superseded by a promotion that removes opt-in'

fixture identical-tree
git -C "$work" switch -q --detach "$base"
git -C "$work" commit -qm 'old staging tip' --allow-empty
old_stage="$(git -C "$work" rev-parse HEAD)"
git -C "$work" switch -q main
printf 'previous release\n' >"$work/previous.txt"
commit 'previous promoted source'
previous="$(git -C "$work" rev-parse HEAD)"
sync="$(git -C "$work" commit-tree "$previous^{tree}" -p "$old_stage" -p "$previous" -m 'earlier staging sync')"
set_staging "$sync"
promote '{"enabled":true}'
stage="$(staging)"
checkout
push_decision
assert_equal "$(git -C "$runner" show -s --format=%P "$result")" "$stage $deploy"
assert_equal "$(git -C "$runner" rev-parse "$result^{tree}")" "$(git -C "$runner" rev-parse "$deploy^{tree}")"
git -C "$runner" merge-base --is-ancestor "$stage" "$result"
assert_equal "$(git -C "$runner" show -s --format=%ae "$result")" '41898282+github-actions[bot]@users.noreply.github.com'
assert_equal "$(git -C "$runner" show -s --format=%s "$result")" "chore(staging): pin deploy/main ${deploy:0:12}"
assert_equal "$(git -C "$runner" rev-parse HEAD)" "$deploy"
assert_equal "$(git -C "$runner" status --porcelain)" ''
[[ "$(git -C "$runner" show -s --format=%B "$result")" == *"$stage"*"$deploy"* ]]
echo 'PASS: identical-tree merge keeps both parents in order and fast-forwards staging'

fixture own-content
promote '{"enabled":true}'
git -C "$work" switch -q --detach "$base"
printf 'staging only\n' >"$work/custom.txt"
commit 'staging content'
set_staging HEAD
stage="$(staging)"
checkout
no_push 1 'staging carries content of its own' 'Manual sync'
assert_equal "$(staging)" "$stage"
echo 'PASS: a clean merge with staging-only content fails without writing'

fixture conflict
promote '{"enabled":true}'
git -C "$work" switch -q --detach "$base"
printf 'staging only\n' >"$work/shared.txt"
commit 'staging conflict'
set_staging HEAD
stage="$(staging)"
checkout
no_push 1 'conflicts: "shared.txt"' 'Manual sync'
assert_equal "$(staging)" "$stage"
echo 'PASS: merge conflicts name the paths and leave staging unchanged'
