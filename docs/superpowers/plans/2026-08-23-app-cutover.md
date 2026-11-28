# Plan 3 — the app: one schema, and Backfill from R2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collapse the app onto the 16 synced tables as its only schema, give Settings a "Backfill data" button that restores everything from R2 through the live Worker — **rows, bytes, and the visible `Documents/LandRecords` tree dad browses** — and delete every screen that reaches AnyRoR or migrates old data, so dad can uninstall, install clean, tap once, and have his library back.

**Architecture:** The app stops being a scraper with a database and becomes a reader of one. `SyncRemote` talks to the Worker at `https://kirtanjain.com/land/*` as device `dad-phone` (role `client`), walks the D1 manifest from `seq 0`, presigns and downloads each `db/<device>/<lamport>.ndjson.gz` batch into `SyncDb.importBundle`, and each `blobs/<sha256>` into `BlobStore`. Room is demoted to the SQLite open helper; every read becomes a hand-written query over `place` / `survey` / `record_set` / `mark`. `fetch/`, `web/` and `captcha/` survive but are reachable only from the durable queue, never from a screen.

Rows and bytes are only two thirds of a restore. `BlobStore` is content-addressed — `filesDir/blobs/<sha256>` — and dad has never seen it. What he opens is the **projection**: `Documents/LandRecords/<District>/<Taluka>/<Village>/Survey <N>/…` plus the four per-item JSON stores under `filesDir/source/…`. Nothing in the wire format rebuilds that on its own, so Task 7 is a projection pass that walks `record_set.blob_sha` / `vf_scan.blob_sha` / `entry.blob_sha` / `ircms_order.blob_sha`, hard-links each blob into place through `BlobStore.project`, and rewrites `cases.json` / `vf712.json` / `entries.json` / `deeds.json` from the synced rows. Without it a restore ends with a Library dad can browse and cannot open.

**Tech Stack:** Kotlin 2.3.21, Compose, `HttpURLConnection` + `org.json` (the only HTTP and JSON this app has ever used), `java.util.zip.GZIPInputStream`, `androidx.sqlite` `SupportSQLiteDatabase`, JUnit 4 on the JVM.

**Spec:** `docs/specs/2026-08-23-r2-sync-and-compute-offload-design.md` §1, §3, §4, §5, §7

**Prior art:** `docs/superpowers/plans/2026-08-23-land-sync-worker.md` (Plan 1, the Worker this consumes — deployed) and `packages/sync/land.mjs` (Plan 2's client half: the token resolution, the `api()` helper, the push order). Read `land.mjs:205-265` before Task 1 — the phone's client is the same protocol with `get` only. Read `land.mjs:1275-1335` (`surveysWithGaps`) before Task 7 — it is the completeness gate this plan's acceptance test copies.

**What changed under this plan after it was first written** (all four are already in the tree; the plan below assumes them):

1. **`record_set` gained `blob_sha`.** Added to BOTH mirrors — `packages/core/sync-schema.mjs:51` and `SyncSchema.kt` — and to `tools/identity/vectors.json`; verified identical, 16 tables, column for column. The synced schema previously had nowhere to point a record set at its document: the app keeps that pointer in `RecordEntity.pdfPath`, which is LOCAL and never synced, so the sync carried the bytes and lost the pointer. Measured on the real tablet export, **71 of 201 `blob` rows were referenced by nothing, 60 of them the tablet's record-set PDFs.** `land.mjs:918-920` now writes `blob_sha = <the captured page's sha>` on the INTEGRATED and DEEDS rows.
2. **`SyncDb.createTables` widens an existing table.** Both halves now read `PRAGMA table_info` and `ALTER TABLE … ADD COLUMN` for anything missing, because `CREATE TABLE IF NOT EXISTS` cannot widen. **No step in this plan may assume that adding a column requires a wipe** — a phone cannot be told to start over.
3. **R2 is no longer empty.** The laptop has pushed 204 blobs (54 MB) and 917 rows as `db/laptop/1.ndjson.gz`; `GET /land/manifest?since=0` returns objects. Every "if the laptop has not pushed yet" caveat below is therefore already satisfied — the checks stay as *checks*, not as gates that might not fire.
4. **The completeness gate means holding the DOCUMENT, not holding a row** (`land.mjs:1277-1284`). A row imported from the phone names a blob whose bytes live on the phone; a machine that trusts the row reports the survey complete and leaves the document unrecoverable. Measured: 29 `vf_scan` rows across 5 surveys pointed at bytes the laptop had never seen. **Acceptance for this plan is completeness per survey — never a sha comparison, never a `SyncDb.fingerprint` match.** Two machines that hold the same documents are converged even when their row sets differ.

## Global Constraints

- **Every task ends with the app compiling and its tests passing.** `./gradlew :app:assembleDebug` **and** `./gradlew :app:testDebugUnitTest` are green at every commit in this plan. A task that ends red is not finished, and the next task does not start.
- **Do not bump the toolchain.** Gradle 9.5 · AGP 9.1.1 · Kotlin 2.3.21 · Room 2.8.4 · compileSdk 37 · minSdk 26. Kotlin is held at 2.3.21 because Room's kapt processor reads class metadata only to 2.3.0. Spec §4.2 raises the possibility that removing every `@Entity`/`@Dao` unpins this — **that evaluation is explicitly out of scope here.** Land the schema work first; the Room dependency lines stay declared even once nothing uses them.
- **`SyncSchema.kt` and `packages/core/sync-schema.mjs` are identical, column for column, in the same order. Verified 2026-08-23, 16 tables, including the new `record_set.blob_sha`. Never diverge them.** Any change to one is a change to the other, plus a vector in `tools/identity/vectors.json`, plus a run of both test suites.
- **A column addition never needs a wipe.** `SyncDb.createTables` — in both halves — reads `PRAGMA table_info` and `ALTER TABLE … ADD COLUMN` for anything `CREATE TABLE IF NOT EXISTS` could not add to an existing table. SQLite's `ADD COLUMN` appends, so **column order on disk may differ from `SyncSchema`'s and nothing may depend on disk order** — the content hash reads `syncedCols()`, which is explicitly ordered. No step in this plan may reintroduce "start from an empty database" as the fix for a schema change.
- **Acceptance is COMPLETENESS per survey, never a sha or fingerprint match.** The test a restore has to pass is `land.mjs:1275`'s: for each survey, INTEGRATED holds when `record_set.blob_sha`'s bytes are on this device, DEEDS when `doc_count = 0` or its blob is held, VF712 when every `vf_scan.blob_sha` is held, IRCMS when every `ircms_order.blob_sha` under its cases is held. **Do not compare `SyncDb.fingerprint(db)` between the phone and the laptop, and do not diff row counts.** Two devices legitimately differ in rows they will never both have; they must not differ in documents.
- **Marks and `survey_link` are OUT of scope for migration.** Dad re-marks after the cutover, and §2 old-survey curation starts from whatever the laptop's corpus already carries. Nothing in this plan tries to carry a colour mark or a link state across the uninstall, and no step may be blocked on one arriving. They remain user-authored and their write paths remain untouched — this is a scope decision about the *migration*, not a licence to write them from a scraper.
- **Identity is untouched by this plan.** `npm run verify` passes at every commit, and `probe-tokenizer` still prints **0 fused**. If it does not, you have changed a rule you were not asked to change.
- **Every read of a synced table carries `deleted = 0`.** Tombstones are rows. A query without that predicate shows dad deleted records.
- **Every write of a synced row goes through `SyncDb.stamp(...)` then `SyncDb.merge(...)`** over a read-modify-overlay of the existing row. A bare `UPDATE` leaves `content_hash` stale and `updated_at` unmoved: the row then reads as unchanged to `MergeEngine` and either never propagates or silently loses to R2 on the next merge. `FetchFiler.kt:110-125` is the shape to copy.
- **Deletions are tombstones, never physical, and there is no cascade.** SQLite is opened with `PRAGMA foreign_keys = OFF` on both sides precisely so parents tombstone children *explicitly*. The complete child set of a survey is **`record_set`, `vf_scan`, `entry`, `ircms_case`, `survey_alias`, `survey_link` (via `current_survey_uid`), `deed_link`, plus `ircms_order` reached through `ircms_case.uid` and `mark` rows whose `target_uid` is any of those uids**; the complete child set of a place adds **`place_name`** and the surveys under it. Anything left out survives un-tombstoned, is re-exported on the next push, and reappears on the next backfill — which is exactly what "a physical delete resurrects" means, one level up. `deed` / `deed_party` are NOT tombstoned by a survey delete: a deed's identity is `place + office + doc_year + doc_no` and one document legitimately touches several surveys, so only its `deed_link` goes.
- **`mark` and `survey_link` are user-authored.** No path added by this plan may write them from a scraper, and `importBundle` is always called with `fromScraper = false` — `true` rejects every `mark` row on the wire, which is exactly dad's colour marks.
- **One device identity: `dad-phone`. No picker, no chooser, no per-device settings.**
- **The bearer token is never committed.** It reaches the APK only through `BuildConfig`, resolved at build time from `$LAND_TOKEN` or `~/Desktop/projects/land-worker-secrets.txt` (outside the repo). Never log it, never put it in a `.kt` file, never `git add` a file containing it.
- **The phone is role `client`.** It may `GET /land/manifest`, `POST /land/presign` with `method:"GET"`, and `POST /land/jobs`. It must never claim a job, never presign a `PUT`, and **never call R2 `LIST`** — the manifest exists so it does not have to.
- **No new HTTP library.** `HttpURLConnection` + `org.json`, matching `web/Updater.kt` and `web/OrderDownloader.kt`. There is no OkHttp, Retrofit or Ktor in this app and none is being added.
- **Backfill is resumable.** The manifest cursor is persisted after **each object is fully applied**, not per page. A killed restore resumes; it never restarts.
- **The JVM test tier has no Android runtime, no SQLite and no Robolectric.** `org.json` is on the test classpath explicitly (`build.gradle.kts:118`). So anything that must be tested has to be a *pure function* — put SQL strings, row→model mapping, manifest parsing and progress formatting where a plain JUnit test can reach them, and keep the `SupportSQLiteDatabase` call one line away from the tested part.
- **English place names may not exist after a pure-R2 restore, so there is exactly ONE function that answers "what is this place's English folder name".** `land.mjs:505-511` reads AnyRoR's dropdown option texts, which are Gujarati, and `SyncParents.scriptOf` files every one of them under `script='gu'`. The visible `Documents/LandRecords/<D>/<T>/<V>` tree and all four per-item stores are keyed on the *English* folder name, and Task 7's projection, Task 8's View/Share pills and Task 10's fetch filer must all derive the **same** string or they will write and read different folders. **Task 3 Step 6 measures the gap against the real bundle, and Task 6 Step 6 pins the answer as `PlaceRow.englishName(level)` — unconditionally, whatever the measurement says.** Every later task calls that one function and never re-derives a folder name inline. Its fallback order is: `script='en'` row → `CascadeData` reverse-lookup by code (districts **15 Anand and 16 Kheda only** — those are the only catalogues shipped) → **the Gujarati name itself**, never a transliteration and never a guess. A place outside 15/16 with no `en` row therefore gets a Gujarati folder that differs from the laptop's, and that is recorded as a known divergence rather than papered over.

## File Structure

All paths relative to `apps/android/app/src/main/java/com/landrecords/app/` unless written in full.

| File | Responsibility |
|---|---|
| `sync/SyncRemote.kt` | **new** — the Worker client: manifest, presign, jobs, download. Pure parsers separated out. |
| `sync/Backfill.kt` | **new** — the restore engine: manifest walk → `importBundle` + `BlobStore`, with a resumable cursor and observable state. |
| `data/place/PlaceResolve.kt` | **new** — `placeIdOf` / `resolveCodes` / `resolveCodesBoth`, salvaged out of `LegacyMigration` before it is deleted. |
| `data/restore/Projection.kt` | **new** — rebuilds `Documents/LandRecords/…` and the four JSON stores from the synced rows + `BlobStore`. Without it a restore has bytes and no documents. |
| `fetch/IrcmsCaseList.kt` | **new** — `ScrapedCase` + `parseCaseList`, moved out of `ui/fetch/` so the retained driver survives the deletion. |
| `data/LandQueries.kt` | **new** — every read of the synced tables: SQL constants, row→model mappers, tombstone writers. |
| `data/sync/DbSignal.kt` | **new** — the generation counter that replaces Room's `InvalidationTracker`. |
| `data/sync/SyncDb.kt` | `readRows` becomes `internal`; gains `query(db, sql, vararg args)` — the ONE reader that normalises SQLite INTEGER→`Long` / TEXT→`String`. `LandQueries` has no other way to read a row. |
| `data/db/AppDatabase.kt` | rewritten — Room `@Database` → `SupportSQLiteOpenHelper` at version 1, `onCreate = SyncDb.createTables`. |
| `data/LandRecordsRepository.kt` | rewritten — 648 lines to ~180; ~300 lines of name-based place-dedup deleted outright. |
| `ui/settings/SettingsScreen.kt` | gains the "Backfill data" row; loses the Handover row. |
| `ui/library/*`, `ui/survey/*`, `ui/marked/*`, `ui/nav/AppNav.kt` | re-keyed from `Long` ids to `place`/`survey` uids. |
| `apps/android/app/build.gradle.kts` | `buildConfig = true` + the `LAND_TOKEN` field; `testOptions { unitTests.isReturnDefaultValues = true }`; `androidx.sqlite:sqlite-framework`. |
| `data/storage/{Cases,VfScans,Entries,Deeds}Store.kt` | each gains `writeManifest(context, d, t, v, surveyNo, entries)` — the two lines `save(...)` already ends with, lifted so a restore can rewrite a manifest without pretending to be a capture. |
| `apps/android/app/src/test/java/com/landrecords/app/{sync,data,data/place,data/restore,fetch}/*.kt` | JVM tests for every pure function this plan adds. |
| **deleted** `ui/fetch/` (15 files, 5,031) · `data/sync/LegacyMigration.kt` (377) · `data/sync/MarkBackfill.kt` (98) · `data/storage/HandoverExport.kt` (126) + its test · `data/storage/SeedImporter.kt` (171) · `fetch/FetchBackfill.kt` (98) · `data/db/{Entities,Daos,Converters}.kt` (247) | |

---

### Task 1: `SyncRemote` — the Worker client

Nothing here writes to the database. The deliverable is: the phone can authenticate to the live Worker, read the manifest, and presign a GET — proved from the laptop with `curl` using the same token that will be baked into the APK.

**Files:**
- Modify: `apps/android/app/build.gradle.kts`
- Create: `apps/android/app/src/main/java/com/landrecords/app/sync/SyncRemote.kt`
- Test: `apps/android/app/src/test/java/com/landrecords/app/sync/SyncRemoteParseTest.kt`

**Interfaces:**
- Consumes: the deployed Worker (Plan 1) and `DEVICE_TOKEN_DAD_PHONE` from `~/Desktop/projects/land-worker-secrets.txt`.
- Produces:
  - `SyncRemote.parseManifest(text: String): ManifestPage` — **pure**
  - `SyncRemote.shaOfBlobKey(key: String): String?` — **pure**
  - `SyncRemote.looksGzipped(head: ByteArray): Boolean` — **pure**
  - `suspend fun manifest(since: Long, limit: Int = 1000): ManifestPage`
  - `suspend fun presignGet(key: String): String`
  - `suspend fun downloadTo(url: String, dest: File): Long`
  - `suspend fun downloadText(url: String): String`
  - `suspend fun postJob(surveyUid: String): Boolean`
  - `class RemoteException(val status: Int, message: String) : Exception(message)`

- [ ] **Step 1: Wire the token into `BuildConfig`**

There is no existing secrets pattern in this app — this is the first one. Follow the laptop's (`land.mjs:213-225`): the value lives outside the repo and is read at build time.

In `apps/android/app/build.gradle.kts`, above the `android { }` block:

```kotlin
/**
 * The land-worker bearer token for device `dad-phone`.
 *
 * Resolution order: -PlandToken=… , then $LAND_TOKEN, then DEVICE_TOKEN_DAD_PHONE in
 * ~/Desktop/projects/land-worker-secrets.txt — the same file packages/sync/land.mjs reads,
 * which lives OUTSIDE the repo. The repo is shared and its history was purged of secrets, so
 * a token in a .kt file would be a committed secret; this one only ever exists in build/.
 *
 * Empty is a valid outcome: a build on another machine still compiles, and Settings says
 * "Sync not configured" instead of throwing a 401 the user cannot read.
 */
val landSecrets = File(System.getProperty("user.home"), "Desktop/projects/land-worker-secrets.txt")
val landToken: String = (
    providers.gradleProperty("landToken").orNull
        ?: System.getenv("LAND_TOKEN")
        ?: landSecrets.takeIf { it.isFile }
            ?.let { Regex("^DEVICE_TOKEN_DAD_PHONE=(.+)$", RegexOption.MULTILINE).find(it.readText())?.groupValues?.get(1) }
        ?: ""
    ).trim()
```

In `defaultConfig { }`, after `ndk { … }`:

```kotlin
        // Not a secret: the API host and the device id. The token is.
        buildConfigField("String", "LAND_API", "\"https://kirtanjain.com\"")
        buildConfigField("String", "LAND_DEVICE", "\"dad-phone\"")
        buildConfigField("String", "LAND_TOKEN", "\"$landToken\"")
```

And in `buildFeatures { }`:

```kotlin
    buildFeatures {
        compose = true
        // AGP 9 does not generate BuildConfig unless asked. Without this the class does not exist.
        buildConfig = true
    }
```

`tools/release/release.sh:55` builds on this machine with `(cd apps/android && ./gradlew :app:assembleDebug -Pslim -q)`, so the `$HOME` path resolves and **release.sh needs no change.**

- [ ] **Step 2: Let JVM tests call `android.util.Log`**

`apps/android/app/build.gradle.kts` has **no `testOptions` block today** — checked, it is not there. The `android.jar` the unit-test tier compiles against is the stub jar: every method throws `RuntimeException("Method … not mocked")` unless it is told otherwise. So the moment any tested function reaches `android.util.Log.w`, the test fails with an error that says nothing about the code under test.

This is not hypothetical for this plan. `parseCaseList` (Task 5) logs from its `catch` block, and Task 5's `malformedInputIsEmpty` drives exactly that path with `"not json"`. `SyncRemote.postJob` and `Backfill.run` log the same way. It goes in here, in the same file and the same commit as `buildConfig`, because it is the earliest point the file is open and because a build-config change discovered three tasks later is a rebuild of everything in between.

In `apps/android/app/build.gradle.kts`, inside `android { }`, after `buildFeatures { }`:

```kotlin
    testOptions {
        unitTests {
            // The unit-test android.jar is a stub: every method throws "not mocked" unless this
            // is set. Pure functions in this app log through android.util.Log on their failure
            // paths (parseCaseList's catch, SyncRemote.postJob, Backfill.run), so without this a
            // test that drives a failure path fails on the LOGGING rather than on the assertion —
            // and the message names neither. Returning defaults makes Log.w a no-op returning 0.
            isReturnDefaultValues = true
        }
    }
```

This changes no production behaviour: `isReturnDefaultValues` exists only for the JVM test tier and the instrumented tier is unaffected.

Note what it does *not* buy: it makes stubs return `0`/`null`/`false`, it does not make them work. Anything that needs a real `Context`, real SQLite or a real `Cursor` still cannot be JVM-tested, which is why the Global Constraint about pure functions stands unchanged.

- [ ] **Step 3: Write the failing parser test**

`apps/android/app/src/test/java/com/landrecords/app/sync/SyncRemoteParseTest.kt`:

```kotlin
package com.landrecords.app.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The manifest walk is the whole restore. Everything about it that can go wrong without a
 * network — cursor arithmetic, key shapes, the gzip sniff — is a pure function, and this is
 * where it is held.
 */
class SyncRemoteParseTest {

    private val sample = """
        {"objects":[
          {"seq":1,"key":"blobs/${"a".repeat(64)}","kind":"blob","size":1234,"device_id":"laptop","lamport":null,"created_at":100},
          {"seq":2,"key":"db/laptop/7.ndjson.gz","kind":"batch","size":9876,"device_id":"laptop","lamport":7,"created_at":101}
        ],"cursor":2}
    """.trimIndent()

    @Test
    fun parsesObjectsAndCursor() {
        val page = SyncRemote.parseManifest(sample)
        assertEquals(2, page.objects.size)
        assertEquals(2L, page.cursor)
        assertEquals("blob", page.objects[0].kind)
        assertNull(page.objects[0].lamport)
        assertEquals(7L, page.objects[1].lamport)
        assertEquals(9876L, page.objects[1].size)
    }

    /**
     * The Worker returns `cursor == since` when nothing is new (routes/land.ts:99) — an empty
     * `objects` array is NOT the terminator on its own. A walk that stops on emptiness rather
     * than on an unmoved cursor is correct by accident and wrong the day a page is filtered.
     */
    @Test
    fun unchangedCursorIsTheTerminator() {
        val page = SyncRemote.parseManifest("""{"objects":[],"cursor":41}""")
        assertTrue(page.objects.isEmpty())
        assertEquals(41L, page.cursor)
    }

    @Test
    fun blobKeyYieldsItsSha() {
        val sha = "b".repeat(64)
        assertEquals(sha, SyncRemote.shaOfBlobKey("blobs/$sha"))
        assertNull(SyncRemote.shaOfBlobKey("db/laptop/7.ndjson.gz"))
        // A short or upper-case hex is not a BlobStore key — never let it reach putFile.
        assertNull(SyncRemote.shaOfBlobKey("blobs/${"B".repeat(64)}"))
        assertNull(SyncRemote.shaOfBlobKey("blobs/dead"))
    }

    /**
     * HttpURLConnection sends `Accept-Encoding: gzip` by default and transparently decodes a
     * gzip RESPONSE — which would hand us already-plain bytes and make GZIPInputStream throw.
     * We ask for identity, and then we still sniff, because the request header is a request.
     */
    @Test
    fun sniffsGzipMagic() {
        assertTrue(SyncRemote.looksGzipped(byteArrayOf(0x1f, 0x8b.toByte(), 0x08)))
        assertFalse(SyncRemote.looksGzipped("""{"v":1}""".toByteArray()))
        assertFalse(SyncRemote.looksGzipped(ByteArray(0)))
    }
}
```

- [ ] **Step 4: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*SyncRemoteParseTest'
```

Expected: FAIL — unresolved reference `SyncRemote`.

- [ ] **Step 5: Write `sync/SyncRemote.kt`**

```kotlin
package com.landrecords.app.sync

import com.landrecords.app.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.GZIPInputStream

/** A non-2xx answer from the Worker. `status` is what tells 401 (bad token) from the rest. */
class RemoteException(val status: Int, message: String) : Exception(message)

/**
 * The land-worker client — spec §2.2/§2.3.
 *
 * ONE device identity: `dad-phone`, role `client`. A client may GET, may presign a GET, and
 * may announce a job. It may NOT claim a job and it may NOT presign a PUT — the laptop is the
 * only worker. There is deliberately no `list`: the D1 manifest exists precisely so no client
 * ever calls R2 LIST (spec §2.1), and adding one here would reintroduce the one cost that
 * scales with sync frequency instead of with new data.
 *
 * HttpURLConnection + org.json, matching web/Updater.kt and web/OrderDownloader.kt. This app
 * has never carried an HTTP library and is not gaining one.
 */
object SyncRemote {

    val api: String get() = BuildConfig.LAND_API
    val device: String get() = BuildConfig.LAND_DEVICE
    private val token: String get() = BuildConfig.LAND_TOKEN

    /** False when the APK was built without a token — Settings must say so, not show a 401. */
    fun isConfigured(): Boolean = token.isNotBlank()

    // ---- pure ------------------------------------------------------------

    data class ManifestObject(
        val seq: Long,
        val key: String,
        val kind: String,
        val size: Long,
        val deviceId: String,
        val lamport: Long?,
        val createdAt: Long,
    )

    /** `cursor` is object.seq — never a timestamp: two objects in one second must still order. */
    data class ManifestPage(val objects: List<ManifestObject>, val cursor: Long)

    fun parseManifest(text: String): ManifestPage {
        val o = JSONObject(text)
        val arr = o.optJSONArray("objects")
        val out = ArrayList<ManifestObject>(arr?.length() ?: 0)
        for (i in 0 until (arr?.length() ?: 0)) {
            val r = arr!!.getJSONObject(i)
            out.add(
                ManifestObject(
                    seq = r.getLong("seq"),
                    key = r.getString("key"),
                    kind = r.optString("kind", ""),
                    size = r.optLong("size", 0),
                    deviceId = r.optString("device_id", ""),
                    lamport = if (r.isNull("lamport")) null else r.optLong("lamport"),
                    createdAt = r.optLong("created_at", 0),
                ),
            )
        }
        return ManifestPage(out, o.optLong("cursor", 0))
    }

    private val SHA = Regex("^[0-9a-f]{64}$")

    /** The sha256 a `blobs/<sha256>` key names, or null for anything else. */
    fun shaOfBlobKey(key: String): String? {
        if (!key.startsWith("blobs/")) return null
        return key.removePrefix("blobs/").takeIf { SHA.matches(it) }
    }

    fun looksGzipped(head: ByteArray): Boolean =
        head.size >= 2 && head[0] == 0x1f.toByte() && head[1] == 0x8b.toByte()

    // ---- transport -------------------------------------------------------

    private fun open(url: String, method: String, authed: Boolean): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 20_000
            readTimeout = 120_000
            instanceFollowRedirects = true
            // A presigned URL carries its signature in the query. Adding an Authorization
            // header to it breaks the signature, so auth is opt-in per call.
            if (authed) setRequestProperty("authorization", "Bearer $token")
            // No transparent gzip — batches are gzip BYTES, and we want them raw.
            setRequestProperty("Accept-Encoding", "identity")
        }

    private suspend fun call(path: String, method: String, body: String?): String =
        withContext(Dispatchers.IO) {
            if (!isConfigured()) throw RemoteException(0, "sync not configured")
            val conn = open(api + path, method, authed = true)
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) }.orEmpty()
            conn.disconnect()
            if (code !in 200..299) {
                // Every Worker error is {"error": "..."} (apps/land-worker/src/http.ts).
                val msg = runCatching { JSONObject(text).optString("error", text) }.getOrDefault(text)
                throw RemoteException(code, msg.ifBlank { "HTTP $code" })
            }
            text
        }

    suspend fun manifest(since: Long, limit: Int = 1000): ManifestPage =
        parseManifest(call("/land/manifest?since=$since&limit=$limit", "GET", null))

    /**
     * Presign IMMEDIATELY before the GET that uses it. The URL lives 900 s; batch-signing a
     * whole manifest up front means the tail of a long restore downloads with dead URLs.
     */
    suspend fun presignGet(key: String): String {
        val body = JSONObject().put("key", key).put("method", "GET").toString()
        return JSONObject(call("/land/presign", "POST", body)).getString("url")
    }

    /** Announce a survey we do not hold. Idempotent server-side; a failure is not fatal. */
    suspend fun postJob(surveyUid: String): Boolean = runCatching {
        call("/land/jobs", "POST", JSONObject().put("survey_uid", surveyUid).toString())
        true
    }.getOrElse {
        android.util.Log.w("LR", "postJob failed: ${it.message}")
        false
    }

    /** Stream a presigned URL to a file. Returns the byte count. No auth header — see [open]. */
    suspend fun downloadTo(url: String, dest: File): Long = withContext(Dispatchers.IO) {
        val conn = open(url, "GET", authed = false)
        val code = conn.responseCode
        if (code !in 200..299) {
            conn.disconnect()
            throw RemoteException(code, "download failed: HTTP $code")
        }
        dest.parentFile?.mkdirs()
        conn.inputStream.use { input -> dest.outputStream().use { input.copyTo(it) } }
        conn.disconnect()
        dest.length()
    }

    /** Fetch a presigned URL as text, gunzipping when the magic says so. */
    suspend fun downloadText(url: String): String = withContext(Dispatchers.IO) {
        val conn = open(url, "GET", authed = false)
        val code = conn.responseCode
        if (code !in 200..299) {
            conn.disconnect()
            throw RemoteException(code, "download failed: HTTP $code")
        }
        val bytes = conn.inputStream.use { it.readBytes() }
        conn.disconnect()
        if (looksGzipped(bytes)) {
            GZIPInputStream(bytes.inputStream()).bufferedReader(Charsets.UTF_8).use { it.readText() }
        } else {
            bytes.toString(Charsets.UTF_8)
        }
    }
}
```

- [ ] **Step 6: Run to verify it passes**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*SyncRemoteParseTest'; and ./gradlew :app:assembleDebug
```

Expected: PASS, 4 tests, and a clean APK.

- [ ] **Step 7: Prove the token and the Worker from the laptop**

The APK will carry this exact token, so verify it before trusting a phone-side failure.

```fish
set -l TOK (grep -oP '^DEVICE_TOKEN_DAD_PHONE=\K.+' ~/Desktop/projects/land-worker-secrets.txt | string trim)
curl -s -H "authorization: Bearer $TOK" 'https://kirtanjain.com/land/manifest?since=0&limit=3'
```

Expected: `{"objects":[…],"cursor":N}` with **real objects** — the laptop has already pushed 204 blobs (54 MB) and one batch, `db/laptop/1.ndjson.gz`, so an empty `objects` array here is a symptom, not the normal state. A `401 {"error":"unauthorized"}` means the token is wrong or the device was revoked — fix that here, not in Kotlin. An empty `objects` with `cursor:0` against a bucket known to be non-empty means the *manifest* is wrong (D1 out of step with R2), and that is a Plan 1 bug to chase before writing any more Kotlin.

Confirm the phone cannot claim (it must be role `client`):

```fish
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "authorization: Bearer $TOK" https://kirtanjain.com/land/jobs/claim
```

Expected: `403`.

- [ ] **Step 8: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/build.gradle.kts apps/android/app/src/main/java/com/landrecords/app/sync apps/android/app/src/test/java/com/landrecords/app/sync
git commit -m "feat(app): SyncRemote — land-worker client for manifest, presign and jobs"
```

---

### Task 2: `Backfill` — the restore engine

**Files:**
- Create: `apps/android/app/src/main/java/com/landrecords/app/sync/Backfill.kt`
- Test: `apps/android/app/src/test/java/com/landrecords/app/sync/BackfillPlanTest.kt`

**Interfaces:**
- Consumes: `SyncRemote` (Task 1), `SyncDb.importBundle`, `BlobStore.exists/putFile`, `SharedPreferences("sync")`.
- Produces:
  - `Backfill.plan(objects, held: Set<String>): Plan` — **pure**
  - `Backfill.cursorAfter(objects): Long` — **pure**; where the cursor lands once a whole page is done, computed off the RAW page so a dropped or already-held object still advances it
  - `Backfill.humanBytes(n: Long): String` — **pure**
  - `Backfill.summary(state: State): String` — **pure**
  - `Backfill.state: StateFlow<State>`
  - `Backfill.start(app: Application)` / `suspend fun run(context: Context)`
  - `Backfill.rerunFromZero(app: Application)` — clears the persisted cursor and replays the whole manifest. **This is the only way the idempotence claim is observable**; see Task 3 Step 5.

- [ ] **Step 1: Write the failing planner test**

`apps/android/app/src/test/java/com/landrecords/app/sync/BackfillPlanTest.kt`:

```kotlin
package com.landrecords.app.sync

import org.junit.Assert.assertEquals
import org.junit.Test

class BackfillPlanTest {

    private fun obj(seq: Long, key: String, kind: String, size: Long = 10) =
        SyncRemote.ManifestObject(seq, key, kind, size, "laptop", null, 0)

    private val shaA = "a".repeat(64)
    private val shaB = "b".repeat(64)

    /**
     * land.mjs cmdPush uploads blobs BEFORE the batch that names them, so seq order is already
     * dependency order. The planner must not reorder — it only classifies and skips.
     */
    @Test
    fun keepsSeqOrderAndSplitsByKind() {
        val plan = Backfill.plan(
            listOf(
                obj(1, "blobs/$shaA", "blob"),
                obj(2, "db/laptop/7.ndjson.gz", "batch"),
                obj(3, "blobs/$shaB", "blob"),
            ),
            held = emptySet(),
        )
        assertEquals(listOf(1L, 2L, 3L), plan.todo.map { it.seq })
        assertEquals(2, plan.blobs)
        assertEquals(1, plan.batches)
        assertEquals(0, plan.skipped)
    }

    /** A blob already in BlobStore is free. This is what makes a resumed restore cheap. */
    @Test
    fun skipsBlobsAlreadyHeld() {
        val plan = Backfill.plan(
            listOf(obj(1, "blobs/$shaA", "blob"), obj(2, "blobs/$shaB", "blob")),
            held = setOf(shaA),
        )
        assertEquals(listOf(2L), plan.todo.map { it.seq })
        assertEquals(1, plan.skipped)
    }

    /**
     * A batch is NEVER skipped, even on a re-run. importBundle is idempotent — identical
     * content merges to NOOP — and re-importing is how a partially-applied batch converges.
     */
    @Test
    fun neverSkipsABatch() {
        val plan = Backfill.plan(listOf(obj(1, "db/laptop/7.ndjson.gz", "batch")), held = setOf(shaA))
        assertEquals(1, plan.todo.size)
    }

    /** An unknown key shape is dropped, not attempted: it can only be a bucket we do not own. */
    @Test
    fun dropsUnknownKeys() {
        val plan = Backfill.plan(listOf(obj(1, "secrets/x", "blob")), held = emptySet())
        assertEquals(0, plan.todo.size)
    }

    /**
     * `plan()` is only worth having if the walk actually iterates what it returns. The first
     * draft of Backfill computed `plan(...)`, consumed nothing but `p.skipped`, and then looped
     * over the RAW page — so the classifier under test was not the code path, and the
     * `dropsUnknownKeys` guarantee above was decorative: an unknown key would still have been
     * presigned and fetched. The walk in Step 3 iterates `p.todo`, and this is the assertion
     * that says so in terms a reader can check against it.
     */
    @Test
    fun todoIsTheIterationSetNotThePage() {
        val page = listOf(
            obj(1, "blobs/$shaA", "blob"),
            obj(2, "secrets/x", "blob"),
            obj(3, "db/laptop/7.ndjson.gz", "batch"),
        )
        val plan = Backfill.plan(page, held = emptySet())
        assertEquals(listOf(1L, 3L), plan.todo.map { it.seq })
        // The dropped object still has to advance the cursor, or the walk stalls on it forever.
        assertEquals(3L, Backfill.cursorAfter(page))
    }

    /**
     * The Worker answers `cursor == since` when nothing is new (routes/land.ts:99) — an empty
     * `objects` array is NOT the terminator on its own, and a page that classifies to an empty
     * `todo` is not the terminator either. Only an unmoved cursor is.
     */
    @Test
    fun aFullyFilteredPageIsNotTheEnd() {
        val page = listOf(obj(9, "secrets/x", "blob"))
        val plan = Backfill.plan(page, held = emptySet())
        assertEquals(0, plan.todo.size)
        assertEquals(9L, Backfill.cursorAfter(page))
    }

    @Test
    fun formatsBytesForTheProgressLine() {
        assertEquals("0 B", Backfill.humanBytes(0))
        assertEquals("38 MB", Backfill.humanBytes(38L * 1024 * 1024))
        assertEquals("1.4 GB", Backfill.humanBytes((1.4 * 1024 * 1024 * 1024).toLong()))
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*BackfillPlanTest'
```

Expected: FAIL — unresolved reference `Backfill`.

- [ ] **Step 3: Write `sync/Backfill.kt`**

```kotlin
package com.landrecords.app.sync

import android.app.Application
import android.content.Context
import com.landrecords.app.data.db.AppDatabase
import com.landrecords.app.data.storage.BlobStore
import com.landrecords.app.data.sync.MergeEngine
import com.landrecords.app.data.sync.SyncDb
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import java.io.File

/**
 * Restore everything this device should hold, from R2, through the Worker's manifest.
 *
 * The walk is: page /land/manifest from the persisted cursor; for each object in seq order,
 * presign a GET and apply it — a `batch` through SyncDb.importBundle, a `blob` into BlobStore
 * — then persist the cursor. Persisting per OBJECT rather than per PAGE is what makes a killed
 * restore resume instead of restart, and it is the difference between a 400 MB retry and a
 * 4 MB one on a phone that fell asleep.
 *
 * Nothing here calls R2 LIST (spec §2.1), nothing here PUTs, and nothing here claims a job.
 */
object Backfill {

    private const val PREFS = "sync"
    private const val KEY_CURSOR = "manifest_cursor"

    enum class Phase { IDLE, MANIFEST, ROWS, BLOBS, DONE, FAILED }

    data class State(
        val running: Boolean = false,
        val phase: Phase = Phase.IDLE,
        val objectsSeen: Int = 0,
        val batchesApplied: Int = 0,
        val blobsDownloaded: Int = 0,
        val blobsSkipped: Int = 0,
        val bytesDownloaded: Long = 0,
        val rowCounts: Map<MergeEngine.Action, Int> = emptyMap(),
        val cursor: Long = 0,
        val error: String? = null,
        val unconfigured: Boolean = false,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    // ---- pure ------------------------------------------------------------

    data class Plan(val todo: List<SyncRemote.ManifestObject>, val blobs: Int, val batches: Int, val skipped: Int)

    /**
     * Classify one manifest page. Order is preserved: cmdPush uploads blobs before the batch
     * that names them, so seq order already satisfies every dependency.
     */
    fun plan(objects: List<SyncRemote.ManifestObject>, held: Set<String>): Plan {
        val todo = ArrayList<SyncRemote.ManifestObject>(objects.size)
        var blobs = 0
        var batches = 0
        var skipped = 0
        for (o in objects) {
            val sha = SyncRemote.shaOfBlobKey(o.key)
            when {
                sha != null -> if (sha in held) skipped++ else { todo.add(o); blobs++ }
                o.key.startsWith("db/") && o.key.endsWith(".ndjson.gz") -> { todo.add(o); batches++ }
                else -> Unit // not one of the two namespaces this bucket has — never fetch it
            }
        }
        return Plan(todo, blobs, batches, skipped)
    }

    /**
     * Where the cursor lands once this page is fully processed.
     *
     * Computed off the RAW page, not off `plan.todo`: an object that was skipped (already held)
     * or dropped (a key namespace we do not own) still has to advance the cursor. Leaving it
     * behind would make a page whose LAST object is skippable replay for ever — the manifest
     * would keep returning it, the walk would keep classifying it away, and the cursor would
     * never move past it.
     */
    fun cursorAfter(objects: List<SyncRemote.ManifestObject>): Long =
        objects.maxOfOrNull { it.seq } ?: 0L

    fun humanBytes(n: Long): String = when {
        n >= 1L shl 30 -> String.format(java.util.Locale.US, "%.1f GB", n.toDouble() / (1L shl 30))
        n >= 1L shl 20 -> "${n / (1L shl 20)} MB"
        n >= 1L shl 10 -> "${n / (1L shl 10)} KB"
        else -> "$n B"
    }

    /** The one-line result. Counts are DATA, so they stay Latin whatever the chrome language is. */
    fun summary(s: State): String {
        val rows = (s.rowCounts[MergeEngine.Action.INSERT] ?: 0) + (s.rowCounts[MergeEngine.Action.UPDATE] ?: 0)
        val files = s.blobsDownloaded
        return "$rows rows · $files files · ${humanBytes(s.bytesDownloaded)}"
    }

    // ---- the walk --------------------------------------------------------

    private val gate = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /**
     * Start on the APPLICATION scope, not the composable's. rememberCoroutineScope() dies when
     * Settings leaves composition, which would kill a 400 MB restore the moment dad navigates
     * away — the exact failure the whole cutover depends on not happening.
     */
    fun start(app: Application) {
        scope.launch { run(app) }
    }

    /**
     * Replay the whole manifest from `seq 0`.
     *
     * The ordinary re-run cannot prove idempotence: the cursor is persisted, so a second tap
     * asks for `since = <the end>`, gets nothing back, applies nothing, and reports NOOP because
     * it did no work — which is not the same claim at all. Clearing the cursor first makes the
     * second run re-download every batch and re-merge every row, and THAT is where "every action
     * is NOOP" means `content_hash` is stable across the wire.
     *
     * Blobs are still skipped on the replay (BlobStore already holds them), so this costs one
     * pass over the batches — a few MB — not the 54 MB of blobs. It is a diagnostic, and Task 3
     * puts it behind a long-press rather than the main row.
     */
    fun rerunFromZero(app: Application) {
        scope.launch {
            app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putLong(KEY_CURSOR, 0L).apply()
            run(app)
        }
    }

    suspend fun run(context: Context) {
        if (!gate.tryLock()) return // one restore at a time; a second tap is a no-op
        try {
            if (!SyncRemote.isConfigured()) {
                _state.value = State(unconfigured = true, phase = Phase.FAILED)
                return
            }
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val db = AppDatabase.get(context).openHelper.writableDatabase
            SyncDb.createTables(db)

            var cursor = prefs.getLong(KEY_CURSOR, 0L)
            var s = State(running = true, phase = Phase.MANIFEST, cursor = cursor)
            _state.value = s

            while (true) {
                val page = SyncRemote.manifest(cursor)
                // The Worker returns cursor == since when nothing is new. THAT is the
                // terminator — not an empty `objects` array, and not an empty `todo`.
                // A page can legitimately classify to nothing (every blob already held) and
                // still be followed by a page that has work in it.
                if (page.cursor <= cursor) break

                val held = page.objects.mapNotNull { SyncRemote.shaOfBlobKey(it.key) }
                    .filter { BlobStore.exists(context, it) }.toSet()
                val p = plan(page.objects, held)
                s = s.copy(blobsSkipped = s.blobsSkipped + p.skipped)

                // Iterate the PLAN, not the page. The classifier is the thing under test in
                // BackfillPlanTest; looping over `page.objects` here and re-deriving the
                // decision inline would mean the tested planner is not the code path, and an
                // unknown key namespace would still be presigned and downloaded.
                for (o in p.todo) {
                    val sha = SyncRemote.shaOfBlobKey(o.key)
                    when {
                        sha != null -> {
                            s = s.copy(phase = Phase.BLOBS)
                            _state.value = s
                            val url = SyncRemote.presignGet(o.key)
                            val tmp = File(context.cacheDir, "backfill/$sha.part")
                            val n = SyncRemote.downloadTo(url, tmp)
                            // ingest() would also write a `blob` ROW with origin="app" and a
                            // fresh updated_at, which then fights the authoritative row arriving
                            // in the batch and churns the merge forever. Backfill supplies BYTES
                            // only; the rows come from the NDJSON.
                            val got = BlobStore.putFile(context, tmp)
                            tmp.delete()
                            if (got != sha) throw IllegalStateException("blob sha mismatch for ${o.key}: got $got")
                            s = s.copy(blobsDownloaded = s.blobsDownloaded + 1, bytesDownloaded = s.bytesDownloaded + n)
                        }
                        o.key.startsWith("db/") -> {
                            s = s.copy(phase = Phase.ROWS)
                            _state.value = s
                            val url = SyncRemote.presignGet(o.key)
                            val text = SyncRemote.downloadText(url)
                            // fromScraper = false: this is another device's export, not a scrape.
                            // true would REJECT every `mark` row — dad's colour marks — outright.
                            val counts = SyncDb.importBundle(db, text)
                            val merged = HashMap(s.rowCounts)
                            for ((k, v) in counts) merged.merge(k, v, Int::plus)
                            s = s.copy(batchesApplied = s.batchesApplied + 1, rowCounts = merged, bytesDownloaded = s.bytesDownloaded + o.size)
                        }
                        else -> Unit
                    }
                    cursor = o.seq
                    // After EACH object, not each page. This is the resume point.
                    prefs.edit().putLong(KEY_CURSOR, cursor).apply()
                    s = s.copy(objectsSeen = s.objectsSeen + 1, cursor = cursor)
                    _state.value = s
                }

                // Everything the plan skipped or dropped is also behind us now. Advancing to the
                // end of the page here is what stops a page whose last object is already held
                // from replaying for ever. It is a single explicit advance, at a point where the
                // whole page has been applied — never a per-object shortcut that would let a
                // kill between objects lose work.
                cursor = maxOf(cursor, cursorAfter(page.objects), page.cursor)
                prefs.edit().putLong(KEY_CURSOR, cursor).apply()
                s = s.copy(cursor = cursor)
                _state.value = s
            }
            _state.value = s.copy(running = false, phase = Phase.DONE)
        } catch (e: Exception) {
            android.util.Log.w("LR", "backfill failed: ${e.message}")
            _state.value = _state.value.copy(
                running = false,
                phase = Phase.FAILED,
                error = when {
                    e is RemoteException && e.status == 401 -> "unauthorized"
                    e is RemoteException && e.status == 0 -> "unconfigured"
                    else -> e.message ?: e.javaClass.simpleName
                },
            )
        } finally {
            gate.unlock()
        }
    }
}
```

- [ ] **Step 4: Run to verify it passes and the app still builds**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
```

Expected: PASS — the 7 new tests plus every pre-existing one (`IdentityVectorsTest`, `CascadeMatchTest`, `MergeEngineVectorsTest`, `OldSurveyMatcherTest`, `FetchPacerTest`, `HandoverExportTest`).

- [ ] **Step 5: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src/main/java/com/landrecords/app/sync apps/android/app/src/test/java/com/landrecords/app/sync
git commit -m "feat(app): resumable Backfill — manifest walk into SyncDb and BlobStore"
```

---

### Task 3: Settings → "Backfill data", verified live

This is the step the whole cutover depends on, and it lands **before** anything is deleted so it can be proved against the live Worker on a device that still works.

**Files:**
- Modify: `apps/android/app/src/main/res/values/strings.xml`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/ui/settings/SettingsScreen.kt`

**Interfaces:**
- Consumes: `Backfill.state`, `Backfill.start` (Task 2), `Lr()`/`L()` (`ui/theme/Lang.kt`).
- Produces: one `NavRow` in Settings, with a live sub-line, and a result dialog.

- [ ] **Step 1: Add the string pair**

In `apps/android/app/src/main/res/values/strings.xml`, beside the existing `backup_*` pair (lines 163-164), keeping the `_gu` / `_en` adjacency the file uses throughout:

```xml
    <string name="backfill_gu">ડેટા પાછો લાવો</string>
    <string name="backfill_en">Backfill data</string>
```

Leave `handover_gu` / `handover_en` alone for now — the Handover row is still live until Task 11.

- [ ] **Step 2: Give `NavRow` a sub-line**

`NavRow` is private to `SettingsScreen.kt` (line 287) and renders one line plus a chevron. Add an optional second line so progress does not have to fight the label:

```kotlin
@Composable
private fun NavRow(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean = true,
    /** Live progress under the label. Counts are DATA — IBM Plex Mono, Latin numerals. */
    sub: String? = null,
) {
```

and inside, wrap the label `Text` in a `Column(Modifier.weight(1f))` with:

```kotlin
        if (sub != null) {
            Text(sub, style = LandType.metaMono, color = Land.colors.ink3)
        }
```

- [ ] **Step 3: Add the Backfill row**

At the top of `SettingsScreen`, next to the existing `var exporting` / `var handing` state:

```kotlin
    val backfill by com.landrecords.app.sync.Backfill.state.collectAsStateWithLifecycle()
    var showBackfillResult by remember { mutableStateOf(false) }
```

and directly under the `backup` `NavRow` (the model at lines 128-144):

```kotlin
            NavRow(
                label = when {
                    backfill.running -> L("પાછું લાવી રહ્યું છે…", "Restoring…")
                    else -> Lr(R.string.backfill_gu, R.string.backfill_en)
                },
                enabled = !backfill.running,
                sub = when {
                    backfill.running ->
                        "${backfill.objectsSeen} · ${com.landrecords.app.sync.Backfill.humanBytes(backfill.bytesDownloaded)}"
                    backfill.unconfigured || backfill.error == "unconfigured" -> L("સિંક સેટ નથી", "Sync not configured")
                    backfill.error == "unauthorized" -> L("સિંક સેટ નથી", "Sync not configured")
                    backfill.error != null -> L("નેટવર્ક ભૂલ", "Network error")
                    backfill.phase == com.landrecords.app.sync.Backfill.Phase.DONE ->
                        com.landrecords.app.sync.Backfill.summary(backfill)
                    else -> null
                },
                onClick = {
                    // Application scope, NOT rememberCoroutineScope: navigating away from
                    // Settings must not kill the restore.
                    com.landrecords.app.sync.Backfill.start(app)
                    showBackfillResult = true
                },
            )
```

and a result dialog modelled on the Updater dialog (lines 225-259), `containerColor = Land.colors.surface`, showing `Backfill.summary(backfill)` plus the `NOOP` count.

Give the row a **long-press** that calls `Backfill.rerunFromZero(app)` behind a confirm ("Replay everything from the start?"). This is the only gesture that can produce the all-NOOP proof — an ordinary second tap resumes from the persisted cursor, is handed nothing by the Worker, applies nothing, and would report NOOP because it did no work rather than because the merge is stable. It is a diagnostic, so it is a long-press and not a second visible row: dad never needs it, and the one person who does knows where it is.

**One device identity.** There is no device picker, no chooser and no per-device setting anywhere in this UI. The APK is built for `dad-phone` and `BuildConfig.LAND_DEVICE` is the whole of that decision.

**A failure keeps its partial progress and the row stays tappable**: the persisted cursor makes a retry a resume, so "try again" is cheap and correct.

- [ ] **Step 4: Build, install on the tablet, and restore**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb logcat -c; and adb logcat -s LR
```

Tap Settings → Backfill data. Watch for `backfill failed:` lines. The row's sub-line is the live progress; the dialog is the result.

- [ ] **Step 5: Verify idempotence — and make it observable**

Tap it a second time first. Expected: it finishes instantly and does **nothing** — the persisted cursor is already at the end of the manifest, the Worker answers `cursor == since`, and the walk breaks on the first page. That is the resumability check, and it is all a plain second tap can ever prove.

It is **not** the idempotence check, and the first draft of this plan claimed it was. A run that applies no objects reports every action as NOOP trivially; the interesting claim is that re-applying the *same bytes* to a database that already holds them decides NOOP, which is what says `content_hash` is stable across the wire.

So drive the replay path:

```fish
adb shell run-as com.landrecords.app cat shared_prefs/sync.xml   # note manifest_cursor
```

Long-press Settings → Backfill data → confirm the replay. Expected:

- every batch is re-downloaded and re-imported (`batchesApplied` returns to its first-run number),
- `blobsDownloaded` is **0** and `blobsSkipped` is the full blob count — every sha is already in `BlobStore`, which is what makes the replay cheap,
- **every row action is `NOOP`**: zero INSERT, zero UPDATE.

If the replay inserts or updates a single row, `content_hash` is not stable across the wire and **stop here**. That is a merge-layer bug — a column that round-trips through JSON as a different type, or a null/empty-string confusion — and it will corrupt dad's corpus quietly rather than loudly. It is not a UI bug and it is not something to work around in `Backfill`.

- [ ] **Step 6: Measure the English-name gap — the plan's highest-risk unknown**

Before anything is deleted, find out whether a pure-R2 restore carries any `script='en'` place names. On the laptop, against the corpus `land.mjs` pushed:

```fish
cd ~/Desktop/projects/irmsc
node packages/sync/land.mjs status
sqlite3 land.db "SELECT script, COUNT(*) FROM place_name WHERE deleted = 0 GROUP BY script;"
sqlite3 land.db "SELECT place_id, script, source, name FROM place_name WHERE deleted = 0 ORDER BY place_id LIMIT 20;"
```

Also count how many places fall outside the two districts whose catalogues ship in the APK:

```fish
sqlite3 land.db "SELECT substr(uid, 4, 2) AS district, COUNT(*) FROM place WHERE deleted = 0 GROUP BY 1;"
```

Record both answers in this file before continuing. **They do not change *whether* `PlaceRow.englishName(level)` exists — Task 6 Step 6 writes it either way — they change what it will actually return**, which is what Task 7's projection paths and Task 8's View/Share pills depend on:

- **If `en` rows exist** for every place: `englishName` returns them and the visible tree matches the laptop's exactly.
- **If they do not**: `englishName` falls back to a reverse-lookup through `ui/property/CascadeData.kt` (`districts()` → 34, `talukasFor(ctx, code)`, `villagesFor(ctx, d, t)` → `GeoItem.en`), which ships assets for **district 15 (Anand) and 16 (Kheda) only**. Anything outside 15/16 falls back to **the Gujarati name**, never a transliteration and never a guess — so the `Documents/LandRecords` folder for such a place will differ from the laptop's. That is a known, written-down divergence, not a bug to hide: write the district counts here so the next reader knows how many places it affects.

Either way, **nothing else in this plan may derive a folder name.** One function, one answer.

- [ ] **Step 7: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src/main/res/values/strings.xml apps/android/app/src/main/java/com/landrecords/app/ui/settings/SettingsScreen.kt
git commit -m "feat(app): Settings — Backfill data, restoring rows and blobs from R2"
```

---

### Task 4: Salvage `placeIdOf` out of `LegacyMigration`

`LegacyMigration.kt:350` is documented as *"**The** place_id for a stored property. Every caller must use this one function… a disagreement would give one survey two `survey_uid`s."* Six of its nine callers are **retained** code. Deleting the 377-line file as a unit therefore breaks four surviving files — so the resolver moves out first, on its own, with a test.

**Files:**
- Create: `apps/android/app/src/main/java/com/landrecords/app/data/place/PlaceResolve.kt`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/data/sync/LegacyMigration.kt`
- Modify: `data/LandRecordsRepository.kt`, `fetch/FetchFiler.kt`, `fetch/Vf712Curation.kt`, `fetch/FetchBackfill.kt`, `data/sync/SyncParents.kt`
- Test: `apps/android/app/src/test/java/com/landrecords/app/data/place/PlaceResolveOrderTest.kt`

**Interfaces:**
- Consumes: `PlaceCodes`, `CascadeMatch`, `CascadeData`, `Identity`.
- Produces:
  - `PlaceResolve.resolveCodes(context, d, t, v): Triple<String,String,String>?`
  - `PlaceResolve.resolveCodesBoth(context, d, t, v, dGu, tGu, vGu): Triple<…>?`
  - `PlaceResolve.placeIdOf(context, d, t, v, dGu, tGu, vGu): String`
  - `PlaceResolve.bothWith(resolve, …)` — **pure**, the four-attempt order, which is what the test drives.

- [ ] **Step 1: Write the failing order test**

`apps/android/app/src/test/java/com/landrecords/app/data/place/PlaceResolveOrderTest.kt`:

```kotlin
package com.landrecords.app.data.place

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The four-attempt fallback is real measured behaviour, not defensiveness: "Nadiad Gramya"
 * resolves only through English and વળેટવા only through Gujarati, and the catalogue's own
 * pairing is per-level, so a place whose taluka is findable in one script and whose village is
 * findable in the other still has to resolve rather than fall back to a provisional id.
 *
 * Order matters and is asserted, because a reordering that still "works" on today's data can
 * quietly give one village two place_ids on tomorrow's.
 */
class PlaceResolveOrderTest {

    private val seen = mutableListOf<Triple<String, String, String>>()

    private fun record(hit: Triple<String, String, String>?): (String, String, String) -> Triple<String, String, String>? =
        { d, t, v -> seen.add(Triple(d, t, v)); if (seen.size == 4) hit else null }

    @Test
    fun triesEnglishThenGujaratiThenBothMixes() {
        val out = PlaceResolve.bothWith(
            record(Triple("15", "03", "029")),
            "Nadiad", "Nadiad Gramya", "Valetva",
            "નડિયાદ", "નડિયાદ ગ્રામ્ય", "વળેટવા",
        )
        assertEquals(Triple("15", "03", "029"), out)
        assertEquals(
            listOf(
                Triple("Nadiad", "Nadiad Gramya", "Valetva"),
                Triple("નડિયાદ", "નડિયાદ ગ્રામ્ય", "વળેટવા"),
                Triple("Nadiad", "નડિયાદ ગ્રામ્ય", "વળેટવા"),
                Triple("નડિયાદ", "Nadiad Gramya", "Valetva"),
            ),
            seen,
        )
    }

    @Test
    fun stopsAtTheFirstHit() {
        val out = PlaceResolve.bothWith({ _, _, _ -> Triple("16", "01", "007") }, "a", "b", "c", "d", "e", "f")
        assertEquals(Triple("16", "01", "007"), out)
    }

    /** "Don't know" beats a guess: merging two different villages corrupts real land records. */
    @Test
    fun givesUpRatherThanGuess() {
        assertNull(PlaceResolve.bothWith({ _, _, _ -> null }, "a", "b", "c", "d", "e", "f"))
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*PlaceResolveOrderTest'
```

Expected: FAIL — unresolved reference `PlaceResolve`.

- [ ] **Step 3: Write `data/place/PlaceResolve.kt`**

Move the bodies of `LegacyMigration.resolveCodes` (line 316) and `resolveCodesBoth` (line 368) verbatim, and re-signature `placeIdOf` off the **six name strings** instead of `PropertyEntity` — the entity is deleted in Task 11 and this function must outlive it.

```kotlin
package com.landrecords.app.data.place

import android.content.Context
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.ui.property.CascadeData

/**
 * **The** place_id resolver. Every caller must use this one function.
 *
 * The fetch filer, the auto-fetch queue and the sync-parent writer all have to derive the same
 * id for the same village — a disagreement would give one survey two `survey_uid`s and silently
 * duplicate every row hanging off it. Centralised here for exactly that reason; do not re-derive
 * it inline.
 *
 * Lifted out of LegacyMigration (which this plan deletes) unchanged in behaviour, and
 * re-signatured off six name strings rather than a PropertyEntity, because the entity goes too.
 */
object PlaceResolve {

    /** Resolve to cascade codes, or null when the catalogue cannot do it unambiguously. */
    fun resolveCodes(context: Context, district: String, taluka: String, village: String): Triple<String, String, String>? {
        // 1. Codes AnyRoR itself gave us — authoritative: the site's own option values.
        PlaceCodes.lookup(context, district, taluka, village)?.let { return it }
        // 2. Otherwise the bundled catalogue, matched the tolerant way the live cascade does.
        val d = CascadeMatch.pick(district, CascadeData.districts(context)) { listOf(it.en, it.gu) } ?: return null
        val t = CascadeMatch.pick(taluka, CascadeData.talukasFor(context, d.code).orEmpty()) { listOf(it.en, it.gu) } ?: return null
        val v = CascadeMatch.pick(village, CascadeData.villagesFor(context, d.code, t.code).orEmpty()) { listOf(it.en, it.gu) } ?: return null
        return Triple(d.code, t.code, v.code)
    }

    /** The four-attempt order, with the resolver injected so it can be tested without a Context. */
    fun bothWith(
        resolve: (String, String, String) -> Triple<String, String, String>?,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ): Triple<String, String, String>? =
        resolve(district, taluka, village)
            ?: resolve(districtGu, talukaGu, villageGu)
            ?: resolve(district, talukaGu, villageGu)
            ?: resolve(districtGu, taluka, village)

    fun resolveCodesBoth(
        context: Context,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ): Triple<String, String, String>? =
        bothWith({ d, t, v -> resolveCodes(context, d, t, v) }, district, taluka, village, districtGu, talukaGu, villageGu)

    fun placeIdOf(
        context: Context,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ): String {
        val codes = resolveCodesBoth(context, district, taluka, village, districtGu, talukaGu, villageGu)
        return if (codes != null) Identity.placeId(codes.first, codes.second, codes.third)
        else Identity.provisionalPlaceId(district, taluka, village)
    }
}
```

- [ ] **Step 4: Make `LegacyMigration` delegate**

Replace the three moved function bodies in `data/sync/LegacyMigration.kt` with one-line delegations, so the file still compiles and its own `run()` still works until Task 11 deletes it:

```kotlin
    fun resolveCodes(context: Context, district: String, taluka: String, village: String) =
        PlaceResolve.resolveCodes(context, district, taluka, village)

    fun resolveCodesBoth(
        context: Context,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ) = PlaceResolve.resolveCodesBoth(context, district, taluka, village, districtGu, talukaGu, villageGu)

    fun placeIdOf(context: Context, property: com.landrecords.app.data.db.PropertyEntity): String =
        PlaceResolve.placeIdOf(
            context,
            property.district, property.taluka, property.village,
            property.districtGu, property.talukaGu, property.villageGu,
        )
```

- [ ] **Step 5: Repoint the retained callers**

Change these to call `PlaceResolve` directly, so nothing retained imports `LegacyMigration` any more:

- `data/LandRecordsRepository.kt:184` (`queueAutoFetch`), `:223` (`surveyUidOf`)
- `fetch/FetchFiler.kt:72` (`placeIdFor`)
- `fetch/Vf712Curation.kt:62`, `:94`
- `fetch/FetchBackfill.kt:53`, `:90`
- `data/sync/SyncParents.kt:92` (`resolveCodesBoth`)

Each still has a `PropertyEntity` in hand at this point, so the call site becomes `PlaceResolve.placeIdOf(context, p.district, p.taluka, p.village, p.districtGu, p.talukaGu, p.villageGu)`.

**Two more references are documentation, not code, and they break just as loudly.** KDoc `[…]` links resolve at compile time and become dangling the moment the class is deleted:

- `data/sync/SyncParents.kt:80` — `…the ONE resolver every other resolver uses (see [LegacyMigration.placeIdOf])` → `[PlaceResolve.placeIdOf]`
- `fetch/FetchFiler.kt:70` — `/** Delegates to the ONE resolver — see [LegacyMigration.placeIdOf]. */` → `[PlaceResolve.placeIdOf]`

`SyncParents.kt:13` also names `[LegacyMigration]` in its class doc, as the thing that "runs once at upgrade". That sentence stops being true in Task 11 rather than here, so leave the prose alone for now and rewrite it there — but note that it is the third dangling link waiting to happen.

Confirm nothing retained is left:

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rn "LegacyMigration" --include='*.kt' . | grep -v '^./data/sync/LegacyMigration.kt' | grep -v '^./ui/fetch/'
```

Grep for the bare name, not `LegacyMigration\.` — the dotted form is what hid the two KDoc links in the first draft, and it would hide `SyncParents.kt:13` too.

Expected after this step: `MainActivity.kt` (`backup`/`run`, unwired in Task 11), `data/sync/MarkBackfill.kt` (deleted in Task 11) and `data/sync/SyncParents.kt:13` (the prose link, rewritten in Task 11). Nothing else.

- [ ] **Step 6: Run tests and build**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
```

Expected: PASS, including the 3 new tests.

- [ ] **Step 7: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "refactor(app): move the one place_id resolver out of LegacyMigration"
```

---

### Task 5: Move `parseCaseList` out of `ui/fetch/`

`fetch/IrcmsDriver.kt:5` imports `com.landrecords.app.ui.fetch.parseCaseList` and uses it at `:120`. The driver is **retained** (spec §4.3) and the directory is deleted — this is the one build break a directory-level `rm` produces, and it is worth fixing on its own because the parser is the best pure-test target in the whole codebase.

**Files:**
- Create: `apps/android/app/src/main/java/com/landrecords/app/fetch/IrcmsCaseList.kt`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/ui/fetch/IrcmsFetchScreen.kt`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/fetch/IrcmsDriver.kt`
- Test: `apps/android/app/src/test/java/com/landrecords/app/fetch/IrcmsCaseListTest.kt`

**Interfaces:**
- Consumes: `CasesStore.identity(caseNo, parties, office, dtv)`.
- Produces: `fetch/IrcmsCaseList.kt` exporting `internal data class ScrapedCase` and `internal fun parseCaseList(json: String): Pair<String, List<ScrapedCase>>`, behaviour unchanged.

- [ ] **Step 1: Write the failing test**

`apps/android/app/src/test/java/com/landrecords/app/fetch/IrcmsCaseListTest.kt`:

```kotlin
package com.landrecords.app.fetch

import org.junit.Assert.assertEquals
import org.junit.Test

class IrcmsCaseListTest {

    @Test
    fun readsTokenAndRowsInTableOrder() {
        val (token, cases) = parseCaseList(
            """{"token":"tok-1","cases":[
              {"casekey":"k1","dataId":"d1","offcode":"o","sr":"1","caseNo":"C/1","status":"S","office":"O","dtv":"D","parties":"P","survno":"221"},
              {"casekey":"k2","dataId":"d2","offcode":"o","sr":"2","caseNo":"C/2","status":"S","office":"O","dtv":"D","parties":"Q","survno":"222"}
            ]}""",
        )
        assertEquals("tok-1", token)
        assertEquals(listOf("C/1", "C/2"), cases.map { it.caseNo })
    }

    /**
     * The casekey embeds the survey number, so the SAME case listed under two surveys has two
     * keys. iRCMS's own data-id is the identity, and the desktop scraper dedupes on it too
     * (packages/core/scrape.mjs) — both machines must therefore drop exactly the same rows.
     */
    @Test
    fun collapsesOneCaseListedUnderTwoSurveys() {
        val (_, cases) = parseCaseList(
            """{"token":"t","cases":[
              {"casekey":"k1","dataId":"same","caseNo":"C/1","parties":"P","office":"O","dtv":"D","survno":"221"},
              {"casekey":"k2","dataId":"same","caseNo":"C/1","parties":"P","office":"O","dtv":"D","survno":"222"}
            ]}""",
        )
        assertEquals(1, cases.size)
    }

    /**
     * The failure path logs before it returns, and the unit-test `android.jar` is a stub whose
     * `Log.w` throws "not mocked" unless the build says otherwise. Task 1 Step 2 put
     * `testOptions { unitTests.isReturnDefaultValues = true }` in build.gradle.kts for exactly
     * this test — without it this fails on the LOGGING, with a message that names neither the
     * function nor the assertion.
     */
    @Test
    fun malformedInputIsEmpty() {
        assertEquals("" to emptyList<ScrapedCase>(), parseCaseList("not json"))
        assertEquals(0, parseCaseList("""{"token":"t"}""").second.size)
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*IrcmsCaseListTest'
```

Expected: FAIL — unresolved reference `parseCaseList` in package `com.landrecords.app.fetch`.

- [ ] **Step 3: Move the code**

Cut `internal data class ScrapedCase` (`ui/fetch/IrcmsFetchScreen.kt:318`) and `internal fun parseCaseList` (`:338`) **verbatim** into a new `fetch/IrcmsCaseList.kt` with `package com.landrecords.app.fetch` and the imports they need (`org.json.JSONObject`, `com.landrecords.app.data.storage.CasesStore`). Do not reword the comments — the data-id dedupe rationale is the reason the function is correct.

Then in `ui/fetch/IrcmsFetchScreen.kt` add `import com.landrecords.app.fetch.ScrapedCase` and `import com.landrecords.app.fetch.parseCaseList`, and in `fetch/IrcmsDriver.kt` **delete** line 5's `import com.landrecords.app.ui.fetch.parseCaseList` (same package now).

Note `CasesStore.identity` is only reached when `dataId` is blank; if it turns out to be Android-dependent, the JVM test still passes because both fixtures carry a `dataId`. If it is not, nothing changes.

- [ ] **Step 4: Run to verify it passes and nothing outside `ui/fetch` still imports it**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd app/src/main/java/com/landrecords/app; and grep -rn "ui.fetch" --include='*.kt' . | grep -v '^./ui/fetch/'
```

Expected: PASS, and the only remaining `ui.fetch` references are the 12 imports in `ui/nav/AppNav.kt:16-27`.

- [ ] **Step 5: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "refactor(app): move parseCaseList into fetch/ so the retained driver survives the wipe"
```

---

### Task 6: `LandQueries` — synced-table reads, alongside the legacy ones

Nothing switches over in this task. The new reads are added *beside* the old ones so they can be written, compiled and reasoned about while the app still works, and each screen flips in its own commit afterwards.

The unstated cost the spec does not mention is here: **reactivity dies with Room.** Every `Flow` the UI binds to is reactive only because Room's `InvalidationTracker` re-runs the DAO query on a write to `properties`/`surveys`/`records`. A hand-written query over a bare `SupportSQLiteDatabase` is one-shot, and `SyncDb.upsertAll` writes through `db.insert(...)`, invisible to any tracker. Without a replacement, Library and Survey Detail go static — a Backfill lands rows that never appear until the process restarts.

**Files:**
- Create: `apps/android/app/src/main/java/com/landrecords/app/data/sync/DbSignal.kt`
- Create: `apps/android/app/src/main/java/com/landrecords/app/data/LandQueries.kt`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/data/sync/SyncDb.kt`
- Modify: `packages/core/sync-db.mjs`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/data/LandRecordsRepository.kt`
- Test: `apps/android/app/src/test/java/com/landrecords/app/data/LandQueriesTest.kt`

**Interfaces:**
- Consumes: `SyncSchema`, `SyncDb`, `MergeEngine`, `Identity`, `PlaceResolve` (Task 4), `CascadeData`.
- Produces:
  - `SyncDb.readRows` becomes `internal`; **new** `SyncDb.query(db, sql, vararg args): List<Map<String, Any?>>`
  - `DbSignal.generation: StateFlow<Long>` / `DbSignal.tick()`
  - `LandQueries.PLACES / PLACE_BY_ID / SURVEYS_IN / SURVEY_BY_UID / RECORD_SETS / SURVEY_CARDS / MARKED` — SQL constants
  - `LandQueries.toPlace(row) : PlaceRow`, `toSurvey(row)`, `toRecordSet(row)`, `toMarked(row)`, `foldCards(rows)` — **pure**
  - `PlaceRow.englishName(context, level)` — the ONE folder-name answer (Global Constraints)
  - `LandWrites.tombstoneSurvey(db, surveyUid)` / `tombstonePlace(db, placeId)`
  - New repository methods, additive: `observePlaces()`, `observeSurveyCards()`, `observeSurveysIn(placeId)`, `observeSurveyRow(uid)`, `observeRecordSets(surveyUid)`, `observeMarkedRows()`, `setMarkOn(targetUid, color)`, `deleteSurveyUid(uid)`, `deletePlaceId(id)`

- [ ] **Step 1: Write the failing mapper test**

`apps/android/app/src/test/java/com/landrecords/app/data/LandQueriesTest.kt`:

```kotlin
package com.landrecords.app.data

import com.landrecords.app.data.model.RecordType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The SQL cannot be executed on the JVM tier (no SQLite, no Robolectric), so the two things
 * that CAN be tested are tested hard: the shape of the SQL as text, and the row→model fold.
 * Both are where the real bugs live — a missing `deleted = 0` shows dad deleted records, and a
 * wrong fold silently loses a record type off the stamp strip.
 */
class LandQueriesTest {

    /** Tombstones are rows. Every read must exclude them, in every table it touches. */
    @Test
    fun everyQueryFiltersTombstones() {
        for ((name, sql) in LandQueries.ALL) {
            val tables = Regex("(?:FROM|JOIN)\\s+(\\w+)").findAll(sql).map { it.groupValues[1] }.toList()
            val deletedPredicates = Regex("\\.deleted\\s*=\\s*0").findAll(sql).count()
            assertEquals("$name reads ${tables.size} tables but excludes tombstones $deletedPredicates times", tables.size, deletedPredicates)
        }
    }

    /**
     * The level of a place_name is only recoverable from the `source` suffix, and the two
     * writers disagree on the prefix: the app writes `legacy:<level>` (SyncParents.kt:54), the
     * laptop writes `anyror:<level>` (packages/sync/land.mjs:175). Matching on equality would
     * make every backfilled place nameless.
     */
    @Test
    fun placeNamesMatchTheSourceSuffixNotThePrefix() {
        assertTrue(LandQueries.PLACES.contains("LIKE '%:district'"))
        assertTrue(LandQueries.PLACES.contains("LIKE '%:village'"))
        assertTrue(!LandQueries.PLACES.contains("= 'legacy:"))
    }

    @Test
    fun foldsRecordSetsOntoTheirSurvey() {
        val rows = listOf(
            mapOf<String, Any?>("uid" to "gj:15:03:029/221_P", "place_id" to "gj:15:03:029", "token" to "221_P",
                "survey_no" to "221/પૈકી", "area" to "1-00-00", "assessment" to null, "tenure" to null,
                "land_use" to null, "as_of" to "01/08/2026", "record_type" to "INTEGRATED", "doc_count" to 3L),
            mapOf<String, Any?>("uid" to "gj:15:03:029/221_P", "place_id" to "gj:15:03:029", "token" to "221_P",
                "survey_no" to "221/પૈકી", "area" to "1-00-00", "assessment" to null, "tenure" to null,
                "land_use" to null, "as_of" to "01/08/2026", "record_type" to "IRCMS", "doc_count" to 0L),
            mapOf<String, Any?>("uid" to "gj:15:03:029/222", "place_id" to "gj:15:03:029", "token" to "222",
                "survey_no" to "222", "area" to null, "assessment" to null, "tenure" to null,
                "land_use" to null, "as_of" to null, "record_type" to null, "doc_count" to null),
        )
        val cards = LandQueries.foldCards(rows)
        assertEquals(2, cards.size)
        assertEquals(mapOf(RecordType.INTEGRATED to 3, RecordType.IRCMS to 0), cards[0].counts)
        // A survey with no record_set at all is still a card — it is what "not fetched yet" is.
        assertTrue(cards[1].counts.isEmpty())
    }

    /**
     * `record_set.blob_sha` is the column added on 2026-08-23 and it is the whole reason a
     * restored record set can be turned back into a document. Dropping it in the mapper would
     * not break a build — it would make Task 7's projection skip every INTEGRATED page and the
     * completeness gate report a corpus of nothing.
     */
    @Test
    fun recordSetCarriesItsBlobPointer() {
        val r = LandQueries.toRecordSet(
            mapOf("uid" to "s/INTEGRATED", "survey_uid" to "s", "record_type" to "INTEGRATED",
                "doc_count" to 1L, "as_of" to null, "blob_sha" to "f".repeat(64), "mark" to null),
        )
        assertEquals("f".repeat(64), r.blobSha)
        // VF712/IRCMS legitimately have none — their documents hang off vf_scan / ircms_order.
        assertNull(
            LandQueries.toRecordSet(
                mapOf("uid" to "s/VF712", "survey_uid" to "s", "record_type" to "VF712",
                    "doc_count" to 3L, "as_of" to null, "blob_sha" to null, "mark" to null),
            ).blobSha,
        )
    }

    /** Unknown metadata renders "—" (CLAUDE.md). A mapper must not invent "". */
    @Test
    fun nullsStayNull() {
        val s = LandQueries.toSurvey(
            mapOf("uid" to "p/1", "place_id" to "p", "token" to "1", "survey_no" to "1",
                "area" to null, "assessment" to null, "tenure" to null, "land_use" to null, "as_of" to null),
        )
        assertNull(s.area)
        assertNull(s.asOf)
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*LandQueriesTest'
```

Expected: FAIL — unresolved reference `LandQueries`.

- [ ] **Step 3: Open the one row reader — `SyncDb.query`**

Everything in Step 6 is a hand-written `SELECT`, and there is currently **no way for anything outside `SyncDb` to run one and get rows back**. `SyncDb.readRows` (`SyncDb.kt:62`) is `private`. It is also the only reader in the app that does the type normalisation the mappers assume: it walks the `Cursor`, reads `FIELD_TYPE_INTEGER` as `Long` and everything else as `String`, and writes SQL `NULL` as Kotlin `null`. `rowsByUid` and `allRows` are its only two public wrappers, and both are `SELECT *` on one table by uid — neither can express a join, a `GROUP BY` or a `LEFT JOIN … AND deleted = 0`.

Re-implementing that cursor walk inside `LandQueries` would be the second implementation of the rule that `doc_count` is a `Long` and not an `Int`, and the mappers (`(r[c] as? Number)?.toInt()`) are written against exactly one such rule. So widen the existing one instead:

In `data/sync/SyncDb.kt`, change the visibility and add the public entry point beside it:

```kotlin
    internal fun readRows(db: SupportSQLiteDatabase, sql: String, args: Array<Any?> = emptyArray()): List<Map<String, Any?>> {
```

```kotlin
    /**
     * Run one read against the synced tables and get normalised rows back.
     *
     * The ONE reader. SQLite is dynamically typed and the Cursor API makes you ask; getting that
     * wrong is not a crash, it is a `doc_count` that arrives as the string "3" and folds into a
     * card as 0. [readRows] already encodes the answer (INTEGER→Long, everything else→String,
     * NULL→null) and every mapper in LandQueries is written against it, so this exposes that one
     * implementation rather than starting a second.
     *
     * Callers pass whole SQL because these are hand-written joins over a schema Room no longer
     * describes; the SQL itself lives in LandQueries as named constants so it can be asserted on
     * in a JVM test (LandQueriesTest.everyQueryFiltersTombstones), which is the only tier that
     * can check it at all.
     */
    fun query(db: SupportSQLiteDatabase, sql: String, vararg args: Any?): List<Map<String, Any?>> =
        readRows(db, sql, arrayOf(*args))
```

`internal` rather than `public` for `readRows`: the module keeps its one reader, and nothing outside it can hand raw SQL to the private walk by accident.

- [ ] **Step 4: Write `data/sync/DbSignal.kt` and tick it inside `SyncDb`**

```kotlin
package com.landrecords.app.data.sync

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * What replaces Room's InvalidationTracker once Room is only an open helper.
 *
 * Every write in this app funnels through SyncDb.upsertAll, so one counter there is enough to
 * make every hand-written read reactive: a repository flow is `DbSignal.generation.map { query() }`.
 * Without it the Library and Survey Detail screens go STATIC — a Backfill or a queue fetch lands
 * rows that never appear until the process restarts, which reads as data loss.
 *
 * App-only display plumbing: it touches no row, no column and no content hash, so it does not
 * make SyncDb.kt diverge from packages/core/sync-db.mjs in anything the fixture measures.
 */
object DbSignal {
    private val _generation = MutableStateFlow(0L)
    val generation: StateFlow<Long> = _generation.asStateFlow()
    fun tick() { _generation.value = _generation.value + 1 }
}
```

In `SyncDb.upsertAll`, immediately before `return rows.size`:

```kotlin
        // Inside a transaction the rows are not visible to a reader yet, so ticking there would
        // publish uncommitted state. importBundle ticks once after it commits instead.
        if (!db.inTransaction()) DbSignal.tick()
```

and in `SyncDb.importBundle`, after `db.endTransaction()`:

```kotlin
        DbSignal.tick()
```

- [ ] **Step 5: Add the foreign-key indexes, on BOTH sides**

`SyncDb.createTables` currently creates only `<table>_updated`. The new reads join on `survey.place_id`, `record_set.survey_uid`, `place_name.place_id` and `mark.target_uid` — all unindexed full scans today. Indexes are not schema *content* and do not affect `content_hash`, but the two implementations must stay identical, so add them in both files.

In `apps/android/.../data/sync/SyncDb.kt`, inside `createTables`, after the `_updated` index:

```kotlin
        }
        // Join keys the UI reads on. Not schema content — they change no content_hash — but
        // without them every library render is a full table scan. Mirrored in
        // packages/core/sync-db.mjs; the two createTables must stay identical.
        db.execSQL("CREATE INDEX IF NOT EXISTS place_name_place ON place_name(place_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS survey_place ON survey(place_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS record_set_survey ON record_set(survey_uid)")
        db.execSQL("CREATE INDEX IF NOT EXISTS vf_scan_survey ON vf_scan(survey_uid)")
        db.execSQL("CREATE INDEX IF NOT EXISTS entry_survey ON entry(survey_uid)")
        db.execSQL("CREATE INDEX IF NOT EXISTS ircms_case_survey ON ircms_case(survey_uid)")
        db.execSQL("CREATE INDEX IF NOT EXISTS deed_link_survey ON deed_link(survey_uid)")
        db.execSQL("CREATE INDEX IF NOT EXISTS mark_target ON mark(target_uid)")
```

and the same eight, as `db.exec(...)`, at the end of `createTables` in `packages/core/sync-db.mjs` — after the `ALTER TABLE … ADD COLUMN` sweep and the `_updated` index, inside the same `for` loop's enclosing function. The two `createTables` must stay identical statement for statement.

- [ ] **Step 6: Write `data/LandQueries.kt`**

```kotlin
package com.landrecords.app.data

import android.content.Context
import androidx.sqlite.db.SupportSQLiteDatabase
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.sync.MergeEngine
import com.landrecords.app.data.sync.SyncDb
import com.landrecords.app.ui.property.CascadeData

/** A place, with whichever names the corpus actually carries. Identity is [placeId], a code triple. */
data class PlaceRow(
    val placeId: String,
    val districtCode: String?, val talukaCode: String?, val villageCode: String?,
    val districtEn: String?, val districtGu: String?,
    val talukaEn: String?, val talukaGu: String?,
    val villageEn: String?, val villageGu: String?,
) {
    // "Gujarat" has no equivalent column in the synced schema. It is a constant, so it is one here.
    val state: String get() = "Gujarat"

    enum class Level { DISTRICT, TALUKA, VILLAGE }

    /**
     * **The** folder name for this place at [level] — the string `Documents/LandRecords/…` and
     * all four per-item stores are keyed on.
     *
     * There is exactly one of these functions, for the same reason there is exactly one
     * `placeIdOf`: the projection writes the folder, Survey Detail's View/Share pill stats it,
     * and the fetch filer writes into it. Two derivations that disagree do not fail — they write
     * one folder and read another, and dad sees a survey with no documents.
     *
     * Order:
     *  1. the `script='en'` place_name row, when the corpus carries one;
     *  2. a reverse-lookup through the bundled CascadeData catalogue by CODE — which ships
     *     assets for district 15 (Anand) and 16 (Kheda) ONLY;
     *  3. the Gujarati name itself.
     *
     * Step 3 is deliberate and is never a transliteration. A place outside 15/16 with no `en`
     * row gets a Gujarati folder that will not match the laptop's English one — a divergence
     * this plan records (Task 3 Step 6) rather than guesses its way past. Inventing "Bhalej"
     * from "ભાલેજ" is exactly the kind of made-up land data CLAUDE.md forbids.
     */
    fun englishName(context: Context, level: Level): String {
        val (en, gu, code) = when (level) {
            Level.DISTRICT -> Triple(districtEn, districtGu, districtCode)
            Level.TALUKA -> Triple(talukaEn, talukaGu, talukaCode)
            Level.VILLAGE -> Triple(villageEn, villageGu, villageCode)
        }
        en?.takeIf { it.isNotBlank() }?.let { return it }
        if (code != null) {
            val hit = when (level) {
                Level.DISTRICT -> CascadeData.districts(context).firstOrNull { it.code == code }
                Level.TALUKA -> districtCode?.let { d -> CascadeData.talukasFor(context, d).orEmpty().firstOrNull { it.code == code } }
                Level.VILLAGE -> if (districtCode != null && talukaCode != null)
                    CascadeData.villagesFor(context, districtCode, talukaCode).orEmpty().firstOrNull { it.code == code } else null
            }
            hit?.en?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return gu.orEmpty()
    }
}

data class SurveyRow(
    val uid: String, val placeId: String, val token: String, val surveyNo: String,
    val area: String?, val assessment: String?, val tenure: String?, val landUse: String?, val asOf: String?,
)

data class RecordSetRow(
    val uid: String, val surveyUid: String, val type: RecordType, val docCount: Int,
    val asOf: String?,
    /**
     * The captured page this record set was parsed from — the column added to both schema
     * mirrors on 2026-08-23. For INTEGRATED and DEEDS the laptop writes the HTML blob's sha here
     * (`land.mjs:918-920`); for VF712 and IRCMS it is null and the documents hang off
     * `vf_scan.blob_sha` / `ircms_order.blob_sha` instead. It is what lets Task 7 turn bytes
     * back into a viewable document, and what the completeness gate reads.
     */
    val blobSha: String?,
    val mark: String?,
)

data class SurveyCard(val survey: SurveyRow, val counts: Map<RecordType, Int>)

data class MarkedRow(
    val targetUid: String, val color: String, val type: RecordType,
    val surveyNo: String, val token: String, val placeId: String,
)

/**
 * Every read of the synced tables.
 *
 * Physical column order per table is `uid, content_hash, updated_at, origin, <content…>, deleted`
 * (SyncDb.allCols). Every query below carries `deleted = 0` on every table it touches, because a
 * tombstone is a row and a query without it shows dad records he deleted.
 */
object LandQueries {

    val PLACES = """
        SELECT p.uid AS place_id, p.district_code, p.taluka_code, p.village_code,
               MAX(CASE WHEN n.source LIKE '%:district' AND n.script = 'en' THEN n.name END) AS district_en,
               MAX(CASE WHEN n.source LIKE '%:district' AND n.script = 'gu' THEN n.name END) AS district_gu,
               MAX(CASE WHEN n.source LIKE '%:taluka'   AND n.script = 'en' THEN n.name END) AS taluka_en,
               MAX(CASE WHEN n.source LIKE '%:taluka'   AND n.script = 'gu' THEN n.name END) AS taluka_gu,
               MAX(CASE WHEN n.source LIKE '%:village'  AND n.script = 'en' THEN n.name END) AS village_en,
               MAX(CASE WHEN n.source LIKE '%:village'  AND n.script = 'gu' THEN n.name END) AS village_gu
          FROM place p
          LEFT JOIN place_name n ON n.place_id = p.uid AND n.deleted = 0
         WHERE p.deleted = 0
         GROUP BY p.uid
         ORDER BY p.district_code, p.taluka_code, p.village_code
    """.trimIndent()

    val SURVEYS_IN = "SELECT s.* FROM survey s WHERE s.place_id = ? AND s.deleted = 0 ORDER BY s.token"

    val SURVEY_BY_UID = "SELECT s.* FROM survey s WHERE s.uid = ? AND s.deleted = 0"

    val RECORD_SETS = """
        SELECT r.*, m.color AS mark
          FROM record_set r
          LEFT JOIN mark m ON m.target_uid = r.uid AND m.deleted = 0
         WHERE r.survey_uid = ? AND r.deleted = 0
    """.trimIndent()

    /** PLACES narrowed to one place. Same projection, so [toPlace] maps both. */
    val PLACE_BY_ID = PLACES.replace("WHERE p.deleted = 0", "WHERE p.uid = ? AND p.deleted = 0")

    val SURVEY_CARDS = """
        SELECT s.uid, s.place_id, s.token, s.survey_no, s.area, s.assessment, s.tenure, s.land_use, s.as_of,
               r.record_type, r.doc_count
          FROM survey s
          LEFT JOIN record_set r ON r.survey_uid = s.uid AND r.deleted = 0
         WHERE s.deleted = 0
         ORDER BY s.place_id, s.token
    """.trimIndent()

    val MARKED = """
        SELECT m.target_uid, m.color, r.record_type, s.survey_no, s.token, s.place_id
          FROM mark m
          JOIN record_set r ON r.uid = m.target_uid AND r.deleted = 0
          JOIN survey s ON s.uid = r.survey_uid AND s.deleted = 0
         WHERE m.deleted = 0
         ORDER BY m.color, s.place_id, s.token
    """.trimIndent()

    val ALL = mapOf(
        "PLACES" to PLACES, "PLACE_BY_ID" to PLACE_BY_ID, "SURVEYS_IN" to SURVEYS_IN,
        "SURVEY_BY_UID" to SURVEY_BY_UID, "RECORD_SETS" to RECORD_SETS,
        "SURVEY_CARDS" to SURVEY_CARDS, "MARKED" to MARKED,
    )

    // ---- pure mappers ----------------------------------------------------

    private fun s(r: Map<String, Any?>, c: String) = r[c] as? String
    private fun i(r: Map<String, Any?>, c: String) = (r[c] as? Number)?.toInt() ?: 0

    fun toPlace(r: Map<String, Any?>) = PlaceRow(
        placeId = r["place_id"] as String,
        districtCode = s(r, "district_code"), talukaCode = s(r, "taluka_code"), villageCode = s(r, "village_code"),
        districtEn = s(r, "district_en"), districtGu = s(r, "district_gu"),
        talukaEn = s(r, "taluka_en"), talukaGu = s(r, "taluka_gu"),
        villageEn = s(r, "village_en"), villageGu = s(r, "village_gu"),
    )

    fun toSurvey(r: Map<String, Any?>) = SurveyRow(
        uid = r["uid"] as String, placeId = r["place_id"] as String,
        token = s(r, "token").orEmpty(), surveyNo = s(r, "survey_no").orEmpty(),
        area = s(r, "area"), assessment = s(r, "assessment"), tenure = s(r, "tenure"),
        landUse = s(r, "land_use"), asOf = s(r, "as_of"),
    )

    fun toRecordSet(r: Map<String, Any?>) = RecordSetRow(
        uid = r["uid"] as String, surveyUid = s(r, "survey_uid").orEmpty(),
        type = RecordType.valueOf(s(r, "record_type") ?: "INTEGRATED"),
        docCount = i(r, "doc_count"), asOf = s(r, "as_of"),
        blobSha = s(r, "blob_sha"), mark = s(r, "mark"),
    )

    /**
     * One row of [MARKED]. Split out because `Handle` (Task 9) is keyed on the target uid and
     * nothing else — a mark is polymorphic over record_set / ircms_case / vf_scan / entry, so
     * the uid is the only field every kind shares.
     */
    fun toMarked(r: Map<String, Any?>) = MarkedRow(
        targetUid = r["target_uid"] as String,
        color = s(r, "color").orEmpty(),
        type = runCatching { RecordType.valueOf(s(r, "record_type") ?: "") }.getOrDefault(RecordType.INTEGRATED),
        surveyNo = s(r, "survey_no").orEmpty(),
        token = s(r, "token").orEmpty(),
        placeId = s(r, "place_id").orEmpty(),
    )

    /** Collapse the SURVEY_CARDS join back into one card per survey. Order is preserved. */
    fun foldCards(rows: List<Map<String, Any?>>): List<SurveyCard> {
        val out = LinkedHashMap<String, Pair<SurveyRow, MutableMap<RecordType, Int>>>()
        for (r in rows) {
            val uid = r["uid"] as String
            val entry = out.getOrPut(uid) { toSurvey(r) to LinkedHashMap() }
            val t = s(r, "record_type") ?: continue
            val type = runCatching { RecordType.valueOf(t) }.getOrNull() ?: continue
            entry.second[type] = i(r, "doc_count")
        }
        return out.values.map { SurveyCard(it.first, it.second) }
    }
}

/**
 * Deletions, as tombstones (CLAUDE.md). There is NO cascade in this schema — both halves open
 * SQLite with `PRAGMA foreign_keys = OFF` precisely so parents tombstone children explicitly —
 * so deleting a place means walking every child table by hand.
 *
 * **A child left out of this walk is not a cosmetic miss.** It survives un-tombstoned, it is
 * still `deleted = 0`, so the next `exportBundle` pushes it, the next backfill imports it, and
 * the row dad deleted is back. The first draft of this file walked five tables and missed five
 * more; those five would have resurrected on the first sync after a delete, and the failure
 * would have looked like the merge engine misbehaving rather than like an incomplete list.
 */
object LandWrites {

    /**
     * Children reachable directly by `survey_uid`. `survey_link` is here under its own column
     * name — a link whose current survey is gone is not knowledge any more, it is a dangling
     * reference. `deed_link` goes; `deed` and `deed_party` do NOT: a deed's identity is
     * place + office + doc_year + doc_no, one document legitimately touches several surveys
     * (confirmed at Bhalej 174/પૈકી1), and tombstoning it would delete another survey's record.
     */
    private val SURVEY_CHILDREN = listOf(
        "record_set" to "survey_uid",
        "vf_scan" to "survey_uid",
        "entry" to "survey_uid",
        "ircms_case" to "survey_uid",
        "survey_alias" to "survey_uid",
        "survey_link" to "current_survey_uid",
        "deed_link" to "survey_uid",
    )

    private fun live(row: Map<String, Any?>) = (row["deleted"] as? Number)?.toInt() != 1

    private fun tomb(db: SupportSQLiteDatabase, table: String, rows: List<Map<String, Any?>>) {
        if (rows.isEmpty()) return
        val now = System.currentTimeMillis()
        // maxUpdatedAt is read per BATCH, not per row: nextUpdatedAt is max(now, localMax + 1),
        // so re-reading it inside the loop would be N queries for the same answer.
        val max = SyncDb.maxUpdatedAt(db)
        SyncDb.upsertAll(db, table, rows.map { MergeEngine.tombstone(table, it, now, max) })
    }

    /**
     * Every `mark` whose target is one of [uids].
     *
     * `mark` is user-authored and CLAUDE.md says scrapers may never write it. This is not a
     * scraper: it is dad deleting the thing the mark points at, and a mark on a deleted record
     * is not knowledge worth keeping — it is a row that will re-export for ever and re-appear on
     * the next backfill pointing at nothing. It is still written the same way as every other
     * user-authored change: through the merge layer, as a tombstone, never as a DELETE.
     */
    private fun tombstoneMarksFor(db: SupportSQLiteDatabase, uids: Set<String>) {
        if (uids.isEmpty()) return
        tomb(db, "mark", SyncDb.allRows(db, "mark").filter { live(it) && it["target_uid"] in uids })
    }

    fun tombstoneSurvey(db: SupportSQLiteDatabase, surveyUid: String) {
        // Collect first, tombstone after: `mark` and `ircms_order` are reached through the uids
        // of rows we are about to tombstone, so reading them afterwards would find nothing.
        val touched = HashSet<String>()
        touched.add(surveyUid)

        for ((table, col) in SURVEY_CHILDREN) {
            val rows = SyncDb.allRows(db, table).filter { live(it) && it[col] == surveyUid }
            rows.forEach { touched.add(it["uid"] as String) }
            // ircms_order hangs off ircms_case.uid, not off survey_uid — the one child in this
            // schema that is two hops from a survey. Walk it while we still hold the case uids.
            if (table == "ircms_case" && rows.isNotEmpty()) {
                val caseUids = rows.map { it["uid"] as String }.toSet()
                val orders = SyncDb.allRows(db, "ircms_order").filter { live(it) && it["case_uid"] in caseUids }
                orders.forEach { touched.add(it["uid"] as String) }
                tomb(db, "ircms_order", orders)
            }
            tomb(db, table, rows)
        }

        SyncDb.rowsByUid(db, "survey", listOf(surveyUid))[surveyUid]?.takeIf(::live)?.let {
            tomb(db, "survey", listOf(it))
        }
        tombstoneMarksFor(db, touched)
    }

    fun tombstonePlace(db: SupportSQLiteDatabase, placeId: String) {
        for (row in SyncDb.allRows(db, "survey").filter { live(it) && it["place_id"] == placeId }) {
            tombstoneSurvey(db, row["uid"] as String)
        }
        // place_name is a child of place and was missing from the first draft: without this the
        // village keeps its names, they re-export, and the next backfill re-creates a named place
        // with no surveys under it — a ghost village card.
        tomb(db, "place_name", SyncDb.allRows(db, "place_name").filter { live(it) && it["place_id"] == placeId })
        SyncDb.rowsByUid(db, "place", listOf(placeId))[placeId]?.takeIf(::live)?.let {
            tomb(db, "place", listOf(it))
        }
        // place_merge rows pointing at this place are deliberately LEFT: they are the record that
        // a provisional id resolved here, and they are what stops the same provisional id being
        // re-resolved somewhere else. A merge record outlives the row it merged.
    }
}
```

**`deed` orphans are a known, accepted leftover.** Tombstoning every `deed_link` for a survey can leave a `deed` whose last link is gone. Walking that back would mean counting a deed's remaining live links, and a deed that is genuinely shared is the common case — so the cheap version is wrong and the correct version is a query per deed. It is left as a real orphan, it costs one row, and it is invisible in the UI because Deeds is read through `deed_link`. Written down so it is a decision rather than an oversight.

`PlaceRow.englishName` is the one function Task 3 Step 6's measurement feeds. It is written **whatever that measurement said** — if `en` rows exist it returns them on the first branch and the rest is dead weight that costs nothing; if they do not, the fallback is already in place. What the measurement changes is only the expectation you carry into Task 7's smoke test: whether the restored folder names match the laptop's, or whether the places outside districts 15/16 are Gujarati-named.

It takes a `Context` (CascadeData reads bundled assets), so it is **not** JVM-testable and there is deliberately no test for it here — the assertion that matters is the end-to-end one in Task 7 Step 6, where a real device's `Documents/LandRecords` tree is listed and compared against the laptop's.

- [ ] **Step 7: Add the repository methods, additively**

In `LandRecordsRepository`, keep every existing member and add:

```kotlin
    /**
     * The raw SQLite handle. Room's RoomDatabase exposes `openHelper` too, so this line is
     * IDENTICAL before and after the schema collapse — which is why the reads below survive
     * Task 11 without a single edit.
     */
    private val sql: SupportSQLiteDatabase get() = db.openHelper.writableDatabase

    /** One-shot read, re-run on every DbSignal tick. This is what replaces Room's reactivity. */
    private fun <T> reactive(read: suspend () -> T): Flow<T> =
        DbSignal.generation.map { read() }.flowOn(Dispatchers.IO).conflate()

    /**
     * Every read goes through SyncDb.query — the ONE row reader (Step 3). There is no second
     * cursor walk in this file, and adding one would be a second answer to "is doc_count a Long".
     */
    fun observePlaces(): Flow<List<PlaceRow>> = reactive { SyncDb.query(sql, LandQueries.PLACES).map(LandQueries::toPlace) }
    fun observeSurveyCards(): Flow<List<SurveyCard>> = reactive { LandQueries.foldCards(SyncDb.query(sql, LandQueries.SURVEY_CARDS)) }
    fun observeSurveysIn(placeId: String): Flow<List<SurveyRow>> = reactive { SyncDb.query(sql, LandQueries.SURVEYS_IN, placeId).map(LandQueries::toSurvey) }
    fun observeSurveyRow(uid: String): Flow<SurveyRow?> = reactive { SyncDb.query(sql, LandQueries.SURVEY_BY_UID, uid).firstOrNull()?.let(LandQueries::toSurvey) }
    fun observeRecordSets(surveyUid: String): Flow<List<RecordSetRow>> = reactive { SyncDb.query(sql, LandQueries.RECORD_SETS, surveyUid).map(LandQueries::toRecordSet) }
    fun observeMarkedRows(): Flow<List<MarkedRow>> = reactive { SyncDb.query(sql, LandQueries.MARKED).map(LandQueries::toMarked) }

    suspend fun placeById(placeId: String): PlaceRow? = withContext(Dispatchers.IO) {
        SyncDb.query(sql, LandQueries.PLACE_BY_ID, placeId).firstOrNull()?.let(LandQueries::toPlace)
    }

    /** No join: the uid IS the answer, so this is a single primary-key lookup. */
    suspend fun recordSetFor(surveyUid: String, type: RecordType): RecordSetRow? = withContext(Dispatchers.IO) {
        val uid = Identity.recordSetUid(surveyUid, type.name)
        SyncDb.rowsByUid(sql, "record_set", listOf(uid))[uid]
            ?.takeIf { (it["deleted"] as? Number)?.toInt() != 1 }
            ?.let(LandQueries::toRecordSet)
    }

    /** setMark keeps going through MarkSync — `mark` is USER_AUTHORED and has one writer. */
    suspend fun setMarkOn(targetUid: String, color: String?) = MarkSync.set(appContext!!, targetUid, color)

    suspend fun deleteSurveyUid(uid: String) = withContext(Dispatchers.IO) { LandWrites.tombstoneSurvey(sql, uid) ; DbSignal.tick() }
    suspend fun deletePlaceId(id: String) = withContext(Dispatchers.IO) { LandWrites.tombstonePlace(sql, id) ; DbSignal.tick() }
```

`findSurveyId`/`findSurveyIdIn` need no synced equivalent at all: `Identity.surveyUid(placeId, surveyNo)` **is** the answer, and only existence needs a query.

- [ ] **Step 8: Run everything**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd ~/Desktop/projects/irmsc; and npm run verify
```

Expected: PASS on all three, and `probe-tokenizer` prints **0 fused**.

- [ ] **Step 9: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src packages/core/sync-db.mjs
git commit -m "feat(app): LandQueries — reads over the synced tables, with a generation counter for reactivity"
```

---

### Task 7: The projection — turn restored bytes back into documents

**A restore that stops at rows and blobs gives dad a library he can browse and cannot open.** This is the half the first draft of the plan left out, and it is not a polish task: `BlobStore` is `filesDir/blobs/<sha256>`, a flat directory of content-addressed files with no names and no types, invisible to every file manager and to every screen. What dad actually opens is the *projection* — `Documents/LandRecords/<District>/<Taluka>/<Village>/Survey <N>/Integrated Record.pdf` — and the four per-item JSON stores under `filesDir/source/<D>/<T>/<V>/<survey>/{ircms,vf712,entries,deeds}` that the Cases / Scans / Entries / Deeds lists read.

Nothing in the wire format rebuilds either of those. The NDJSON carries rows; the blobs carry bytes; the *mapping* between them was, until 2026-08-23, held only in `RecordEntity.pdfPath` — a local column that is never synced. That is why `record_set.blob_sha` was added to both mirrors, and it is what this task consumes.

The four record types do not restore the same way, because they are not stored the same way:

| Type | Where the document is | What it takes to make it viewable |
|---|---|---|
| INTEGRATED | `record_set.blob_sha` → **the captured HTML page** (`land.mjs:858` writes `putBlob(page.content(), 'text/html')`) | load the HTML in a headless WebView and `WebViewCapture.renderPdf` |
| DEEDS | the **same** HTML blob (`land.mjs:920`), null when `doc_count = 0` | same render; `deeds.json` comes from the `deed` / `deed_party` / `deed_link` rows |
| VF712 | every `vf_scan.blob_sha`, each an `application/pdf` scan (`land.mjs:1039`) | project each scan, then `PdfMerge.merge` into one `VF-7-12.pdf` |
| IRCMS | every `ircms_order.blob_sha` under the survey's cases, each `application/pdf` (`land.mjs:1245`) | project each order, then `PdfMerge.merge`; `cases.json` from the `ircms_case` rows |
| (entries) | every `entry.blob_sha` + the extra pages listed in `entry.detail`, each an **image** (`land.mjs:746` uses `imageMime`) | `EntriesDownloader.imagesToPdf` per entry — the blobs are JPEG/PNG, not PDFs, and `PdfMerge` would reject them |

That last row is the trap. The laptop stores old-entry (નોંધ) scans as the images AnyRoR serves; the app's `EntriesStore` expects a `.pdf` per entry, because the app's own fetch path ran them through `EntriesDownloader.imagesToPdf` before filing. **A projection that hard-links an entry blob to `entry_12.pdf` writes a JPEG with a `.pdf` name**, and the Entries list opens a file the PDF viewer refuses. The images go through `imagesToPdf`, and that is why `web/EntriesDownloader.kt` is on the retained list.

`BlobStore.project` hard-links and falls back to a copy across filesystems, so projecting 54 MB of blobs costs almost no extra disk. `BlobStore.ingest` is the wrong call here and must not be used: it writes a `blob` **row** with `origin = "app"` and a fresh `updated_at`, which would fight the authoritative row that arrived in the batch and churn the merge for ever. This task supplies files, never rows.

**Files:**
- Create: `apps/android/app/src/main/java/com/landrecords/app/data/restore/Projection.kt`
- Test: `apps/android/app/src/test/java/com/landrecords/app/data/restore/ProjectionPlanTest.kt`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/sync/Backfill.kt`, `ui/settings/SettingsScreen.kt`

**Interfaces:**
- Consumes: `LandQueries` + `SyncDb.query` (Task 6), `PlaceRow.englishName`, `BlobStore.project/exists/fileFor/bytes`, `LandRecordsStorage.surveyDir/pdfName`, `CasesStore/VfScansStore/EntriesStore/DeedsStore`, `WebViewCapture.renderPdf`, `PdfMerge.merge`, `EntriesDownloader.imagesToPdf`, `HeadlessWebView`.
- Produces:
  - `Projection.completeness(rows): Map<String, Set<RecordType>>` — **pure**, the app's half of `land.mjs:1275`
  - `Projection.Item` / `Projection.planFor(...)` — **pure**
  - `suspend fun Projection.run(context, onProgress): Report`
  - `Backfill.Phase.PROJECT`, `State.surveysProjected`

- [ ] **Step 1: Write the failing completeness test**

The completeness rule is the one piece of this task that is a pure function, it is the acceptance criterion for the entire plan, and it already exists in JavaScript — so it is written twice and held to the same shape, exactly like every other rule in this repo.

`apps/android/app/src/test/java/com/landrecords/app/data/restore/ProjectionPlanTest.kt`:

```kotlin
package com.landrecords.app.data.restore

import com.landrecords.app.data.model.RecordType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The app's half of land.mjs:1275 `surveysWithGaps`.
 *
 * "There is a row" is not "there is a document". A row imported from another device names a blob
 * whose bytes live on that device; a machine that trusts the row reports the survey complete,
 * pushes a manifest naming bytes it never had, and leaves the document unrecoverable the moment
 * the other device is wiped. Measured on the real tablet import: 29 vf_scan rows across 5
 * surveys pointed at bytes the laptop had never seen.
 *
 * So HELD means: this device holds the bytes. Nothing else counts, and in particular no sha
 * comparison and no SyncDb.fingerprint match is ever used as the acceptance signal.
 */
class ProjectionPlanTest {

    private val a = "a".repeat(64)
    private val b = "b".repeat(64)
    private val c = "c".repeat(64)

    private fun rs(survey: String, type: String, count: Long, sha: String?) =
        Projection.RecordSetFact(surveyUid = survey, type = type, docCount = count.toInt(), blobSha = sha)

    @Test
    fun integratedNeedsItsPageBytes() {
        val held = setOf(a)
        assertEquals(
            setOf(RecordType.INTEGRATED),
            Projection.completeness(
                recordSets = listOf(rs("s", "INTEGRATED", 1, a)),
                scansBySurvey = emptyMap(), ordersBySurvey = emptyMap(), holds = held::contains,
            )["s"],
        )
        // Same row, bytes absent: NOT held. This is the whole point.
        assertTrue(
            Projection.completeness(
                recordSets = listOf(rs("s", "INTEGRATED", 1, a)),
                scansBySurvey = emptyMap(), ordersBySurvey = emptyMap(), holds = { false },
            )["s"].isNullOrEmpty(),
        )
    }

    /**
     * doc_count = 0 on a DEEDS row is "checked, none found" — a real answer, not a gap. Without
     * this branch every deed-less survey reports missing DEEDS for ever and re-queues on every run.
     */
    @Test
    fun deedsWithNoDeedsAreComplete() {
        val out = Projection.completeness(
            recordSets = listOf(rs("s", "DEEDS", 0, null)),
            scansBySurvey = emptyMap(), ordersBySurvey = emptyMap(), holds = { false },
        )
        assertEquals(setOf(RecordType.DEEDS), out["s"])
    }

    /** VF712 and IRCMS hold only when EVERY child blob is held — one missing scan is a gap. */
    @Test
    fun vf712NeedsEveryScan() {
        val rows = listOf(rs("s", "VF712", 2, null))
        assertEquals(
            setOf(RecordType.VF712),
            Projection.completeness(rows, mapOf("s" to listOf(b, c)), emptyMap(), setOf(b, c)::contains)["s"],
        )
        assertTrue(
            Projection.completeness(rows, mapOf("s" to listOf(b, c)), emptyMap(), setOf(b)::contains)["s"].isNullOrEmpty(),
        )
    }

    @Test
    fun ircmsNeedsEveryOrder() {
        val rows = listOf(rs("s", "IRCMS", 1, null))
        assertEquals(
            setOf(RecordType.IRCMS),
            Projection.completeness(rows, emptyMap(), mapOf("s" to listOf(b)), setOf(b)::contains)["s"],
        )
    }

    /** An entry scan is an IMAGE, never a PDF. Naming it .pdf is how the Entries list breaks. */
    @Test
    fun entryScansAreImagesAndNeedWrapping() {
        assertTrue(Projection.needsPdfWrap("image/jpeg"))
        assertTrue(Projection.needsPdfWrap("image/png"))
        assertTrue(!Projection.needsPdfWrap("application/pdf"))
        // Unknown mime: wrap nothing, project as-is. Guessing produces a corrupt file with a
        // confident name, which is worse than a file the viewer refuses honestly.
        assertTrue(!Projection.needsPdfWrap(""))
    }
}
```

- [ ] **Step 2: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*ProjectionPlanTest'
```

Expected: FAIL — unresolved reference `Projection`.

- [ ] **Step 3: Write `data/restore/Projection.kt`**

```kotlin
package com.landrecords.app.data.restore

import android.content.Context
import com.landrecords.app.data.LandQueries
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.storage.BlobStore
import com.landrecords.app.data.storage.CasesStore
import com.landrecords.app.data.storage.DeedsStore
import com.landrecords.app.data.storage.EntriesStore
import com.landrecords.app.data.storage.LandRecordsStorage
import com.landrecords.app.data.storage.VfScansStore
import com.landrecords.app.data.sync.SyncDb
import com.landrecords.app.fetch.HeadlessWebView
import com.landrecords.app.web.EntriesDownloader
import com.landrecords.app.web.PdfMerge
import com.landrecords.app.web.WebViewCapture
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Rebuild what dad actually opens, from what the backfill actually downloaded.
 *
 * BlobStore holds bytes under a sha; the synced rows say what each sha IS. This walks the
 * pointers — record_set.blob_sha, vf_scan.blob_sha, entry.blob_sha (+ entry.detail's extra
 * pages), ircms_order.blob_sha — and writes:
 *
 *   Documents/LandRecords/<D>/<T>/<V>/Survey <N>/{Integrated Record,VF-7-12,Deeds,iRCMS Cases}.pdf
 *   filesDir/source/<D>/<T>/<V>/<survey>/{ircms/cases.json, vf712/vf712.json,
 *                                         entries/entries.json, deeds/deeds.json} + their PDFs
 *
 * It is IDEMPOTENT and re-runnable: BlobStore.project short-circuits when the destination
 * already has the right length, and every manifest is rewritten from rows rather than merged.
 * Run it again after any backfill; run it again when a folder looks wrong.
 *
 * It writes NO rows. BlobStore.ingest would record a `blob` row with origin="app" and a fresh
 * updated_at, which fights the authoritative row that came in on the wire and churns the merge
 * for ever. project() only moves bytes.
 */
object Projection {

    // ---- pure ------------------------------------------------------------

    /** The columns of `record_set` completeness reads. Flattened so the rule can be tested. */
    data class RecordSetFact(val surveyUid: String, val type: String, val docCount: Int, val blobSha: String?)

    /**
     * Which record types this device actually HOLDS, per survey — the app's half of
     * land.mjs:1275 `surveysWithGaps`. [holds] answers "are these bytes on this device".
     *
     * Deliberately not a sha or fingerprint comparison against the laptop: two devices converge
     * on DOCUMENTS, and they legitimately differ in rows neither will ever both have.
     */
    fun completeness(
        recordSets: List<RecordSetFact>,
        scansBySurvey: Map<String, List<String?>>,
        ordersBySurvey: Map<String, List<String?>>,
        holds: (String) -> Boolean,
    ): Map<String, Set<RecordType>> {
        val have = (fun(sha: String?) = sha != null && holds(sha))
        val out = HashMap<String, MutableSet<RecordType>>()
        for (r in recordSets) {
            val type = runCatching { RecordType.valueOf(r.type) }.getOrNull() ?: continue
            val ok = when (type) {
                RecordType.INTEGRATED -> have(r.blobSha)
                // doc_count 0 is "checked, none found" — a real answer, not a gap.
                RecordType.DEEDS -> r.docCount == 0 || have(r.blobSha)
                RecordType.VF712 -> (scansBySurvey[r.surveyUid] ?: emptyList()).all(have)
                RecordType.IRCMS -> (ordersBySurvey[r.surveyUid] ?: emptyList()).all(have)
            }
            if (ok) out.getOrPut(r.surveyUid) { LinkedHashSet() }.add(type)
        }
        return out
    }

    /**
     * True when a blob's bytes are an image that has to be wrapped into a PDF before it can be
     * filed under a .pdf name. Entry scans are JPEG/PNG on the laptop (land.mjs:746 stores them
     * with imageMime); VF-7/12 scans and iRCMS orders are already PDFs.
     *
     * An unknown mime is NOT wrapped: producing a confident-looking file from bytes we cannot
     * identify is worse than a file the viewer refuses honestly.
     */
    fun needsPdfWrap(mime: String?): Boolean = mime == "image/jpeg" || mime == "image/png"

    // ---- the walk --------------------------------------------------------

    data class Report(
        val surveys: Int = 0,
        val filesWritten: Int = 0,
        val rendered: Int = 0,
        val missingBytes: Int = 0,
        val complete: Int = 0,
        val partial: Int = 0,
    )

    suspend fun run(context: Context, onProgress: (Report) -> Unit = {}): Report = withContext(Dispatchers.IO) {
        val db = com.landrecords.app.data.db.AppDatabase.get(context).openHelper.writableDatabase
        var report = Report()

        // One pass to build the place lookup; a per-survey PLACE_BY_ID would be N queries for
        // a table with tens of rows.
        val places = SyncDb.query(db, LandQueries.PLACES).map(LandQueries::toPlace).associateBy { it.placeId }
        val mimes = SyncDb.query(db, "SELECT uid, mime FROM blob WHERE deleted = 0")
            .associate { (it["uid"] as String) to (it["mime"] as? String) }

        val surveys = SyncDb.query(db, LandQueries.SURVEY_CARDS).let(LandQueries::foldCards).map { it.survey }
        for (survey in surveys) {
            val place = places[survey.placeId] ?: continue // a survey with no place is not projectable
            val d = place.englishName(context, PlaceRow.Level.DISTRICT)
            val t = place.englishName(context, PlaceRow.Level.TALUKA)
            val v = place.englishName(context, PlaceRow.Level.VILLAGE)
            if (d.isBlank() || t.isBlank() || v.isBlank()) continue // never write a folder called ""

> **CORRECTION — the four `File(...).writeBytes(...)` writes below do not work on this app.**
>
> `AndroidManifest.xml` caps `WRITE_EXTERNAL_STORAGE` at `maxSdkVersion="28"`, there is no
> `requestLegacyExternalStorage` and no `MANAGE_EXTERNAL_STORAGE`, and `targetSdk = 36`. A `File`
> write into `Documents/LandRecords` throws `EACCES` on API 29+. That is exactly why
> `LibraryWriter.writeRecord` branches to `writeViaMediaStore` on Q+ and `LibraryAccess`
> resolves stored paths through `MediaStore`. `LandRecordsStorage.surveyDir` has no caller in
> the tree today; Projection would be its first, and it would fail on every supported device.
>
> Second defect in the same call: `surveyDir` builds `"Survey ${surveyNo.trim()}"` with the `/`
> intact, while `LibraryWriter` writes `"Survey ${surveyNo.trim().replace('/','_')}"`. Survey
> `221/p` would project to a *nested* `Survey 221/p/` directory that no other code path reads.
>
> **Do this instead:** make `LibraryWriter.writeViaMediaStore` `internal` (it is already the
> single place that gets the relative path, the mime and the overwrite-delete right) and route
> every projection write through it, passing the same `district/taluka/village/Survey <safe>`
> relative directory `writeRecord` uses. Keep the pre-Q `File` branch it already has.

            val dir = LandRecordsStorage.surveyDir(d, t, v, survey.surveyNo)
            report = report.copy(surveys = report.surveys + 1)

            // ---- INTEGRATED / DEEDS: re-render the captured page -----------
            val sets = SyncDb.query(db, LandQueries.RECORD_SETS, survey.uid).map(LandQueries::toRecordSet)
            val integrated = sets.firstOrNull { it.type == RecordType.INTEGRATED }
            val html = integrated?.blobSha?.let { BlobStore.bytes(context, it) }
            if (html != null) {
                // The bytes are the page as it came off AnyRoR. Everything the app used to save
                // is derivable from them, which is why the laptop keeps them and not the PDF:
                // a re-fetch that changes nothing costs nothing, and the render can be redone
                // with a better stylesheet later.
                //
                // Write the re-render source where the app's own fetch path writes it, so
                // Regenerate and Export find it exactly where they always have.
                File(context.filesDir, "source/$d/$t/$v/${survey.surveyNo.trim().replace('/', '_')}")
                    .apply { mkdirs() }
                    .let { File(it, "integrated.html").writeText(String(html, Charsets.UTF_8)) }

                renderHtmlToPdf(context, html)?.let { pdf ->
                    File(dir.apply { mkdirs() }, LandRecordsStorage.pdfName(RecordType.INTEGRATED)).writeBytes(pdf)
                    report = report.copy(filesWritten = report.filesWritten + 1, rendered = report.rendered + 1)
                    val deeds = sets.firstOrNull { it.type == RecordType.DEEDS }
                    // Deeds ride the SAME page (the memory note, and §6) — same bytes, own name.
                    if (deeds != null && deeds.docCount > 0) {
                        File(dir, LandRecordsStorage.pdfName(RecordType.DEEDS)).writeBytes(pdf)
                        report = report.copy(filesWritten = report.filesWritten + 1)
                    }
                }
            } else if (integrated != null) {
                report = report.copy(missingBytes = report.missingBytes + 1)
            }

            projectVf712(context, db, survey.uid, d, t, v, survey.surveyNo, dir)
            projectEntries(context, db, survey.uid, d, t, v, survey.surveyNo, mimes)
            projectIrcms(context, db, survey.uid, d, t, v, survey.surveyNo, dir)
            projectDeeds(context, db, survey.uid, survey.placeId, d, t, v, survey.surveyNo)

            onProgress(report)
        }

        // ---- the acceptance number, computed the same way the laptop computes it ----
        val facts = SyncDb.query(db, "SELECT survey_uid, record_type, doc_count, blob_sha FROM record_set WHERE deleted = 0")
            .map { RecordSetFact(it["survey_uid"] as String, it["record_type"] as? String ?: "", ((it["doc_count"] as? Number)?.toInt() ?: 0), it["blob_sha"] as? String) }
        val scans = SyncDb.query(db, "SELECT survey_uid, blob_sha FROM vf_scan WHERE deleted = 0")
            .groupBy({ it["survey_uid"] as String }, { it["blob_sha"] as? String })
        val orders = SyncDb.query(
            db,
            "SELECT c.survey_uid AS survey_uid, o.blob_sha AS blob_sha FROM ircms_order o " +
                "JOIN ircms_case c ON c.uid = o.case_uid WHERE o.deleted = 0 AND c.deleted = 0",
        ).groupBy({ it["survey_uid"] as String }, { it["blob_sha"] as? String })
        val held = completeness(facts, scans, orders) { BlobStore.exists(context, it) }
        report = report.copy(
            complete = held.count { it.value.size == RecordType.values().size },
            partial = held.count { it.value.size in 1 until RecordType.values().size },
        )
        android.util.Log.i("LR", "projection: $report")
        report
    }

    /**
     * Render captured HTML to a PDF the way the app's own fetch path does — Chrome's print
     * engine through WebViewCapture, falling back to the canvas paginator. A headless WebView
     * per survey is expensive, so it is created once per call and reused.
     */
    private suspend fun renderHtmlToPdf(context: Context, html: ByteArray): ByteArray? = runCatching {
        val host = HeadlessWebView.create(context)
        try {
            withContext(Dispatchers.Main) {
                host.webView.loadDataWithBaseURL(
                    "https://anyror.gujarat.gov.in/", String(html, Charsets.UTF_8), "text/html", "utf-8", null,
                )
            }
            host.awaitNextLoad()
            WebViewCapture.renderPdf(host.webView, context.cacheDir)
        } finally {
            host.destroy()
        }
    }.onFailure { android.util.Log.w("LR", "projection render failed: ${it.message}") }.getOrNull()

    private suspend fun projectVf712(
        context: Context, db: androidx.sqlite.db.SupportSQLiteDatabase, surveyUid: String,
        d: String, t: String, v: String, surveyNo: String, dir: File,
    ) {
        val rows = SyncDb.query(db, "SELECT * FROM vf_scan WHERE survey_uid = ? AND deleted = 0 ORDER BY uid", surveyUid)
        if (rows.isEmpty()) return
        val store = VfScansStore.dir(context, d, t, v, surveyNo).apply { mkdirs() }
        val parts = ArrayList<ByteArray>()
        val entries = ArrayList<VfScansStore.ScanEntry>()
        rows.forEachIndexed { i, r ->
            val sha = r["blob_sha"] as? String ?: return@forEachIndexed
            val name = "scan_$i.pdf"
            if (!BlobStore.project(context, sha, File(store, name))) return@forEachIndexed
            BlobStore.bytes(context, sha)?.let(parts::add)
            entries.add(
                VfScansStore.ScanEntry(
                    index = i, period = r["period"] as? String ?: "", thok = r["thok"] as? String ?: "",
                    block = r["block"] as? String ?: "", oldSurvey = r["old_survey"] as? String ?: "",
                    status = "Ok", file = name,
                    // mark is user-authored and OUT of scope for this migration — dad re-marks.
                    mark = null,
                ),
            )
        }
        VfScansStore.writeManifest(context, d, t, v, surveyNo, entries)
        PdfMerge.merge(parts, context.cacheDir)?.let {
            File(dir.apply { mkdirs() }, LandRecordsStorage.pdfName(RecordType.VF712)).writeBytes(it)
        }
    }

    private suspend fun projectEntries(
        context: Context, db: androidx.sqlite.db.SupportSQLiteDatabase, surveyUid: String,
        d: String, t: String, v: String, surveyNo: String, mimes: Map<String, String?>,
    ) {
        val rows = SyncDb.query(db, "SELECT * FROM entry WHERE survey_uid = ? AND deleted = 0 ORDER BY uid", surveyUid)
        if (rows.isEmpty()) return
        val store = EntriesStore.dir(context, d, t, v, surveyNo).apply { mkdirs() }
        val items = ArrayList<EntriesStore.EntryItem>()
        for (r in rows) {
            val number = r["entry_number"] as? String ?: continue
            val red = (r["entry_type"] as? String) == "old"
            // detail carries {"pages":[sha,…]} for a multi-page scan; blob_sha is page 1.
            val pages = runCatching {
                val det = r["detail"] as? String ?: return@runCatching emptyList<String>()
                val arr = org.json.JSONObject(det).optJSONArray("pages") ?: return@runCatching emptyList<String>()
                (0 until arr.length()).map { arr.getString(it) }
            }.getOrDefault(emptyList()).ifEmpty { listOfNotNull(r["blob_sha"] as? String) }

            var fileName = ""
            if (pages.isNotEmpty()) {
                val bytes = pages.mapNotNull { BlobStore.bytes(context, it) }
                // The laptop stores entry scans as the IMAGES AnyRoR serves. EntriesStore — and
                // the Entries screen — expect a PDF. Hard-linking a JPEG to entry_12.pdf writes
                // a file with a lying extension that the viewer refuses; wrap it instead, the
                // same way the app's own fetch path did (AnyRorDriver.kt:499).
                val pdf = if (pages.any { needsPdfWrap(mimes[it]) }) {
                    EntriesDownloader.imagesToPdf(bytes, number)
                } else {
                    PdfMerge.merge(bytes, context.cacheDir)
                }
                if (pdf != null) {
                    fileName = "entry_${number.trim().replace(Regex("[^A-Za-z0-9]"), "_")}.pdf"
                    File(store, fileName).writeBytes(pdf)
                }
            }
            items.add(EntriesStore.EntryItem(number = number, red = red, file = fileName, mark = null))
        }
        EntriesStore.writeManifest(context, d, t, v, surveyNo, items)
    }

    private suspend fun projectIrcms(
        context: Context, db: androidx.sqlite.db.SupportSQLiteDatabase, surveyUid: String,
        d: String, t: String, v: String, surveyNo: String, dir: File,
    ) {
        val cases = SyncDb.query(db, "SELECT * FROM ircms_case WHERE survey_uid = ? AND deleted = 0 ORDER BY uid", surveyUid)
        if (cases.isEmpty()) return
        val store = CasesStore.dir(context, d, t, v, surveyNo).apply { mkdirs() }
        val entries = ArrayList<CasesStore.CaseEntry>()
        val parts = ArrayList<ByteArray>()
        cases.forEachIndexed { i, c ->
            val key = (c["survno"] as? String).orEmpty().ifBlank { (i + 1).toString() }
                .trim().replace(Regex("[^A-Za-z0-9]"), "_")
            val orders = SyncDb.query(
                db, "SELECT * FROM ircms_order WHERE case_uid = ? AND deleted = 0 ORDER BY ordinal", c["uid"] as String,
            )
            var orderName = ""
            for (o in orders) {
                val sha = o["blob_sha"] as? String ?: continue
                orderName = "case_${key}_order.pdf"
                if (BlobStore.project(context, sha, File(store, orderName))) {
                    BlobStore.bytes(context, sha)?.let(parts::add)
                }
            }
            entries.add(
                CasesStore.CaseEntry(
                    sr = (i + 1).toString(), dataId = c["data_id"] as? String ?: "",
                    caseNo = c["case_no"] as? String ?: "", status = c["case_status"] as? String ?: "",
                    office = c["office"] as? String ?: "", dtv = c["dtv"] as? String ?: "",
                    parties = c["parties"] as? String ?: "", survno = c["survno"] as? String ?: "",
                    hasOrder = orderName.isNotEmpty(),
                    // The synced schema has NO per-case detail blob — ircms_case carries no
                    // blob_sha, only ircms_order does. So a restored case has its metadata and
                    // its order scan, and no detail print. That is honest and it is visible:
                    // the Cases screen hides the View pill on an empty detailFile rather than
                    // opening nothing. Do not invent a filename here.
                    detailFile = "", orderFile = orderName, mark = null,
                ),
            )
        }
        CasesStore.writeManifest(context, d, t, v, surveyNo, entries)
        PdfMerge.merge(parts, context.cacheDir)?.let {
            File(dir.apply { mkdirs() }, LandRecordsStorage.pdfName(RecordType.IRCMS)).writeBytes(it)
        }
    }

    private suspend fun projectDeeds(
        context: Context, db: androidx.sqlite.db.SupportSQLiteDatabase, surveyUid: String, placeId: String,
        d: String, t: String, v: String, surveyNo: String,
    ) {
        // A deed belongs to a PLACE and reaches a survey through deed_link — one document
        // legitimately touches several surveys, so this joins rather than filtering.
        val rows = SyncDb.query(
            db,
            "SELECT dd.* FROM deed dd JOIN deed_link dl ON dl.deed_uid = dd.uid AND dl.deleted = 0 " +
                "WHERE dl.survey_uid = ? AND dd.deleted = 0 ORDER BY dd.doc_year, dd.doc_no",
            surveyUid,
        )
        if (rows.isEmpty()) return
        val deeds = rows.map { r ->
            val parties = SyncDb.query(
                db, "SELECT * FROM deed_party WHERE deed_uid = ? AND deleted = 0 ORDER BY ordinal", r["uid"] as String,
            ).map { DeedsStore.Party(it["party_type"] as? String ?: "", it["party_name"] as? String ?: "") }
            DeedsStore.Deed(
                office = r["office"] as? String ?: "", survey = surveyNo,
                docYear = r["doc_year"] as? String ?: "", docNo = r["doc_no"] as? String ?: "",
                docDate = r["doc_date"] as? String ?: "", amount = "",
                parties = parties, file = "",
            )
        }
        DeedsStore.writeManifest(context, d, t, v, surveyNo, deeds)
    }
}
```

Each of the four stores currently writes its manifest only from inside `save(...)`, which also expects freshly captured bytes. Add a `writeManifest(context, d, t, v, surveyNo, entries)` to each — it is the two lines `save` already ends with (`File(dir, MANIFEST).writeText(toJson(entries))`), lifted so a restore can call it without pretending to be a capture. Do not change `save`; it keeps calling the same helper.

- [ ] **Step 4: Run the projection at the end of every backfill**

In `sync/Backfill.kt`, add `PROJECT` to `Phase` and `surveysProjected` to `State`, and immediately before `_state.value = s.copy(running = false, phase = Phase.DONE)`:

```kotlin
            // Rows and bytes are in. Turn them back into documents — otherwise the Library
            // renders and nothing in it opens. Failure here is NOT fatal to the restore: the
            // bytes are safely stored and content-addressed, so the projection can be re-run
            // any time without another download.
            s = s.copy(phase = Phase.PROJECT)
            _state.value = s
            runCatching {
                val r = com.landrecords.app.data.restore.Projection.run(context) {
                    _state.value = s.copy(phase = Phase.PROJECT, surveysProjected = it.surveys)
                }
                s = s.copy(surveysProjected = r.surveys)
                android.util.Log.i("LR", "projection: complete=${r.complete} partial=${r.partial} missingBytes=${r.missingBytes}")
            }.onFailure { android.util.Log.w("LR", "projection failed (bytes are safe, re-runnable): ${it.message}") }
```

and extend `Backfill.summary` so the result line names documents, not just rows:

```kotlin
        return "$rows rows · $files files · ${humanBytes(s.bytesDownloaded)} · ${s.surveysProjected} surveys"
```

- [ ] **Step 5: Build, test, restore on the tablet**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb logcat -c; and adb logcat -s LR
```

Settings → Backfill data. The run now ends with a `projection:` line naming `complete` / `partial` / `missingBytes`.

- [ ] **Step 6: Check the tree against the laptop's — the acceptance test**

```fish
adb shell 'ls -R /sdcard/Documents/LandRecords | head -80'
adb shell 'find /sdcard/Documents/LandRecords -name "*.pdf" | wc -l'
adb shell run-as com.landrecords.app find files/source -name '*.json'
```

and on the laptop, the same corpus, **by completeness and never by sha**:

```fish
cd ~/Desktop/projects/irmsc
node packages/sync/land.mjs status
```

What must hold:

- every survey the laptop reports complete is complete on the device — same survey set, same record types,
- `missingBytes` is **0**: a record set that names a blob the device does not hold means the backfill did not finish, not that the projection failed,
- at least one Integrated PDF opens on the device and is the right survey,
- an entry PDF opens (this is the image-wrapping path — if it fails to open, `needsPdfWrap` is reading a mime the `blob` rows do not carry),
- the Cases / Scans / Entries / Deeds lists render from the restored JSON.

**Do not compare `SyncDb.fingerprint(db)` with the laptop's, and do not diff row counts.** The two devices are converged when they hold the same documents; they legitimately differ in rows. A fingerprint mismatch here would send you chasing a merge bug that is not there.

- [ ] **Step 7: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "feat(app): projection — rebuild Documents/LandRecords and the item stores from restored blobs"
```

---

### Task 8: Flip Library and Survey Detail onto the synced tables

These two screens are one navigation pair — Library is the only caller of the `survey` route — so they flip together or not at all. The `survey_uid` (`gj:15:03:029/221_P`) contains `:` and `/`, so it cannot be a bare path segment; it travels as an encoded **query** argument.

**Files:**
- Modify: `ui/nav/AppNav.kt`, `ui/library/LibraryViewModel.kt`, `ui/library/LibraryScreen.kt`, `ui/survey/SurveyDetailViewModel.kt`, `ui/survey/SurveyDetailScreen.kt`, `ui/site/SiteVisitScreen.kt`

**Interfaces:**
- Consumes: `observePlaces`, `observeSurveyCards`, `observeSurveyRow`, `observeRecordSets`, `setMarkOn` (Task 6); `PlaceRow.englishName` (Task 6 Step 6).
- Produces: `Routes.survey(uid: String)`, `Routes.site(uid: String)`; `VillageChip.placeId: String`; `SurveyDetailUiState.survey: SurveyRow?`.

- [ ] **Step 1: Carry uids as encoded query arguments**

In `ui/nav/AppNav.kt`, **first add the import the file does not have** — `Uri.encode`/`Uri.decode` are introduced by this step and `AppNav.kt` currently imports no `android.*` at all:

```kotlin
import android.net.Uri
```

then:

```kotlin
    const val SURVEY = "survey?uid={uid}&justAdded={justAdded}"
    const val SITE = "site?uid={uid}"

    fun survey(uid: String, justAdded: String? = null) =
        "survey?uid=${Uri.encode(uid)}&justAdded=${justAdded ?: ""}"
    fun site(uid: String) = "site?uid=${Uri.encode(uid)}"
```

**Re-signaturing `Routes.survey` breaks a caller in this same file, in this same step.** `AppNav.kt:145` — inside the `Routes.FETCH` composable — calls `Routes.survey(id, type.name)` with `id: Long`. After this change that is a type error, so the claim in Step 6 that the `ui/fetch/` blocks "still compile" is false unless they go. Step 6 deletes the three blocks that carry it.

A query argument, not a path segment, because `Uri.encode` turns `gj:15:03:029/221_P` into `gj%3A15%3A03%3A029%2F221_P` and a path matcher would still split on the decoded `/`.

```kotlin
/**
 * survey_uid carries ':' and '/'. Navigation decodes a query value once; some versions do not.
 * Decoding twice, or not at all, yields a uid that matches no row and the screen renders empty
 * — silently, with no error anywhere. Hence the guarded single decode.
 */
private fun uidArg(raw: String?): String {
    val v = raw.orEmpty()
    return if (v.contains("%3A") || v.contains("%2F")) Uri.decode(v) else v
}
```

Both `composable` blocks take `navArgument("uid") { type = NavType.StringType; defaultValue = "" }` and read it through `uidArg`.

- [ ] **Step 2: Rewrite `LibraryViewModel`**

`VillageChip.propertyId: Long` → `placeId: String`; `villageForSurvey: Map<Long,String>` → `Map<String,String>`; `queuedProperties: Set<Long>` → `Set<String>`. The two-flow `combine` of `observeProperties()` + `observeAllSurveyCards()` becomes `combine(repo.observePlaces(), repo.observeSurveyCards(), selectedId, query)`, and `private fun PropertyEntity?.breadcrumb()` (line 111) becomes `private fun PlaceRow?.breadcrumb()`, reading `districtGu ?: districtEn ?: "—"` and so on — **never inventing a name**.

`queued` (line 49: "the place has surveys but every one has zero counts") is the natural home for spec §1's Ready / Getting it / Waiting word. Keep the flag; Step 6 retargets the tap.

- [ ] **Step 3: Rewrite `LibraryScreen`**

- Signature: `onOpenSurvey: (String) -> Unit`; **drop** `onFetch`, `onBatchIrcms`, `onFetchStatus`.
- `SquareIconButton(Icons.Outlined.Sync, onFetchStatus, …)` at `:129` — remove; there is no queue console any more.
- The "All cases · 1 code" `DashedButton` (`:170`) and its re-fetch confirm dialog (`:244`) — remove; batch iRCMS was a scraping surface.
- `items(state.villages, key = { it.placeId })`, `vm.selectVillage(v.placeId)`, `confirmDeleteProp = v.placeId to v.name`.
- `items(state.surveys, key = { it.survey.uid })`, and the tile's tap becomes unconditional:

```kotlin
                    onClick = { onOpenSurvey(card.survey.uid) },
                    onLongClick = { confirmDeleteSurvey = card.survey.uid to card.survey.surveyNo },
```

- [ ] **Step 4: Rewrite `SurveyDetailViewModel`**

`SurveyDetailUiState.survey: SurveyRow?`, `records: Map<RecordType, RecordSetRow?>`, and the constructor takes `surveyUid: String`. `setMark(recordId: Long, mark: String?)` → `setMark(recordSetUid: String, mark: String?)` calling `repo.setMarkOn`. The place comes from `repo.observePlaces()` filtered on `survey?.placeId`, and `district`/`taluka`/`village` (the English storage keys the per-item stores are looked up by) come from `PlaceRow.englishName(...)` — with whatever fallback Task 3 Step 6 established.

- [ ] **Step 5: Rewrite `SurveyDetailScreen`**

Three gaps are real and must be handled, not papered over:

- **`RecordEntity.pdfPath` is still local and still never synced — but the *pointer* is no longer lost.** `record_set.blob_sha` (added to both mirrors on 2026-08-23) names the bytes, and Task 7's projection has already written the file at `Documents/LandRecords/<D>/<T>/<V>/Survey <safeToken>/<name>.pdf`. So `LibraryAccess.view/share(context, record?.pdfPath, …)` at `:232`/`:245` **derives** that path — through `PlaceRow.englishName`, never through a second folder-name derivation — and stats it. Two independent facts now exist and they must be read in the right order: `blobSha != null` says *a document exists somewhere*; the file stat says *it is on this device, right here*. Show the View/Share pills only on the second. When `blobSha` is non-null and the file is absent, the projection has not run (or failed) — the right response is to leave the pills hidden and let a re-run fix it, never to show a pill that opens nothing.
- **`RecordEntity.asOf`.** `record_set.as_of` is written `null` by the laptop on purpose (`land.mjs:904-905, 1042, 1242`) — the site's stamp goes on `survey.as_of`. So `:215-216` reads the **survey's** `as_of`, and renders `—` when it is null.
- **`RecordEntity.fetchedAt` has no equivalent.** The nearest column, `record_set.updated_at`, is `MergeEngine.nextUpdatedAt` — a per-device merge clock, deliberately excluded from the content hash. **Never render it as a time.**

`RecordCard`'s `onCases`/`onScans`/`onEntries`/`onDeeds`/`onViewAllEntries` are already nullable with `= null` defaults (`ui/components/RecordCard.kt:55-70`), so passing `null` compiles and hides the pills.

**Four parameters are non-nullable, not two**, and the first draft of this plan named the wrong pair at the wrong lines. The actual signature is `onView: () -> Unit` (`:49`), `onRegenerate: () -> Unit` (`:50`), `onShare: () -> Unit` (`:51`), `onGet: () -> Unit` (`:52`). Every one of them is a problem after this task:

- `onRegenerate` has no destination at all — `RegenerateScreen` goes in Step 6.
- `onView`/`onShare` must disappear when the derived file is not on disk, and a no-op lambda is not the same thing: the pill still renders, dad still taps it, and nothing happens.
- `onGet` gets a new job rather than losing one: `FetchQueue.enqueue` + `SyncRemote.postJob(surveyUid)`.

So make `onView`, `onRegenerate` and `onShare` nullable with `= null` defaults, matching the four that already are, and hide each pill when its lambda is null. The alternative — a `hasFile: Boolean` parameter — is worse: it puts the decision in the card, and the card cannot see the filesystem.

- [ ] **Step 6: Unwire the deleted-screen entry points**

In `AppNav.kt`, `LibraryScreen(...)` loses `onFetch`, `onBatchIrcms`, `onFetchStatus`; `SurveyDetailScreen(...)` keeps only `onSiteVisit`; `AddPropertyScreen(onAddByAnyror = …)` drops the argument (it already defaults to `{}` at `ui/property/AddPropertyScreen.kt:74`) and the button at `:151` goes.

**Delete three `composable(...)` blocks now, not in Task 11:**

- `Routes.FETCH` (`:135-156`) — this is the compile break. Its `onDoneNav` calls `Routes.survey(id, type.name)` with a `Long`, and `Routes.survey` now takes a `String` uid. There is no way to keep this block and keep Step 1.
- `Routes.REGEN` (`:124-134`) — it compiles, but it is only reachable from the `onRegenerate` argument this step removes from `SurveyDetailScreen`, so leaving it is leaving a route nothing can reach that still pins `RegenerateScreen`.
- `Routes.ANYROR_ADD` (`:165-172`) — same: `AddPropertyScreen` loses `onAddByAnyror` above, so nothing navigates here either.

Remove their route constants and builders (`FETCH`, `REGEN`, `ANYROR_ADD`, `fetch()`, `regen()`) in the same edit, and the three imports they pin (`FetchScreen`, `IrcmsFetchScreen`, `Vf712FetchScreen`, `RegenerateScreen`, `AnyrorAddScreen`).

The **read-only** `ui/fetch/` blocks stay routed and still compile: `IRCMS_CASES`, `VF_SCANS`, `ENTRIES`, `DEEDS`, `OLD_LINKS`, `FETCH_STATUS`, `IRCMS_BATCH`. They take a `Long` survey/property id, which this step does not change, and nothing navigates to them any more. Task 11 Step 5 decides their fate; leaving them reachable-by-route-only for three tasks is what keeps this task's diff reviewable.

`Routes.SITE` changes shape here too, so its `composable` block's `navArgument("surveyId") { LongType }` becomes `navArgument("uid") { StringType; defaultValue = "" }` read through `uidArg` — that one is not a compile error, it is a silently empty screen, which is worse.

`ui/site/SiteVisitScreen.kt:93` calls `app.repository.snapshot(surveyId)`; it becomes `repo.observeSurveyRow(uid)` + `placeById`. **This file is not in the spec's survivor list — that is an omission, and it is a real screen dad uses.**

- [ ] **Step 7: Build, test, and smoke on the tablet**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Smoke: the Library lists the villages and surveys that Task 3's Backfill loaded (not the legacy seed); tapping a parcel tile opens Survey Detail on the right survey; the stamp strip matches the record types; a colour mark set on a record survives a process restart (`adb shell am force-stop com.landrecords.app`, reopen).

- [ ] **Step 8: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "feat(app): Library and Survey Detail read the synced tables, keyed on survey_uid"
```

---

### Task 9: Marked, over the polymorphic `mark` table

**Files:**
- Modify: `ui/marked/MarkedViewModel.kt`, `ui/marked/MarkedScreen.kt`, `ui/marked/MarkColor.kt`

**Interfaces:**
- Consumes: `observeMarkedRows()` (Task 6), `MarkSync.set`.
- Produces: `MarkedViewModel.Handle.Record(recordSetUid: String)`.

- [ ] **Step 1: Fan the query out over every markable table**

`mark.target_uid` is polymorphic — `MarkSync.kt`'s own docs say a target is a `record_set` / `ircms_case` / `vf_scan` / `entry` uid. So `LandQueries.MARKED` can be joined per target table and **the whole `MarkedItems` JSON-manifest walk (`MarkedViewModel.kt:83-121`) collapses into one query**. Take it: the two-source `combine` becomes a single reactive flow, and `reload()` disappears.

Add `MARKED_CASES`, `MARKED_SCANS`, `MARKED_ENTRIES` beside `MARKED`, each joining `mark` → its table → `survey`, and union them in Kotlin ordered by colour.

- [ ] **Step 2: Re-key `Handle`**

`Handle.Record(recordId: Long)` → `Handle.Record(recordSetUid: String)`; `Case`/`Scan`/`Entry` keep their `(district, taluka, village, surveyNo, itemId)` shape **only** while the JSON stores remain the display copy. Once Step 1 lands, unmark goes through `MarkSync.set(context, targetUid, null)` for every kind, which writes the tombstone — and the JSON store update becomes a display-only mirror.

- [ ] **Step 3: Replace the `pdfPath IS NOT NULL` filter**

The old `observeMarked` filtered on `r.pdfPath IS NOT NULL`. There is no such column, and `record_set.blob_sha` is **not** a drop-in replacement for it: `blob_sha` says a document exists *somewhere in the corpus*, not that its bytes and its projected file are on this device. So the "has a PDF" test leaves SQL and becomes a filesystem stat in Kotlin, over the path derived through `PlaceRow.englishName` — the same derivation Task 7 wrote with and Task 8 reads with, never a fourth one. A row whose file is missing is listed **without** Send/Print rather than dropped, so a marked record never silently vanishes from the export screen; and because the file is a projection, the fix for a missing one is to re-run Backfill, not to re-fetch.

- [ ] **Step 4: Build, test, smoke**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Smoke: mark a record on Survey Detail; it appears on Marked under the right colour; unmark from Marked and it disappears from both, and `SELECT color, deleted FROM mark` shows a tombstone, not a missing row.

- [ ] **Step 5: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "feat(app): Marked reads the polymorphic mark table, retiring the manifest walk"
```

---

### Task 10: Demote the fetch engine off the legacy entities

After this task nothing outside `ui/fetch/`, `LegacyMigration`, `MarkBackfill`, `HandoverExport` and `SeedImporter` touches `PropertyEntity` / `SurveyEntity` / `RecordEntity` — which is the precondition for Task 11 being a delete rather than a rewrite.

`FetchFiler` is 370 lines and **18 of its lines name one of the three entities** — the first draft of this plan counted the two obvious ones and scoped the task to a signature change. It is not a signature change. `fileAnyRor`, `fileDeeds`, `fileVf712`, `fileIrcms` and `markEmpty` all call `repo.saveFetchedRecord(...)`, and `fileAnyRor` also calls `repo.updateSurveyMeta(...)`; **both of those repository functions are deleted in Task 11 Step 4**, and both write Room entities keyed on a `Long` id that will not exist. `writer.writeRecord(district, taluka, village, …)` needs the **English** place names, which after the cutover come from exactly one place — `PlaceRow.englishName` (Task 6 Step 6). Step 1½ below is where the filing path actually moves, and it is the largest single edit in this task.

**Files:**
- Modify: `fetch/FetchFiler.kt` (370), `fetch/FetchService.kt` (432), `fetch/Vf712Curation.kt` (125), `data/sync/SyncParents.kt` (121), `data/LandRecordsRepository.kt`

**Interfaces:**
- Consumes: `LandQueries`, `PlaceResolve`, `PlaceRow.englishName`, `SyncDb.stamp`/`SyncDb.merge`, `SyncRemote.postJob`.
- Produces: `FetchFiler.resolve(surveyUid): SurveyRow?`, `FetchFiler.place(surveyUid): PlaceRow?`, `SyncParents.upsert(context, db, placeId, names, surveys)`, `Vf712Curation.*(surveyUid)`.

- [ ] **Step 1: `FetchFiler.resolve` becomes one query**

Today `resolve` (`:40-57`) scans **every** property, derives each place_id, and string-matches the prefix. With the synced schema the uid *is* the key:

```kotlin
    /** The queue item's survey_uid IS the row key — no scan, no re-derivation, no drift. */
    suspend fun resolve(surveyUid: String): SurveyRow? = withContext(Dispatchers.IO) {
        SyncDb.rowsByUid(db, "survey", listOf(surveyUid))[surveyUid]
            ?.takeIf { (it["deleted"] as? Number)?.toInt() != 1 }
            ?.let(LandQueries::toSurvey)
    }
```

`placeIdFor(property)` goes; the place id is `surveyUid.substringBeforeLast('/')`. `ensureParents` takes the place id and the six names instead of the two entities.

- [ ] **Step 2: Move the filing path onto `SyncDb`, not the repository**

This is the step the first draft missed, and skipping it makes Task 11 impossible: `repo.saveFetchedRecord` and `repo.updateSurveyMeta` are deleted there, and `FetchFiler` calls them six times.

Both are doing the same job twice already. `fileAnyRor` writes the Room `RecordEntity` through `saveFetchedRecord` **and** the synced `record_set` row through `SyncDb.merge` (`FetchFiler.kt:110-125`), two rows for one fact. Deleting the Room half is therefore not a rewrite; it is deleting the duplicate. What genuinely has to be *added* is the survey-metadata write, which today only exists as Room.

`FetchFiler` gains a place lookup beside `resolve`, because `writeRecord` needs the English folder names and nothing may derive them a second way:

```kotlin
    /** The place row behind a survey uid. Its English names are the folder names — see
     *  PlaceRow.englishName, the ONE answer (Task 6 Step 6). Never re-derive a folder name here. */
    suspend fun place(surveyUid: String): PlaceRow? =
        repo.placeById(surveyUid.substringBeforeLast('/'))
```

Then, per call site:

- **`saveFetchedRecord(survey.id, type, docCount, pdfPath, sourcePath)` → nothing.** The `record_set` write that follows it already carries `doc_count`; `pdfPath`/`sourcePath`/`fetchedAt` are LOCAL facts that deliberately have no synced column (two machines' identical records must not differ), and the file is found by deriving its path, exactly as Task 8 Step 5 does. **Except** — the `record_set` merge must now also carry `blob_sha`, which the old code had nowhere to put:

```kotlin
                    mapOf(
                        "uid" to Identity.recordSetUid(surveyUid, recordType.name),
                        "survey_uid" to surveyUid,
                        "record_type" to recordType.name,
                        "doc_count" to 1L,
                        "as_of" to null,
                        // The captured page, content-addressed. This is the column added on
                        // 2026-08-23: without it the bytes sync and the pointer does not, and a
                        // restore on another device downloads a document it cannot identify.
                        // Store the RAW HTML's sha, matching land.mjs:918 — not the PDF's. The
                        // PDF is a render; the page is the record.
                        "blob_sha" to BlobStore.put(context, capture.rawHtml.toByteArray(Charsets.UTF_8)),
                    ),
```

  and the same for `fileDeeds` (`blob_sha` = the same page sha when `deeds.isNotEmpty()`, null otherwise), `fileVf712` and `fileIrcms` (null — their documents hang off `vf_scan` / `ircms_order`).

- **`updateSurveyMeta(surveyId, area, assessment, tenure, landUse, asOf)` → a `survey` row merge.** This one is a real move, not a deletion, and it must go through the read-modify-overlay shape or it silently loses: a bare overlay that omits `place_id`/`token`/`survey_no` would write nulls over them.

```kotlin
    /**
     * Header metadata (area / આકાર / tenure / land use) onto the synced survey row.
     *
     * Read-modify-overlay, then stamp, then merge — the Global Constraint. A bare UPDATE would
     * leave content_hash stale and updated_at unmoved, so the row would read as UNCHANGED to
     * MergeEngine and either never propagate or lose to R2 on the next merge. Blank strings are
     * dropped rather than written: org.json's optString returns "" for a missing key, and ""
     * is not the same statement as "we did not read one" — CLAUDE.md's unknown-stays-unknown.
     */
    private suspend fun updateSurveyMeta(surveyUid: String, o: org.json.JSONObject) {
        val existing = SyncDb.rowsByUid(db, "survey", listOf(surveyUid))[surveyUid] ?: return
        val patch = HashMap<String, Any?>(existing)
        for ((col, key) in listOf(
            "area" to "area", "assessment" to "assessment",
            "tenure" to "tenure", "land_use" to "landUse", "as_of" to "asOf",
        )) {
            o.optString(key).takeIf { it.isNotBlank() }?.let { patch[col] = it }
        }
        patch.remove("content_hash"); patch.remove("updated_at")
        SyncDb.merge(db, "survey", listOf(SyncDb.stamp(db, "survey", patch, origin = "app")))
    }
```

- **`markEmpty` (`:346-355`)** loses its `saveFetchedRecord(survey.id, type, docCount = 0, …)` line and keeps only its `record_set` merge with `doc_count = 0` — which is the row that means "checked, none found" and is exactly what stops the completeness gate re-queueing a deed-less survey for ever.

- **`writer.writeRecord(district = property.district, …)`** becomes `writeRecord(district = place.englishName(context, Level.DISTRICT), …)`, and the same three names are threaded into `fileDeeds` / `fileEntries` / `fileVf712` / `fileIrcms`, which pass them straight to the four per-item stores. **The projection (Task 7) writes into these same folders**, so a disagreement here does not break a build — it makes a fetch file a document into a folder the restore will never look in.

- [ ] **Step 3: `SyncParents.upsert` off the entities**

`placeRow` / `placeNameRows` / `surveyRow` / `aliasRows` (`:29-80`) are already entity-free. Only `upsert()` (`:85-114`) is not — re-signature it to `(context, db, placeId, names: PlaceNames6, surveys: List<SurveyRow>)` and have `FetchFiler` supply them.

- [ ] **Step 4: `FetchService` cascade inputs from `place_name`**

`:260-262` feeds the AnyRoR cascade from `property.districtGu.ifBlank { property.district }`. Those come from `LandQueries.PLACES` now — `districtGu ?: districtEn`. The driver needs whatever string the site's dropdown carries, which is the Gujarati one, so **prefer `gu` and fall back to `en`** here (the opposite of the folder-name preference).

`filer.resolve` returns one row instead of a pair, so the pair threaded through `:194-296` becomes a single `SurveyRow` plus the place id.

- [ ] **Step 5: `Vf712Curation` takes uids**

`:58-59` and `:89-90` take a `SurveyEntity` + `PropertyEntity` purely to re-derive the survey uid. Take the uid.

- [ ] **Step 6: The repository's queue path**

`queueAutoFetch` keeps `FetchQueue.enqueue(context, surveyUid, types)` and gains the announcement half of spec §1:

```kotlin
        // Announce it so the laptop can take it. Idempotent server-side (the phone re-announces
        // every still-PENDING survey on each tick), and a failure is not fatal: §1 guarantees the
        // phone proceeds without the Worker.
        appContext?.let { scope.launch { SyncRemote.postJob(surveyUid) } }
```

- [ ] **Step 7: Prove nothing retained still touches the trio**

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rln "PropertyEntity\|SurveyEntity\|RecordEntity" --include='*.kt' . | sort
```

The first draft of this plan listed files that do **not** appear in that grep (`MarkBackfill.kt`, `HandoverExport.kt`, `SeedImporter.kt`, `FetchBackfill.kt` — all four exist, none of them names the trio) and omitted two that do. Measured on the tree as it stands **before** this task, the real set is sixteen files:

```
data/db/AppDatabase.kt
data/db/Daos.kt
data/db/Entities.kt
data/LandRecordsRepository.kt
data/sync/LegacyMigration.kt
data/sync/SyncParents.kt
data/sync/SyncSchema.kt          ← a COMMENT (line 57, the blob_sha rationale), not code
fetch/FetchFiler.kt
fetch/FetchService.kt
fetch/Vf712Curation.kt
ui/fetch/FetchStatusScreen.kt
ui/fetch/VfScansScreen.kt
ui/library/LibraryViewModel.kt
ui/marked/MarkColor.kt
ui/survey/SurveyDetailScreen.kt
ui/survey/SurveyDetailViewModel.kt
```

**After** this task the expected set is what remains: `data/db/{AppDatabase,Daos,Entities}.kt`, `data/LandRecordsRepository.kt`, `data/sync/LegacyMigration.kt`, `data/sync/SyncSchema.kt` (the comment), and the two files under `ui/fetch/` — all of which Task 11 deletes or rewrites. `data/sync/SyncParents.kt`, `fetch/{FetchFiler,FetchService,Vf712Curation}.kt` are cleared by Steps 2-5 of this task; `ui/library/LibraryViewModel.kt`, `ui/marked/MarkColor.kt` and `ui/survey/{SurveyDetailScreen,SurveyDetailViewModel}.kt` were cleared by Tasks 8 and 9. **Anything else still in the list is a file Task 11 will break**, and finding it here is the point of the step.

`SyncSchema.kt`'s hit is prose explaining why `record_set.blob_sha` exists. Leave it: it is the reason the column is there, and it will outlive the class it names.

- [ ] **Step 8: Build, test, commit**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "refactor(app): the fetch engine works in survey_uids, not Room entities"
```

---

### Task 11: The deletion, and the schema collapse

Everything before this was preparation. This task is mostly `git rm`, plus the one rewrite that cannot be avoided.

**Files:**
- Delete: `ui/fetch/` (15 files) · `data/sync/LegacyMigration.kt` · `data/sync/MarkBackfill.kt` · `data/storage/HandoverExport.kt` · `data/storage/SeedImporter.kt` · `fetch/FetchBackfill.kt` · `data/db/Entities.kt` · `data/db/Daos.kt` · `data/db/Converters.kt` · `apps/android/app/src/test/java/com/landrecords/app/data/storage/HandoverExportTest.kt`
- Rewrite: `data/db/AppDatabase.kt`, `data/LandRecordsRepository.kt`
- Modify: `ui/nav/AppNav.kt`, `ui/settings/SettingsScreen.kt`, `apps/android/gradle/libs.versions.toml`, `apps/android/app/build.gradle.kts`, `apps/android/app/src/main/res/values/strings.xml`

**Interfaces:**
- Consumes: everything the previous six tasks put in place.
- Produces: `AppDatabase.get(context).openHelper.writableDatabase` — the **same** expression the seven existing call sites already use (`BlobStore.kt:135`, `MarkSync.kt:22`, `FetchQueue.kt:106`, `FetchFiler.kt:36`, `Vf712Curation.kt:29`, plus Backfill), unchanged.

- [ ] **Step 1: Find the real `androidx.sqlite` version, do not guess it**

`androidx.sqlite` reaches the app only transitively through `room-runtime` today (`build.gradle.kts:100-102` declares no sqlite artifact). Removing Room's use does not remove the dependency, but the app must declare what it uses:

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:dependencies --configuration debugRuntimeClasspath | grep -i 'androidx.sqlite'
```

Add that exact version to `apps/android/gradle/libs.versions.toml`:

```toml
sqlite = "PASTE_RESOLVED_VERSION"
androidx-sqlite = { group = "androidx.sqlite", name = "sqlite", version.ref = "sqlite" }
androidx-sqlite-framework = { group = "androidx.sqlite", name = "sqlite-framework", version.ref = "sqlite" }
```

and in `build.gradle.kts`, beside the Room lines:

```kotlin
    // SupportSQLiteDatabase reached the app transitively through room-runtime. Room no longer
    // maps anything, so declare what we actually use.
    implementation(libs.androidx.sqlite)
    implementation(libs.androidx.sqlite.framework)
```

**Leave the three Room lines and the kapt plugin in place.** Spec §4.2 is explicit: land the schema work, verify, and evaluate the toolchain separately. The toolchain is pinned to this machine's cached artifacts.

- [ ] **Step 2: Rewrite `data/db/AppDatabase.kt`**

Same package and the same `get(context)` shape, so no call site changes:

```kotlin
package com.landrecords.app.data.db

import android.content.Context
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import com.landrecords.app.data.sync.SyncDb
import com.landrecords.app.data.sync.SyncSchema
import com.landrecords.app.fetch.FetchQueue

/**
 * The database. ONE schema: the 16 synced tables from SyncSchema, and nothing else.
 *
 * Room is gone from this file. The synced tables are raw SQL, not entities, so a Room
 * `@Database` had nothing left to describe — and an empty `entities` list is a kapt processor
 * ERROR, not a warning. What Room actually provided here was the connection, the threading and
 * the SupportSQLiteDatabase handle that SyncDb already writes through, so that is all that is
 * kept: a plain open helper. Reads are hand-written in LandQueries; writes go through
 * SyncDb.merge. `openHelper.writableDatabase` is unchanged, which is why every existing caller
 * compiles untouched.
 *
 * Version 4, NOT 1. Opening at 1 over the existing Room database (user_version = 3) fires
 * onDowngrade, which drops every table — correct for a deliberate uninstall, but the in-app
 * updater offers this build to EVERY install, so anyone who simply tapped "update" would reach
 * the cutover's point of no return by accident, before ever being told to export. Opening at 4
 * makes that path an UPGRADE: the 16 synced tables already exist, createTables widens them
 * in place, and the rows on the device survive. Backfill then merges the laptop's corpus on top
 * instead of replacing it. The uninstall becomes optional rather than load-bearing, which
 * removes the only irreversible step in the whole cutover.
 *
 * The legacy trio goes by an explicit DROP in onUpgrade, not by a rebuild: it is the one thing
 * this version genuinely removes, and saying so is clearer than inferring it from a version gap.
 * onDowngrade keeps rebuild() — a downgrade can only mean someone side-loaded over a newer
 * install, and there is no migration path backwards.
 */
class AppDatabase private constructor(val openHelper: SupportSQLiteOpenHelper) {

    companion object {
        @Volatile private var instance: AppDatabase? = null

        private val callback = object : SupportSQLiteOpenHelper.Callback(4) {
            override fun onCreate(db: SupportSQLiteDatabase) {
                SyncDb.createTables(db)
                FetchQueue.createTable(db)
            }

            override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) {
                // Keep every synced row. createTables is idempotent AND widens an existing table,
                // so a device arriving from v1/v2/v3 keeps its 16 tables and simply gains any
                // column added since (record_set.blob_sha, today).
                SyncDb.createTables(db)
                FetchQueue.createTable(db)
                // The legacy trio is what this version removes. Their data is not migrated:
                // every row worth having is re-fetched on the laptop and restored from R2, and
                // the survey numbers themselves come from the handover export.
                db.execSQL("DROP TABLE IF EXISTS records")
                db.execSQL("DROP TABLE IF EXISTS surveys")
                db.execSQL("DROP TABLE IF EXISTS properties")
            }

            override fun onDowngrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) {
                rebuild(db)
            }

            private fun rebuild(db: SupportSQLiteDatabase) {
                for (t in SyncSchema.SYNC_TABLES) db.execSQL("DROP TABLE IF EXISTS $t")
                db.execSQL("DROP TABLE IF EXISTS properties")
                db.execSQL("DROP TABLE IF EXISTS surveys")
                db.execSQL("DROP TABLE IF EXISTS records")
                onCreate(db)
            }
        }

        fun get(context: Context): AppDatabase =
            instance ?: synchronized(this) {
                instance ?: AppDatabase(
                    FrameworkSQLiteOpenHelperFactory().create(
                        SupportSQLiteOpenHelper.Configuration.builder(context.applicationContext)
                            .name("land_records.db")
                            .callback(callback)
                            .build(),
                    ),
                ).also { instance = it }
            }
    }
}
```

- [ ] **Step 3: Delete the legacy trio and everything built on it**

```fish
cd ~/Desktop/projects/irmsc
git rm -r apps/android/app/src/main/java/com/landrecords/app/ui/fetch
git rm apps/android/app/src/main/java/com/landrecords/app/data/db/Entities.kt \
       apps/android/app/src/main/java/com/landrecords/app/data/db/Daos.kt \
       apps/android/app/src/main/java/com/landrecords/app/data/db/Converters.kt \
       apps/android/app/src/main/java/com/landrecords/app/data/sync/LegacyMigration.kt \
       apps/android/app/src/main/java/com/landrecords/app/data/sync/MarkBackfill.kt \
       apps/android/app/src/main/java/com/landrecords/app/data/storage/HandoverExport.kt \
       apps/android/app/src/main/java/com/landrecords/app/data/storage/SeedImporter.kt \
       apps/android/app/src/main/java/com/landrecords/app/fetch/FetchBackfill.kt \
       apps/android/app/src/test/java/com/landrecords/app/data/storage/HandoverExportTest.kt
```

**Keep `data/model/RecordType.kt`** — it is still the source of `record_set.record_type`, and both sides write the identical strings `INTEGRATED / VF712 / DEEDS / IRCMS`.

- [ ] **Step 4: Finish `LandRecordsRepository`**

Delete every legacy member and, with them, roughly 300 lines (`:180-648`) of name-based place-dedup machinery — `seedBharoda`, `seedQueued`, `tokenOf`, `placeKey`, `targetNamesFor`, `sameNames`, `migrateGroup`, `collapseIdenticalSurveys`, `rewritePlacePath`, `stripPlaceCodeSuffixes`, `mergeDuplicateProperties`, `migrateCrossScriptPlaces`, `repairClobberedIntegratedRecords`. A place is `place.uid`, a code triple, and `place_merge` handles provisional→real; the dedupe machinery has nothing left to do.

**`seedIfEmpty` is deleted, not ported.** It fabricates `survey` rows for Bharoda/Sundalpura/Valetva. Under the new flow those would be stamped `origin='app'` with a fresh `updated_at`, so a fabricated row could **beat the authoritative R2 row on the merge comparison** and silently win. A clean install stays empty until Backfill runs. `searchSurveys` and `addProperty` were already dead (zero callers) and go with them.

The constructor keeps `(db: AppDatabase, appContext: Context?)` — `sql` is still `db.openHelper.writableDatabase`, exactly as in Task 6.

- [ ] **Step 5: Strip the nav graph**

`FETCH`, `REGEN` and `ANYROR_ADD` are **already gone** — Task 8 Step 6 removed them, their builders and their imports, because `Routes.survey` changing to a uid was a compile error in the `FETCH` block. What is left here is the read-only remainder: the route constants `OLD_LINKS`, `FETCH_STATUS`, `IRCMS_BATCH`, `IRCMS_CASES`, `VF_SCANS`, `ENTRIES`, `DEEDS`, their builders, their `composable` blocks, and the seven `ui.fetch.*` imports that pin them.

Survivors: `LIBRARY`, `SURVEY`, `ADD`, `SITE`, `SETTINGS`, `MARKED`, `MAPS`.

**Decide the five offline viewers explicitly, in writing, before running this step.** `IrcmsCasesScreen` (571), `VfScansScreen` (570), `EntriesScreen` (391), `DeedsScreen` (241) and `OldSurveyLinksScreen` (263) touch no network — they are *readers*. Deleting them strands Survey Detail's Cases/Scans/Entries/Deeds pills, removes the only UI that can mark an individual case/scan/entry, and removes the only UI for §2 old-survey curation — data this repo documents as *"the only data in the system that cannot be recovered by re-fetching."* If dad is meant to keep seeing per-case lists, these five must be **moved** to `ui/records/` and re-keyed on uids, not deleted. The spec's line count assumes deletion; the spec does not weigh this.

The decision got heavier, not lighter, once Task 7 landed: **the projection now rebuilds `cases.json` / `vf712.json` / `entries.json` / `deeds.json` on every restore**, so after a backfill those four manifests are populated and correct. Deleting the screens that read them means writing data nothing can display. Note also that `VfScansScreen.kt` is one of the two `ui/fetch/` files still naming a legacy entity (Task 10 Step 7's list) — moving it means re-keying it on uids as part of the move, not after.

- [ ] **Step 6: Strip Settings and the orphaned strings**

Remove the Handover `NavRow` (`SettingsScreen.kt:145-164`), its `import …HandoverExport` (`:40`) and `var handing` (`:67`).

Then delete the now-unreferenced pairs from `res/values/strings.xml` — verify each with a grep before removing it:

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src
for s in fetch_banner fetch_saving fetch_step_read fetch_step_pdf fetch_step_file save_failed action_retry handover records just_added
  echo -n "$s: "; grep -rl "R.string.$s\_" --include='*.kt' . | wc -l
end
```

Expected: `0` for every one. `get_record_gu`/`get_record_en` are used by `ui/components/RecordCard.kt` and **stay**.

- [ ] **Step 7: Confirm nothing survives that reached AnyRoR from a screen**

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rn "ui.fetch\|LegacyMigration\|PropertyEntity\|SurveyEntity\|RecordEntity\|HandoverExport\|SeedImporter" --include='*.kt' .
```

Expected: no output.

- [ ] **Step 8: Unwire the deleted classes from the two entry points — SAME COMMIT**

**Steps 3-4 leave the build broken and this is the step that closes it.** `LegacyMigration` and `SeedImporter` are deleted in Step 3; `seedIfEmpty`, `stripPlaceCodeSuffixes`, `migrateCrossScriptPlaces`, `mergeDuplicateProperties` and `repairClobberedIntegratedRecords` are deleted in Step 4. Their callers are:

- `MainActivity.kt:48,49` — `LegacyMigration.backup(app)` / `LegacyMigration.run(app)`
- `MainActivity.kt:61` — `app.repository.repairClobberedIntegratedRecords()`
- `LandRecordsApp.kt:42,44,46,49,50` — `repository.seedIfEmpty()`, `SeedImporter.run(…)`, `stripPlaceCodeSuffixes()`, `migrateCrossScriptPlaces(…)`, `mergeDuplicateProperties()`

Six unresolved references. The first draft of this plan left this edit in the *following* task, which meant Steps 9-10 below ran `assembleDebug` and `testDebugUnitTest` and expected green against a tree that could not compile. It belongs here, in the same commit as the deletions, because a deletion and the unwiring of its callers are one change.

`MainActivity.resumeFetchQueue()` (`:39-73`) loses block 1 (`LegacyMigration.backup/run` behind the `migration/v1_done` prefs flag) and block 2 (`repairClobberedIntegratedRecords` behind `migration/record_repair_v1`). **Only block 3 survives** — resume the durable queue — and it must still start from the *activity*, not from `Application.onCreate`: a foreground service may only be started while the app is itself foreground on Android 12+, and `onCreate` races the activity coming up. That race was lost intermittently in the past and left a queue full of pending work idle until the user re-triggered it by hand. Do not "simplify" it by moving the call.

`LandRecordsApp.onCreate` (`:41-54`) loses all five calls in the `appScope.launch { }`. **Keep** `AppLog.start`, the crash-handler chaining, and `PDFBoxResourceLoader.init(applicationContext)` — the last is required before any `PdfMerge`, `PdfMerge` is retained (spec §3), and Task 7's projection merges VF-7/12 scans and iRCMS orders on the restore path. Deleting it turns every merge into a null return with a warning in the log.

The `appScope.launch { }` block is then empty; delete the block, not just its contents.

Per spec §7 step 5: **on a clean install, nothing but the Settings → Backfill tap writes data.**

Delete the two now-dead prefs keys' write sites with them (`migration/v1_done`, `migration/record_repair_v1`); the prefs file itself is left alone — a stale boolean nobody reads is harmless, and an uninstall takes it anyway.

- [ ] **Step 9: Check the retained-but-demoted set is still whole**

`web/` loses no file: `PrintPdf.kt` looks orphaned by a grep of screens but is reached through `WebViewCapture.kt:43` (`renderPdf`) — **do not delete it**. `web/PdfMerge.kt` is retained per spec §3 and is still reachable from a live screen (`ui/survey/SurveyDetailScreen.kt:39,95`) as well as `Exporter.kt` and `FetchFiler`. `captcha/CaptchaCnn.kt` keeps its caller in `fetch/AnyRorDriver.kt:90,128`. `Vf712Curation.decide()` now has no caller — leave the function (it is the curation write path a restored `ui/records/` screen would use) but note it.

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:assembleDebug
```

- [ ] **Step 10: Run everything, including the instrumented captcha test**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest
cd ~/Desktop/projects/irmsc; and npm run verify
```

Expected: the five surviving pre-existing JVM tests (`IdentityVectorsTest`, `CascadeMatchTest`, `MergeEngineVectorsTest`, `OldSurveyMatcherTest`, `FetchPacerTest`) plus this plan's five new classes — `SyncRemoteParseTest`, `BackfillPlanTest`, `PlaceResolveOrderTest`, `IrcmsCaseListTest`, `LandQueriesTest`, `ProjectionPlanTest` — all pass. `HandoverExportTest` is gone with its subject. `probe-tokenizer` prints **0 fused**.

- [ ] **Step 11: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add -A apps/android
git commit -m "feat(app)!: one schema — delete ui/fetch, the legacy trio and the migration; Room becomes the open helper"
```

---

### Task 12: First launch, the repo's own rules, and the release

`LandRecordsApp.kt` and `MainActivity.kt` were already unwired in Task 11 Step 8 — a deletion and the unwiring of its callers are one commit, not two, and splitting them left Task 11 ending red.

**Files:**
- Modify: `/home/kirtan/Desktop/projects/irmsc/CLAUDE.md`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/web/AnyRorFetch.kt`, `fetch/AnyRorDriver.kt`, `packages/captcha/README.md`
- Modify: `apps/android/app/build.gradle.kts` (version)

- [ ] **Step 1: Make CLAUDE.md true again**

The CAPTCHA bullet (lines 21-30) currently ends: *"After 2 rejections, fall back to the human spotlight: pre-fill and lock the cascade fields, dim the rest of the page, spotlight only the code box and Get Record Detail."* That became false the moment `ui/fetch/FetchScreen.kt` and `IrcmsFetchScreen.kt` were deleted. Replace those three lines with:

```markdown
  **There is no human fallback.** The spotlight screens were deleted on 2026-08-23 (spec
  `docs/specs/2026-08-23-r2-sync-and-compute-offload-design.md` §5): a survey the CNN cannot
  solve stays PENDING and is retried, and you clear it from the laptop. A stuck survey is a
  delay; a captcha screen in front of dad is a failure of the whole premise.
```

Replace the "Foundation that is NOT UI (leave working)" paragraph (lines 56-58): `data/` is no longer "Room + repository, seeded with the real Bharoda/Sundalpura/Valetva data" — Room is the open helper only, the 16 synced tables are the whole schema, there is no seed, and the reads live in `data/LandQueries.kt`.

Add, under "One database everywhere":

```markdown
- **The app restores from R2, it does not scrape from a screen.** Settings → "Backfill data"
  walks `GET /land/manifest` from `seq 0` through `packages/sync`'s Worker, presigns each object,
  and feeds batches to `SyncDb.importBundle` (`fromScraper = false` — `true` rejects every `mark`
  row) and blobs to `BlobStore.putFile` (never `ingest`, which would write a competing `blob` row).
  The cursor is persisted after each object, so a killed restore resumes. It then runs
  `data/restore/Projection.kt`, which rebuilds `Documents/LandRecords/…` and the four per-item
  JSON stores from `record_set.blob_sha` / `vf_scan.blob_sha` / `entry.blob_sha` /
  `ircms_order.blob_sha` — **rows and bytes alone give a library that browses and does not open.**
  Entry scans are IMAGES on the wire and go through `EntriesDownloader.imagesToPdf`; hard-linking
  one to `entry_N.pdf` writes a JPEG with a lying extension.
- **Two devices are converged when they hold the same DOCUMENTS, never when a hash matches.**
  `land.mjs:1275` `surveysWithGaps` is the gate on the laptop and `Projection.completeness` is
  the same rule in Kotlin: a record type counts as held only if this device holds the bytes it
  points at. Never accept a restore on a `SyncDb.fingerprint` comparison or a row-count diff.
```

- [ ] **Step 2: Fix the same claim where it is embedded in code**

```fish
cd ~/Desktop/projects/irmsc
grep -rn "spotlight" --include='*.kt' --include='*.md' apps/android/app/src packages/captcha CLAUDE.md
```

Expected hits to fix: `web/AnyRorFetch.kt:11` ("the human spotlight is the fallback after 2 rejections") and `fetch/AnyRorDriver.kt:28`. Check `packages/captcha/README.md` for the same sentence and correct it there too.

- [ ] **Step 3: Bump the version**

In `apps/android/app/build.gradle.kts`: `versionCode = 28`, `versionName = "0.15.0"`. CLAUDE.md requires this **before** running the release script.

- [ ] **Step 4: Full green**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd ~/Desktop/projects/irmsc; and npm run verify
```

- [ ] **Step 5: Rehearse the real cutover on the tablet**

This is the user's flow, end to end, in order — and it is the only test that matters. **The tablet is the rehearsal; dad's device is the performance.** Do not run step 2 on dad's phone until the tablet has been through the whole list green.

> **ORDERING THAT SAVES DAD'S MARKS — do this before he updates.**
>
> Opening at version 4 (above) means an in-place update KEEPS the 16 synced tables, so anything
> already in the synced `mark` table survives the update. But dad's oldest marks are not there
> yet: colour marks shipped in v0.8.1 (2026-08-08) and `MarkSync` — the dual-write into the
> synced table — only shipped in v0.13.0 (2026-08-15). Marks set in that window live ONLY in
> Room's `records.mark` and the per-item JSON manifests, and this build deletes both.
>
> `MarkBackfill` (v0.14.0) recovers exactly those, and it runs when he taps
> **Settings → Send marks & links**. So:
>
> 1. On the CURRENT app (v0.14.0), dad taps **Send marks & links**. That runs the backfill,
>    moving every legacy mark into the synced `mark` table, and shares the export.
> 2. Only then does he update.
>
> Do it in that order and he keeps his marks. Do it the other way and the pre-v0.13.0 ones are
> gone — which is survivable (he can re-mark) but entirely avoidable. The toast reports
> `(+N recovered)`; if N is greater than zero, step 1 just earned its place.

```fish
# 1. the laptop fetches FRESH, so the corpus is complete before anything is thrown away,
#    then pushes it. Completeness — not a hash — is the gate.
cd ~/Desktop/projects/irmsc; and node packages/sync/land.mjs fetch
cd ~/Desktop/projects/irmsc; and node packages/sync/land.mjs push
cd ~/Desktop/projects/irmsc; and node packages/sync/land.mjs status   # record the survey/type table
# 2. UNINSTALL — the point of no return. Nothing on the device is migrated; everything
#    the device holds and R2 does not is gone at this line. Step 1 is what makes that safe.
adb uninstall com.landrecords.app
# 3. install the clean app
cd apps/android; and adb install app/build/outputs/apk/debug/app-debug.apk
# 4. open it: the Library must be EMPTY. A seeded row here means seedIfEmpty survived
#    Task 11 Step 4, and a fabricated row stamped origin='app' can BEAT the authoritative
#    R2 row on the next merge — stop and fix that before tapping anything.
# 5. Settings → Backfill data. Watch it.
adb logcat -c; and adb logcat -s LR
```

Then verify, in this order:

1. **Completeness matches.** The `projection:` log line's `complete` count equals the number of surveys `land.mjs status` reported complete, and `missingBytes` is `0`. This is the acceptance test — **not** a fingerprint comparison and not a row-count diff.
2. Village cards, parcel tiles and stamp strips render, and the stamps match the record types the laptop holds.
3. **A PDF opens from Survey Detail** — Integrated first (that is the re-rendered HTML path), then a VF-7/12 (the merge path), then an entry from the Entries list (the image-wrapping path, the one most likely to be silently wrong).
4. The Cases / Scans / Entries / Deeds lists render from the restored JSON manifests.
5. A colour mark set now survives a force-stop (`adb shell am force-stop com.landrecords.app`, reopen). **Marks are not migrated** — dad re-marks after the cutover, by decision — so this is testing that new marks persist, not that old ones came back.
6. Long-press Backfill → replay from zero: every row action `NOOP`, `blobsDownloaded` 0.

Only then repeat the whole list on dad's device.

- [ ] **Step 6: Release**

> **STOP. This release silently wipes every existing install that takes it.**
>
> `AppDatabase` now opens with `Callback(1)` over a `land_records.db` sitting at Room
> `user_version = 3`, so `onDowngrade` fires and `rebuild(db)` drops every table. That is
> correct and intended for the uninstall-first flow — but the in-app updater
> (`web/Updater.kt`, pointed at `kirtan05/land-records-releases/update.json`) offers this build
> to **every** install, including dad's. He would tap "update", lose everything, and never have
> been told to export first. That is the plan's own point of no return, reached by accident.
>
> Do ONE of these before publishing, and record which:
>
> 1. **Do not publish to the update channel at all.** Build the APK, install it by hand on the
>    tablet after a deliberate uninstall, rehearse the restore, and only publish once dad's own
>    handover export is in R2 and he has been told to uninstall first. This is the safe default.
> 2. **Open at version 4 instead of 1** and let `onUpgrade` no-op: the synced tables already
>    exist and `createTables` widens them, so an in-place update keeps its rows and Backfill
>    merges on top. The legacy trio is then dropped by an explicit `DROP TABLE IF EXISTS` rather
>    than by a downgrade rebuild.
>
> **DECIDED: option 2 — open at version 4.**
>
> `Callback(4)`, `onUpgrade` no-ops (the synced tables already exist and `createTables` widens
> them), and the legacy trio goes by explicit `DROP TABLE IF EXISTS properties/surveys/records`
> in `onUpgrade`. `onDowngrade` keeps `rebuild(db)` for the genuine fresh-install path.
>
> This is strictly better than uninstall-first: an in-place update KEEPS the 16 synced tables,
> so a device that already holds rows — including marks dad authored — keeps them, and Backfill
> merges the laptop's corpus on top rather than replacing it. The uninstall becomes optional
> rather than load-bearing, which removes the one irreversible step from the whole cutover.

```fish
cd ~/Desktop/projects/irmsc
tools/release/release.sh --dry-run "one schema; restore from R2"
```

The script builds with `-Pslim`, refuses to publish an APK containing any seed file, and **compares the built APK's signing certificate against the published one**. Never bypass the signature check — a mismatch strands every existing install. Only when the dry run is clean:

```fish
tools/release/release.sh "one schema; restore from R2"
```

Verify with `gh api`, never through `raw.githubusercontent.com` or `releases/latest/download` — both are CDN-cached and serve the previous release for minutes.

- [ ] **Step 7: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add CLAUDE.md apps/android packages/captcha/README.md
git commit -m "chore(app): clean first launch, and make the repo's captcha and data rules true again"
```

---

## What this plan does NOT cover

- **Unpinning the toolchain.** Spec §4.2 raises it as a *possible* payoff of removing every `@Entity`/`@Dao` and explicitly says not to attempt it in the same change. Room stays declared; Kotlin stays at 2.3.21. Evaluate separately, with a working build to fall back to.
- **The five offline viewers.** Task 11 Step 5 forces the decision — delete or move to `ui/records/` — but does not make it. Whichever way it goes, §2 old-survey curation is the one thing in this system that cannot be recovered by re-fetching, and it currently has exactly one UI.
- **Blob eviction.** ~410 MB syncs today and grows; nothing here evicts. Spec §9 defers it deliberately, and the fix is bounded because blobs are content-addressed and re-downloadable at zero egress.
- **The laptop watcher** (`packages/sync/watchd.mjs`) — Plan 2.
- **Migrating marks and `survey_link` across the uninstall.** Decided, not deferred: dad re-marks, and §2 old-survey curation restarts from whatever the laptop's corpus already carries. Both remain user-authored and their write paths are untouched — this is a scope decision about the migration, never a licence for a scraper to write them.
- **Per-case iRCMS detail prints.** `ircms_case` has no `blob_sha` — only `ircms_order` does — so a restored case has its metadata and its order scan and no detail print. Task 7 leaves `detailFile` empty and the Cases screen hides the pill rather than inventing a filename. Adding an `ircms_case.blob_sha` is a schema change to both mirrors plus a vector, and it belongs in its own plan.
- **`deed` rows orphaned by a survey delete.** Tombstoning every `deed_link` can leave a `deed` with no live link. Counting a deed's remaining links is a query per deed and a shared deed is the common case, so the row is left; it is invisible because Deeds is read through `deed_link`.

## Verification

After Task 12, all of these must hold:

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest   # every JVM test green
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:assembleDebug       # clean APK
cd ~/Desktop/projects/irmsc; and npm run verify                                  # identity untouched, 0 fused
curl -s -o /dev/null -w '%{http_code}\n' https://kirtanjain.com/api/healthcheck  # spine still 200
```

and by inspection:

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rn "ui.fetch\|PropertyEntity\|SurveyEntity\|RecordEntity\|LegacyMigration" --include='*.kt' .   # only SyncSchema.kt:57, a comment
grep -rn "androidx.room" --include='*.kt' .                                                            # no output
grep -rn "\.deleted" --include='*.kt' data/LandQueries.kt | wc -l                                      # one per joined table
grep -rn "BlobStore.ingest" --include='*.kt' data/restore/ sync/                                       # no output — projection moves BYTES, never rows
```

and the two schema mirrors, which this plan touched (`record_set.blob_sha`) and must have left identical:

```fish
cd ~/Desktop/projects/irmsc
node tools/identity/test.mjs; and node tools/identity/test-sync.mjs
# Print the JS side's tables and columns, in order, and read it against SyncSchema.kt's
# CONTENT_COLS. 16 tables, same order, same columns — record_set must end in blob_sha.
node -e "import('./packages/core/sync-schema.mjs').then(m => { for (const [t, c] of Object.entries(m.CONTENT_COLS)) console.log(t, '::', c.join(', ')) })"
grep -n 'record_set\|blob_sha' apps/android/app/src/main/java/com/landrecords/app/data/sync/SyncSchema.kt
```

and on the device, the thing the whole plan is for:

```fish
adb shell 'find /sdcard/Documents/LandRecords -name "*.pdf" | wc -l'   # > 0, and matches the laptop's held count
adb logcat -d -s LR | grep 'projection:'                              # missingBytes=0
```

**The acceptance signal is completeness, not equality.** Every survey `node packages/sync/land.mjs status` reports complete on the laptop is complete on the device, with the same record types. Do **not** compare `SyncDb.fingerprint(db)` with the laptop's and do not diff row counts: the two machines legitimately hold rows the other never will, and a mismatch there would send you chasing a merge bug that is not there.

The identity check matters most: **this plan must not change identity behaviour at all.** `SyncSchema.kt` and `packages/core/sync-schema.mjs` are still identical — 16 tables, column for column, including `record_set.blob_sha` — `tools/identity/vectors.json` still matches both, and `probe-tokenizer` still prints **0 fused**. If any of those moved, something in the collapse reached into the merge layer, and that is a data-corruption bug, not a refactor.

---

## Corrections still to apply (from the second adversarial pass)

The two safety-critical ones are already inlined above: the release gate in Task 12 Step 6, and
the projection write path in Task 7 Step 3. These remain. Each was verified against the real
source by a reviewer; apply them as you reach the step.

| # | Where | What is wrong | Fix |
|---|---|---|---|
| 2 | Task 6 Step 6 | `PlaceRow.englishName` does not compile — `GeoItem` and `TalukaItem` are unrelated classes, so the `when` unifies to `Any?` and `hit?.en` is unresolved. | Return the name from inside each branch (`?.en`), not the item. |
| 3 | Task 11 | **The Add-a-village write path is never addressed.** `ui/property/AddPropertyViewModel.kt:24` calls `repo.addPropertyDetailed(...)` → `PropertyEntity`/`SurveyEntity`/`propertyDao()`/`surveyDao()`/`placeKey`/`tokenOf`, returning a `Long` id. Step 3 deletes the entities, Step 4 deletes `placeKey`/`tokenOf`, but `addPropertyDetailed` is not in the deletion list and route `ADD` is in the survivor list. It escapes Task 10 Step 7's grep because the file names no entity, only the repository. | Its own step: port to `PlaceResolve.placeIdOf` + `SyncParents.upsert` + `SyncDb.stamp/merge`, and re-key `onSaved` off `Long`. |
| 4 | Task 10 | Build stays red: `FetchFiler.markEmpty` still calls `repo.heldDocCount(survey.id, type)` (`FetchFiler.kt:350`), and after Step 1 `survey` is a `SurveyRow` with no `.id`. The guard is load-bearing ("never let a transient empty erase a held record"). | Convert, do not drop: `repo.recordSetFor(surveyUid, type)?.docCount ?: 0 > 0`, already added in Task 6 Step 7. |
| 5 | Task 10 Step 6 | Snippet uses `scope.launch`; `LandRecordsRepository` has no `CoroutineScope`, and `queueAutoFetch` is already `suspend`. | `runCatching { SyncRemote.postJob(surveyUid) }`. |
| 6 | Verification | The schema-diff command reads `m.CONTENT_COLS`, which is module-local. | `node -e "import('./packages/core/sync-schema.mjs').then(m=>{for(const t of m.SYNC_TABLES)console.log(t,'::',m.syncedCols(t).join(', '))})"` |
| 7 | `LandQueriesTest` | The comment claims `place_name.source` diverges (`anyror:` vs `legacy:`). It does not — both writers emit `legacy:<level>` (`land.mjs:177`, `SyncParents.kt:54`), and every row in the live DB confirms it. | Fix the comment, or the assertion misleads the next reader. |
| 9 | Task 10 Step 4 | Covers only the AnyRoR cascade's Gujarati names. `FetchService.kt:286-289` feeds `IrcmsDriver.fetch` the **English** names, which must come from `PlaceRow.englishName` after the cutover. | Add the iRCMS call site. |
| 10 | Task 7 | `Projection.renderHtmlToPdf`'s comment says the host is "created once per call and reused"; it is created and destroyed per survey inside the loop. Fine for 15 surveys, not for dad's corpus. | Hoist the host out of the loop, or drop the claim. |
| 11 | Task 4 Step 5 | "Nothing else" is off by one: the bare-name grep also hits `data/db/AppDatabase.kt:40`, a KDoc link in `MIGRATION_2_3`. | Restate the expectation. |
| 12 | Task 9 Step 1 | Does not say whether `MARKED_CASES`/`MARKED_SCANS`/`MARKED_ENTRIES` join `LandQueries.ALL`, which is the input to `everyQueryFiltersTombstones`. | Say which. In, they must satisfy the tombstone rule; out, they are untested. |
| 13 | Task 7 | `VfScansStore.ScanEntry.index` is documented 1-based; `projectVf712` passes the 0-based `forEachIndexed` index. | Cosmetic, but visible in the Scans list. |
| 14 | — | Citation drift: `org.json` is `build.gradle.kts:120` not `:118`; `LegacyMigration.resolveCodes` is `:323` not `:316`, `resolveCodesBoth` `:365` not `:368`; `FetchService` cascade lines are `:259-261` not `:260-262`; Task 11 Step 10 says "five new classes" and lists six. | Correct the references. |

### Measured against the real corpus — assumptions the plan can bank

Run read-only against `land.db` after the tablet corpus was fetched and pushed:

- **All 3 places carry `script='en'` names** (Bharoda, Sundalpura, Valetva) and all sit in
  districts 15 and 16, inside the shipped catalogues. `englishName` therefore returns its first
  branch for the entire corpus — **the plan's declared highest-risk unknown is resolved, with
  zero Gujarati-folder divergence.**
- `entry.detail` is exactly `{"pages":[<sha>]}`; `entry_type` ∈ {`old`, `computerised`}, so
  `red = type == "old"` is correct.
- 174 blobs are `image/png`, so `needsPdfWrap` is genuinely load-bearing.
- All 15 `DEEDS` rows are `doc_count = 0, blob_sha = NULL` — the "checked, none found" branch is
  the one that actually runs.
- All 15 `INTEGRATED` rows carry a `blob_sha`.
