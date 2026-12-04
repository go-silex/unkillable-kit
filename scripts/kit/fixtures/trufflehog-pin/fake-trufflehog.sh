#!/usr/bin/env bash
# Fixture only: exercise real argv parsing, status propagation and Git/filesystem scan dispatch offline.
if [ -n "${THOG_FAKE_PID_LOG:-}" ]; then
  printf '%s\n' "$$" >>"$THOG_FAKE_PID_LOG"
fi
if [ -n "${THOG_FAKE_SPILL_LOG:-}" ]; then
  spill="${TMPDIR:?}/scanner-spill"
  printf '%s\n' 'scanner scratch witness' >"$spill" || exit 1
  printf '%s\n' "$spill" >>"$THOG_FAKE_SPILL_LOG" || exit 1
fi
if [ "${THOG_FAKE_PAUSE:-}" = 1 ] && [ ! -s "${THOG_FAKE_LOG:?}" ]; then
  if [ "${THOG_FAKE_GRACEFUL_QUIT:-}" = 1 ]; then
    trap 'printf "%s\n" "handled QUIT" >>"$THOG_FAKE_LOG"; exit 0' QUIT
  else
    trap 'exit 131' QUIT
  fi
  printf '%s\n' "$*" >>"$THOG_FAKE_LOG"
  IFS= read -r
  exit 1
fi
printf '%s\n' "$*" >>"${THOG_FAKE_LOG:?}"
sub="" narrowed=0 ended=0 seen=" " since=""
paths=()
for a in "$@"; do
  if [ "$ended" -eq 1 ]; then
    paths+=("$a")
    continue
  fi
  case "$a" in
    --)
      ended=1
      continue
      ;;
    --no-update | --only-verified | --fail | --json) name="${a#--}" ;;
    --config=* | --exclude-paths=* | --since-commit=* | --include-detectors=*)
      name="${a%%=*}"
      name="${name#--}"
      case "$a" in
        --since-commit=*) since="${a#*=}" ;;
      esac
      ;;
    -*)
      echo "error: unknown long flag '${a}'" >&2
      exit 1
      ;;
    git | filesystem)
      if [ -z "$sub" ]; then sub="$a"; else paths+=("$a"); fi
      continue
      ;;
    *)
      paths+=("$a")
      continue
      ;;
  esac
  case "$seen" in
    *" ${name} "*)
      echo "error: flag '${name}' cannot be repeated" >&2
      exit 1
      ;;
  esac
  seen="${seen}${name} "
  [ "$name" = include-detectors ] && narrowed=1
done
if [ -z "$sub" ]; then
  echo "error: expected command but got none" >&2
  exit 1
fi
case "$seen" in
  *" no-update "*) ;;
  *) printf '# self-updated to latest\n' >>"$0" ;;
esac
want=""
case "$seen" in
  *" only-verified "*) want=FAKE_THOG_VERIFIED ;;
  *" config "*) want=FAKE_THOG_KIT_KEY ;;
esac
if [[ "$seen" == *" only-verified "* ]]; then
  case "${THOG_FAKE_FAILURE:-}" in
    scanner)
      printf 'fixture-private-diagnostic\n' >&2
      exit 2
      ;;
    json)
      printf '{"Raw":"fixture-private-diagnostic"\n'
      exit 0
      ;;
    source)
      printf '{"level":"error","msg":"encountered errors during scan","errors":["fixture-private-diagnostic"]}\n' >&2
      exit 0
      ;;
    verification)
      printf '{"level":"error","msg":"error finding results in chunk","error":"fixture-private-diagnostic"}\n' >&2
      exit 0
      ;;
  esac
fi
if [ "$narrowed" -eq 0 ] && [ -n "$want" ] && [[ "$seen" == *" fail "* ]]; then
  if [ "$sub" = filesystem ]; then
    for p in "${paths[@]}"; do
      if [ -f "$p" ] && grep -q -e "$want" -- "$p"; then
        if [[ "$seen" == *" json "* ]]; then
          file="${p//\\/\\\\}"
          file="${file//\"/\\\"}"
          file="${file//$'\n'/\\n}"
          file="${file//$'\r'/\\r}"
          file="${file//$'\t'/\\t}"
          verified=false
          [[ "$seen" == *" only-verified "* ]] && verified=true
          printf '{"DetectorName":"FixtureDetector","Verified":%s,"SourceMetadata":{"Data":{"Filesystem":{"file":"%s","line":7}}},"Raw":"%s","RawV2":"%s-v2","Redacted":"%s-redacted","SecretParts":{"part":"%s-part"},"ExtraData":{"extra":"%s-extra"},"StructuredData":{"field":"%s-structured"}}\n' \
            "$verified" "$file" "$want" "$want" "$want" "$want" "$want" "$want"
        else
          printf 'Raw result: %s\n' "$want"
        fi
        printf '{"level":"info-0","msg":"fixture scanner diagnostic","value":"%s"}\n' "$want" >&2
        exit 183
      fi
    done
  elif [ "$sub" = git ]; then
    repo=""
    for p in "${paths[@]}"; do
      case "$p" in
        file://*) repo="${p#file://}" ;;
      esac
    done
    if [ -n "$repo" ]; then
      # Date-ordered full-history walk; --since-commit is a stop marker (Roxabi/roxabi-boilerplate-cf#284).
      while IFS= read -r c; do
        [ -n "$c" ] || continue
        if [ -n "$since" ] && [ "$c" = "$since" ]; then
          break
        fi
        patch="$(git -C "$repo" show --cc --format= "$c")" || exit 1
        if printf '%s\n' "$patch" | grep -q -e "$want" --; then
          exit 183
        fi
      done < <(git -C "$repo" log --format=%H --full-history --date-order)
    fi
  fi
fi
exit 0
