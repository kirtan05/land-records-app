#!/usr/bin/env bash
# Overnight supervisor for the whole-village runs. Every 5 minutes it checks the AnyRoR loop and the
# iRCMS runner, restarts them after a WAF block (3 h wait, max 2 restarts per village per night) and
# moves each portal on to the next village in its queue when one finishes.
#
#   setsid nohup packages/captcha/runners/village-watchdog.sh >/dev/null 2>&1 &    # run for real
#   packages/captcha/runners/village-watchdog.sh --dry                              # one check, print only
#
# Queues (codes in data/catalog/village-codes.json):  Bhalej -> Valetva -> Chunel, on both portals.
# Rules: at most one AnyRoR session and one iRCMS run at a time (liveness is checked with pgrep, not
# with remembered PIDs, so runs started by hand count). It never kills anything. It never retries
# inside a block: exit 3 -> wait 3 h -> same village again (resumes from its state file) -> a third
# block in one night halts that portal until a human looks. Log: output/village-watchdog.log.
#
# WD_OUT=<dir> points it at a different output/ tree and WD_NOPGREP=1 pretends nothing is running;
# both exist only to test the decisions with --dry against fake state.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
OUT="${WD_OUT:-$ROOT/output}"
RUN="$ROOT/packages/captcha/runners"
CODES="$ROOT/data/catalog/village-codes.json"
CASCADE="$ROOT/apps/android/app/src/main/assets/cascade"
W="$OUT/_village-state/watchdog"
LOGF="$OUT/village-watchdog.log"
INTERVAL=300
WAF_WAIT=10800       # 3 h
CRASH_WAIT=1800      # 30 min before restarting a run that died for another reason
MAX_RESTARTS=2
DRY=0
[ "${1:-}" = "--dry" ] && DRY=1

IRCMS_QUEUE=(Bhalej Valetva Chunel)
ANYROR_QUEUE=(Bhalej Valetva Chunel)

NIGHT() { date -d '-12 hours' +%F; }   # one "night" = until noon next day
now() { date +%s; }

log() {
  local line; line="$(date -Is) [watchdog] $*"
  if [ "$DRY" = 1 ]; then echo "$line"; else echo "$line" >>"$LOGF"; fi
}
# Anything that changes the world goes through mut: in --dry it is printed, never run.
mut() { if [ "$DRY" = 1 ]; then echo "  [dry] would run: $*"; else "$@"; fi; }
setf() { local f="$1"; shift; if [ "$DRY" = 1 ]; then echo "  [dry] would write $f: $*"; else echo "$*" >"$f"; fi; }

# name -> "DISTRICT|Taluka|dc|tc|vc"; empty if not in village-codes.json
codes_of() {
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const v = j.villages.find((x) => x.name === process.argv[2]);
    if (v) console.log([v.district, v.taluka, v.codes.district, v.codes.taluka, v.codes.village].join("|"));
  ' "$CODES" "$1" 2>/dev/null
}
# The dropdown text iRCMS will show, from the live-scraped cascade, so the log says what we resolved.
dropdown_of() {  # name dc tc vc
  node -e '
    const [name, dc, tc, vc] = process.argv.slice(1);
    const fs = require("fs"), dir = process.argv[5];
    const f = fs.readdirSync(dir).filter((x) => /^(\w+_)?\d+\.json$/.test(x)).find((x) => JSON.parse(fs.readFileSync(dir + "/" + x, "utf8")).district?.code === dc);
    if (!f) { console.log("district " + dc + " not in cascade files"); process.exit(); }
    const d = JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"));
    const t = d.talukas.find((x) => x.code === tc);
    const v = t && t.villages.find((x) => x.code === vc);
    console.log(t && v ? `"${d.district.en} : ${d.district.gu}" / "${t.en} : ${t.gu}" / "${v.en} : ${v.gu}"` : "UNRESOLVED taluka " + tc + " village " + vc);
  ' "$@" "$CASCADE" 2>/dev/null
}

alive_ircms()  { [ "${WD_NOPGREP:-0}" = 1 ] && return 1; pgrep -f '^(node|bash) (-c node )?[^ ]*run-village-ircms\.mjs' | tr '\n' ' ' | grep . ; }
alive_anyror() { [ "${WD_NOPGREP:-0}" = 1 ] && return 1; pgrep -f '^(node|bash) (-c )?(node )?[^ ]*(village-loop\.sh|run-village-anyror\.mjs)' | tr '\n' ' ' | grep . ; }

mtime() { stat -c %Y "$1" 2>/dev/null || now; }
count_of() { cat "$1" 2>/dev/null || echo 0; }

# ---- per-portal facts ----
ircms_log()   { echo "$OUT/village-ircms-$1.log"; }
anyror_loop() { echo "$OUT/village-loop-$1.log"; }
anyror_remaining() {
  node -e 'try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(s.summary?.remaining ?? -1); } catch { console.log(-1); }' "$OUT/_village-state/$1.json"
}
has_run() {
  [ -e "$W/$1.$2.started" ] && return 0
  if [ "$1" = ircms ]; then [ -e "$(ircms_log "$2")" ]; else [ -e "$(anyror_loop "$2")" ] || [ -e "$OUT/_village-state/$2.json" ]; fi
}
# exit code of the last run of this village: wrapper's code file if we started it, else read the log
outcome() {
  local sys="$1" v="$2" cf="$W/$1.$2.code"
  if [ -e "$cf" ]; then cat "$cf"; return; fi
  if [ "$sys" = ircms ]; then
    local t; t="$(tail -n 30 "$(ircms_log "$v")" 2>/dev/null)"
    if grep -q 'WAF BLOCK' <<<"$t"; then echo 3; elif grep -q 'VILLAGE RUNNER DONE' <<<"$t"; then echo 0; else echo 255; fi
  else
    local l; l="$(grep "\[loop $v\]" "$(anyror_loop "$v")" 2>/dev/null | tail -n 1)"
    if grep -q 'WAF block page' <<<"$l"; then echo 3; elif grep -q 'village finished' <<<"$l"; then echo 0
    elif grep -q 'stopping' <<<"$l"; then echo 1; else echo 255; fi
  fi
}
exit_time() {  # when the run ended, best guess
  local cf="$W/$1.$2.code"
  if [ -e "$cf" ]; then mtime "$cf"; elif [ "$1" = ircms ]; then mtime "$(ircms_log "$2")"; else mtime "$(anyror_loop "$2")"; fi
}
finished() {
  if [ "$1" = anyror ]; then [ "$(anyror_remaining "$2")" = 0 ]; else [ "$(outcome ircms "$2")" = 0 ] && has_run ircms "$2"; fi
}

# ---- starting ----
launch() {  # sys village ; runs detached, writes its exit code to $W/<sys>.<village>.code
  local sys="$1" v="$2" c; c="$(codes_of "$v")"
  if [ -z "$c" ]; then log "$sys $v: not in village-codes.json — not starting; halting $sys chain"; setf "$W/$sys.halt.$(NIGHT)" "no codes for $v"; return 1; fi
  IFS='|' read -r dist tal dc tc vc <<<"$c"
  local cmd cf="$W/$sys.$v.code"
  if [ "$sys" = ircms ]; then
    log "ircms $v: dropdown strings resolved from cascade: $(dropdown_of "$v" "$dc" "$tc" "$vc"); runner will match English halves '$dist' / '$tal' / '$v' case-insensitively"
    case "$(dropdown_of "$v" "$dc" "$tc" "$vc")" in UNRESOLVED*|district*) log "ircms $v: cascade could not confirm the names — not starting"; setf "$W/ircms.$v.failed" "names unresolved"; return 1;; esac
    cmd="node $RUN/run-village-ircms.mjs --district=$dist --taluka=$tal --village=$v >>$OUT/village-ircms-$v.stdout.log 2>&1"
  else
    log "anyror $v: codes $dc/$tc/$vc ($(dropdown_of "$v" "$dc" "$tc" "$vc"))"
    cmd="$RUN/village-loop.sh --district=$dc --taluka=$tc --village=$vc --name=$v"
  fi
  log "$sys $v: STARTING detached: $cmd"
  mut rm -f "$cf" "$W/$sys.$v.reported"
  setf "$W/$sys.$v.started" "$(date -Is)"
  if [ "$DRY" = 0 ]; then
    ( cd "$ROOT" && setsid nohup bash -c "$cmd; echo \$? >'$cf'" >/dev/null 2>&1 & )
  fi
}

bump() { local f="$1" n; n=$(( $(count_of "$f") + 1 )); setf "$f" "$n"; }

check() {  # sys
  local sys="$1" q v code pids n rf
  local -n queue="$(echo "${sys^^}_QUEUE")"
  if pids="$(alive_$sys)"; then
    log "$sys: run alive (pids $pids)"
    if [ "$sys" = ircms ]; then   # once per start, echo what the runner resolved
      for v in "${queue[@]}"; do
        if [ -e "$W/ircms.$v.started" ] && [ ! -e "$W/ircms.$v.reported" ]; then
          log "ircms $v: runner reports: $(grep -E 'corpus:|cached|surveys to process|no #sel' "$(ircms_log "$v")" 2>/dev/null | tail -n 3 | tr '\n' ' ')"
          setf "$W/ircms.$v.reported" 1
        fi
      done
    fi
    return
  fi
  if [ -e "$W/$sys.halt.$(NIGHT)" ]; then log "$sys: halted tonight ($(cat "$W/$sys.halt.$(NIGHT)")) — needs a human"; return; fi
  log "$sys: no run alive"
  for v in "${queue[@]}"; do
    [ -e "$W/$sys.$v.done" ] && continue
    [ -e "$W/$sys.$v.failed" ] && { log "$sys $v: marked failed ($(cat "$W/$sys.$v.failed")) — skipped"; continue; }
    if has_run "$sys" "$v" && finished "$sys" "$v"; then
      log "$sys $v: finished (exit $(outcome "$sys" "$v"))"; setf "$W/$sys.$v.done" "$(date -Is)"; continue
    fi
    if ! has_run "$sys" "$v"; then log "$sys $v: next in queue, never run"; launch "$sys" "$v"; return; fi
    code="$(outcome "$sys" "$v")"
    log "$sys $v: last run exit code observed: $code"
    rf="$W/$sys.$(NIGHT).$v.restarts"; n="$(count_of "$rf")"
    case "$code" in
      3)
        if [ "$n" -ge "$MAX_RESTARTS" ]; then
          log "$sys $v: WAF block again after $n restarts tonight — stopping $sys for tonight, not retrying"
          setf "$W/$sys.halt.$(NIGHT)" "WAF block after $n restarts on $v"; return
        fi
        local t; t=$(( $(exit_time "$sys" "$v") + WAF_WAIT ))
        if [ "$(now)" -lt "$t" ]; then log "$sys $v: WAF block; waiting $(( (t - $(now)) / 60 )) more min before restart $((n + 1))/$MAX_RESTARTS"; return; fi
        log "$sys $v: WAF wait over, restart $((n + 1))/$MAX_RESTARTS (resumes from state)"
        bump "$rf"; launch "$sys" "$v"; return ;;
      1)
        if [ "$sys" = ircms ]; then
          log "$sys $v: runner exit 1 (dropdown name not found or no targets) — see $(ircms_log "$v"); marking failed, moving on"
          setf "$W/$sys.$v.failed" "exit 1"; continue
        fi ;& 
      *)
        if [ "$n" -ge "$MAX_RESTARTS" ]; then
          log "$sys $v: exit $code after $n restarts tonight — stopping $sys for tonight"
          setf "$W/$sys.halt.$(NIGHT)" "exit $code after $n restarts on $v"; return
        fi
        t=$(( $(exit_time "$sys" "$v") + CRASH_WAIT ))
        if [ "$(now)" -lt "$t" ]; then log "$sys $v: exit $code; waiting $(( (t - $(now)) / 60 )) more min before restart"; return; fi
        log "$sys $v: exit $code, restart $((n + 1))/$MAX_RESTARTS"
        bump "$rf"; launch "$sys" "$v"; return ;;
    esac
  done
  log "$sys: queue complete or all remaining marked done/failed — nothing to start"
}

mkdir -p "$W" "$OUT"
if [ "$DRY" = 0 ]; then
  exec 8>"$W/watchdog.lock"
  flock -n 8 || { log "another watchdog holds the lock — exiting"; exit 1; }
  # headed Chrome needs the desktop session; borrow it from a live run if our shell lacks it
  if [ -z "${DISPLAY:-}" ]; then
    for p in $(pgrep -f '^node [^ ]*run-village-(ircms|anyror)\.mjs'); do
      while IFS= read -r kv; do export "$kv"; done < <(tr '\0' '\n' </proc/$p/environ | grep -E '^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR)=')
      break
    done
  fi
fi
log "started pid $$ dry=$DRY night=$(NIGHT) display=${DISPLAY:-none}; queues ircms=${IRCMS_QUEUE[*]} anyror=${ANYROR_QUEUE[*]}"

while :; do
  log "check begin"
  check ircms
  check anyror
  log "check end"
  [ "$DRY" = 1 ] && exit 0
  sleep "$INTERVAL"
done
