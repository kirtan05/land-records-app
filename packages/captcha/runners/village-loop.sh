#!/usr/bin/env bash
# Finish a whole village with run-village-anyror.mjs, one session at a time, over days.
#
#   packages/captcha/runners/village-loop.sh                                  # Bhalej
#   packages/captcha/runners/village-loop.sh --district=15 --taluka=03 --village=029 --name=Bharoda
#
# Every argument is passed straight to the runner. Each session fetches up to --max surveys
# (default 300), then the loop sleeps a random 45–75 minutes and starts the next one.
#
# It stops:
#   - when the state file says nothing remains (pending + retryable failures = 0);
#   - on exit code 3 (WAF block page) — for good. It never retries into a block; wait it out and
#     start the loop again by hand;
#   - after 3 sessions in a row that end non-zero without moving `remaining` (something is broken).
#
# Run detached so it survives the shell (headed Chrome needs the desktop's DISPLAY):
#   setsid nohup packages/captcha/runners/village-loop.sh >/dev/null 2>&1 &
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUNNER="$ROOT/packages/captcha/runners/run-village-anyror.mjs"

NAME=Bhalej
for a in "$@"; do case "$a" in --name=*) NAME="${a#--name=}" ;; esac; done
has_max=0
for a in "$@"; do case "$a" in --max=*) has_max=1 ;; esac; done
ARGS=("$@")
[ "$has_max" = 1 ] || ARGS+=(--max=300)

mkdir -p "$ROOT/output/_village-state"
LOG="$ROOT/output/village-loop-$NAME.log"
STATE="$ROOT/output/_village-state/$NAME.json"
LOCK="$ROOT/output/_village-state/$NAME.loop.lock"

log() { printf '%s [loop %s] %s\n' "$(date -Is)" "$NAME" "$*" >>"$LOG"; }

# One loop per village: a second one would share the Chrome profile and double the pace.
exec 9>"$LOCK"
if ! flock -n 9; then log "another loop already holds $LOCK — exiting"; exit 1; fi

remaining() {
  node -e 'try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(s.summary?.remaining ?? -1); } catch { console.log(-1); }' "$STATE"
}

log "started (pid $$), args: ${ARGS[*]}"
stuck=0
while :; do
  before=$(remaining)
  log "session start — remaining $before"
  node "$RUNNER" "${ARGS[@]}" >>"$LOG" 2>&1
  code=$?
  after=$(remaining)
  log "session exit $code — remaining $after"

  if [ "$code" -eq 3 ]; then
    log "WAF block page — stopping the loop. Not retrying; restart by hand after a long wait."
    exit 3
  fi
  if [ "$after" = 0 ]; then
    log "nothing remaining — village finished."
    exit 0
  fi
  if [ "$code" -ne 0 ] && [ "$after" = "$before" ]; then
    stuck=$((stuck + 1))
    if [ "$stuck" -ge 3 ]; then log "3 failing sessions in a row with no progress — stopping."; exit "$code"; fi
  else
    stuck=0
  fi

  pause=$(( (45 + RANDOM % 31) * 60 ))
  log "sleeping $((pause / 60)) min"
  sleep "$pause"
done
