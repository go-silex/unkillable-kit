#!/usr/bin/env bash
# Push only from the evaluated staging tip and current promoted source.
set -euo pipefail
: "${STAGING:?Expected staging tip is required}"
: "${SHA:?Push commit is required}"
: "${SOURCE:?Promoted deploy/main commit is required}"
export STAGING SHA SOURCE

hooks="$(mktemp -d)"
trap 'rm -rf "$hooks"' EXIT
cat >"$hooks/pre-push" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if ! read -r _local_ref local_oid remote_ref remote_oid ||
  [[ "$remote_ref" != refs/heads/staging || "$local_oid" != "$SHA" || "$remote_oid" != "$STAGING" || ! "$remote_oid" =~ [1-9a-f] ]] ||
  read -r _extra; then
  printf '%s\n' 'staging changed or was deleted after evaluation; nothing written. Re-run the latest Staging pin for the current promotion, if any.' >&2
  exit 1
fi

source_ref=refs/heads/deploy/main
# Git passes the push's -c authentication options to hooks via GIT_CONFIG_PARAMETERS.
if ! advertised="$(git ls-remote --exit-code --refs origin "$source_ref")"; then
  printf '%s\n' 'Cannot verify the current deploy/main tip; nothing written.' >&2
  exit 1
fi
# ls-remote patterns also match suffixes. Require exactly one exact ref.
matches=0
tip=
while IFS=$'\t' read -r oid ref; do
  if [[ "$ref" == "$source_ref" ]]; then
    matches=$((matches + 1))
    tip="$oid"
  fi
done <<<"$advertised"
if [[ "$matches" != 1 ]]; then
  printf '%s\n' 'Cannot identify a unique deploy/main tip; nothing written.' >&2
  exit 1
fi
if [[ "$tip" != "$SOURCE" ]]; then
  printf '%s\n' 'deploy/main changed after evaluation; nothing written. A gate promotion of the current tip runs its own pin.' >&2
  exit 1
fi
EOF
chmod +x "$hooks/pre-push"
# The hook compares the expected OID with the push conversation's advertised old OID.
# Receive-pack then checks that old OID atomically when updating the ref.
git "$@" -c "core.hooksPath=$hooks" push origin "${SHA}:refs/heads/staging"
