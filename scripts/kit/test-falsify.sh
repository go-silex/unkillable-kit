#!/usr/bin/env bash
# CP-FALSIFY — mechanical canary: oracle tests MUST fail with assertion failures
# when isGlobOrNullOrigin is neutered. Requires a healthy baseline before mutation,
# restores the disposable copy and re-runs the oracle green there.
set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR 2>/dev/null || true

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TARGET="${ROOT}/packages/auth/src/better-auth-env.ts"
TEST_FILE="${ROOT}/packages/auth/src/better-auth-origins.test.ts"
ORACLE_FILE="src/better-auth-origins.test.ts"
REL="packages/auth/src/better-auth-env.ts"

# shellcheck source=/dev/null
source_classifier() {
  bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" run - "$@" <<'TS'
type Assertion = { status: string; failureMessages?: string[] }
type Suite = { status: string; message?: string; assertionResults?: Assertion[] }
type Report = {
  numTotalTests?: number
  numFailedTests?: number
  success?: unknown
  testResults?: Suite[]
}
type Kind = 'ok' | 'fail' | 'infra'
const trim = (text: string) => text.replace(/^[^\S\uFEFF]+|[^\S\uFEFF]+$/g, '')
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0
function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0
  return Boolean(value)
}

function parseReport(text: string): Report | undefined {
  for (const candidate of [text, ...text.split(/\r?\n/)].map(trim)) {
    if (!candidate.startsWith('{')) continue
    try {
      return JSON.parse(candidate)
    } catch {
      // A noisy reporter can put the JSON report on one line among other output.
    }
  }
}

function classify(mode: string, code: number, raw: string): [Kind, string] {
  const report = parseReport(raw)
  if (!report) return ['infra', 'no parseable Vitest JSON report']
  const { numTotalTests: total, numFailedTests: failed } = report
  if (!isCount(total) || !isCount(failed)) {
    return ['infra', 'invalid Vitest test counts']
  }
  const assertions: string[] = []
  const infra: string[] = []
  for (const suite of report.testResults ?? []) {
    if (suite.status === 'failed' && !pyTruthy(suite.assertionResults)) {
      const message = suite.message ?? ''
      if (pyTruthy(message)) {
        const trimmed = message.trim()
        if (trimmed) infra.push(trimmed)
      }
    }
    for (const assertion of suite.assertionResults ?? []) {
      if (assertion.status !== 'failed') continue
      const message = assertion.failureMessages?.[0]
      if (typeof message !== 'string') continue
      const firstLine = message.split(/\r?\n/, 1)[0].trim()
      if (firstLine) assertions.push(firstLine)
    }
  }

  const hint = infra[0] ?? '0 tests collected'
  if (mode === 'baseline') {
    if (total <= 0) return ['infra', `baseline collected 0 tests: ${hint}`]
    if (code !== 0) {
      const tail = raw.replace(/\r?\n$/, '').split(/\r?\n/).slice(-12).join('\n')
      return ['fail', `baseline exit ${code} (expected 0)\n${tail}`]
    }
    if (failed !== 0 || !pyTruthy(report.success)) {
      return ['fail', `baseline unhealthy: ${failed}/${total} failed`]
    }
    return ['ok', `baseline green (${total} tests)`]
  }
  if (mode === 'mutated') {
    if (code === 0) return ['fail', 'mutated oracle still passed (tautological?)']
    if (total <= 0) return ['infra', `mutated run executed 0 tests: ${hint}`]
    if (!assertions.length) {
      return ['infra', infra[0] ?? `non-zero exit but no assertion failures (failedTests=${failed})`]
    }
    return ['ok', assertions.slice(0, 3).join('; ')]
  }
  throw new Error(`unknown mode: ${mode}`)
}

function runSelfTest() {
  const healthy = JSON.stringify({
    numTotalTests: 6, numFailedTests: 0, success: true,
    testResults: [{ status: 'passed', assertionResults: [{ status: 'passed', failureMessages: [] }] }],
  })
  const mutated = JSON.stringify({
    numTotalTests: 6, numFailedTests: 2, success: false,
    testResults: [{
      status: 'failed',
      assertionResults: [{ status: 'failed', failureMessages: ['AssertionError: expected throw'] }],
    }],
  })
  const importFail = JSON.stringify({
    numTotalTests: 0, numFailedTests: 0, success: false,
    testResults: [{ status: 'failed', message: 'Failed to resolve import "zod"', assertionResults: [] }],
  })
  const withoutMessage = (failureMessages: string[]) => JSON.stringify({
    ...JSON.parse(mutated),
    testResults: [{ status: 'failed', assertionResults: [{ status: 'failed', failureMessages }] }],
  })
  const withCounts = (counts: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(healthy), ...counts })
  const cases = [
    ['baseline-healthy', 'baseline', 0, healthy, 'ok'],
    ['mutated-assertions', 'mutated', 1, mutated, 'ok'],
    ['baseline-no-report', 'baseline', 1, '', 'infra'],
    ['baseline-import', 'baseline', 1, importFail, 'infra'],
    ['mutated-import', 'mutated', 1, importFail, 'infra'],
    ['mutated-still-green', 'mutated', 0, healthy, 'fail'],
    ['mutated-no-failure-messages', 'mutated', 1, withoutMessage([]), 'infra'],
    ['mutated-empty-failure-message', 'mutated', 1, withoutMessage(['']), 'infra'],
    ['baseline-nonnumeric-total', 'baseline', 0, withCounts({ numTotalTests: 'NaN' }), 'infra'],
    ['baseline-fractional-total', 'baseline', 0, withCounts({ numTotalTests: 0.5 }), 'infra'],
    ['baseline-negative-failed', 'baseline', 0, withCounts({ numFailedTests: -1 }), 'infra'],
    ['baseline-nonnumeric-failed', 'baseline', 0, withCounts({ numFailedTests: '0' }), 'infra'],
    ['baseline-bom', 'baseline', 0, `\ufeff${healthy}`, 'infra'],
    ['baseline-empty-array-success', 'baseline', 0, withCounts({ success: [] }), 'fail'],
    ['baseline-empty-object-success', 'baseline', 0, withCounts({ success: {} }), 'fail'],
    ['baseline-nonempty-object-success', 'baseline', 0, withCounts({ success: { valid: true } }), 'ok'],
  ] as const
  let failed = 0
  for (const [name, mode, code, payload, expected] of cases) {
    const [kind, detail] = classify(mode, code, payload)
    if (kind !== expected) {
      console.error(`  FAIL: ${name} expected ${expected}, got ${kind}: ${detail}`)
      failed++
    } else {
      console.log(`  PASS: ${name} (${kind})`)
    }
  }
  if (failed) {
    console.error(`self-test: ${failed} classifier case(s) failed`)
    process.exit(1)
  }
  console.log('self-test: classifier OK')
}

const [mode, exitCode, rawPath] = process.argv.slice(2)
if (mode === '--self-test') {
  runSelfTest()
} else {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const raw = decoder.decode(await Bun.file(rawPath).bytes())
  const [kind, detail] = classify(mode, Number(exitCode), raw)
  console.log(kind)
  console.log(detail)
}
TS
}

run_oracle() {
  local package_dir="$1"
  local json_file got
  json_file="${TEMP_DIR}/oracle.json"
  : >"${json_file}"
  set +e
  (
    cd "${package_dir}"
    bun run test -- "${ORACLE_FILE}" --reporter=json --outputFile="${json_file}" \
      --fsModuleCachePath="${TEMP_DIR}/vitest-cache"
  ) >/dev/null 2>&1
  got=$?
  set -e
  ORACLE_EXIT=$got
  ORACLE_OUT="$(cat "${json_file}")"
  rm -f "${json_file}"
}

classify_oracle() {
  local mode="$1"
  local tmp
  tmp="${TEMP_DIR}/classification.txt"
  printf '%s' "${ORACLE_OUT}" >"${tmp}"
  source_classifier "${mode}" "${ORACLE_EXIT}" "${tmp}"
  rm -f "${tmp}"
}

if [[ "${1:-}" == "--self-test" ]]; then
  echo "== CP-FALSIFY classifier self-test =="
  source_classifier --self-test
  exit 0
fi

if [[ ! -f "${TARGET}" ]]; then
  echo "FAIL: missing ${TARGET}" >&2
  exit 1
fi
if [[ ! -f "${TEST_FILE}" ]]; then
  echo "FAIL: no oracle test file found (${TEST_FILE})" >&2
  exit 1
fi
if ! grep -q 'assertTrustedOrigins' "${TEST_FILE}"; then
  echo "FAIL: ${TEST_FILE} does not exercise assertTrustedOrigins" >&2
  exit 1
fi
if ! grep -q 'isGlobOrNullOrigin' "${TARGET}"; then
  echo "FAIL: isGlobOrNullOrigin not found in ${TARGET}" >&2
  exit 1
fi

TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kit-falsify.XXXXXX")"
trap 'rm -rf "${TEMP_DIR}"' EXIT
mkdir -p "${TEMP_DIR}/packages/auth"
# .turbo holds the log of a build of the workspace. A build beside this run (the other local
# lane) rewrites it, and tar fails on a file that changes while it reads it.
tar -C "${ROOT}/packages/auth" --exclude=node_modules --exclude=.vitest --exclude=.turbo -cf - . |
  tar -C "${TEMP_DIR}/packages/auth" -xf -
ln -s "${ROOT}/packages/auth/node_modules" "${TEMP_DIR}/packages/auth/node_modules"
ln -s "${ROOT}/node_modules" "${TEMP_DIR}/node_modules"
ln -s "${ROOT}/packages/config" "${TEMP_DIR}/packages/config"
ln -s "${ROOT}/packages/ui" "${TEMP_DIR}/packages/ui"

echo "== CP-FALSIFY baseline =="
run_oracle "${ROOT}/packages/auth"
mapfile -t BASELINE_RESULT < <(classify_oracle baseline)
BASELINE_KIND="${BASELINE_RESULT[0]}"
BASELINE_DETAIL="$(printf '%s\n' "${BASELINE_RESULT[@]:1}")"
if [[ "${BASELINE_KIND}" == "infra" ]]; then
  echo "FAIL: baseline infrastructure error — ${BASELINE_DETAIL}" >&2
  exit 1
fi
if [[ "${BASELINE_KIND}" != "ok" ]]; then
  echo "FAIL: unhealthy baseline — ${BASELINE_DETAIL}" >&2
  exit 1
fi
echo "  ${BASELINE_DETAIL}"

bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" run - "${TEMP_DIR}/${REL}" <<'TS'
const path = process.argv[2]
const file = Bun.file(path)
const text = await file.text()
const pattern = /function isGlobOrNullOrigin\([^)]*\):\s*boolean\s*\{.*?\n\}/s
if (!pattern.test(text)) {
  console.error(`FAIL: could not locate isGlobOrNullOrigin body in ${path}`)
  process.exit(1)
}
await Bun.write(file, text.replace(pattern, 'function isGlobOrNullOrigin(_o: string): boolean {\n  return false\n}'))
TS

echo "== CP-FALSIFY mutated oracle =="
run_oracle "${TEMP_DIR}/packages/auth"
mapfile -t MUTATED_RESULT < <(classify_oracle mutated)
MUTATED_KIND="${MUTATED_RESULT[0]}"
MUTATED_DETAIL="$(printf '%s\n' "${MUTATED_RESULT[@]:1}")"
if [[ "${MUTATED_KIND}" == "infra" ]]; then
  echo "FAIL: mutated run failed for infrastructure reasons — ${MUTATED_DETAIL}" >&2
  echo "${ORACLE_OUT}" >&2
  exit 1
fi
if [[ "${MUTATED_KIND}" != "ok" ]]; then
  echo "FAIL: ${MUTATED_DETAIL}" >&2
  echo "${ORACLE_OUT}" >&2
  exit 1
fi
cp "${TARGET}" "${TEMP_DIR}/${REL}"

echo "== CP-FALSIFY post-restore baseline =="
run_oracle "${TEMP_DIR}/packages/auth"
mapfile -t POST_RESULT < <(classify_oracle baseline)
POST_KIND="${POST_RESULT[0]}"
POST_DETAIL="$(printf '%s\n' "${POST_RESULT[@]:1}")"
if [[ "${POST_KIND}" != "ok" ]]; then
  echo "FAIL: post-restore baseline — ${POST_DETAIL}" >&2
  exit 1
fi
echo "  ${POST_DETAIL}"

echo "broke ${REL} → test failed with ${MUTATED_DETAIL}"
exit 0
