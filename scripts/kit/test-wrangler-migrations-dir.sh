#!/usr/bin/env bash
# CP-KIT-SCHEMA — self-test for scripts/kit/check-wrangler-migrations-dir.sh
#
# Exit 0 only if the fixture matrix passes. The live tree is the business of
# `wrangler-migrations:check`, in `validate:full`: that lane builds and tests in the checkout
# while this self-test runs beside it, and a walk from here would meet folders that come and go.
set -euo pipefail
# shellcheck source=lib/hermetic-git.sh
source "$(cd "$(dirname "$0")" && pwd -P)/lib/hermetic-git.sh"

ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
SCRIPT="${ROOT}/scripts/kit/check-wrangler-migrations-dir.sh"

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
  local expect_tag="${4:-}"
  local got=0
  local out
  set +e
  out="$(WRANGLER_MIG_ROOT="${tree}" bash "${SCRIPT}" 2>&1)"
  got=$?
  set -e
  if [[ "${got}" -ne "${expect}" ]]; then
    echo "  FAIL: ${name} expected exit ${expect}, got ${got}" >&2
    echo "    out: $(echo "${out}" | tr '\n' ' ')" >&2
    FAIL=$((FAIL + 1))
    return
  fi
  if [[ -n "${expect_tag}" ]] && ! grep -Fq "${expect_tag}" <<<"${out}"; then
    echo "  FAIL: ${name} expected output to contain '${expect_tag}'" >&2
    echo "    out: $(echo "${out}" | tr '\n' ' ')" >&2
    FAIL=$((FAIL + 1))
    return
  fi
  # Success must prove a scan ran (not OK (0 wrangler files, …)).
  if [[ "${expect}" -eq 0 ]] && ! grep -Eq '[1-9][0-9]* wrangler files' <<<"${out}"; then
    echo "  FAIL: ${name} success output must report ≥1 wrangler file" >&2
    echo "    out: $(echo "${out}" | tr '\n' ' ')" >&2
    FAIL=$((FAIL + 1))
    return
  fi
  echo "  PASS: ${name} (exit ${got})"
  PASS=$((PASS + 1))
}

echo "== CP-KIT-SCHEMA wrangler migrations_dir =="
TMP="$(mktemp -d -t cp-wrangler-mig-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

# --- fixture: app migrations_dir is relative local ---
OK_TREE="${TMP}/ok"
mkdir -p "${OK_TREE}/packages/auth/migrations" "${OK_TREE}/apps/foo-api/migrations"
cat >"${OK_TREE}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
database_name = "foo"
migrations_dir = "migrations"
EOF
assert_exit "app-local migrations_dir → 0" 0 "${OK_TREE}" "check-wrangler-migrations-dir: OK"

# --- fixture: a config under `.tmp/` is read like any other, git-ignored and untracked or not ---
# Wrangler can be redirected to a generated config (`.wrangler/deploy/config.json`), so the walk
# cannot tell scratch space from a deploy input. Self-tests keep their fixtures out of the
# checkout instead.
SCRATCH="${TMP}/scratch"
mkdir -p "${SCRATCH}/packages/auth/migrations" "${SCRATCH}/apps/foo-api/migrations" \
  "${SCRATCH}/apps/foo-api/.tmp"
git init -q "${SCRATCH}"
echo '.tmp/' >"${SCRATCH}/.gitignore"
cp "${OK_TREE}/apps/foo-api/wrangler.toml" "${SCRATCH}/apps/foo-api/wrangler.toml"
cat >"${SCRATCH}/apps/foo-api/.tmp/wrangler.toml" <<'EOF'
name = "generated"
[[d1_databases]]
binding = "DB"
migrations_dir = "../../../packages/auth/migrations"
EOF
git -C "${SCRATCH}" add .gitignore apps/foo-api/wrangler.toml
assert_exit "git-ignored config under .tmp/ → 1" 1 "${SCRATCH}" \
  "packages/*/migrations are not the apply path"

# --- fixture: TOML points at packages/auth/migrations ---
BAD_TOML="${TMP}/bad-toml"
mkdir -p "${BAD_TOML}/packages/auth/migrations" "${BAD_TOML}/apps/foo-api"
cat >"${BAD_TOML}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "../../packages/auth/migrations"
EOF
assert_exit "toml packages/auth/migrations → 1" 1 "${BAD_TOML}" "packages/*/migrations are not the apply path"

# --- fixture: JSONC points at packages ---
BAD_JSON="${TMP}/bad-json"
mkdir -p "${BAD_JSON}/packages/auth/migrations" "${BAD_JSON}/apps/foo-api"
cat >"${BAD_JSON}/apps/foo-api/wrangler.jsonc" <<'EOF'
{
  "name": "foo-api",
  "d1_databases": [
    { "binding": "DB", "migrations_dir": "../../packages/auth/migrations" }
  ]
}
EOF
assert_exit "jsonc packages/auth/migrations → 1" 1 "${BAD_JSON}" "packages/*/migrations are not the apply path"

# --- fixture: wrangler.json (not only jsonc) ---
BAD_JSON_PLAIN="${TMP}/bad-json-plain"
mkdir -p "${BAD_JSON_PLAIN}/packages/auth/migrations" "${BAD_JSON_PLAIN}/apps/foo-api"
cat >"${BAD_JSON_PLAIN}/apps/foo-api/wrangler.json" <<'EOF'
{
  "name": "foo-api",
  "d1_databases": [
    { "binding": "DB", "migrations_dir": "../../packages/auth/migrations" }
  ]
}
EOF
assert_exit "json packages/auth/migrations → 1" 1 "${BAD_JSON_PLAIN}" "packages/*/migrations are not the apply path"

# --- fixture: wrangler file under packages/ (default ./migrations) ---
BAD_PKG="${TMP}/bad-pkg"
mkdir -p "${BAD_PKG}/packages/auth/migrations"
cat >"${BAD_PKG}/packages/auth/wrangler.toml" <<'EOF'
name = "auth-sketch"
[[d1_databases]]
binding = "DB"
EOF
assert_exit "wrangler under packages/ → 1" 1 "${BAD_PKG}" "wrangler config lives under packages/"

# --- fixture: env.production block also scanned ---
BAD_ENV="${TMP}/bad-env"
mkdir -p "${BAD_ENV}/packages/flows/migrations" "${BAD_ENV}/apps/foo-api/migrations"
cat >"${BAD_ENV}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "migrations"

[[env.production.d1_databases]]
binding = "DB"
migrations_dir = "../../packages/flows/migrations"
EOF
assert_exit "env.production sketch dir → 1" 1 "${BAD_ENV}" "packages/*/migrations are not the apply path"

# --- fixture: product clone extra wrangler files (web + second API) ---
PROD="${TMP}/prod"
mkdir -p "${PROD}/packages/auth" \
  "${PROD}/apps/example-api/migrations" "${PROD}/apps/lgu-api/migrations" \
  "${PROD}/apps/example-web" "${PROD}/apps/lgu-web"
for api in example-api lgu-api; do
  cat >"${PROD}/apps/${api}/wrangler.toml" <<EOF
name = "${api}"
[[d1_databases]]
binding = "DB"
migrations_dir = "migrations"
[[env.production.d1_databases]]
binding = "DB"
migrations_dir = "migrations"
EOF
done
echo 'name = "web"' >"${PROD}/apps/example-web/wrangler.toml"
echo 'name = "web"' >"${PROD}/apps/lgu-web/wrangler.toml"
assert_exit "product extra wrangler files → 0" 0 "${PROD}" "OK (4 wrangler files"

# Extra files must not disable sketch fail-closed (LGU-shaped tree).
PROD_SKETCH="${TMP}/prod-sketch"
mkdir -p "${PROD_SKETCH}/packages/auth/migrations" \
  "${PROD_SKETCH}/apps/example-api/migrations" "${PROD_SKETCH}/apps/lgu-api" \
  "${PROD_SKETCH}/apps/example-web" "${PROD_SKETCH}/apps/lgu-web"
cat >"${PROD_SKETCH}/apps/example-api/wrangler.toml" <<'EOF'
name = "example-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "migrations"
EOF
cat >"${PROD_SKETCH}/apps/lgu-api/wrangler.toml" <<'EOF'
name = "lgu-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "../../packages/auth/migrations"
EOF
echo 'name = "web"' >"${PROD_SKETCH}/apps/example-web/wrangler.toml"
echo 'name = "web"' >"${PROD_SKETCH}/apps/lgu-web/wrangler.toml"
assert_exit "product tree sketch dir → 1" 1 "${PROD_SKETCH}" "packages/*/migrations are not the apply path"

# --- fixture: split-line JSONC migrations_dir (same-line grep used to miss this) ---
SPLIT_JSON="${TMP}/split-json"
mkdir -p "${SPLIT_JSON}/packages/auth/migrations" "${SPLIT_JSON}/apps/foo-api"
cat >"${SPLIT_JSON}/apps/foo-api/wrangler.jsonc" <<'EOF'
{
  "name": "foo-api",
  "d1_databases": [
    {
      "binding": "DB",
      "migrations_dir":
        "../../packages/auth/migrations"
    }
  ]
}
EOF
assert_exit "split-line jsonc packages/auth/migrations → 1" 1 "${SPLIT_JSON}" "packages/*/migrations are not the apply path"

# --- fixture: unparseable wrangler file ---
BAD_PARSE="${TMP}/bad-parse"
mkdir -p "${BAD_PARSE}/packages/auth" "${BAD_PARSE}/apps/foo-api"
cat >"${BAD_PARSE}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
this is not [ valid toml {{{
EOF
assert_exit "unparseable wrangler.toml → 1" 1 "${BAD_PARSE}" "unparseable"

# --- fixture: omitted migrations_dir defaults to ./migrations (symlink → packages/) ---
OMIT_SYMLINK="${TMP}/omit-symlink"
mkdir -p "${OMIT_SYMLINK}/packages/auth/migrations" "${OMIT_SYMLINK}/apps/foo-api"
ln -s ../../packages/auth/migrations "${OMIT_SYMLINK}/apps/foo-api/migrations"
cat >"${OMIT_SYMLINK}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
database_name = "foo"
EOF
assert_exit "omitted migrations_dir symlink to packages/ → 1" 1 "${OMIT_SYMLINK}" "packages/*/migrations are not the apply path"

# Resolve symlinks before `..`, even when the remaining target does not exist.
SYMLINK_PARENT="${TMP}/symlink-parent"
mkdir -p "${SYMLINK_PARENT}/packages/auth" "${SYMLINK_PARENT}/apps/foo-api"
ln -s ../../packages/auth "${SYMLINK_PARENT}/apps/foo-api/link"
cat >"${SYMLINK_PARENT}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "link/../missing/migrations"
EOF
assert_exit "symlink then parent and missing target → 1" 1 "${SYMLINK_PARENT}" "packages/*/migrations are not the apply path"

MISSING_PARENT="${TMP}/missing-parent"
mkdir -p "${MISSING_PARENT}/packages" "${MISSING_PARENT}/apps/foo-api"
cat >"${MISSING_PARENT}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "../../packages/missing/../auth/migrations"
EOF
assert_exit "missing component then parent → 1" 1 "${MISSING_PARENT}" "packages/*/migrations are not the apply path"

SAFE_MISSING="${TMP}/safe-missing"
mkdir -p "${SAFE_MISSING}/packages" "${SAFE_MISSING}/apps/foo-api"
cat >"${SAFE_MISSING}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "missing/../migrations"
EOF
assert_exit "missing local path → 0" 0 "${SAFE_MISSING}" "check-wrangler-migrations-dir: OK"

LOOP="${TMP}/symlink-loop"
mkdir -p "${LOOP}/packages" "${LOOP}/apps/foo-api"
ln -s loop "${LOOP}/apps/foo-api/loop"
cat >"${LOOP}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "loop/migrations"
EOF
assert_exit "symlink loop fails closed → 1" 1 "${LOOP}" "cannot resolve migrations_dir"

# --- fixture: omitted migrations_dir with a real local apps/<api>/migrations ---
OMIT_LOCAL="${TMP}/omit-local"
mkdir -p "${OMIT_LOCAL}/packages/auth" "${OMIT_LOCAL}/apps/foo-api/migrations"
cat >"${OMIT_LOCAL}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
database_name = "foo"
EOF
assert_exit "omitted migrations_dir local dir → 0" 0 "${OMIT_LOCAL}" "check-wrangler-migrations-dir: OK"

# --- fixture: missing packages/ must fail (not || true) ---
NO_PKG="${TMP}/no-pkg"
mkdir -p "${NO_PKG}/apps/foo-api"
cat >"${NO_PKG}/apps/foo-api/wrangler.toml" <<'EOF'
name = "foo-api"
[[d1_databases]]
binding = "DB"
migrations_dir = "migrations"
EOF
assert_exit "missing packages/ → 1" 1 "${NO_PKG}" "missing"

# --- fixture: no wrangler config at all must fail: such a scan saw nothing ---
NO_CONFIG="${TMP}/no-config"
mkdir -p "${NO_CONFIG}/packages/auth/migrations" "${NO_CONFIG}/apps/foo-api/migrations"
assert_exit "no wrangler config → 1" 1 "${NO_CONFIG}" "no wrangler config found"

# --- the launch line of `wrangler-migrations:check` reads the tree it runs in ---
# No case here runs the scan on the checkout, so nothing else would notice an exported
# WRANGLER_MIG_ROOT that points the gate at another tree. The real package.json line runs in a
# tree whose config points at packages/, with the variable set to a clean tree.
BOUND="${TMP}/bound"
mkdir -p "${BOUND}/scripts/kit/lib"
cp -R "${BAD_TOML}/packages" "${BAD_TOML}/apps" "${BOUND}/"
cp "${SCRIPT}" "${BOUND}/scripts/kit/"
cp "${ROOT}/scripts/kit/lib/wrangler-d1.ts" "${BOUND}/scripts/kit/lib/"
bun -e '
  const fs = require("node:fs")
  const launch = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).scripts["wrangler-migrations:check"]
  fs.writeFileSync(process.argv[2], JSON.stringify({ scripts: { "wrangler-migrations:check": launch } }))
' "${ROOT}/package.json" "${BOUND}/package.json"
set +e
out="$(cd "${BOUND}" && WRANGLER_MIG_ROOT="${OK_TREE}" bun run wrangler-migrations:check 2>&1)"
got=$?
set -e
if [[ "${got}" -eq 1 ]] && grep -Fq "packages/*/migrations are not the apply path" <<<"${out}"; then
  echo "  PASS: an exported WRANGLER_MIG_ROOT cannot re-point wrangler-migrations:check"
  PASS=$((PASS + 1))
else
  echo "  FAIL: an exported WRANGLER_MIG_ROOT re-pointed wrangler-migrations:check (exit ${got})" >&2
  echo "    out: $(echo "${out}" | tr '\n' ' ')" >&2
  FAIL=$((FAIL + 1))
fi

echo "== summary: ${PASS} passed, ${FAIL} failed =="
if [[ "${FAIL}" -ne 0 ]]; then
  exit 1
fi
exit 0
