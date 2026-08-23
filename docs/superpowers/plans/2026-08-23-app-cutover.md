# Plan 3 — the app: one schema, and Backfill from R2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collapse the app onto the 16 synced tables as its only schema, give Settings a "Backfill data" button that restores everything from R2 through the live Worker, and delete every screen that reaches AnyRoR or migrates old data — so dad can uninstall, install clean, tap once, and have his library back.

**Architecture:** The app stops being a scraper with a database and becomes a reader of one. `SyncRemote` talks to the Worker at `https://kirtanjain.com/land/*` as device `dad-phone` (role `client`), walks the D1 manifest from `seq 0`, presigns and downloads each `db/<device>/<lamport>.ndjson.gz` batch into `SyncDb.importBundle`, and each `blobs/<sha256>` into `BlobStore`. Room is demoted to the SQLite open helper; every read becomes a hand-written query over `place` / `survey` / `record_set` / `mark`. `fetch/`, `web/` and `captcha/` survive but are reachable only from the durable queue, never from a screen.

**Tech Stack:** Kotlin 2.3.21, Compose, `HttpURLConnection` + `org.json` (the only HTTP and JSON this app has ever used), `java.util.zip.GZIPInputStream`, `androidx.sqlite` `SupportSQLiteDatabase`, JUnit 4 on the JVM.

**Spec:** `docs/specs/2026-08-23-r2-sync-and-compute-offload-design.md` §1, §3, §4, §5, §7

**Prior art:** `docs/superpowers/plans/2026-08-23-land-sync-worker.md` (Plan 1, the Worker this consumes — deployed) and `packages/sync/land.mjs` (Plan 2's client half: the token resolution, the `api()` helper, the push order). Read `land.mjs:205-265` before Task 1 — the phone's client is the same protocol with `get` only.

## Global Constraints

- **Every task ends with the app compiling and its tests passing.** `./gradlew :app:assembleDebug` **and** `./gradlew :app:testDebugUnitTest` are green at every commit in this plan. A task that ends red is not finished, and the next task does not start.
- **Do not bump the toolchain.** Gradle 9.5 · AGP 9.1.1 · Kotlin 2.3.21 · Room 2.8.4 · compileSdk 37 · minSdk 26. Kotlin is held at 2.3.21 because Room's kapt processor reads class metadata only to 2.3.0. Spec §4.2 raises the possibility that removing every `@Entity`/`@Dao` unpins this — **that evaluation is explicitly out of scope here.** Land the schema work first; the Room dependency lines stay declared even once nothing uses them.
- **`SyncSchema.kt` and `packages/core/sync-schema.mjs` are identical, column for column, in the same order. Verified 2026-08-23. Never diverge them.** Any change to one is a change to the other, plus a vector in `tools/identity/vectors.json`, plus a run of both test suites.
- **Identity is untouched by this plan.** `npm run verify` passes at every commit, and `probe-tokenizer` still prints **0 fused**. If it does not, you have changed a rule you were not asked to change.
- **Every read of a synced table carries `deleted = 0`.** Tombstones are rows. A query without that predicate shows dad deleted records.
- **Every write of a synced row goes through `SyncDb.stamp(...)` then `SyncDb.merge(...)`** over a read-modify-overlay of the existing row. A bare `UPDATE` leaves `content_hash` stale and `updated_at` unmoved: the row then reads as unchanged to `MergeEngine` and either never propagates or silently loses to R2 on the next merge. `FetchFiler.kt:110-125` is the shape to copy.
- **Deletions are tombstones, never physical, and there is no cascade.** Deleting a place means walking `survey` → `record_set` / `vf_scan` / `entry` / `ircms_case` / `deed_link` and tombstoning each. A physical delete resurrects on the next backfill.
- **`mark` and `survey_link` are user-authored.** No path added by this plan may write them from a scraper, and `importBundle` is always called with `fromScraper = false` — `true` rejects every `mark` row on the wire, which is exactly dad's colour marks.
- **One device identity: `dad-phone`. No picker, no chooser, no per-device settings.**
- **The bearer token is never committed.** It reaches the APK only through `BuildConfig`, resolved at build time from `$LAND_TOKEN` or `~/Desktop/projects/land-worker-secrets.txt` (outside the repo). Never log it, never put it in a `.kt` file, never `git add` a file containing it.
- **The phone is role `client`.** It may `GET /land/manifest`, `POST /land/presign` with `method:"GET"`, and `POST /land/jobs`. It must never claim a job, never presign a `PUT`, and **never call R2 `LIST`** — the manifest exists so it does not have to.
- **No new HTTP library.** `HttpURLConnection` + `org.json`, matching `web/Updater.kt` and `web/OrderDownloader.kt`. There is no OkHttp, Retrofit or Ktor in this app and none is being added.
- **Backfill is resumable.** The manifest cursor is persisted after **each object is fully applied**, not per page. A killed restore resumes; it never restarts.
- **The JVM test tier has no Android runtime, no SQLite and no Robolectric.** `org.json` is on the test classpath explicitly (`build.gradle.kts:118`). So anything that must be tested has to be a *pure function* — put SQL strings, row→model mapping, manifest parsing and progress formatting where a plain JUnit test can reach them, and keep the `SupportSQLiteDatabase` call one line away from the tested part.
- **English place names may not exist after a pure-R2 restore.** `land.mjs:505-511` reads AnyRoR's dropdown option texts, which are Gujarati, and `SyncParents.scriptOf` files every one of them under `script='gu'`. The visible `Documents/LandRecords/<D>/<T>/<V>` tree and four per-item stores are keyed on the *English* folder name. This is the highest-risk unknown in the plan and **Task 3 Step 6 measures it against the real bundle before anything is deleted.**

## File Structure

All paths relative to `apps/android/app/src/main/java/com/landrecords/app/` unless written in full.

| File | Responsibility |
|---|---|
| `sync/SyncRemote.kt` | **new** — the Worker client: manifest, presign, jobs, download. Pure parsers separated out. |
| `sync/Backfill.kt` | **new** — the restore engine: manifest walk → `importBundle` + `BlobStore`, with a resumable cursor and observable state. |
| `data/place/PlaceResolve.kt` | **new** — `placeIdOf` / `resolveCodes` / `resolveCodesBoth`, salvaged out of `LegacyMigration` before it is deleted. |
| `fetch/IrcmsCaseList.kt` | **new** — `ScrapedCase` + `parseCaseList`, moved out of `ui/fetch/` so the retained driver survives the deletion. |
| `data/LandQueries.kt` | **new** — every read of the synced tables: SQL constants, row→model mappers, tombstone writers. |
| `data/sync/DbSignal.kt` | **new** — the generation counter that replaces Room's `InvalidationTracker`. |
| `data/db/AppDatabase.kt` | rewritten — Room `@Database` → `SupportSQLiteOpenHelper` at version 1, `onCreate = SyncDb.createTables`. |
| `data/LandRecordsRepository.kt` | rewritten — 648 lines to ~180; ~300 lines of name-based place-dedup deleted outright. |
| `ui/settings/SettingsScreen.kt` | gains the "Backfill data" row; loses the Handover row. |
| `ui/library/*`, `ui/survey/*`, `ui/marked/*`, `ui/nav/AppNav.kt` | re-keyed from `Long` ids to `place`/`survey` uids. |
| `apps/android/app/build.gradle.kts` | `buildConfig = true` + the `LAND_TOKEN` field; `androidx.sqlite:sqlite-framework`. |
| `apps/android/app/src/test/java/com/landrecords/app/sync/*.kt` | JVM tests for every pure function this plan adds. |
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

- [ ] **Step 2: Write the failing parser test**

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

- [ ] **Step 3: Run to verify it fails**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*SyncRemoteParseTest'
```

Expected: FAIL — unresolved reference `SyncRemote`.

- [ ] **Step 4: Write `sync/SyncRemote.kt`**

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

- [ ] **Step 5: Run to verify it passes**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest --tests '*SyncRemoteParseTest'; and ./gradlew :app:assembleDebug
```

Expected: PASS, 4 tests, and a clean APK.

- [ ] **Step 6: Prove the token and the Worker from the laptop**

The APK will carry this exact token, so verify it before trusting a phone-side failure.

```fish
set -l TOK (grep -oP '^DEVICE_TOKEN_DAD_PHONE=\K.+' ~/Desktop/projects/land-worker-secrets.txt | string trim)
curl -s -H "authorization: Bearer $TOK" 'https://kirtanjain.com/land/manifest?since=0&limit=3'
```

Expected: `{"objects":[…],"cursor":N}`. A `401 {"error":"unauthorized"}` means the token is wrong or the device was revoked — fix that here, not in Kotlin. An empty `objects` with `cursor:0` means the laptop has not pushed yet; that is Plan 2's job and does not block Task 2.

Confirm the phone cannot claim (it must be role `client`):

```fish
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "authorization: Bearer $TOK" https://kirtanjain.com/land/jobs/claim
```

Expected: `403`.

- [ ] **Step 7: Commit**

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
  - `Backfill.humanBytes(n: Long): String` — **pure**
  - `Backfill.summary(state: State): String` — **pure**
  - `Backfill.state: StateFlow<State>`
  - `Backfill.start(app: Application)` / `suspend fun run(context: Context)`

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
                // The Worker returns cursor == since when nothing is new. That, not an empty
                // array, is the terminator.
                if (page.cursor == cursor && page.objects.isEmpty()) break

                val held = page.objects.mapNotNull { SyncRemote.shaOfBlobKey(it.key) }
                    .filter { BlobStore.exists(context, it) }.toSet()
                val p = plan(page.objects, held)
                s = s.copy(blobsSkipped = s.blobsSkipped + p.skipped)

                for (o in page.objects) {
                    val sha = SyncRemote.shaOfBlobKey(o.key)
                    if (sha != null && sha in held) {
                        cursor = o.seq
                        prefs.edit().putLong(KEY_CURSOR, cursor).apply()
                        continue
                    }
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
                if (page.objects.isEmpty()) break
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

Expected: PASS — the 5 new tests plus every pre-existing one (`IdentityVectorsTest`, `CascadeMatchTest`, `MergeEngineVectorsTest`, `OldSurveyMatcherTest`, `FetchPacerTest`, `HandoverExportTest`).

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

Leave `handover_gu` / `handover_en` alone for now — the Handover row is still live until Task 10.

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

and a result dialog modelled on the Updater dialog (lines 225-259), `containerColor = Land.colors.surface`, showing `Backfill.summary(backfill)` plus the `NOOP` count — a re-run that reports all-NOOP is the proof that the restore is idempotent.

**A failure keeps its partial progress and the row stays tappable**: the persisted cursor makes a retry a resume, so "try again" is cheap and correct.

- [ ] **Step 4: Build, install on the tablet, and restore**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb logcat -c; and adb logcat -s LR
```

Tap Settings → Backfill data. Watch for `backfill failed:` lines. The row's sub-line is the live progress; the dialog is the result.

- [ ] **Step 5: Verify idempotence**

Tap it a second time. Expected: it finishes almost instantly, `blobsDownloaded` is 0 (every sha already in `BlobStore`), and every row action is `NOOP`. If a second run inserts or updates rows, `content_hash` is not stable across the wire and **stop** — that is a merge bug, not a UI bug.

- [ ] **Step 6: Measure the English-name gap — the plan's highest-risk unknown**

Before anything is deleted, find out whether a pure-R2 restore carries any `script='en'` place names. On the laptop, against the corpus `land.mjs` pushed:

```fish
cd ~/Desktop/projects/irmsc
node packages/sync/land.mjs status
sqlite3 land.db "SELECT script, COUNT(*) FROM place_name WHERE deleted = 0 GROUP BY script;"
sqlite3 land.db "SELECT place_id, script, source, name FROM place_name WHERE deleted = 0 ORDER BY place_id LIMIT 20;"
```

Record the answer in this file before continuing. It decides Task 6 Step 5:

- **If `en` rows exist** for every place: `LandQueries` reads them directly and the visible-tree projection is unchanged.
- **If they do not**: the English folder name must be recovered by reverse-lookup through `ui/property/CascadeData.kt` (`districts()` → 34, `talukasFor(ctx, code)`, `villagesFor(ctx, d, t)` → `GeoItem.en`), which ships assets for **district 15 (Anand) and 16 (Kheda) only**. Any other district would render an English path from a Gujarati name — so the fallback must be *the Gujarati name*, not a transliteration, and the `Documents/LandRecords` folder for such a place will differ from the laptop's. Note it; do not silently guess.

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

Move the bodies of `LegacyMigration.resolveCodes` (line 316) and `resolveCodesBoth` (line 368) verbatim, and re-signature `placeIdOf` off the **six name strings** instead of `PropertyEntity` — the entity is deleted in Task 10 and this function must outlive it.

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

Replace the three moved function bodies in `data/sync/LegacyMigration.kt` with one-line delegations, so the file still compiles and its own `run()` still works until Task 10 deletes it:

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

Each still has a `PropertyEntity` in hand at this point, so the call site becomes `PlaceResolve.placeIdOf(context, p.district, p.taluka, p.village, p.districtGu, p.talukaGu, p.villageGu)`. Confirm nothing retained is left:

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rn "LegacyMigration\." --include='*.kt' . | grep -v '^./data/sync/LegacyMigration.kt' | grep -v '^./ui/fetch/'
```

Expected: only `MainActivity.kt` (`backup`/`run`, deleted in Task 11) and `data/sync/MarkBackfill.kt` (deleted in Task 10).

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
- Consumes: `SyncSchema`, `SyncDb`, `MergeEngine`, `Identity`, `PlaceResolve` (Task 4).
- Produces:
  - `DbSignal.generation: StateFlow<Long>` / `DbSignal.tick()`
  - `LandQueries.PLACES / SURVEYS_IN / SURVEY_BY_UID / RECORD_SETS / SURVEY_CARDS / MARKED` — SQL constants
  - `LandQueries.toPlace(row) : PlaceRow`, `toSurvey(row)`, `toRecordSet(row)`, `foldCards(rows)` — **pure**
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

- [ ] **Step 3: Write `data/sync/DbSignal.kt` and tick it inside `SyncDb`**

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

- [ ] **Step 4: Add the foreign-key indexes, on BOTH sides**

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

and the same eight, as `db.exec(...)`, at the end of `createTables` in `packages/core/sync-db.mjs:34-41`.

- [ ] **Step 5: Write `data/LandQueries.kt`**

```kotlin
package com.landrecords.app.data

import androidx.sqlite.db.SupportSQLiteDatabase
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.sync.MergeEngine
import com.landrecords.app.data.sync.SyncDb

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
}

data class SurveyRow(
    val uid: String, val placeId: String, val token: String, val surveyNo: String,
    val area: String?, val assessment: String?, val tenure: String?, val landUse: String?, val asOf: String?,
)

data class RecordSetRow(
    val uid: String, val surveyUid: String, val type: RecordType, val docCount: Int,
    val asOf: String?, val mark: String?,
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
        "PLACES" to PLACES, "SURVEYS_IN" to SURVEYS_IN, "SURVEY_BY_UID" to SURVEY_BY_UID,
        "RECORD_SETS" to RECORD_SETS, "SURVEY_CARDS" to SURVEY_CARDS, "MARKED" to MARKED,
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
        docCount = i(r, "doc_count"), asOf = s(r, "as_of"), mark = s(r, "mark"),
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
 * Deletions, as tombstones (CLAUDE.md). There is NO cascade in this schema — deleting a place
 * means walking its surveys and tombstoning each child table by hand. A direct port of the old
 * physical delete resurrects everything on the next backfill.
 */
object LandWrites {

    private val CHILDREN = listOf("record_set", "vf_scan", "entry", "ircms_case", "deed_link")

    fun tombstoneSurvey(db: SupportSQLiteDatabase, surveyUid: String) {
        val now = System.currentTimeMillis()
        for (table in CHILDREN) {
            val rows = SyncDb.allRows(db, table).filter { it["survey_uid"] == surveyUid && (it["deleted"] as? Number)?.toInt() != 1 }
            if (rows.isEmpty()) continue
            SyncDb.upsertAll(db, table, rows.map { MergeEngine.tombstone(table, it, now, SyncDb.maxUpdatedAt(db)) })
        }
        SyncDb.rowsByUid(db, "survey", listOf(surveyUid))[surveyUid]?.let {
            SyncDb.upsertAll(db, "survey", listOf(MergeEngine.tombstone("survey", it, now, SyncDb.maxUpdatedAt(db))))
        }
    }

    fun tombstonePlace(db: SupportSQLiteDatabase, placeId: String) {
        for (row in SyncDb.allRows(db, "survey").filter { it["place_id"] == placeId }) {
            tombstoneSurvey(db, row["uid"] as String)
        }
        val now = System.currentTimeMillis()
        SyncDb.rowsByUid(db, "place", listOf(placeId))[placeId]?.let {
            SyncDb.upsertAll(db, "place", listOf(MergeEngine.tombstone("place", it, now, SyncDb.maxUpdatedAt(db))))
        }
    }
}
```

If Task 3 Step 6 found **no** `script='en'` rows, add here a `PlaceRow.englishName(level)` that falls back through `CascadeData` by code and then to the Gujarati name — never to a transliteration, and never to a guess for a district outside 15/16.

- [ ] **Step 6: Add the repository methods, additively**

In `LandRecordsRepository`, keep every existing member and add:

```kotlin
    /**
     * The raw SQLite handle. Room's RoomDatabase exposes `openHelper` too, so this line is
     * IDENTICAL before and after the schema collapse — which is why the reads below survive
     * Task 10 without a single edit.
     */
    private val sql: SupportSQLiteDatabase get() = db.openHelper.writableDatabase

    /** One-shot read, re-run on every DbSignal tick. This is what replaces Room's reactivity. */
    private fun <T> reactive(read: suspend () -> T): Flow<T> =
        DbSignal.generation.map { read() }.flowOn(Dispatchers.IO).conflate()

    fun observePlaces(): Flow<List<PlaceRow>> = reactive { query(LandQueries.PLACES).map(LandQueries::toPlace) }
    fun observeSurveyCards(): Flow<List<SurveyCard>> = reactive { LandQueries.foldCards(query(LandQueries.SURVEY_CARDS)) }
    fun observeSurveysIn(placeId: String): Flow<List<SurveyRow>> = reactive { query(LandQueries.SURVEYS_IN, placeId).map(LandQueries::toSurvey) }
    fun observeSurveyRow(uid: String): Flow<SurveyRow?> = reactive { query(LandQueries.SURVEY_BY_UID, uid).firstOrNull()?.let(LandQueries::toSurvey) }
    fun observeRecordSets(surveyUid: String): Flow<List<RecordSetRow>> = reactive { query(LandQueries.RECORD_SETS, surveyUid).map(LandQueries::toRecordSet) }
    fun observeMarkedRows(): Flow<List<MarkedRow>> = reactive { query(LandQueries.MARKED).map(::toMarked) }

    suspend fun placeById(placeId: String): PlaceRow? = ...      // PLACES with `WHERE p.uid = ?`
    suspend fun recordSetFor(surveyUid: String, type: RecordType): RecordSetRow? = ...
                 // uid = Identity.recordSetUid(surveyUid, type.name); no join needed

    /** setMark keeps going through MarkSync — `mark` is USER_AUTHORED and has one writer. */
    suspend fun setMarkOn(targetUid: String, color: String?) = MarkSync.set(appContext!!, targetUid, color)

    suspend fun deleteSurveyUid(uid: String) = withContext(Dispatchers.IO) { LandWrites.tombstoneSurvey(sql, uid) ; DbSignal.tick() }
    suspend fun deletePlaceId(id: String) = withContext(Dispatchers.IO) { LandWrites.tombstonePlace(sql, id) ; DbSignal.tick() }
```

`findSurveyId`/`findSurveyIdIn` need no synced equivalent at all: `Identity.surveyUid(placeId, surveyNo)` **is** the answer, and only existence needs a query.

- [ ] **Step 7: Run everything**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd ~/Desktop/projects/irmsc; and npm run verify
```

Expected: PASS on all three, and `probe-tokenizer` prints **0 fused**.

- [ ] **Step 8: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add apps/android/app/src packages/core/sync-db.mjs
git commit -m "feat(app): LandQueries — reads over the synced tables, with a generation counter for reactivity"
```

---

### Task 7: Flip Library and Survey Detail onto the synced tables

These two screens are one navigation pair — Library is the only caller of the `survey` route — so they flip together or not at all. The `survey_uid` (`gj:15:03:029/221_P`) contains `:` and `/`, so it cannot be a bare path segment; it travels as an encoded **query** argument.

**Files:**
- Modify: `ui/nav/AppNav.kt`, `ui/library/LibraryViewModel.kt`, `ui/library/LibraryScreen.kt`, `ui/survey/SurveyDetailViewModel.kt`, `ui/survey/SurveyDetailScreen.kt`, `ui/site/SiteVisitScreen.kt`

**Interfaces:**
- Consumes: `observePlaces`, `observeSurveyCards`, `observeSurveyRow`, `observeRecordSets`, `setMarkOn` (Task 6).
- Produces: `Routes.survey(uid: String)`, `Routes.site(uid: String)`; `VillageChip.placeId: String`; `SurveyDetailUiState.survey: SurveyRow?`.

- [ ] **Step 1: Carry uids as encoded query arguments**

In `ui/nav/AppNav.kt`:

```kotlin
    const val SURVEY = "survey?uid={uid}&justAdded={justAdded}"
    const val SITE = "site?uid={uid}"

    fun survey(uid: String, justAdded: String? = null) =
        "survey?uid=${Uri.encode(uid)}&justAdded=${justAdded ?: ""}"
    fun site(uid: String) = "site?uid=${Uri.encode(uid)}"
```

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

- **`RecordEntity.pdfPath` has no synced equivalent.** `land.mjs:841` states it outright: *"The synced schema has no column pointing a record_set at its source blob; we do NOT add one."* `LibraryAccess.view/share(context, record?.pdfPath, …)` at `:232`/`:245` must instead **derive** `Documents/LandRecords/<D>/<T>/<V>/Survey <safeToken>/<name>.pdf` and stat it. When the file is not there, the View/Share pills are hidden — not shown pointing at nothing.
- **`RecordEntity.asOf`.** `record_set.as_of` is written `null` by the laptop on purpose (`land.mjs:904-905, 1042, 1242`) — the site's stamp goes on `survey.as_of`. So `:215-216` reads the **survey's** `as_of`, and renders `—` when it is null.
- **`RecordEntity.fetchedAt` has no equivalent.** The nearest column, `record_set.updated_at`, is `MergeEngine.nextUpdatedAt` — a per-device merge clock, deliberately excluded from the content hash. **Never render it as a time.**

`RecordCard`'s `onCases`/`onScans`/`onEntries`/`onDeeds` are already nullable with `= null` defaults (`ui/components/RecordCard.kt:39-64`), so passing `null` compiles and hides the pills. `onGet` and `onRegenerate` are **non-nullable** (`:50`, `:52`) — make them nullable, or give `onGet` its new job: enqueue. That is where `FetchQueue.enqueue` + `SyncRemote.postJob(surveyUid)` belong.

- [ ] **Step 6: Unwire the deleted-screen entry points**

In `AppNav.kt`, `LibraryScreen(...)` loses `onFetch`, `onBatchIrcms`, `onFetchStatus`; `SurveyDetailScreen(...)` keeps only `onSiteVisit`; `AddPropertyScreen(onAddByAnyror = …)` drops the argument (it already defaults to `{}` at `ui/property/AddPropertyScreen.kt:74`) and the button at `:151` goes.

The `ui/fetch/` `composable(...)` blocks stay routed and still compile — nothing navigates to them any more. They are deleted wholesale in Task 10, and leaving them reachable-by-route-only for one task is what keeps this task's diff reviewable.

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

### Task 8: Marked, over the polymorphic `mark` table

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

The old `observeMarked` filtered on `r.pdfPath IS NOT NULL`. There is no such column. The "has a PDF" test leaves SQL and becomes a filesystem stat in Kotlin, over the derived `Documents/LandRecords/…` path — a row whose file is missing is listed without Send/Print rather than dropped, so a marked record never silently vanishes from the export screen.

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

### Task 9: Demote the fetch engine off the legacy entities

After this task nothing outside `ui/fetch/`, `LegacyMigration`, `MarkBackfill`, `HandoverExport` and `SeedImporter` touches `PropertyEntity` / `SurveyEntity` / `RecordEntity` — which is the precondition for Task 10 being a delete rather than a rewrite.

**Files:**
- Modify: `fetch/FetchFiler.kt` (370), `fetch/FetchService.kt` (432), `fetch/Vf712Curation.kt` (125), `data/sync/SyncParents.kt` (121), `data/LandRecordsRepository.kt`

**Interfaces:**
- Consumes: `LandQueries`, `PlaceResolve`, `SyncRemote.postJob`.
- Produces: `FetchFiler.resolve(surveyUid): SurveyRow?`, `SyncParents.upsert(context, db, placeId, names, surveys)`, `Vf712Curation.*(surveyUid)`.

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

- [ ] **Step 2: `SyncParents.upsert` off the entities**

`placeRow` / `placeNameRows` / `surveyRow` / `aliasRows` (`:29-80`) are already entity-free. Only `upsert()` (`:85-114`) is not — re-signature it to `(context, db, placeId, names: PlaceNames6, surveys: List<SurveyRow>)` and have `FetchFiler` supply them.

- [ ] **Step 3: `FetchService` cascade inputs from `place_name`**

`:260-262` feeds the AnyRoR cascade from `property.districtGu.ifBlank { property.district }`. Those come from `LandQueries.PLACES` now — `districtGu ?: districtEn`. The driver needs whatever string the site's dropdown carries, which is the Gujarati one, so **prefer `gu` and fall back to `en`** here (the opposite of the folder-name preference).

`filer.resolve` returns one row instead of a pair, so the pair threaded through `:194-296` becomes a single `SurveyRow` plus the place id.

- [ ] **Step 4: `Vf712Curation` takes uids**

`:58-59` and `:89-90` take a `SurveyEntity` + `PropertyEntity` purely to re-derive the survey uid. Take the uid.

- [ ] **Step 5: The repository's queue path**

`queueAutoFetch` keeps `FetchQueue.enqueue(context, surveyUid, types)` and gains the announcement half of spec §1:

```kotlin
        // Announce it so the laptop can take it. Idempotent server-side (the phone re-announces
        // every still-PENDING survey on each tick), and a failure is not fatal: §1 guarantees the
        // phone proceeds without the Worker.
        appContext?.let { scope.launch { SyncRemote.postJob(surveyUid) } }
```

- [ ] **Step 6: Prove nothing retained still touches the trio**

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rln "PropertyEntity\|SurveyEntity\|RecordEntity" --include='*.kt' .
```

Expected exactly: `data/db/Entities.kt`, `data/db/Daos.kt`, `data/LandRecordsRepository.kt`, `data/sync/LegacyMigration.kt`, `data/sync/MarkBackfill.kt`, `data/storage/HandoverExport.kt`, `data/storage/SeedImporter.kt`, `fetch/FetchBackfill.kt`, and the files under `ui/fetch/`. Anything else in that list is a file Task 10 will break.

- [ ] **Step 7: Build, test, commit**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd ~/Desktop/projects/irmsc
git add apps/android/app/src
git commit -m "refactor(app): the fetch engine works in survey_uids, not Room entities"
```

---

### Task 10: The deletion, and the schema collapse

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
 * Version 1, from empty. The wipe (spec §4) means no v1/v2/v3 Room database will ever be opened
 * by this build: dad uninstalls, and the corpus is restored from R2. onUpgrade/onDowngrade
 * therefore rebuild rather than migrate — there is deliberately no migration code left to go
 * wrong, because a downgrade here can only mean someone side-loaded over an old install.
 */
class AppDatabase private constructor(val openHelper: SupportSQLiteOpenHelper) {

    companion object {
        @Volatile private var instance: AppDatabase? = null

        private val callback = object : SupportSQLiteOpenHelper.Callback(1) {
            override fun onCreate(db: SupportSQLiteDatabase) {
                SyncDb.createTables(db)
                FetchQueue.createTable(db)
            }

            override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) {
                rebuild(db)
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

Remove the 12 `ui.fetch.*` imports (`:16-27`), the route constants `FETCH`, `REGEN`, `OLD_LINKS`, `FETCH_STATUS`, `ANYROR_ADD`, `IRCMS_BATCH`, `IRCMS_CASES`, `VF_SCANS`, `ENTRIES`, `DEEDS`, their builders (`:58-73`) and their ten `composable` blocks (`:124-237`).

Survivors: `LIBRARY`, `SURVEY`, `ADD`, `SITE`, `SETTINGS`, `MARKED`, `MAPS`.

**Decide the five offline viewers explicitly, in writing, before running this step.** `IrcmsCasesScreen` (571), `VfScansScreen` (570), `EntriesScreen` (391), `DeedsScreen` (241) and `OldSurveyLinksScreen` (263) touch no network — they are *readers*. Deleting them strands Survey Detail's Cases/Scans/Entries/Deeds pills, removes the only UI that can mark an individual case/scan/entry, and removes the only UI for §2 old-survey curation — data this repo documents as *"the only data in the system that cannot be recovered by re-fetching."* If dad is meant to keep seeing per-case lists, these five must be **moved** to `ui/records/` and re-keyed on uids, not deleted. The spec's line count assumes deletion; the spec does not weigh this.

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

- [ ] **Step 8: Check the retained-but-demoted set is still whole**

`web/` loses no file: `PrintPdf.kt` looks orphaned by a grep of screens but is reached through `WebViewCapture.kt:43` (`renderPdf`) — **do not delete it**. `web/PdfMerge.kt` is retained per spec §3 and is still reachable from a live screen (`ui/survey/SurveyDetailScreen.kt:39,95`) as well as `Exporter.kt` and `FetchFiler`. `captcha/CaptchaCnn.kt` keeps its caller in `fetch/AnyRorDriver.kt:90,128`. `Vf712Curation.decide()` now has no caller — leave the function (it is the curation write path a restored `ui/records/` screen would use) but note it.

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:assembleDebug
```

- [ ] **Step 9: Run everything, including the instrumented captcha test**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest
cd ~/Desktop/projects/irmsc; and npm run verify
```

Expected: the five surviving JVM tests plus this plan's new ones all pass (`HandoverExportTest` is gone with its subject); `probe-tokenizer` prints **0 fused**.

- [ ] **Step 10: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add -A apps/android
git commit -m "feat(app)!: one schema — delete ui/fetch, the legacy trio and the migration; Room becomes the open helper"
```

---

### Task 11: First launch, the repo's own rules, and the release

**Files:**
- Modify: `apps/android/app/src/main/java/com/landrecords/app/LandRecordsApp.kt`, `MainActivity.kt`
- Modify: `/home/kirtan/Desktop/projects/irmsc/CLAUDE.md`
- Modify: `apps/android/app/src/main/java/com/landrecords/app/web/AnyRorFetch.kt`, `fetch/AnyRorDriver.kt`, `packages/captcha/README.md`
- Modify: `apps/android/app/build.gradle.kts` (version)

- [ ] **Step 1: First launch is a pure download**

`MainActivity.resumeFetchQueue()` (`:39-73`) loses block 1 (`LegacyMigration.backup/run` behind `migration/v1_done`) and block 2 (`repairClobberedIntegratedRecords` behind `migration/record_repair_v1`). Only block 3 survives — resume the durable queue, which must still start from the *activity* because a foreground service may only be started while the app is foreground on Android 12+.

`LandRecordsApp.onCreate` (`:41-54`) loses all five calls in the `appScope.launch { }`: `seedIfEmpty`, `SeedImporter.run`, `stripPlaceCodeSuffixes`, `migrateCrossScriptPlaces`, `mergeDuplicateProperties`. **Keep** `AppLog.start`, the crash-handler chaining, and `PDFBoxResourceLoader.init` — the last is required before any `PdfMerge`, and PdfMerge is retained (spec §3).

Per spec §7 step 5: nothing but the Settings → Backfill tap should write data on a clean install.

- [ ] **Step 2: Make CLAUDE.md true again**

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
  The cursor is persisted after each object, so a killed restore resumes.
```

- [ ] **Step 3: Fix the same claim where it is embedded in code**

```fish
cd ~/Desktop/projects/irmsc
grep -rn "spotlight" --include='*.kt' --include='*.md' apps/android/app/src packages/captcha CLAUDE.md
```

Expected hits to fix: `web/AnyRorFetch.kt:11` ("the human spotlight is the fallback after 2 rejections") and `fetch/AnyRorDriver.kt:28`. Check `packages/captcha/README.md` for the same sentence and correct it there too.

- [ ] **Step 4: Bump the version**

In `apps/android/app/build.gradle.kts`: `versionCode = 28`, `versionName = "0.15.0"`. CLAUDE.md requires this **before** running the release script.

- [ ] **Step 5: Full green**

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest; and ./gradlew :app:assembleDebug
cd ~/Desktop/projects/irmsc; and npm run verify
```

- [ ] **Step 6: Rehearse the real cutover on the tablet**

This is the user's flow, end to end, in order — and it is the only test that matters:

```fish
# 1. the laptop pushes a complete snapshot (Plan 2)
cd ~/Desktop/projects/irmsc; and node packages/sync/land.mjs status
# 2. UNINSTALL — the point of no return. Nothing on the device is migrated.
adb uninstall com.landrecords.app
# 3. install the clean app
cd apps/android; and adb install app/build/outputs/apk/debug/app-debug.apk
# 4. open it: the Library must be EMPTY. A seeded row here means seedIfEmpty survived.
# 5. Settings → Backfill data. Watch it.
adb logcat -c; and adb logcat -s LR
```

Then verify: village cards, parcel tiles, stamp strips, a PDF opening from Survey Detail, and a colour mark that survives a force-stop. Tap Backfill a second time — it must report all-NOOP.

- [ ] **Step 7: Release**

```fish
cd ~/Desktop/projects/irmsc
tools/release/release.sh --dry-run "one schema; restore from R2"
```

The script builds with `-Pslim`, refuses to publish an APK containing any seed file, and **compares the built APK's signing certificate against the published one**. Never bypass the signature check — a mismatch strands every existing install. Only when the dry run is clean:

```fish
tools/release/release.sh "one schema; restore from R2"
```

Verify with `gh api`, never through `raw.githubusercontent.com` or `releases/latest/download` — both are CDN-cached and serve the previous release for minutes.

- [ ] **Step 8: Commit**

```fish
cd ~/Desktop/projects/irmsc
git add CLAUDE.md apps/android packages/captcha/README.md
git commit -m "chore(app): clean first launch, and make the repo's captcha and data rules true again"
```

---

## What this plan does NOT cover

- **Unpinning the toolchain.** Spec §4.2 raises it as a *possible* payoff of removing every `@Entity`/`@Dao` and explicitly says not to attempt it in the same change. Room stays declared; Kotlin stays at 2.3.21. Evaluate separately, with a working build to fall back to.
- **The five offline viewers.** Task 10 Step 5 forces the decision — delete or move to `ui/records/` — but does not make it. Whichever way it goes, §2 old-survey curation is the one thing in this system that cannot be recovered by re-fetching, and it currently has exactly one UI.
- **Blob eviction.** ~410 MB syncs today and grows; nothing here evicts. Spec §9 defers it deliberately, and the fix is bounded because blobs are content-addressed and re-downloadable at zero egress.
- **The laptop watcher** (`packages/sync/watchd.mjs`) — Plan 2.

## Verification

After Task 11, all of these must hold:

```fish
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:testDebugUnitTest   # every JVM test green
cd ~/Desktop/projects/irmsc/apps/android; and ./gradlew :app:assembleDebug       # clean APK
cd ~/Desktop/projects/irmsc; and npm run verify                                  # identity untouched, 0 fused
curl -s -o /dev/null -w '%{http_code}\n' https://kirtanjain.com/api/healthcheck  # spine still 200
```

and by inspection:

```fish
cd ~/Desktop/projects/irmsc/apps/android/app/src/main/java/com/landrecords/app
grep -rn "ui.fetch\|PropertyEntity\|SurveyEntity\|RecordEntity\|LegacyMigration" --include='*.kt' .   # no output
grep -rn "androidx.room" --include='*.kt' .                                                            # no output
grep -rn "\.deleted" --include='*.kt' data/LandQueries.kt | wc -l                                      # one per joined table
```

The identity check matters most: **this plan must not change identity behaviour at all.** `SyncSchema.kt` and `packages/core/sync-schema.mjs` are still identical, `tools/identity/vectors.json` is unchanged, and `probe-tokenizer` still prints **0 fused**. If any of those moved, something in the collapse reached into the merge layer, and that is a data-corruption bug, not a refactor.
