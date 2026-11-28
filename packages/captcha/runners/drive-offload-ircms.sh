#!/usr/bin/env bash
# Archive one finished iRCMS village scrape to Google Drive and free local PDF disk.
#
#   drive-offload-ircms.sh <StateName> <DISTRICT_EN> <Taluka_en> <Village_en> [--keep-local] [--dry]
#   e.g. drive-offload-ircms.sh Jol ANAND Anand Jol
#
# Keeps every .json, .csv, catalog, state, and log file locally; deletes only verified .pdf files
# under oldoutput/corpus/<District>/<Taluka>/<Village>/ unless --keep-local is passed.
#
# Exit codes: 0 archived+verified (+local pdfs removed unless --keep-local) or already offloaded;
#   1 failure (nothing deleted); 2 usage; 3 busy (another offload or live runner); 4 verification failed.
set -uo pipefail
export LC_ALL=C.UTF-8

ROOT="${IRMSC_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
OUT="$ROOT/output"
OFF="$OUT/_offload_ircms"
REMOTE_BASE="gdrive5tb:landdesk-scrape/ircms"
RCLONE=/usr/bin/rclone
RCLONE_FLAGS=(--transfers 1 --drive-chunk-size 64M --retries 5 --low-level-retries 20
              --bwlimit "08:00,4M 23:30,off" --stats 0)
NICE=(nice -n 15 ionice -c3)

usage() { echo "usage: $(basename "$0") <StateName> <DISTRICT_EN> <Taluka_en> <Village_en> [--keep-local] [--dry]" >&2; exit 2; }

KEEP=0; DRY=0; POS=()
for a in "$@"; do
  case "$a" in
    --keep-local) KEEP=1 ;;
    --dry) DRY=1 ;;
    --*) echo "unknown option: $a" >&2; usage ;;
    *) POS+=("$a") ;;
  esac
done
[ "${#POS[@]}" -eq 4 ] || usage
NAME="${POS[0]}"; DIST="${POS[1]}"; TAL="${POS[2]}"; VIL="${POS[3]}"
for v in "$NAME" "$DIST" "$TAL" "$VIL"; do
  case "$v" in ''|.*|*/*|*$'\n'*|*$'\t'*) echo "bad argument: '$v'" >&2; exit 2 ;; esac
done

mkdir -p "$OFF" || { echo "cannot create $OFF" >&2; exit 1; }
LOGF="$OFF/offload.log"
log()  { printf '%s [offload-ircms %s] %s\n' "$(date -Is)" "$NAME" "$*" | tee -a "$LOGF" >&2; }
die()  { local c="$1"; shift; log "FAIL: $*"; exit "$c"; }

REMOTE_DIR="$REMOTE_BASE/$DIST/$TAL"
ARCH="$OFF/$NAME.tar.zst"
MAN="$OFF/$NAME.manifest.tsv"
LIST="$OFF/$NAME.files.nul"
CAT="$ROOT/data/catalog/village-surveys/ircms-$NAME.json"
STATE="$OUT/_village-state/ircms-$NAME.json"
IDX="$OUT/_village-state/ircms-$NAME.index.csv"
VLOG="$OUT/village-ircms-$NAME.log"

# ---- locks -------------------------------------------------------------------------------------
exec 8>"$OFF/$NAME.lock" || die 1 "cannot open lock file"
flock -n 8 || die 3 "another offload of $NAME is running"

LIVE_RUNNER=$(python3 -I -c 'import os,sys
name=sys.argv[1]
for pid in os.listdir("/proc"):
    if not pid.isdigit(): continue
    try:
        args=open(f"/proc/{pid}/cmdline","rb").read().split(b"\0")
        strs=[a.decode("utf-8","ignore") for a in args if a]
    except OSError:
        continue
    if not any("run-village-ircms.mjs" in a for a in strs): continue
    sn=[a[13:] for a in strs if a.startswith("--state-name=")]
    vn=[a[10:] for a in strs if a.startswith("--village=")]
    tag = sn[-1] if sn else (vn[-1] if vn else "")
    if tag == name:
        print(pid); break' "$NAME" 2>/dev/null || true)
[ -z "$LIVE_RUNNER" ] || die 3 "ircms runner pid $LIVE_RUNNER is active for $NAME; offload only finished villages"

CLEAN_ARCH=0
cleanup() { [ "$CLEAN_ARCH" = 1 ] && rm -f -- "$ARCH" "$ARCH.part"; rm -f -- "$LIST"; }
trap cleanup EXIT

CORPUS_REL=$(python3 -I -c 'import json,os,re,sys
cat,d,t,v=sys.argv[1:5]
if os.path.isfile(cat):
    j=json.load(open(cat,encoding="utf-8"))
    d=j.get("district",d); t=j.get("taluka",t); v=j.get("village",v)
def seg(s): return re.sub(r"[^A-Za-z0-9]+","_",s.split(":")[0].strip())
def title(s): s=seg(s); return (s[:1].upper()+s[1:].lower()) if s else ""
print(f"oldoutput/corpus/{title(d)}/{title(t)}/{title(v)}")' "$CAT" "$DIST" "$TAL" "$VIL") || die 1 "cannot resolve corpus dir"
CORPUS_DIR="$ROOT/$CORPUS_REL"

log "start district=$DIST taluka=$TAL village=$VIL corpus=$CORPUS_REL keep_local=$KEEP dry=$DRY remote=$REMOTE_DIR"

# ---- discover files ----------------------------------------------------------------------------
REL=()
NPDF=0
NJSON=0
if [ -d "$CORPUS_DIR" ]; then
  while IFS= read -r -d '' f; do
    r="${f#"$ROOT"/}"
    REL+=("$r")
    case "${f,,}" in
      *.pdf) NPDF=$((NPDF+1)) ;;
      *.json) NJSON=$((NJSON+1)) ;;
    esac
  done < <(find "$CORPUS_DIR" -type f -print0)
fi
for f in "$STATE" "$IDX" "$VLOG" "$CAT"; do
  [ -f "$f" ] && REL+=("${f#"$ROOT"/}")
done
mapfile -d '' -t REL < <(printf '%s\0' "${REL[@]}" | sort -z -u)
NF="${#REL[@]}"
[ "$NF" -gt 0 ] || die 1 "no corpus/state files found for $NAME ($CORPUS_REL)"

RAW=$(printf '%s\0' "${REL[@]}" | python3 -I -c 'import os,sys
root=sys.argv[1]
tot=sum(os.stat(os.path.join(root,p.decode("utf-8","surrogateescape"))).st_size for p in sys.stdin.buffer.read().split(b"\0") if p)
print(tot)' "$ROOT") || die 1 "cannot stat files"
log "files=$NF pdfs=$NPDF jsons=$NJSON raw_bytes=$RAW"

# ---- remote state ------------------------------------------------------------------------------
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
MAIN_REMOTE="$(printf '%s\n' "$REM" | awk -F'\t' -v n="$NAME.tar.zst" '$1==n')"
[ "$(printf '%s\n' "$MAIN_REMOTE" | grep -c .)" -le 1 ] || die 1 "duplicate $NAME.tar.zst on Drive in $REMOTE_DIR; resolve by hand"
if [ -n "$REM" ]; then log "remote has: $(printf '%s' "$REM" | tr '\t\n' ' ;')"; else log "remote has no archive for $NAME"; fi

if [ "$NPDF" -eq 0 ] && [ -n "$MAIN_REMOTE" ]; then
  log "already offloaded (no local pdfs, remote archive present); nothing to do"
  exit 0
fi

if [ "$DRY" = 1 ]; then
  FREE=$(( $(df -B1 --output=avail -- "$OFF" | tail -1) ))
  log "dry: would build $ARCH from $NF files ($RAW bytes; disk free $FREE), upload to $REMOTE_DIR/$NAME.tar.zst$([ -n "$MAIN_REMOTE" ] && echo ' (exists: compare md5, maybe upload as stamped supplement)'), then $([ "$KEEP" = 1 ] && echo 'keep' || echo 'delete') $NPDF local pdf(s) keeping $NJSON json(s)"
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
  | "${NICE[@]}" zstd -q -T2 -6 -o "$ARCH.part" -f \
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

# ---- free local disk (delete ONLY verified .pdf under corpus dir; keep .json/.csv/logs) --------
DEL=0; DELB=0
if [ "$KEEP" = 0 ] && [ "$NPDF" -gt 0 ]; then
  read -r DEL DELB < <(python3 -I -c 'import hashlib,os,sys
root,cpref,man=sys.argv[1],sys.argv[2],sys.argv[3]
pref=cpref.rstrip("/")+"/"
todel=[]; tot=0
for line in open(man,encoding="utf-8",errors="surrogateescape"):
    line=line.rstrip("\n")
    if not line: continue
    r,sz,h=line.split("\t",2)
    if not (r.startswith(pref) and r.lower().endswith(".pdf")): continue
    fp=os.path.join(root,r)
    cur=hashlib.sha256()
    with open(fp,"rb") as f:
        for chunk in iter(lambda: f.read(1048576),b""): cur.update(chunk)
    if cur.hexdigest()!=h:
        sys.stderr.write(f"{r} changed since archiving; nothing deleted\n")
        sys.exit(4)
    todel.append(fp); tot+=int(sz)
for fp in todel: os.unlink(fp)
print(len(todel), tot)' "$ROOT" "$CORPUS_REL" "$MAN") || die 4 "pre-delete verification failed; nothing deleted"
  log "deleted $DEL local pdf files ($DELB bytes); jsons/csv/state kept"
else
  log "local pdfs kept ($NPDF pdfs; keep_local=$KEEP)"
fi
rm -f -- "$ARCH"; CLEAN_ARCH=0

UPLOADED=0; [ "$SKIPUP" = 0 ] && UPLOADED=1
if [ "$UPLOADED" = 1 ] || [ "$DEL" -gt 0 ]; then
  [ -f "$OFF/offloaded.tsv" ] || printf 'time\tname\tdistrict\ttaluka\tfiles\tarchive_bytes\tmd5\tremote\n' >"$OFF/offloaded.tsv"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -Is)" "$NAME" "$DIST" "$TAL" "$NPDF/$NF" "$ABYTES" "$LMD5" \
    "$REMOTE_DIR/$TARGET" >>"$OFF/offloaded.tsv"
fi
log "done: files=$NF pdfs=$NPDF raw=$RAW archive=$ABYTES upload_s=$UPSECS remote=$REMOTE_DIR/$TARGET"
exit 0
