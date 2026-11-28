#!/usr/bin/env bash
# Finish a whole village with run-village-anyror.mjs, one session at a time, over days.
#
#   packages/captcha/runners/village-loop.sh                                  # Bhalej
#   packages/captcha/runners/village-loop.sh --district=15 --taluka=03 --village=029 --name=Bharoda
#
# Every argument is passed straight to the runner. Each session fetches up to --max surveys
# (default 300), then the loop sleeps a random 15–25 minutes and starts the next one.
#
# It stops:
#   - when the state file says nothing remains (pending + retryable failures = 0);
#   - on exit code 3 (WAF block page) — for good. It never retries into a block; wait it out and
#     start the loop again by hand;
#   - after 3 sessions in a row that end non-zero without moving `remaining` (something is broken).
#
# Replacing a running loop: kill the old loop's bash process only, then start the new one. If a
# runner for the same village is still mid-session (its --name, default Bhalej), the new loop waits
# for it to exit, then pauses 15–25 minutes before its own first session, so there are never two
# Chromes on one profile. If that in-flight session ended on the WAF block page, the loop stops
# with exit 3 like any other block. A second loop for a village that already has a live loop exits
# at once (flock).
#
# Run detached so it survives the shell (headed Chrome needs the desktop's DISPLAY):
#   setsid nohup packages/captcha/runners/village-loop.sh >/dev/null 2>&1 &
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUNNER="$ROOT/packages/captcha/runners/run-village-anyror.mjs"

NAME=Bhalej
ONCE=0
ARGS=()
has_max=0
for a in "$@"; do
  case "$a" in
    --once) ONCE=1 ;;
    --name=*) NAME="${a#--name=}"; ARGS+=("$a") ;;
    --max=*) has_max=1; ARGS+=("$a") ;;
    *) ARGS+=("$a") ;;
  esac
done
[ "$has_max" = 1 ] || ARGS+=(--max=300)

mkdir -p "$ROOT/output/_village-state"
LOG="$ROOT/output/village-loop-$NAME.log"
STATE="$ROOT/output/_village-state/$NAME.json"
LOCK="$ROOT/output/_village-state/$NAME.loop.lock"
SURVEY_LOG="$ROOT/output/village-anyror-$NAME.log"

log() { printf '%s [loop %s] %s\n' "$(date -Is)" "$NAME" "$*" >>"$LOG"; }

remaining() {
  node -e 'try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(s.summary?.remaining ?? -1); } catch { console.log(-1); }' "$STATE"
}
# --name of a process (default Bhalej, as in the runner), read from its command line.
name_of() {
  local n
  n="$(tr '\0' '\n' <"/proc/$1/cmdline" 2>/dev/null | sed -n 's/^--name=//p' | tail -n 1)"
  echo "${n:-Bhalej}"
}
runners_for_village() {   # live run-village-anyror.mjs processes for this village
  local p
  for p in $(pgrep -f '^node [^ ]*run-village-anyror\.mjs'); do [ "$(name_of "$p")" = "$NAME" ] && echo "$p"; done
}
mine() {                  # is $1 this loop or one of its subshells (same command line)?
  local q="$1" i
  for i in 1 2 3 4 5; do
    [ "$q" = "$$" ] && return 0
    q="$(awk '{print $4}' "/proc/$q/stat" 2>/dev/null)"
    [ -n "$q" ] && [ "$q" != 0 ] || return 1
  done
  return 1
}
other_loops() {           # live village-loop.sh processes for this village, other than this one
  local p
  for p in $(pgrep -f '^bash [^ ]*village-loop\.sh'); do mine "$p" || { [ "$(name_of "$p")" = "$NAME" ] && echo "$p"; }; done
}
pause() {
  local p=$(( (15 + RANDOM % 11) * 60 ))
  log "sleeping $((p / 60)) min"
  sleep "$p" 9>&-   # a killed loop must not leave its sleep holding the lock
}

# One loop per village: a second one would share the Chrome profile and double the pace.
exec 9>"$LOCK"
waited=0
if ! flock -n 9; then
  if [ -n "$(other_loops)" ]; then log "another loop already holds $LOCK — exiting"; exit 1; fi
  # No loop alive: the lock is held by a runner a killed loop left behind (it inherited the fd).
  log "lock held by an in-flight runner of a previous loop (pid $(runners_for_village | tr '\n' ' ')) — waiting for it to exit"
  waited=1
  flock 9
fi
if [ -n "$(runners_for_village)" ]; then
  log "a $NAME runner is still running (pid $(runners_for_village | tr '\n' ' ')) — waiting for it to exit before the first session"
  waited=1
  while [ -n "$(runners_for_village)" ]; do sleep 30; done
fi

log "started (pid $$), args: ${ARGS[*]}"
if [ "$waited" = 1 ]; then
  log "in-flight session finished — remaining $(remaining)"
  if [ "$(tail -n 1 "$SURVEY_LOG" 2>/dev/null | cut -f4)" = waf-block ]; then
    log "WAF block page (in-flight session) — stopping the loop. Not retrying; restart by hand after a long wait."
    exit 3
  fi
  if [ "$(remaining)" = 0 ]; then log "nothing remaining — village finished."; exit 0; fi
  [ "$ONCE" = 1 ] || pause
fi

stuck=0
while :; do
  before=$(remaining)
  log "session start — remaining $before"
  node "$RUNNER" "${ARGS[@]}" >>"$LOG" 2>&1 9>&-   # 9>&-: the runner must not hold the loop's lock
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
  if [ "$ONCE" = 1 ]; then
    exit "$code"
  fi
  if [ "$code" -ne 0 ] && [ "$after" = "$before" ]; then
    stuck=$((stuck + 1))
    if [ "$stuck" -ge 3 ]; then log "3 failing sessions in a row with no progress — stopping."; exit "$code"; fi
  else
    stuck=0
  fi

  pause
done
