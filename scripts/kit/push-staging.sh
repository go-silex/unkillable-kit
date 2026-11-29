#!/usr/bin/env bash
# Push only from the advertised staging tip evaluated by pin-staging.ts.
set -euo pipefail
: "${STAGING:?Expected staging tip is required}"
: "${SHA:?Push commit is required}"
export STAGING SHA

hooks="$(mktemp -d)"
trap 'rm -rf "$hooks"' EXIT
cat >"$hooks/pre-push" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if read -r _local_ref local_oid remote_ref remote_oid &&
  [[ "$remote_ref" == refs/heads/staging && "$local_oid" == "$SHA" && "$remote_oid" == "$STAGING" && "$remote_oid" =~ [1-9a-f] ]] &&
  ! read -r _extra; then
  exit 0
fi
printf '%s\n' 'staging changed or was deleted after evaluation; refusing to push. Rerun the promotion run to reconcile.' >&2
exit 1
EOF
chmod +x "$hooks/pre-push"
# The hook compares the expected OID with the push conversation's advertised old OID.
# Receive-pack then checks that old OID atomically when updating the ref.
git "$@" -c "core.hooksPath=$hooks" push origin "${SHA}:refs/heads/staging"
