#!/usr/bin/env bash
# Archive one finished village scrape to Google Drive and free local disk.
#
#   drive-offload.sh <Name> <DISTRICT_EN> <Taluka_en> [--keep-local] [--dry]
#   e.g. drive-offload.sh Kasor ANAND Anand
#
# What it does:
#   1. Finds the village's survey dirs output/<Name>_<TOKEN>/ (exact "<Name>_" prefix; the token must be
#      in data/catalog/village-surveys/<Name>.json when that exists, and the dir must hold
#      anyror_<Name>_<TOKEN>.json). Writes output/_offload/<Name>.manifest.tsv (path, bytes, sha256;
#      paths relative to the repo root) and builds output/_offload/<Name>.tar.zst from exactly those
#      files: every survey dir's files + output/_village-state/{<Name>,ircms-<Name>}.*, the village
#      logs and the catalog. Restore with:  zstd -dc <Name>.tar.zst | tar -x -C <repo root>
#   2. Uploads archive + manifest to gdrive5tb:landdesk-scrape/anyror/<DISTRICT_EN>/<Taluka_en>/
#      (rclone copyto, gentle by-day bandwidth, under nice/ionice).
#   3. Verifies: zstd -t, tar member count == manifest rows, remote md5+size == local.
#      Only then deletes the survey dirs' *.pdf / *.html (each re-checked against its manifest
#      sha256 first; the anyror_*.json files always stay) unless --keep-local, deletes the local
#      archive, and appends a row to output/_offload/offloaded.tsv.
#
# Idempotent:
#   - every survey dir already lacks its pdf+html and the remote archive exists -> exit 0, no rebuild;
#   - the freshly built archive's md5 equals a remote <Name>[.<stamp>].tar.zst -> upload skipped;
#   - a remote <Name>.tar.zst exists but differs (new surveys since the last offload) -> it is never
#     overwritten; the new archive goes up as <Name>.<UTC stamp>.tar.zst (+ its manifest).
#   - one offload per village at a time (flock on output/_offload/<Name>.lock); refuses while the
#     village's scrape loop holds output/_village-state/<Name>.loop.lock.
#
# --dry   discover and check only: prints surveys/bytes/remote state, writes nothing but the log.
# --keep-local   upload + verify, but keep the local pdf/html.
#
# Exit codes: 0 archived+verified (+local pdf/html removed unless --keep-local) or already offloaded;
#   1 failure (nothing deleted); 2 usage; 3 busy (another offload of this village, or its scrape loop
#   is running); 4 verification failed (nothing deleted).
# Log: output/_offload/offload.log
set -uo pipefail
export LC_ALL=C.UTF-8

ROOT="${IRMSC_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
OUT="$ROOT/output"
OFF="$OUT/_offload"
REMOTE_BASE="gdrive5tb:landdesk-scrape/anyror"
RCLONE=/usr/bin/rclone
RCLONE_FLAGS=(--transfers 1 --drive-chunk-size 64M --retries 5 --low-level-retries 20
              --bwlimit "08:00,4M 23:30,off" --stats 0)
NICE=(nice -n 15 ionice -c3)

usage() { echo "usage: $(basename "$0") <Name> <DISTRICT_EN> <Taluka_en> [--keep-local] [--dry]" >&2; exit 2; }

KEEP=0; DRY=0; POS=()
for a in "$@"; do
  case "$a" in
    --keep-local) KEEP=1 ;;
    --dry) DRY=1 ;;
    --*) echo "unknown option: $a" >&2; usage ;;
    *) POS+=("$a") ;;
  esac
done
[ "${#POS[@]}" -eq 3 ] || usage
NAME="${POS[0]}"; DIST="${POS[1]}"; TAL="${POS[2]}"
for v in "$NAME" "$DIST" "$TAL"; do
  case "$v" in ''|.*|*/*|*$'\n'*|*$'\t'*) echo "bad argument: '$v'" >&2; exit 2 ;; esac
done

mkdir -p "$OFF" || { echo "cannot create $OFF" >&2; exit 1; }
LOGF="$OFF/offload.log"
log()  { printf '%s [offload %s] %s\n' "$(date -Is)" "$NAME" "$*" | tee -a "$LOGF" >&2; }
die()  { local c="$1"; shift; log "FAIL: $*"; exit "$c"; }

REMOTE_DIR="$REMOTE_BASE/$DIST/$TAL"
ARCH="$OFF/$NAME.tar.zst"
MAN="$OFF/$NAME.manifest.tsv"
LIST="$OFF/$NAME.files.nul"
CAT="$ROOT/data/catalog/village-surveys/$NAME.json"
STATE="$OUT/_village-state/$NAME.json"

# ---- locks -------------------------------------------------------------------------------------
exec 8>"$OFF/$NAME.lock" || die 1 "cannot open lock file"
flock -n 8 || die 3 "another offload of $NAME is running"
LOOPLOCK="$OUT/_village-state/$NAME.loop.lock"
if [ -e "$LOOPLOCK" ] && ! flock -n "$LOOPLOCK" true; then
  die 3 "scrape loop for $NAME is running (holds $LOOPLOCK); offload only finished villages"
fi

CLEAN_ARCH=0
cleanup() { [ "$CLEAN_ARCH" = 1 ] && rm -f -- "$ARCH" "$ARCH.part"; rm -f -- "$LIST"; }
trap cleanup EXIT

log "start district=$DIST taluka=$TAL keep_local=$KEEP dry=$DRY remote=$REMOTE_DIR"

# ---- discover survey dirs ----------------------------------------------------------------------
declare -A CATTOK=()
if [ -f "$CAT" ]; then
  while IFS= read -r t; do [ -n "$t" ] && CATTOK["$t"]=1; done < <(
    python3 -I -c 'import json,sys
d=json.load(open(sys.argv[1],encoding="utf-8"))
for o in d.get("options",[]):
    t=o.get("token")
    if t: print(t)' "$CAT") || die 1 "cannot read catalog $CAT"
  [ "${#CATTOK[@]}" -gt 0 ] || die 1 "catalog $CAT lists no survey tokens"
else
  # Without a catalog, "<Name>_<TOKEN>" is ambiguous if a village called "<Name>_something" exists.
  for s in "$OUT/_village-state/$NAME"_*.json "$ROOT/data/catalog/village-surveys/$NAME"_*.json; do
    [ -e "$s" ] && die 1 "no catalog for $NAME and another village '$(basename "$s" .json)' shares the prefix"
  done
  log "warning: no catalog $CAT; matching survey dirs by json name only"
fi

DIRS=(); SKIPPED=0; FULL=0; GONE=0; PARTIAL=0
shopt -s nullglob
for d in "$OUT/$NAME"_*/; do
  d="${d%/}"; base="${d##*/}"; tok="${base#"$NAME"_}"
  [ -n "$tok" ] || continue
  [ -f "$d/anyror_${NAME}_${tok}.json" ] || { SKIPPED=$((SKIPPED+1)); continue; }
  if [ "${#CATTOK[@]}" -gt 0 ] && [ -z "${CATTOK[$tok]+x}" ]; then SKIPPED=$((SKIPPED+1)); continue; fi
  DIRS+=("$d")
  pdf="$d/AnyRoR_${NAME}_${tok}_Integrated.pdf"; html="$d/anyror_${NAME}_${tok}.html"
  if [ -f "$pdf" ] && [ -f "$html" ]; then FULL=$((FULL+1))
  elif [ ! -e "$pdf" ] && [ ! -e "$html" ] && [ -z "$(find "$d" -maxdepth 1 -type f \( -name '*.pdf' -o -name '*.html' \) -print -quit)" ]; then GONE=$((GONE+1))
  else PARTIAL=$((PARTIAL+1)); fi
done
shopt -u nullglob
NS="${#DIRS[@]}"
[ "$NS" -gt 0 ] || die 1 "no survey dirs output/${NAME}_<TOKEN>/ with anyror_${NAME}_<TOKEN>.json found"
[ "$SKIPPED" -gt 0 ] && log "note: ignored $SKIPPED dir(s) matching ${NAME}_* that are not this village's surveys"
log "surveys=$NS with_pdf_html=$FULL already_offloaded=$GONE partial=$PARTIAL"

# ---- remote state ------------------------------------------------------------------------------
# Prints "name<TAB>size<TAB>md5" for <Name>.tar.zst and <Name>.<stamp>.tar.zst in the remote dir.
remote_archives() {
  local js rc
  js="$("${NICE[@]}" "$RCLONE" lsjson --files-only --hash --hash-type md5 -- "$REMOTE_DIR" 2>"$OFF/.rclone.err")"; rc=$?
  if [ $rc -ne 0 ]; then
    grep -qi 'directory not found' "$OFF/.rclone.err" && return 0
    cat "$OFF/.rclone.err" >&2; return 1
  fi
  printf '%s' "$js" | python3 -I -c 'import json,sys,re
n=sys.argv[1]; pat=re.compile(re.escape(n)+r"(\.[0-9]{8}T[0-9]{6}Z)?\.tar\.zst")
for e in json.load(sys.stdin):
    if pat.fullmatch(e["Name"]):
        print(e["Name"], e["Size"], (e.get("Hashes") or {}).get("md5",""), sep="\t")' "$NAME"
}
REM="$(remote_archives)" || die 1 "cannot list $REMOTE_DIR"
MAIN_REMOTE="$(printf '%s\n' "$REM" | awk -F'\t' -v n="$NAME.tar.zst" '$1==n' )"
[ "$(printf '%s\n' "$MAIN_REMOTE" | grep -c .)" -le 1 ] || die 1 "duplicate $NAME.tar.zst on Drive in $REMOTE_DIR; resolve by hand"
if [ -n "$REM" ]; then log "remote has: $(printf '%s' "$REM" | tr '\t\n' ' ;')"; else log "remote has no archive for $NAME"; fi

if [ "$FULL" -eq 0 ] && [ "$PARTIAL" -eq 0 ]; then
  [ -n "$MAIN_REMOTE" ] || die 1 "local pdf/html already gone for all $NS surveys but $REMOTE_DIR/$NAME.tar.zst is missing"
  log "already offloaded (no local pdf/html, remote archive present); nothing to do"
  exit 0
fi

# ---- file list ---------------------------------------------------------------------------------
REL=()
for d in "${DIRS[@]}"; do
  while IFS= read -r -d '' f; do REL+=("${f#"$ROOT"/}"); done < <(find "$d" -maxdepth 1 -type f -print0)
done
for f in "$STATE" "$OUT/_village-state/ircms-$NAME.json" "$OUT/_village-state/ircms-$NAME.index.csv" \
         "$OUT/village-anyror-$NAME.log" "$OUT/village-loop-$NAME.log" "$OUT/village-ircms-$NAME.log" \
         "$OUT/village-ircms-$NAME.stdout.log" "$CAT"; do
  [ -f "$f" ] && REL+=("${f#"$ROOT"/}")
done
mapfile -d '' -t REL < <(printf '%s\0' "${REL[@]}" | sort -z -u)
NF="${#REL[@]}"
RAW=$(printf '%s\0' "${REL[@]}" | python3 -I -c 'import os,sys
root=sys.argv[1]
tot=sum(os.stat(os.path.join(root,p.decode("utf-8","surrogateescape"))).st_size for p in sys.stdin.buffer.read().split(b"\0") if p)
print(tot)' "$ROOT") || die 1 "cannot stat files"
log "files=$NF raw_bytes=$RAW"

if [ "$DRY" = 1 ]; then
  FREE=$(( $(df -B1 --output=avail -- "$OFF" | tail -1) ))
  log "dry: would build $ARCH from $NF files ($RAW bytes; disk free $FREE), upload to $REMOTE_DIR/$NAME.tar.zst$([ -n "$MAIN_REMOTE" ] && echo ' (exists: compare md5, maybe upload as stamped supplement)'), then $([ "$KEEP" = 1 ] && echo 'keep' || echo 'delete') local pdf/html of $FULL+$PARTIAL surveys"
  exit 0
fi

FREE=$(( $(df -B1 --output=avail -- "$OFF" | tail -1) ))
[ "$FREE" -gt $((RAW + 2*1024*1024*1024)) ] || die 1 "not enough disk in $OFF: free=$FREE need>raw($RAW)+2GiB"

# ---- manifest + archive ------------------------------------------------------------------------
CLEAN_ARCH=1
printf '%s\0' "${REL[@]}" >"$LIST"
"${NICE[@]}" python3 -I -c 'import hashlib,os,sys
root,lst,out=sys.argv[1],sys.argv[2],sys.argv[3]
with open(out,"w",encoding="utf-8",errors="surrogateescape") as w:
    for raw in open(lst,"rb").read().split(b"\0"):
        if not raw: continue
        rel=raw.decode("utf-8","surrogateescape")
        fp=os.path.join(root,rel)
        sz=os.stat(fp).st_size
        h=hashlib.sha256()
        with open(fp,"rb") as f:
            for chunk in iter(lambda: f.read(1048576),b""): h.update(chunk)
        w.write(f"{rel}\t{sz}\t{h.hexdigest()}\n")' "$ROOT" "$LIST" "$MAN.part" || die 1 "manifest build failed"
mv -f -- "$MAN.part" "$MAN"

log "building $ARCH"
t0=$(date +%s)
"${NICE[@]}" tar -C "$ROOT" --format=gnu --owner=0 --group=0 --numeric-owner \
    --null --verbatim-files-from --no-recursion -T "$LIST" -cf - \
  | "${NICE[@]}" zstd -q -T2 -10 -o "$ARCH.part" -f \
  || die 1 "tar|zstd failed"
mv -f -- "$ARCH.part" "$ARCH"
ABYTES=$(stat -c %s -- "$ARCH")
log "built $ABYTES bytes in $(( $(date +%s) - t0 ))s (raw $RAW)"

"${NICE[@]}" zstd -q -t -- "$ARCH" || die 4 "zstd -t failed on $ARCH"
NT=$("${NICE[@]}" zstd -dc -- "$ARCH" | tar -t | wc -l)
NM=$(wc -l <"$MAN")
[ "$NT" -eq "$NM" ] && [ "$NM" -eq "$NF" ] || die 4 "tar lists $NT members, manifest has $NM rows, expected $NF"
LMD5=$("${NICE[@]}" md5sum -- "$ARCH" | cut -c1-32)
log "local ok: zstd -t passed, $NT members, md5=$LMD5"

# ---- upload (unless an identical archive is already there) -------------------------------------
TARGET=""
while IFS=$'\t' read -r rn rs rmd5; do
  [ -n "$rn" ] && [ "$rmd5" = "$LMD5" ] && [ "$rs" = "$ABYTES" ] && TARGET="$rn"
done <<<"$REM"
UPSECS=0; SKIPUP=0
if [ -n "$TARGET" ]; then
  SKIPUP=1
  log "remote $TARGET already has md5 $LMD5; skipping upload"
else
  if [ -n "$MAIN_REMOTE" ]; then
    TARGET="$NAME.$(date -u +%Y%m%dT%H%M%SZ).tar.zst"
    log "remote $NAME.tar.zst differs from this build; uploading as supplement $TARGET (never overwrite)"
  else
    TARGET="$NAME.tar.zst"
  fi
  log "uploading -> $REMOTE_DIR/$TARGET"
  t0=$(date +%s)
  "${NICE[@]}" "$RCLONE" copyto "${RCLONE_FLAGS[@]}" -- "$ARCH" "$REMOTE_DIR/$TARGET" \
    || die 1 "rclone copyto failed for archive"
  UPSECS=$(( $(date +%s) - t0 ))
  log "uploaded $ABYTES bytes in ${UPSECS}s"
fi
TMAN="${TARGET%.tar.zst}.manifest.tsv"
"${NICE[@]}" "$RCLONE" copyto "${RCLONE_FLAGS[@]}" -- "$MAN" "$REMOTE_DIR/$TMAN" \
  || die 1 "rclone copyto failed for manifest"

# ---- remote verification -----------------------------------------------------------------------
REM2="$(remote_archives)" || die 4 "cannot re-list $REMOTE_DIR for verification"
LINE="$(printf '%s\n' "$REM2" | awk -F'\t' -v n="$TARGET" '$1==n')"
[ "$(printf '%s\n' "$LINE" | grep -c .)" -eq 1 ] || die 4 "expected exactly one $TARGET on remote, got: '$LINE'"
IFS=$'\t' read -r _ RSIZE RMD5 <<<"$LINE"
[ "$RSIZE" = "$ABYTES" ] || die 4 "remote size $RSIZE != local $ABYTES"
[ -n "$RMD5" ] && [ "$RMD5" = "$LMD5" ] || die 4 "remote md5 '$RMD5' != local $LMD5"
MMD5_L=$(md5sum -- "$MAN" | cut -c1-32)
MMD5_R=$("${NICE[@]}" "$RCLONE" md5sum -- "$REMOTE_DIR/$TMAN" 2>/dev/null | awk '{print $1}')
[ "$MMD5_L" = "$MMD5_R" ] || die 4 "remote manifest md5 '$MMD5_R' != local $MMD5_L"
log "verified: $REMOTE_DIR/$TARGET size=$RSIZE md5=$RMD5 (manifest ok)"

# ---- free local disk ---------------------------------------------------------------------------
DEL=0; DELB=0
if [ "$KEEP" = 0 ]; then
  # Re-check every pdf/html against the manifest before deleting it; any mismatch aborts before rm.
  read -r DEL DELB < <(python3 -I -c 'import hashlib,os,sys
root,name,man=sys.argv[1],sys.argv[2],sys.argv[3]
pref=f"output/{name}_"
todel=[]; tot=0
for line in open(man,encoding="utf-8",errors="surrogateescape"):
    line=line.rstrip("\n")
    if not line: continue
    r,sz,h=line.split("\t",2)
    if not (r.startswith(pref) and r.count("/")==2 and (r.endswith(".pdf") or r.endswith(".html"))): continue
    fp=os.path.join(root,r)
    cur=hashlib.sha256()
    with open(fp,"rb") as f:
        for chunk in iter(lambda: f.read(1048576),b""): cur.update(chunk)
    if cur.hexdigest()!=h:
        sys.stderr.write(f"{r} changed since archiving; nothing deleted\n")
        sys.exit(4)
    todel.append(fp); tot+=int(sz)
for fp in todel: os.unlink(fp)
print(len(todel), tot)' "$ROOT" "$NAME" "$MAN") || die 4 "pre-delete verification failed; nothing deleted"
  log "deleted $DEL local pdf/html files ($DELB bytes); json kept"
else
  log "--keep-local: local pdf/html kept"
fi
rm -f -- "$ARCH"; CLEAN_ARCH=0

UPLOADED=0; [ "$SKIPUP" = 0 ] && UPLOADED=1
if [ "$UPLOADED" = 1 ] || [ "$DEL" -gt 0 ]; then   # a no-op re-run (same archive, --keep-local) adds no row
[ -f "$OFF/offloaded.tsv" ] || printf 'time\tname\tdistrict\ttaluka\tsurveys\tarchive_bytes\tmd5\tremote\n' >"$OFF/offloaded.tsv"
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -Is)" "$NAME" "$DIST" "$TAL" "$NS" "$ABYTES" "$LMD5" \
  "$REMOTE_DIR/$TARGET" >>"$OFF/offloaded.tsv"
fi
log "done: surveys=$NS raw=$RAW archive=$ABYTES upload_s=$UPSECS remote=$REMOTE_DIR/$TARGET"
exit 0
