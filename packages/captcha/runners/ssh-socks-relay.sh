#!/usr/bin/env bash
# Persistent, self-reconnecting SSH SOCKS5 relay for district orchestrators.
# Usage: packages/captcha/runners/ssh-socks-relay.sh <local_port> <user@host> [identity_file]
set -u

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <local_port> <user@host> [identity_file]" >&2
  exit 2
fi

PORT="$1"
TARGET="$2"
KEY="${3:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DIR="$ROOT/output/_district"
mkdir -p "$DIR"

LOCK="$DIR/socks-${PORT}.lock"
PIDF="$DIR/socks-${PORT}.pid"
LOG="$DIR/socks-${PORT}.log"

exec 9>"$LOCK"
if ! flock -n 9; then
  echo "ssh-socks-relay: port $PORT already holds $LOCK — exiting" >>"$LOG"
  exit 0
fi

echo "$$" >"$PIDF"
log() { printf '%s [socks:%s] %s\n' "$(date -Is)" "$PORT" "$*" >>"$LOG"; }

CHILD_PID=0
STOP=0
cleanup() {
  STOP=1
  if [ "$CHILD_PID" -gt 0 ] 2>/dev/null; then
    kill "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  rm -f "$PIDF"
  log "stopped"
  exit 0
}
trap cleanup SIGTERM SIGINT

ARGS=(
  -N -D "127.0.0.1:${PORT}"
  -o ExitOnForwardFailure=yes
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
  -o ConnectTimeout=10
  -o BatchMode=yes
  -o TCPKeepAlive=yes
)
if [ -n "$KEY" ]; then
  ARGS+=(-i "$KEY" -o IdentitiesOnly=yes)
fi
ARGS+=("$TARGET")

BACKOFF=5
log "started (pid $$) -> $TARGET on 127.0.0.1:${PORT}"
while [ "$STOP" -eq 0 ]; do
  T0=$(date +%s)
  ssh "${ARGS[@]}" >>"$LOG" 2>&1 &
  CHILD_PID=$!
  wait "$CHILD_PID"
  RC=$?
  CHILD_PID=0
  [ "$STOP" -eq 1 ] && break
  DUR=$(( $(date +%s) - T0 ))
  [ "$DUR" -ge 60 ] && BACKOFF=5
  log "ssh exited code=$RC after ${DUR}s — reconnecting in ${BACKOFF}s"
  sleep "$BACKOFF"
  BACKOFF=$(( BACKOFF * 2 ))
  [ "$BACKOFF" -gt 30 ] && BACKOFF=30
done
