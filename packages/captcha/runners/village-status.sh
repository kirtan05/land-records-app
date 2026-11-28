#!/usr/bin/env bash
# One-screen summary of every whole-village run: progress per state file, last log line of each
# run, which processes are alive, how big output/ is, and what the watchdog last did.
#
#   packages/captcha/runners/village-status.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
OUT="$ROOT/output"
ST="$OUT/_village-state"

echo "== $(date '+%F %T') =="
echo
echo "Progress (done / failed / pending)"
node -e '
  const fs = require("fs"), path = require("path");
  const [st, root] = process.argv.slice(1);
  const rows = [];
  for (const f of fs.readdirSync(st).filter((x) => /\.json$/.test(x) && !/\.index\./.test(x))) {
    let s; try { s = JSON.parse(fs.readFileSync(path.join(st, f), "utf8")); } catch { continue; }
    if (!s.surveys) continue;
    const ircms = f.startsWith("ircms-"), name = f.replace(/^ircms-|\.json$/g, "");
    const c = {}; for (const v of Object.values(s.surveys)) c[v.status] = (c[v.status] || 0) + 1;
    let total;
    if (ircms) { try { total = JSON.parse(fs.readFileSync(path.join(root, "data/catalog/village-surveys", `ircms-${name}.json`), "utf8")).count; } catch {} }
    else total = s.summary?.total;
    const done = (c.done || 0) + (c.skipped || 0);
    const failed = (c.failed || 0) + (c.error || 0);
    const pending = total != null ? total - done - failed : (s.summary?.pending ?? "?");
    rows.push([ircms ? "iRCMS " : "AnyRoR", name, done, failed, pending, total ?? "?", total ? Math.round(100 * done / total) + "%" : ""]);
  }
  console.log(["portal", "village", "done", "failed", "pending", "total", ""].map((x, i) => String(x).padEnd([7, 10, 6, 7, 8, 6, 4][i])).join(" "));
  for (const r of rows) console.log(r.map((x, i) => String(x).padEnd([7, 10, 6, 7, 8, 6, 4][i])).join(" "));
  if (!rows.length) console.log("(no state files yet)");
' "$ST" "$ROOT"

echo
echo "Last log line"
for f in "$OUT"/village-ircms-*.log "$OUT"/village-loop-*.log "$OUT"/village-anyror-*.log; do
  [ -e "$f" ] || continue
  case "$f" in *.console.log|*.stdout.log) continue;; esac
  age=$(( $(date +%s) - $(stat -c %Y "$f") ))
  printf '%-30s (%ss ago) %s\n' "$(basename "$f")" "$age" "$(tail -n 1 "$f" | cut -c1-110)"
done

echo
echo "Processes alive"
pgrep -af '^(node|bash) (-c )?(node )?[^ ]*(village-loop\.sh|run-village-anyror\.mjs|run-village-ircms\.mjs|village-watchdog\.sh)' \
  | sed -E "s#$ROOT/##g; s#packages/captcha/runners/##g" | cut -c1-150 || true
pgrep -f 'village-watchdog\.sh' >/dev/null || echo "!! watchdog is NOT running"
pgrep -f 'run-village-ircms\.mjs' >/dev/null || echo "-- no iRCMS run alive"
pgrep -f 'village-loop\.sh|run-village-anyror\.mjs' >/dev/null || echo "-- no AnyRoR run alive"

echo
echo "Disk: $(du -sh "$OUT" 2>/dev/null | cut -f1) in output/ ($(df -h --output=avail "$OUT" | tail -n 1 | tr -d ' ') free)"

echo
echo "Watchdog (last 4)"
tail -n 4 "$OUT/village-watchdog.log" 2>/dev/null | cut -c1-170 || echo "(no watchdog log)"
