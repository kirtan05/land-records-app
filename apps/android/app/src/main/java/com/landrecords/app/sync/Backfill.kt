package com.landrecords.app.sync

import org.json.JSONObject
import android.app.Application
import android.content.Context
import androidx.sqlite.db.SupportSQLiteDatabase
import com.landrecords.app.data.db.AppDatabase
import com.landrecords.app.data.restore.Projection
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
 * The walk is: page `/land/manifest` from the persisted cursor; for each object in seq order,
 * presign a GET and apply it — a `batch` through [SyncDb.importBundle], a `blob` into
 * [BlobStore] — then persist the cursor. Persisting per OBJECT rather than per PAGE is what
 * makes a killed restore resume instead of restart, and it is the difference between a 400 MB
 * retry and a 4 MB one on a phone that fell asleep.
 *
 * Nothing here calls R2 LIST (spec §2.1), nothing here PUTs, and nothing here claims a job:
 * `dad-phone` is role `client` and the manifest exists precisely so it never has to.
 *
 * Rows and bytes are all this does. Rebuilding the visible `Documents/LandRecords` tree from
 * them is the projection pass, and it is a separate concern by design — a restore that stops
 * halfway leaves a store that is *correct*, just not yet projected.
 */
object Backfill {

    private const val PREFS = "sync"
    private const val KEY_CURSOR = "manifest_cursor"

    enum class Phase { IDLE, MANIFEST, ROWS, BLOBS, PROJECT, DONE, FAILED }

    data class State(
        val running: Boolean = false,
        val phase: Phase = Phase.IDLE,
        val objectsSeen: Int = 0,
        val batchesApplied: Int = 0,
        val blobsDownloaded: Int = 0,
        val blobsSkipped: Int = 0,
        /** In the manifest, but R2 could not produce the bytes (404) or produced the wrong ones. */
        val blobsFailed: Int = 0,
        /** Named by an imported row, carried by no manifest object. See [missingBlobs]. */
        val blobsMissing: Int = 0,
        val bytesDownloaded: Long = 0,
        val rowCounts: Map<MergeEngine.Action, Int> = emptyMap(),
        val cursor: Long = 0,
        val error: String? = null,
        val unconfigured: Boolean = false,
        /** How many surveys [Projection] walked in the PROJECT phase — rows and bytes are in, but
         *  dad opens documents, and this is the count that says the projection actually ran. */
        val surveysProjected: Int = 0,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    // ---- pure ------------------------------------------------------------

    data class Plan(val todo: List<SyncRemote.ManifestObject>, val blobs: Int, val batches: Int, val skipped: Int)

    /**
     * Classify one manifest page. Order is preserved: `cmdPush` uploads blobs before the batch
     * that names them, so seq order already satisfies every dependency and reordering here
     * could only break it.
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

    /**
     * The one-line result. Counts are DATA, so they stay Latin whatever the chrome language is.
     *
     * The gap is part of the result, not a footnote: a restore that quietly reports "1108 rows"
     * while four documents are unrecoverable is exactly the failure the completeness gate exists
     * to catch, and the person reading this line is the only one who can act on it.
     */
    fun summary(s: State): String {
        val rows = (s.rowCounts[MergeEngine.Action.INSERT] ?: 0) + (s.rowCounts[MergeEngine.Action.UPDATE] ?: 0)
        val parts = ArrayList<String>(4)
        parts.add("$rows rows")
        parts.add("${s.blobsDownloaded} files")
        parts.add(humanBytes(s.bytesDownloaded))
        // NOT blobsMissing + blobsFailed. An object that 404s during the walk increments
        // blobsFailed, and the post-walk sweep then counts the SAME sha again as blobsMissing,
        // so one unrecoverable document would report as "2 missing". The sweep is authoritative
        // — it asks the blob store what is actually absent — so blobsFailed is reported only as
        // the reason, never added to it.
        if (s.blobsMissing > 0) parts.add("${s.blobsMissing} missing")
        if (s.blobsFailed > 0) parts.add("${s.blobsFailed} failed")
        parts.add("${s.surveysProjected} surveys")
        return parts.joinToString(" · ")
    }

    /**
     * Which referenced blobs this device does not hold — distinct and sorted, so two runs that
     * find the same gap print the same line and a diff means something changed.
     *
     * A row legitimately names bytes that are on another device: the laptop's restore of the
     * tablet's corpus resolved 301 of 305, and the 4 it did not are survey 41's plain `block=41`
     * VF-7/12 scans, which only ever existed on the tablet. That is a gap to REPORT (and, later,
     * to announce as a job) — never a reason to abort a restore that has already succeeded.
     */
    fun missingBlobs(referenced: Collection<String?>, held: (String) -> Boolean): List<String> =
        referenced.asSequence()
            .filterNotNull()
            .filter { it.isNotBlank() }
            .distinct()
            .filterNot(held)
            .sorted()
            .toList()

    /**
     * True when the failure is the OBJECT saying it is not there, rather than the network saying
     * so. Absence is one blob to skip and count; anything else must fail the run, because the
     * cursor is persisted and a failed run resumes — while a skipped object is advanced past and
     * never asked for again.
     */
    fun absentFromR2(e: Throwable): Boolean = e is RemoteException && (e.status == 404 || e.status == 410)

    /**
     * The shas inside an `entry.detail` payload, which is `{"pages":[<sha>, …]}`.
     *
     * This is NOT redundant with `entry.blob_sha`. The laptop writes only the FIRST page there
     * (packages/sync/land.mjs: `blob_sha: got?.pages?.[0]?.uid`), so every later page of a
     * multi-page red VF-6 entry exists solely inside `detail`. Measured on the real corpus: the
     * four blob_sha columns yield 231 distinct shas, `detail` yields 174, and 74 of those appear
     * in no column at all — union 305, which is the true number of referenced documents.
     * Sweeping only the columns reports a clean restore over 74 documents dad cannot open.
     *
     * Pure and total on purpose: a null, a non-JSON string or a payload without `pages` is no
     * pages, never an exception, because one malformed row must not blind the whole gap report.
     */
    fun shasInDetail(detail: String?): List<String> {
        if (detail.isNullOrBlank()) return emptyList()
        val pages = runCatching { JSONObject(detail).optJSONArray("pages") }.getOrNull() ?: return emptyList()
        val out = ArrayList<String>(pages.length())
        for (i in 0 until pages.length()) {
            val v = pages.optString(i, "")
            if (SHA256_HEX.matches(v)) out.add(v)
        }
        return out
    }

    private val SHA256_HEX = Regex("^[0-9a-f]{64}$")

    /**
     * Every column a document hangs off — the same set Task 7's projection walks, so "what a
     * restore reports missing" and "what the projection cannot write" can never drift apart.
     *
     * `ircms_order` is read without joining `ircms_case`: the completeness gate joins because it
     * attributes an order to a survey, but a live order row references its bytes whether or not
     * its case is still live, and under-reporting the gap is the failure mode that matters here.
     */
    private val BLOB_REF_SQL = listOf(
        "SELECT blob_sha FROM record_set WHERE deleted = 0 AND blob_sha IS NOT NULL",
        "SELECT blob_sha FROM vf_scan WHERE deleted = 0 AND blob_sha IS NOT NULL",
        "SELECT blob_sha FROM entry WHERE deleted = 0 AND blob_sha IS NOT NULL",
        "SELECT blob_sha FROM ircms_order WHERE deleted = 0 AND blob_sha IS NOT NULL",
    )

    /** Every blob sha the synced rows point at. One line away from [missingBlobs], which is tested. */
    private fun referencedBlobs(db: SupportSQLiteDatabase): List<String?> {
        val out = ArrayList<String?>()
        for (sql in BLOB_REF_SQL) {
            db.query(sql).use { c -> while (c.moveToNext()) out.add(if (c.isNull(0)) null else c.getString(0)) }
        }
        // The pages after the first live only here — see [shasInDetail].
        db.query("SELECT detail FROM entry WHERE deleted = 0 AND detail IS NOT NULL").use { c ->
            while (c.moveToNext()) if (!c.isNull(0)) out.addAll(shasInDetail(c.getString(0)))
        }
        return out
    }

    // ---- the walk --------------------------------------------------------

    private val gate = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /**
     * Start on the APPLICATION scope, not the composable's. `rememberCoroutineScope()` dies when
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
     * Blobs are still skipped on the replay ([BlobStore] already holds them), so this costs one
     * pass over the batches — a few MB — not the tens of MB of blobs. It is a diagnostic, and
     * Settings puts it behind a long-press rather than the main row.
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
                            val n = fetchBlob(context, o.key, sha)
                            s = if (n == null) {
                                s.copy(blobsFailed = s.blobsFailed + 1)
                            } else {
                                s.copy(blobsDownloaded = s.blobsDownloaded + 1, bytesDownloaded = s.bytesDownloaded + n)
                            }
                        }
                        o.key.startsWith("db/") -> {
                            s = s.copy(phase = Phase.ROWS)
                            _state.value = s
                            val url = SyncRemote.presignGet(o.key)
                            val text = SyncRemote.downloadText(url)
                            // fromScraper = false: this is another device's export, not a scrape.
                            // true would REJECT every `mark` row — dad's colour marks — outright.
                            //
                            // A batch is never skipped on a failure the way a blob is: a blob is
                            // bytes we can fetch again, a batch is ROWS, and advancing the cursor
                            // past one would drop them silently and for good.
                            val counts = SyncDb.importBundle(db, text)
                            val merged = HashMap(s.rowCounts)
                            for ((k, v) in counts) merged.merge(k, v, Int::plus)
                            s = s.copy(
                                batchesApplied = s.batchesApplied + 1,
                                rowCounts = merged,
                                bytesDownloaded = s.bytesDownloaded + o.size,
                            )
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
                cursor = maxOf(cursor, SyncRemote.cursorAfter(page.objects), page.cursor)
                prefs.edit().putLong(KEY_CURSOR, cursor).apply()
                s = s.copy(cursor = cursor)
                _state.value = s
            }

            // The rows are in. Now say which of the documents they name this device does not
            // hold — reported, never thrown: the restore above succeeded, and a gap here is a
            // fact about the other device's corpus, not a failure of this one.
            val gap = runCatching { missingBlobs(referencedBlobs(db)) { BlobStore.exists(context, it) } }
                .onFailure { android.util.Log.w("LR", "backfill: gap sweep failed: ${it.message}") }
                .getOrDefault(emptyList())
            if (gap.isNotEmpty()) {
                android.util.Log.w(
                    "LR",
                    "backfill: ${gap.size} referenced blobs have no bytes here: " +
                        gap.take(4).joinToString(", ") { it.take(12) } + (if (gap.size > 4) ", …" else ""),
                )
            }
            s = s.copy(blobsMissing = gap.size)

            // Rows and bytes are in. Turn them back into documents — otherwise the Library
            // renders and nothing in it opens. Failure here is NOT fatal to the restore: the
            // bytes are safely stored and content-addressed, so the projection can be re-run
            // any time without another download.
            s = s.copy(phase = Phase.PROJECT)
            _state.value = s
            runCatching {
                val r = Projection.run(context) {
                    _state.value = s.copy(phase = Phase.PROJECT, surveysProjected = it.surveys)
                }
                s = s.copy(surveysProjected = r.surveys)
                android.util.Log.i("LR", "projection: complete=${r.complete} partial=${r.partial} missingBytes=${r.missingBytes}")
            }.onFailure { android.util.Log.w("LR", "projection failed (bytes are safe, re-runnable): ${it.message}") }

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

    /**
     * Fetch one blob into [BlobStore]. Returns the bytes moved, or null when the object could
     * not be turned into the bytes it claims to be — which is counted and skipped, never thrown.
     *
     * Two attempts, because the ordinary failure on a phone is a TRUNCATED download, and a
     * truncated download does not throw: the server closes, `copyTo` sees EOF, and the only
     * evidence is that the sha does not match. One retry converts that from "a document dad has
     * lost" into a second HTTP request. A 404 is not retried — R2 does not have it, and asking
     * twice cannot change that.
     *
     * `BlobStore.putFile` stores under the sha it computes itself, so wrong bytes never land at
     * the right name; they land at their own, unreferenced by anything, and are deleted here so
     * a failed download cannot grow the store.
     */
    private suspend fun fetchBlob(context: Context, key: String, sha: String): Long? {
        val tmp = File(context.cacheDir, "backfill/$sha.part")
        try {
            repeat(2) { attempt ->
                try {
                    // Presign IMMEDIATELY before the GET: the URL lives 900 s, and a retry after
                    // a slow failure must not reuse a signature that has since expired.
                    val url = SyncRemote.presignGet(key)
                    val n = SyncRemote.downloadTo(url, tmp)
                    val got = BlobStore.putFile(context, tmp)
                    if (got == sha) return n
                    if (got != null) BlobStore.fileFor(context, got).delete()
                    android.util.Log.w("LR", "backfill: sha mismatch for $key (got ${got?.take(12)})")
                } catch (e: Exception) {
                    if (absentFromR2(e)) {
                        android.util.Log.w("LR", "backfill: $key is not in R2 — skipped")
                        return null
                    }
                    // Second failure in a row is the network, not this object. Fail the run so
                    // the persisted cursor resumes it; skipping would advance past bytes nothing
                    // would ever ask for again.
                    if (attempt > 0) throw e
                    android.util.Log.w("LR", "backfill: retrying $key after ${e.message}")
                }
            }
            return null
        } finally {
            tmp.delete()
        }
    }
}
