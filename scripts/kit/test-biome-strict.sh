#!/usr/bin/env bash
# CP-BIOME — the kit lint config blocks explicit any and cognitive complexity
# at error, without --error-on-warnings (pre-commit does not pass that flag).
#
# Plants files outside the repo. Does not mutate biome.json.
# Exit 0 only if every case passes.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
CFG="${ROOT}/biome.json"
[[ -f "$CFG" ]] || { echo "FAIL: missing $CFG" >&2; exit 1; }
# Refuse the launcher's override: lint and pre-commit would otherwise run a
# different binary from the one whose controls this selftest exercises.
[[ -z "${BIOME_BINARY:-}" ]] || { echo "FAIL: BIOME_BINARY override is not allowed" >&2; exit 1; }
# Use the installed, lockfile-pinned package directly without bunx discovery.
BIOME="${ROOT}/node_modules/@biomejs/biome/bin/biome"
[[ -f "$BIOME" ]] || { echo "FAIL: missing local Biome; run bun install" >&2; exit 1; }

PASS=0
FAIL=0
# Last biome stdout+stderr. assert_biome writes it; callers inspect $BIOME_OUT.
BIOME_OUT=""

fail() {
  echo "FAIL: $1" >&2
  FAIL=$((FAIL + 1))
}

pass() {
  echo "PASS: $1"
  PASS=$((PASS + 1))
}

assert_biome() {
  local name="$1" expected="$2" file="$3"
  local rc=0
  BIOME_OUT="$(cd "$TMP" && node "$BIOME" check --config-path "$TMP/biome.json" "$file" 2>&1)" || rc=$?
  if [[ "$rc" -eq "$expected" ]]; then
    pass "$name"
  else
    fail "$name (expected rc=$expected, got rc=$rc)"
    echo "$BIOME_OUT" >&2
  fi
}

TMP="$(mktemp -d -t cp-biome-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

# These plants test global rules; the full root lint still runs first.
# A future path-, project-, VCS-, import- or extends-sensitive oracle must
# restore the actual context it needs instead of relying on this snapshot.
cp "$CFG" "$TMP/biome.json"
cp "$ROOT/.gitignore" "$TMP/.gitignore"

# Config contract. A raised threshold or a warn/info demotion fails here,
# even if a later plant happens to sit under the new cap.
if bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" run - "$CFG" <<'TS'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const { linter: { rules } } = JSON.parse(decoder.decode(await Bun.file(process.argv[2]).bytes()))
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return Boolean(value)
}
if (!isRecord(rules) || (Object.hasOwn(rules, 'suspicious') && !isRecord(rules.suspicious))) {
  throw new Error('Biome rules and suspicious group must be objects')
}
const anyLevel = isRecord(rules.suspicious) ? rules.suspicious.noExplicitAny : undefined
const { complexity, nursery } = rules
const errors: string[] = []
const show = (value: unknown) => JSON.stringify(value) ?? 'undefined'
if (anyLevel !== 'error') errors.push(`noExplicitAny is ${show(anyLevel)}, want error`)
if (!isRecord(complexity) || complexity.preset !== 'all') {
  errors.push(`complexity group is not preset all: ${show(complexity)}`)
} else {
  const cog = complexity.noExcessiveCognitiveComplexity
  const level = isRecord(cog) ? cog.level : cog
  if (level !== 'error') errors.push(`noExcessiveCognitiveComplexity level is ${show(level)}, want error`)
  const options = isRecord(cog) ? cog.options : undefined
  if (pyTruthy(options) && !isRecord(options)) throw new Error('Complexity options must be an object')
  const cap = isRecord(options) ? options.maxAllowedComplexity : undefined
  if (cap != null && cap !== 15) errors.push(`maxAllowedComplexity is ${show(cap)}, want default 15 (not raised)`)
  if (complexity.noVoid !== 'off') errors.push('noVoid must stay off: void is the floating-promise marker')
  if (complexity.useMaxParams !== 'off') errors.push('useMaxParams must stay off: isolation coordinates exceed a 4-cap')
}
if (nursery != null) errors.push(`nursery must stay unset (noise not tenable), got ${show(nursery)}`)
if (errors.length > 0) {
  console.error(`FAIL: biome.json contract\n  ${errors.join('\n  ')}`)
  process.exit(1)
}
TS
then
  pass "biome.json contract"
else
  fail "biome.json contract"
fi

cat >"$TMP/any.ts" <<'EOF'
export const x: any = 1
EOF
cat >"$TMP/any-ignored.ts" <<'EOF'
// biome-ignore lint/suspicious/noExplicitAny: fixture duck-type — DEBT:demo-any
export const x: any = 1
EOF
# 16 sequential ifs → cognitive complexity 16, one over the default cap.
{
  echo 'export function hot(n: number): number {'
  for i in $(seq 0 15); do
    echo "  if (n === $i) return $i"
  done
  echo '  return -1'
  echo '}'
} >"$TMP/hot.ts"
cat >"$TMP/void.ts" <<'EOF'
export function discard(p: Promise<unknown>): void {
  void p
}
EOF
cat >"$TMP/params.ts" <<'EOF'
export function coords(a: number, b: number, c: number, d: number, e: number): number {
  return a + b + c + d + e
}
EOF

echo "== CP-BIOME plants =="
assert_biome "unignored any is an error without --error-on-warnings" 1 "$TMP/any.ts"
if [[ "$BIOME_OUT" == *"lint/suspicious/noExplicitAny"* ]]; then
  pass "any diagnostic category"
else
  fail "any diagnostic category"
  echo "$BIOME_OUT" >&2
fi

assert_biome "DEBT-ignored any stays silent" 0 "$TMP/any-ignored.ts"

assert_biome "cognitive complexity 16 is an error" 1 "$TMP/hot.ts"
if [[ "$BIOME_OUT" == *"lint/complexity/noExcessiveCognitiveComplexity"* ]]; then
  pass "complexity diagnostic category"
else
  fail "complexity diagnostic category"
  echo "$BIOME_OUT" >&2
fi

assert_biome "void floating-promise marker is allowed" 0 "$TMP/void.ts"
if [[ "$BIOME_OUT" == *"lint/complexity/noVoid"* ]]; then
  fail "noVoid fired on the floating-promise marker"
else
  pass "noVoid stays off"
fi

assert_biome "5 isolation-style params are allowed" 0 "$TMP/params.ts"
if [[ "$BIOME_OUT" == *"lint/complexity/useMaxParams"* ]]; then
  fail "useMaxParams fired"
else
  pass "useMaxParams stays off"
fi

echo "== CP-BIOME summary: $PASS pass, $FAIL fail =="
[[ "$FAIL" -eq 0 ]]
