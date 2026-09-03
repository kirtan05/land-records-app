# Cutover runbook — dad's phone

The order is not negotiable: **every step that reads from his phone happens before the one
that wipes it.** The code work (steps 3–4) is independent and can land while you wait for the
phone.

Code plan: `docs/superpowers/plans/2026-08-23-app-cutover.md` (12 tasks).
Laptop tool: `packages/sync/land.mjs`. Worker: `https://kirtanjain.com/land/*`.

---

> ## THE ONE-WAY DOOR
>
> **v0.15.0 DELETES the "Send marks & links" button.** `HandoverExport.kt` and
> `MarkBackfill.kt` are gone from the new build — verified, they are not in `app/src/main`.
>
> So there is exactly one order that works:
>
> ```
> his phone on v0.14.0  →  tap Send marks & links  →  we have his list
>                       →  THEN install v0.15.0
> ```
>
> Install v0.15.0 on his phone before taking that export and you lose, permanently:
> his survey list (the thing this whole cutover is built around), and every colour mark he
> made between v0.8.1 and v0.13.0, which live only in Room and the JSON manifests that
> v0.15.0 deletes.
>
> **Do not sideload, and do not publish to the update channel, until step 1 is done.** The
> in-app updater pushes to every install, dad's included.

## 1. Take his survey list — PHONE REQUIRED, DO THIS FIRST

His phone must be on **v0.14.0** for the export to exist. Check Settings; the footer shows the
version. If it is older, install v0.14.0 first (it is already published) — that build adds the
export and, importantly, `MarkBackfill`.

On his phone: **Settings → "Send marks & links" / "નિશાનીઓ મોકલો"**.

The toast reports counts and `(+N recovered)`. **If it says "Nothing to hand over yet", stop** —
something is wrong and continuing would wipe an unread device.

Tapping this before he updates is also what saves his oldest marks: colour marks shipped in
v0.8.1, the sync dual-write only in v0.13.0, and marks set in between live only in Room and the
JSON manifests, both of which the new build deletes. `MarkBackfill` runs from this button and
moves them into the synced `mark` table, where the update preserves them.

Get the file onto this laptop (WhatsApp to yourself, or `adb pull`), then:

```fish
cd ~/Desktop/projects/irmsc
node packages/sync/land.mjs import ~/Desktop/dad-handover.ndjson
node packages/sync/land.mjs status
```

`status` now lists every survey he has and what is missing per record type.

## 2. Fetch everything he is missing — LAPTOP, TAKES A WHILE

```fish
node packages/sync/land.mjs fetch          # WAF-paced; headed Chrome; abort on a block page
node packages/sync/land.mjs status         # repeat until it stops shrinking
node packages/sync/land.mjs push           # blobs first, then one gzipped batch
```

**The gate.** Nothing is uninstalled until a restore from R2 resolves every blob the rows
reference. Run it and read the last line:

```fish
node packages/sync/land.mjs status | tail -20
```

Two traps this gate has already caught, so do not skip it:

- `[].every()` is `true`. A `record_set` claiming 9 VF-7/12 documents with **zero** `vf_scan`
  rows once passed as complete — 59 documents and 29 iRCMS cases were one "safe to wipe" away
  from being destroyed. `doc_count` is the claim; the child rows are the evidence.
- The laptop stores only the **first** page of a multi-page red VF-6 entry in `entry.blob_sha`;
  every later page lives in `entry.detail`. Sweeping only the columns missed 74 documents.

Any survey the site will not serve again is reported here and nowhere else. Decide on it
**now**, while his phone still has it.

## 3. Remove the legacy code — no phone needed

Tasks 4–12 of the code plan. `ui/fetch/` (~4,600 lines), `LegacyMigration`, `SeedImporter`, the
Room entity trio, and the two migrations all go; the 16 synced tables become the only schema and
`AppDatabase` opens at **version 4** (see step 5 for why).

Already landed and verified: `SyncRemote`, `Backfill`, and Settings → **Backfill data**.

## 4. Make the documents viewable — no phone needed

Task 7's projection. Backfill downloads bytes into `BlobStore`; nothing displays them until the
projection writes `Documents/LandRecords/…` and rebuilds the per-item JSON manifests. **Until
this lands, a restore looks like it worked and shows nothing.**

It must write through `LibraryWriter.writeViaMediaStore`, not `File(...)`: the app's
`WRITE_EXTERNAL_STORAGE` caps at `maxSdkVersion 28` and `targetSdk` is 36, so a direct file
write into `Documents/` throws `EACCES` on every supported device.

## 5. Uninstall, install, restore — PHONE, LAST

`AppDatabase` opens at version 4, so an in-place update **keeps** the 16 synced tables and his
marks, and Backfill merges on top. Opening at version 1 would have fired `onDowngrade` and
dropped every table — the in-app updater offers the build to every install, so that would have
wiped him by accident, before he was ever told to export.

Which means the uninstall is **optional**. Prefer the update; uninstall only to prove the
from-empty path:

```
Settings → Backfill data
```

It walks the manifest from seq 0, presigns each object, imports the batches through the same
merge a sync uses, and reports `N rows · N files · N MB`, plus a missing count if any blob the
rows name is absent from R2. A second tap should report all-NOOP; long-press replays from zero
to prove it.

## What is already in R2

394 blobs, 3 batches. A full restore imports 1410 rows with zero conflicts and resolves 377 of
381 referenced blobs. The 4 that do not are survey 41's plain `block=41` VF-7/12 scans, which
exist only on the tablet — two of them AnyRoR now serves only for sub-blocks and will not
return. That is the tablet's number; dad's will be its own, and step 2 is where you learn it.
