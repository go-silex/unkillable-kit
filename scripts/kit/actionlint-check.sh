#!/usr/bin/env bash
# Keep this process boundary in Bash (go-silex/unkillable-kit#463).
# Bun can collect a child killed between vfork and setsid before dispatching its own
# signal callback, or lose a queued callback during cleanup. Bash traps decide the
# wrapper status independently of the Bun worker's result. The worker owns staging;
# the supervisor waits for it and removes the download workspace before exiting.
set -u

bun=$1
shift
here=${BASH_SOURCE[0]%/*}
worker=
pending=
interrupted=0
generation=0
finishing=0
status=1

relay() {
  if [[ -n $worker ]]; then
    # The worker may have finished, or not yet entered its own group.
    kill -s "$1" -- "-$worker" 2>/dev/null || kill -s "$1" "$worker" 2>/dev/null || :
  else
    pending=$1
  fi
}

# Invoked by the signal traps below.
# shellcheck disable=SC2317
interrupt() {
  generation=$((generation + 1))
  if (( interrupted == 0 )); then interrupted=$2; fi
  if (( finishing && interrupted )); then exit "$interrupted"; fi
  relay "$1"
}

trap 'interrupt HUP 129' HUP
trap 'interrupt INT 130' INT
trap 'interrupt TERM 143' TERM
trap 'interrupt PIPE 141' PIPE
trap 'interrupt QUIT 0' QUIT

# Do not let a group interruption kill mktemp between creation and reporting the path.
if workspace=$(trap '' HUP INT TERM PIPE QUIT; exec mktemp -d "${TMPDIR:-/tmp}/actionlint-pin.XXXXXXXXXX"); then
  if (( interrupted == 0 )); then
    set -m
    "$bun" --no-env-file "--config=$here/../../config/kit/bunfig.gates.toml" --no-install \
      "$here/actionlint-check.ts" "$workspace" "$@" &
    worker=$!
    set +m
    if [[ -n $pending ]]; then relay "$pending"; fi
    while :; do
      before=$generation
      if wait "$worker"; then
        status=0
      else
        status=$?
      fi
      # A trap can interrupt wait without reaping the worker. Wait again in that case.
      if (( before == generation )); then break; fi
    done
    worker=
  fi

  while :; do
    if (trap '' HUP INT TERM PIPE QUIT; exec rm -rf -- "$workspace"); then
      cleaned=0
    else
      cleaned=$?
    fi
    # A signal can kill the cleanup process before it installs its ignores.
    if (( cleaned < 128 )); then break; fi
  done
  if (( status == 0 && cleaned != 0 )); then status=$cleaned; fi
fi

finishing=1
if (( interrupted )); then exit "$interrupted"; fi
exit "$status"
