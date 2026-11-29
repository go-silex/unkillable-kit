#!/usr/bin/env bash
# Self-test for scripts/kit/check-bar-ssot.sh
#
# Exit 0 only if fixture matrix + live kit tree pass.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
SCRIPT="${ROOT}/scripts/kit/check-bar-ssot.sh"

if [[ ! -f "${SCRIPT}" ]]; then
  echo "FAIL: missing ${SCRIPT}" >&2
  exit 1
fi
chmod +x "${SCRIPT}" 2>/dev/null || true

PASS=0
FAIL=0

assert_exit() {
  local name="$1"
  local expect="$2"
  local tree="$3"
  local got=0
  local out
  set +e
  out="$(BAR_SSOT_ROOT="${tree}" bash "${SCRIPT}" 2>&1)"
  got=$?
  set -e
  if [[ "${got}" -ne "${expect}" ]]; then
    echo "  FAIL: ${name} expected exit ${expect}, got ${got}" >&2
    echo "    out: $(echo "${out}" | tr '\n' ' ')" >&2
    FAIL=$((FAIL + 1))
    return
  fi
  echo "  PASS: ${name} (exit ${got})"
  PASS=$((PASS + 1))
}

seed_ok() {
  local tree="$1"
  mkdir -p "${tree}/docs/kit/standards" "${tree}/docs/kit/processes" "${tree}/scripts/kit" \
    "${tree}/config/kit"
  cp "${ROOT}/config/kit/bunfig.gates.toml" "${ROOT}/config/kit/lock-policy.json" "${tree}/config/kit/"
  mkdir -p "${tree}/.lefthook/pre-push"
  cp "${ROOT}/scripts/kit/root-gate.ts" "${ROOT}/scripts/kit/check-lock-provenance.ts" \
    "${ROOT}/scripts/kit/check-release-age-excludes.ts" "${tree}/scripts/kit/"
  cp -R "${ROOT}/scripts/kit/lib" "${ROOT}/scripts/kit/lock-provenance" "${tree}/scripts/kit/"
  local module
  for module in "${ROOT}"/scripts/kit/root-gate-*.ts; do
    [[ -f "${module}" && "${module}" != *.test.ts ]] || continue
    cp "${module}" "${tree}/scripts/kit/"
  done
  printf '%s\n' '{"lockfileVersion":1,"workspaces":{"":{}},"packages":{}}' >"${tree}/bun.lock"
  cat >"${tree}/scripts/kit/test-coverage.sh" <<'EOF'
#!/usr/bin/env bash
if [[ "${COVERAGE_LIST_PARTS:-}" == 1 ]]; then
  echo 'apps/example-api 2'
elif [[ "${COVERAGE_LIST_ONLY:-}" == 1 ]]; then
  echo 'apps/example-api'
fi
EOF
  cat >"${tree}/package.json" <<'EOF'
{
  "trustedDependencies": [],
  "scripts": {
    "validate:full": "bun --no-env-file --config=config/kit/bunfig.gates.toml run scripts/kit/root-gate.ts uniquely-zz-gate lint typecheck banlist zod-major ts-major import-boundary test:kit-schema-sync wrangler-migrations:check test:wrangler-migrations zero-edit extract-dry-run test:coverage",
    "validate:tooling": "bun --no-env-file --config=config/kit/bunfig.gates.toml run scripts/kit/root-gate.ts tooling-one tooling-two tooling-three",
    "tooling-one": "true", "tooling-two": "true", "tooling-three": "true",
    "uniquely-zz-gate": "true", "lint": "true", "typecheck": "true", "banlist": "true",
    "zod-major": "true", "ts-major": "true", "import-boundary": "true",
    "test:kit-schema-sync": "true", "wrangler-migrations:check": "true",
    "test:wrangler-migrations": "true", "zero-edit": "true", "extract-dry-run": "true",
    "test:coverage": "true"
  }
}
EOF
  cat >"${tree}/AGENTS.md" <<'EOF'
# kit
pre-push runs `bun run validate:full` (SSoT: root package.json).
EOF
  cat >"${tree}/docs/kit/testing.md" <<'EOF'
# testing
Primary bar: `bun run validate:full`.
EOF
  cat >"${tree}/docs/kit/README.md" <<'EOF'
# docs
Primary bar: `bun run validate:full`.
EOF
  cat >"${tree}/docs/kit/standards/stack.md" <<'EOF'
# stack
Primary bar: `bun run validate:full`.
EOF
  cat >"${tree}/docs/kit/processes/dev-process.md" <<'EOF'
# development process
Primary bar: `bun run validate:full`.
EOF
  cat >"${tree}/lefthook.yml" <<'EOF'
# steps = package.json `validate:full` — do not copy them here.
pre-push:
  scripts:
    "validate.sh":
      runner: bash
      args: '"{1}"'
      skip: false
      use_stdin: true
EOF
  cat >"${tree}/.lefthook/pre-push/validate.sh" <<'EOF'
bun scripts/kit/select-tooling.ts --pre-push "$1"
bun run validate:tooling
bun run validate:full
EOF
}

echo "== CP-BAR-SSOT =="
TMP="$(mktemp -d -t cp-bar-ssot-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

assert_exit "live kit tree → 0" 0 "${ROOT}"

OK="${TMP}/ok"
seed_ok "${OK}"
assert_exit "pointer-only docs → 0" 0 "${OK}"

BAD_LINE="${TMP}/bad-line"
seed_ok "${BAD_LINE}"
cat >"${BAD_LINE}/AGENTS.md" <<'EOF'
# kit
CI = validate:full (= lint · typecheck · banlist · zod-major · test:kit-schema-sync · wrangler-migrations)
EOF
assert_exit "single-line inventory → 1" 1 "${BAD_LINE}"

BAD_STANDARD="${TMP}/bad-standard"
seed_ok "${BAD_STANDARD}"
cat >"${BAD_STANDARD}/docs/kit/standards/stack.md" <<'EOF'
# stack
CI = validate:full (= lint · typecheck · banlist · zod-major)
EOF
assert_exit "normative stack inventory → 1" 1 "${BAD_STANDARD}"

BAD_SPLIT="${TMP}/bad-split"
seed_ok "${BAD_SPLIT}"
mkdir -p "${BAD_SPLIT}/docs/kit/testing"
printf '%s\n' 'validate:full = lint · typecheck · banlist' >"${BAD_SPLIT}/docs/kit/testing/section.md"
assert_exit "split testing section inventory → 1" 1 "${BAD_SPLIT}"

BAD_WRAP="${TMP}/bad-wrap"
seed_ok "${BAD_WRAP}"
cat >"${BAD_WRAP}/.lefthook/pre-push/validate.sh" <<'EOF'
# validate:full = uniquely-zz-gate · lint ·
#                 typecheck · banlist
bun scripts/kit/select-tooling.ts --pre-push "$1"
bun run validate:tooling
bun run validate:full
EOF
assert_exit "wrapped middot inventory → 1" 1 "${BAD_WRAP}"

TWO="${TMP}/two-markers"
seed_ok "${TWO}"
cat >"${TWO}/docs/kit/testing.md" <<'EOF'
| **CP-KIT-SCHEMA** | sync + wrangler | `bun run test:kit-schema-sync` · `bun run wrangler-migrations:check` |
EOF
assert_exit "two markers on a CP row → 0" 0 "${TWO}"

THREE="${TMP}/three-no-vf"
seed_ok "${THREE}"
cat >"${THREE}/docs/kit/testing.md" <<'EOF'
| **CP-KIT-SCHEMA** | sync + wrangler | `bun run test:kit-schema-sync` · `bun run wrangler-migrations:check` · `bun run test:wrangler-migrations` |
EOF
assert_exit "three markers without validate:full → 0" 0 "${THREE}"

NEW_MARKERS="${TMP}/new-markers"
seed_ok "${NEW_MARKERS}"
cat >"${NEW_MARKERS}/AGENTS.md" <<'EOF'
# kit
CI = validate:full (= uniquely-zz-gate · lint · typecheck)
EOF
assert_exit "tokenizer unique name from fixture package.json → 1" 1 "${NEW_MARKERS}"

BAD_LH="${TMP}/bad-lefthook"
seed_ok "${BAD_LH}"
cat >"${BAD_LH}/.lefthook/pre-push/validate.sh" <<'EOF'
bun scripts/kit/select-tooling.ts --pre-push "$1"
bun run validate:tooling
bun run lint && bun run typecheck && bun run ts-major && bun run import-boundary
EOF
assert_exit "lefthook copies inner steps → 1" 1 "${BAD_LH}"

PLAN_LH="${TMP}/plan-lefthook"
seed_ok "${PLAN_LH}"
cat >"${PLAN_LH}/.lefthook/pre-push/validate.sh" <<'EOF'
bun scripts/kit/select-tooling.ts --pre-push "$1"
bun run validate:tooling
exec bun run validate:full -- --plan
EOF
assert_exit "lefthook plan is not full execution → 1" 1 "${PLAN_LH}"

PLAN_CI="${TMP}/plan-ci"
seed_ok "${PLAN_CI}"
mkdir -p "${PLAN_CI}/.github/workflows"
cat >"${PLAN_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: bun run validate:full -- --plan
      - run: bun scripts/kit/select-tooling.ts
      - run: bun run validate:tooling
EOF
assert_exit "ci plan is not full execution → 1" 1 "${PLAN_CI}"

PARTIAL_CI="${TMP}/partial-ci"
seed_ok "${PARTIAL_CI}"
mkdir -p "${PARTIAL_CI}/.github/workflows"
cat >"${PARTIAL_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: bun run validate:full -- --ci-group core --receipt /tmp/root-core.json
      - run: bun scripts/kit/select-tooling.ts
      - run: bun run validate:tooling
EOF
assert_exit "ci partial group is not full execution → 1" 1 "${PARTIAL_CI}"

BAD_CI="${TMP}/bad-ci"
seed_ok "${BAD_CI}"
mkdir -p "${BAD_CI}/.github/workflows"
cat >"${BAD_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: echo "bun run validate:full"
      - run: bun scripts/kit/select-tooling.ts
      - run: bun run validate:tooling
EOF
assert_exit "ci echo substring is not invoke by name → 1" 1 "${BAD_CI}"

COMMENT_CI="${TMP}/comment-ci"
seed_ok "${COMMENT_CI}"
mkdir -p "${COMMENT_CI}/.github/workflows"
printf '%s\n' '# bun run validate:full' >"${COMMENT_CI}/.github/workflows/ci.yml"
assert_exit "ci comment is not invocation → 1" 1 "${COMMENT_CI}"

BAD_RECIPE="${TMP}/bad-recipe"
seed_ok "${BAD_RECIPE}"
TREE="${BAD_RECIPE}" bun -e 'const p = `${process.env.TREE}/package.json`; const j = await Bun.file(p).json(); j.scripts["validate:full"] += " test:coverage"; await Bun.write(p, JSON.stringify(j))'
assert_exit "duplicate coverage in canonical recipe → 1" 1 "${BAD_RECIPE}"

OK_CI="${TMP}/ok-ci"
seed_ok "${OK_CI}"
mkdir -p "${OK_CI}/.github/workflows"
cat >"${OK_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: bun run validate:full
      - run: bun scripts/kit/select-tooling.ts
      - run: bun run validate:tooling
EOF
assert_exit "ci run: bun run validate:full → 0" 0 "${OK_CI}"

SHARDED_CI="${TMP}/sharded-ci"
seed_ok "${SHARDED_CI}"
mkdir -p "${SHARDED_CI}/.github/workflows"
cat >"${SHARDED_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: bun run validate:full -- --ci-join "$RUNNER_TEMP/root-receipts" --producers-result "$PRODUCERS_RESULT" --coverage-result "$COVERAGE_RESULT" --parts-result "$PARTS_RESULT"
      - run: bun scripts/kit/select-tooling.ts
      - run: |
          bun run validate:tooling -- --ci-tooling-shard '${{ matrix.shard.index }}/${{ matrix.shard.count }}' --receipt "$RUNNER_TEMP/tooling-receipts/tooling-${{ matrix.shard.index }}.json"
      - run: bun run validate:tooling -- --ci-tooling-join "$RUNNER_TEMP/tooling-receipts" --producers-result "$PRODUCERS_RESULT"
EOF
assert_exit "ci canonical shard and join → 0" 0 "${SHARDED_CI}"

workflow="$(<"${SHARDED_CI}/.github/workflows/ci.yml")"
for omitted in ' --coverage-result "$COVERAGE_RESULT"' ' --parts-result "$PARTS_RESULT"'; do
  printf '%s\n' "${workflow/"${omitted}"/}" >"${SHARDED_CI}/.github/workflows/ci.yml"
  assert_exit "root join missing a coverage producer result → 1" 1 "${SHARDED_CI}"
done
shard="bun run validate:tooling -- --ci-tooling-shard '\${{ matrix.shard.index }}/\${{ matrix.shard.count }}' --receipt \"\$RUNNER_TEMP/tooling-receipts/tooling-\${{ matrix.shard.index }}.json\""
join='bun run validate:tooling -- --ci-tooling-join "$RUNNER_TEMP/tooling-receipts" --producers-result "$PRODUCERS_RESULT"'
for replacement in \
  'bun run validate:tooling -- --plan' \
  'bun run validate:tooling -- --ci-tooling-shard 1/3' \
  "echo \"${shard}\""; do
  printf '%s\n' "${workflow/"${shard}"/"${replacement}"}" >"${SHARDED_CI}/.github/workflows/ci.yml"
  assert_exit "missing or non-executing tooling shard → 1" 1 "${SHARDED_CI}"
done
for replacement in \
  'bun run validate:tooling -- --plan' \
  "# ${join}" \
  'bun run validate:tooling -- --ci-tooling-join receipts'; do
  printf '%s\n' "${workflow/"${join}"/"${replacement}"}" >"${SHARDED_CI}/.github/workflows/ci.yml"
  assert_exit "missing or non-executing tooling join → 1" 1 "${SHARDED_CI}"
done

BAD_TOOLING_LIST="${TMP}/bad-tooling-list"
seed_ok "${BAD_TOOLING_LIST}"
echo 'validate:tooling = tooling-one · tooling-two · tooling-three' >"${BAD_TOOLING_LIST}/AGENTS.md"
assert_exit "tooling inventory copied to docs → 1" 1 "${BAD_TOOLING_LIST}"

BAD_TOOLING_WRAP="${TMP}/bad-tooling-wrap"
seed_ok "${BAD_TOOLING_WRAP}"
cat >"${BAD_TOOLING_WRAP}/docs/kit/testing.md" <<'EOF'
validate:tooling = tooling-one · tooling-two ·
  tooling-three
EOF
assert_exit "wrapped tooling inventory → 1" 1 "${BAD_TOOLING_WRAP}"

BAD_TOOLING_RECIPE="${TMP}/bad-tooling-recipe"
seed_ok "${BAD_TOOLING_RECIPE}"
TREE="${BAD_TOOLING_RECIPE}" bun -e 'const p = `${process.env.TREE}/package.json`; const j = await Bun.file(p).json(); j.scripts["validate:tooling"] += " validate:tooling"; await Bun.write(p, JSON.stringify(j))'
assert_exit "recursive tooling recipe → 1" 1 "${BAD_TOOLING_RECIPE}"

UNREGISTERED_HOOK="${TMP}/unregistered-hook"
seed_ok "${UNREGISTERED_HOOK}"
cat >"${UNREGISTERED_HOOK}/lefthook.yml" <<'EOF'
pre-push:
  scripts:
    "trufflehog.sh":
      runner: bash
      args: "--"
      skip: false
  # validate.sh exists but isn't registered
EOF
assert_exit "missing lane script registration → 1" 1 "${UNREGISTERED_HOOK}"

MISSING_TOOLING_HOOK="${TMP}/missing-tooling-hook"
seed_ok "${MISSING_TOOLING_HOOK}"
cat >"${MISSING_TOOLING_HOOK}/.lefthook/pre-push/validate.sh" <<'EOF'
bun scripts/kit/select-tooling.ts --pre-push "$1"
bun run validate:full
EOF
assert_exit "missing hook tooling lane → 1" 1 "${MISSING_TOOLING_HOOK}"

COMMAND_HOOK="${TMP}/command-hook"
seed_ok "${COMMAND_HOOK}"
cat >"${COMMAND_HOOK}/lefthook.yml" <<'EOF'
pre-push:
  commands:
    validate-full:
      run: bun run validate:full
    validate-tooling:
      run: |
        bun scripts/kit/select-tooling.ts --pre-push "{1}"
        bun run validate:tooling
EOF
assert_exit "inline pre-push commands are not scripts → 1" 1 "${COMMAND_HOOK}"

ECHO_HOOK="${TMP}/echo-hook"
seed_ok "${ECHO_HOOK}"
cat >"${ECHO_HOOK}/lefthook.yml" <<'EOF'
pre-push:
  scripts:
    "validate.sh":
      runner: echo
      args: '"{1}"'
      skip: false
      use_stdin: true
EOF
assert_exit "echo runner does not execute the lane script → 1" 1 "${ECHO_HOOK}"

MISSING_TOOLING_CI="${TMP}/missing-tooling-ci"
seed_ok "${MISSING_TOOLING_CI}"
mkdir -p "${MISSING_TOOLING_CI}/.github/workflows"
cat >"${MISSING_TOOLING_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: bun run validate:full
      - run: bun scripts/kit/select-tooling.ts
      - run: echo "bun run validate:tooling"
EOF
assert_exit "missing tooling ci invocation → 1" 1 "${MISSING_TOOLING_CI}"

MISSING_SELECTOR_HOOK="${TMP}/missing-selector-hook"
seed_ok "${MISSING_SELECTOR_HOOK}"
cat >"${MISSING_SELECTOR_HOOK}/.lefthook/pre-push/validate.sh" <<'EOF'
bun run validate:tooling
bun run validate:full
EOF
assert_exit "missing hook selector → 1" 1 "${MISSING_SELECTOR_HOOK}"

MISSING_SELECTOR_CI="${TMP}/missing-selector-ci"
seed_ok "${MISSING_SELECTOR_CI}"
mkdir -p "${MISSING_SELECTOR_CI}/.github/workflows"
cat >"${MISSING_SELECTOR_CI}/.github/workflows/ci.yml" <<'EOF'
jobs:
  quality:
    steps:
      - run: bun run validate:full
      - run: bun run validate:tooling
EOF
assert_exit "missing ci selector → 1" 1 "${MISSING_SELECTOR_CI}"

MISSING_DOCS="${TMP}/missing-docs"
seed_ok "${MISSING_DOCS}"
rm -f "${MISSING_DOCS}/docs/kit/testing.md"
assert_exit "missing docs/kit/testing.md → 1" 1 "${MISSING_DOCS}"

MISSING_PKG="${TMP}/missing-pkg"
mkdir -p "${MISSING_PKG}"
echo '# only agents' >"${MISSING_PKG}/AGENTS.md"
assert_exit "missing package.json → 1" 1 "${MISSING_PKG}"

# Git passes a literal URL as the remote name when pushing to it directly. The secret scan ends
# before the selector starts, and the selector before a lane starts, since a lane writes in the
# checkout that the selector reads. Then, with eight processors, the two lanes meet: each one
# stays open until the other has started, which lanes run one after the other never do. With
# seven, or with a count that cannot be read, the tooling lane starts once `validate:full` has
# ended. The count is that of the processors the push may use: one under an affinity mask of one.
(
  unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  # shellcheck source=lib/hermetic-git.sh
  XDG_RUNTIME_DIR="${TMP}" source "${ROOT}/scripts/kit/lib/hermetic-git.sh"
  # Resolved before the stand-in is on PATH.
  real_bun="$(command -v bun || true)"
  export PATH="${TMP}/bin:${ROOT}/node_modules/.bin:${PATH}"
  export PUSH_URL="${TMP}/remote's.git"
  export MEET="${TMP}/meet"
  probe="${TMP}/push-probe"
  git init -q --template='' --initial-branch=main --bare "$PUSH_URL"
  git init -q --template='' --initial-branch=main "$probe"
  cd "$probe"
  tree="$(git mktree </dev/null)"
  head="$(git -c user.name=Fixture -c user.email=fixture@example.invalid commit-tree "$tree" -m init)"
  git update-ref refs/heads/main "$head"
  git push -q "$PUSH_URL" main

  mkdir -p "${TMP}/bin" .lefthook/pre-push scripts/kit config/product
  cp "${ROOT}/lefthook.yml" .
  cp "${ROOT}"/.lefthook/pre-push/{deny-upstream,validate}.sh .lefthook/pre-push/
  cp "${ROOT}/scripts/kit/deny-upstream-push.sh" scripts/kit/
  cat >.lefthook/pre-push/trufflehog.sh <<'SH'
#!/usr/bin/env bash
# Stands for the secret scan: leaves its mark FIXTURE_SCAN_HOLD seconds after its start.
sleep "${FIXTURE_SCAN_HOLD:-0}"
: >"${MEET}/scanned"
SH
  chmod +x .lefthook/pre-push/*.sh
  cat >"${TMP}/bin/bun" <<'SH'
#!/usr/bin/env bash
# Stands for the selector, for the processor count and for both lanes. FIXTURE_SELECT,
# FIXTURE_FULL and FIXTURE_TOOLING are exit statuses. FIXTURE_PROCESSORS is what the count
# command prints (eight unless set; `fail` makes it fail) and what the lanes expect of each other;
# FIXTURE_REAL_BUN runs the real count command instead. FIXTURE_REF is the branch pushed to.
set -eu
processors="${FIXTURE_PROCESSORS:-8}"
at_once=no
if [[ "$processors" =~ ^[0-9]+$ && "$processors" -ge 8 ]]; then
  at_once=yes
fi
lane() { # <own mark> <mark of the other lane> <exit status>
  # A lane prints its first line and leaves its mark at once. So the selector finds the mark of
  # a lane started beside it, and a tooling lane whose output is not held shows that line before
  # `validate:full` has printed its last.
  echo "fixture $1 lane starts"
  : >"${MEET}/$1"
  if [[ ! -e "${MEET}/selected" ]]; then
    echo "fixture $1 lane: started before the selector had ended"
    exit 1
  fi
  if [[ "${FIXTURE_SELECT:-0}" == 0 && "$at_once" == yes ]]; then
    for _ in $(seq 1 300); do
      [[ -e "${MEET}/$2" ]] && break
      sleep 0.1
    done
    if [[ ! -e "${MEET}/$2" ]]; then
      echo "fixture $1 lane: the $2 lane did not start while this one ran"
      exit 1
    fi
  elif [[ "${FIXTURE_SELECT:-0}" == 0 && $1 == full ]]; then
    # A tooling lane started beside this one would have left its mark by the end of this pause.
    sleep 0.3
    if [[ -e "${MEET}/tooling" ]]; then
      echo 'fixture full lane: the tooling lane started while this one ran'
      exit 1
    fi
  elif [[ "${FIXTURE_SELECT:-0}" == 0 && ! -e "${MEET}/full.ended" ]]; then
    echo 'fixture tooling lane: started before validate:full had ended'
    exit 1
  fi
  echo "fixture $1 lane warns" >&2
  echo "fixture $1 lane ran"
  : >"${MEET}/$1.ended"
  exit "$3"
}
case "$*" in
  'run validate:full') lane full tooling "${FIXTURE_FULL:-0}" ;;
  'run validate:tooling') lane tooling full "${FIXTURE_TOOLING:-0}" ;;
  '-e '*)
    if [[ -n "${FIXTURE_REAL_BUN:-}" ]]; then
      exec "$FIXTURE_REAL_BUN" "$@"
    fi
    if [[ "$processors" == fail ]]; then
      exit 66
    fi
    echo "$processors"
    ;;
  *)
    IFS=' ' read -r local_ref local_sha remote_ref remote_sha || true
    if [[ $# != 3 || $1 != scripts/kit/select-tooling.ts || $2 != --pre-push ||
      $3 != "$PUSH_URL" || ${local_ref:-} != refs/heads/main ||
      ${remote_ref:-} != "refs/heads/${FIXTURE_REF:-}" ||
      ${local_sha:-} != "$(git rev-parse HEAD)" ||
      ${remote_sha:-} != 0000000000000000000000000000000000000000 ]]; then
      echo "fixture selector: unexpected arguments or refs: $* / ${local_ref:-} ${remote_ref:-}"
      exit 64
    fi
    if [[ ! -e "${MEET}/scanned" ]]; then
      echo 'fixture selector: started before the secret scan had ended'
      exit 64
    fi
    # A lane started beside the selector would be running by the end of this pause.
    sleep 0.3
    if [[ -e "${MEET}/full" || -e "${MEET}/tooling" ]]; then
      echo 'fixture selector: a lane started before the selector had ended'
      exit 64
    fi
    : >"${MEET}/selected"
    if [[ "${FIXTURE_SELECT:-0}" == 3 ]]; then
      echo 'tooling lane: skip'
    fi
    exit "${FIXTURE_SELECT:-0}"
    ;;
esac
SH
  chmod +x "${TMP}/bin/bun"
  lefthook install

  # <branch> <accepted|refused> [NAME=value…] [command that runs the push…]: pushes to the
  # branch, leaves `out`
  push_case() {
    local ref="$1" expected="$2" got=accepted
    shift 2
    rm -rf "$MEET"
    mkdir -p "$MEET"
    out="$(env FIXTURE_REF="$ref" "$@" git push "$PUSH_URL" "main:${ref}" 2>&1)" || got=refused
    if [[ "$got" != "$expected" ]]; then
      echo "FAIL: the push to ${ref} was ${got}, expected ${expected}" >&2
      echo "$out" >&2
      exit 1
    fi
  }
  expect_out() { # <what went wrong otherwise> <text that `out` must contain>
    if [[ "$out" != *"$2"* ]]; then
      echo "FAIL: $1" >&2
      echo "$out" >&2
      exit 1
    fi
  }

  # Lefthook hands a script that reads stdin its stderr as it comes: unless the script merges
  # them, a warning leaves the block of its lane. The secret scan takes its time here, so a
  # selector started beside it would not find its mark.
  push_case probe accepted FIXTURE_SCAN_HOLD=0.3
  expect_out 'each lane must come as one block with its stderr, validate:full first' \
    $'pre-push: processor count 8: both lanes at once\nfixture full lane starts\nfixture full lane warns\nfixture full lane ran\nfixture tooling lane starts\nfixture tooling lane warns\nfixture tooling lane ran\npre-push: validate:full exit 0, validate:tooling exit 0'

  push_case full-fails refused FIXTURE_FULL=7
  expect_out 'a failed validate:full must leave the tooling lane to its end' \
    $'fixture tooling lane ran\npre-push: validate:full exit 7, validate:tooling exit 0'

  push_case tooling-fails refused FIXTURE_TOOLING=7
  expect_out 'a failed tooling lane must leave validate:full to its end' \
    $'fixture full lane ran\nfixture tooling lane starts\nfixture tooling lane warns\nfixture tooling lane ran\npre-push: validate:full exit 0, validate:tooling exit 7'

  push_case few accepted FIXTURE_PROCESSORS=7
  expect_out 'with seven processors each lane must still come as one block, validate:full first' \
    $'pre-push: processor count 7: one lane after the other\nfixture full lane starts\nfixture full lane warns\nfixture full lane ran\nfixture tooling lane starts\nfixture tooling lane warns\nfixture tooling lane ran\npre-push: validate:full exit 0, validate:tooling exit 0'

  push_case few-full-fails refused FIXTURE_PROCESSORS=7 FIXTURE_FULL=7
  expect_out 'with seven processors a failed validate:full must still be followed by the tooling lane' \
    $'fixture tooling lane ran\npre-push: validate:full exit 7, validate:tooling exit 0'

  push_case few-tooling-fails refused FIXTURE_PROCESSORS=7 FIXTURE_TOOLING=7
  expect_out 'with seven processors a failed tooling lane must refuse the push' \
    $'fixture tooling lane ran\npre-push: validate:full exit 0, validate:tooling exit 7'

  # A count that cannot be read keeps the lanes apart, as a small one does: the count command
  # fails, or answers something else than a number.
  for reply in fail many; do
    push_case "uncounted-${reply}" accepted "FIXTURE_PROCESSORS=${reply}"
    expect_out "a count command that answers ${reply} must leave one lane after the other" \
      $'pre-push: processor count not read: one lane after the other\nfixture full lane starts\nfixture full lane warns\nfixture full lane ran\nfixture tooling lane starts\nfixture tooling lane warns\nfixture tooling lane ran\npre-push: validate:full exit 0, validate:tooling exit 0'
  done

  # The count is that of the processors the push may use, not of the machine: the real count
  # command, under an affinity mask of one processor. A place without `taskset`, or one that
  # denies the mask, skips this case alone.
  cpu=""
  if [[ -n "$real_bun" ]] && command -v taskset >/dev/null 2>&1; then
    cpu="$(taskset -cp $$ 2>/dev/null | sed -E 's/^.*: *([0-9]+).*$/\1/')" || cpu=""
    if ! [[ "$cpu" =~ ^[0-9]+$ ]] || ! taskset -c "$cpu" true 2>/dev/null; then
      cpu=""
    fi
  fi
  if [[ -n "$cpu" ]]; then
    push_case counted accepted FIXTURE_PROCESSORS=1 "FIXTURE_REAL_BUN=${real_bun}" \
      taskset -c "$cpu"
    expect_out 'the hook must count the processors that the push may use' \
      $'pre-push: processor count 1: one lane after the other\n'
  else
    echo '  SKIP: no affinity mask can be set here, so the count under one is not exercised'
  fi

  push_case skipped accepted FIXTURE_SELECT=3
  if [[ ! -e "${MEET}/full" || -e "${MEET}/tooling" ]]; then
    echo 'FAIL: a selector that skips must leave validate:full to run alone' >&2
    echo "$out" >&2
    exit 1
  fi

  push_case unselected refused FIXTURE_SELECT=2
  if [[ -e "${MEET}/full" || -e "${MEET}/tooling" ]]; then
    echo 'FAIL: a lane started although the selector had failed' >&2
    echo "$out" >&2
    exit 1
  fi

  printf '{"version":1,"upstreamCommit":"%s"}\n' "$head" >config/product/inheritance.json
  git remote add upstream "$PUSH_URL"
  if out="$(git push upstream main:blocked 2>&1)"; then
    echo 'FAIL: deny-upstream allowed the Product push' >&2
    exit 1
  fi
  grep -Fq "remote=upstream url=$PUSH_URL" <<< "$out"
  echo '  PASS: pre-push scans, selects, then runs both lanes, at once from eight processors that it may use, and refuses on either failure; apostrophe URL and stdin forwarded; deny-upstream still blocks'
)
PASS=$((PASS + 1))

echo "== summary: ${PASS} passed, ${FAIL} failed =="
if [[ "${FAIL}" -ne 0 ]]; then
  exit 1
fi
echo "CP-BAR-SSOT: OK"
exit 0
