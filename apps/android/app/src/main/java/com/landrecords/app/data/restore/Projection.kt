package com.landrecords.app.data.restore

import android.content.Context
import android.os.Build
import com.landrecords.app.data.LandQueries
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.storage.BlobStore
import com.landrecords.app.data.storage.CasesStore
import com.landrecords.app.data.storage.DeedsStore
import com.landrecords.app.data.storage.EntriesStore
import com.landrecords.app.data.storage.LandRecordsStorage
import com.landrecords.app.data.storage.LibraryWriter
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

    /**
     * Write [bytes] into the shared library the SAME way [LibraryWriter.writeRecord] does.
     *
     * A plain `File(...).writeBytes(...)` into `Documents/LandRecords/…` throws `EACCES` on
     * every device this app supports: `WRITE_EXTERNAL_STORAGE` is capped at
     * `maxSdkVersion="28"`, there is no `requestLegacyExternalStorage`, and `targetSdk = 36`.
     * `LandRecordsStorage.surveyDir` is NOT used to build [relDir] — it keeps the survey number's
     * '/' intact (`Survey 221/p`), which would nest a nonexistent directory that nothing else
     * reads; [relDir] must be built with the same `'/' → '_'` substitution [LibraryWriter]
     * itself uses, so a re-fetch by the fetch filer and a restore by this projection agree on
     * one folder.
     */
    private fun writeVisible(context: Context, relDir: String, name: String, mime: String, bytes: ByteArray) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            LibraryWriter(context).writeViaMediaStore(relDir, name, mime, bytes)
        } else {
            val base = File(LandRecordsStorage.libraryRoot(), relDir).apply { mkdirs() }
            File(base, name).writeBytes(bytes)
        }
    }

    suspend fun run(context: Context, onProgress: (Report) -> Unit = {}): Report = withContext(Dispatchers.IO) {
        val db = com.landrecords.app.data.db.AppDatabase.get(context).openHelper.writableDatabase
        var report = Report()

        // One pass to build the place lookup; a per-survey PLACE_BY_ID would be N queries for
        // a table with tens of rows.
        val places = SyncDb.query(db, LandQueries.PLACES).map(LandQueries::toPlace).associateBy { it.placeId }
        val mimes = SyncDb.query(db, "SELECT uid, mime FROM blob WHERE deleted = 0")
            .associate { (it["uid"] as String) to (it["mime"] as? String) }

        val surveys = SyncDb.query(db, LandQueries.SURVEY_CARDS).let(LandQueries::foldCards).map { it.survey }

        // One headless WebView renders every survey's captured HTML. Creating and destroying one
        // per survey (correction #10) is fine for the 15-survey tablet corpus and ruinous for
        // dad's whole one — a WebView spin-up is not free. Hoisted here, reused by every survey,
        // torn down once the walk is done.
        val host = runCatching { HeadlessWebView.create(context) }
            .onFailure { android.util.Log.w("LR", "projection: no headless WebView, INTEGRATED/DEEDS will not render: ${it.message}") }
            .getOrNull()
        try {
            for (survey in surveys) {
                val place = places[survey.placeId] ?: continue // a survey with no place is not projectable
                val d = place.englishName(context, PlaceRow.Level.DISTRICT)
                val t = place.englishName(context, PlaceRow.Level.TALUKA)
                val v = place.englishName(context, PlaceRow.Level.VILLAGE)
                if (d.isBlank() || t.isBlank() || v.isBlank()) continue // never write a folder called ""

                // Matches LibraryWriter.writeRecord's own sanitization exactly — NOT
                // LandRecordsStorage.surveyDir, which leaves the '/' intact and would nest
                // "Survey 221/p" into a directory nothing else reads (correction, Task 7).
                val safeSurvey = survey.surveyNo.trim().replace('/', '_')
                val relDir = "$d/$t/$v/Survey $safeSurvey"
                report = report.copy(surveys = report.surveys + 1)

                // ---- INTEGRATED / DEEDS: re-render the captured page -----------
                val sets = SyncDb.query(db, LandQueries.RECORD_SETS, survey.uid).map(LandQueries::toRecordSet)
                val integrated = sets.firstOrNull { it.type == RecordType.INTEGRATED }
                val html = integrated?.blobSha?.let { BlobStore.bytes(context, it) }
                if (html != null) {
                    // The bytes are the page as it came off AnyRoR. Everything the app used to
                    // save is derivable from them, which is why the laptop keeps them and not the
                    // PDF: a re-fetch that changes nothing costs nothing, and the render can be
                    // redone with a better stylesheet later.
                    //
                    // Write the re-render source where the app's own fetch path writes it, so
                    // Regenerate and Export find it exactly where they always have.
                    File(context.filesDir, "source/$d/$t/$v/$safeSurvey")
                        .apply { mkdirs() }
                        .let { File(it, "integrated.html").writeText(String(html, Charsets.UTF_8)) }

                    val pdf = host?.let { renderHtmlToPdf(it, context, html) }
                    if (pdf != null) {
                        writeVisible(context, relDir, LandRecordsStorage.pdfName(RecordType.INTEGRATED), "application/pdf", pdf)
                        report = report.copy(filesWritten = report.filesWritten + 1, rendered = report.rendered + 1)
                        val deeds = sets.firstOrNull { it.type == RecordType.DEEDS }
                        // Deeds ride the SAME page (the memory note, and §6) — same bytes, own name.
                        if (deeds != null && deeds.docCount > 0) {
                            writeVisible(context, relDir, LandRecordsStorage.pdfName(RecordType.DEEDS), "application/pdf", pdf)
                            report = report.copy(filesWritten = report.filesWritten + 1)
                        }
                    }
                } else if (integrated != null) {
                    report = report.copy(missingBytes = report.missingBytes + 1)
                }

                projectVf712(context, db, survey.uid, d, t, v, survey.surveyNo, relDir)
                projectEntries(context, db, survey.uid, d, t, v, survey.surveyNo, mimes)
                projectIrcms(context, db, survey.uid, d, t, v, survey.surveyNo, relDir)
                projectDeeds(context, db, survey.uid, survey.placeId, d, t, v, survey.surveyNo)

                onProgress(report)
            }
        } finally {
            host?.destroy()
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
     * engine through WebViewCapture, falling back to the canvas paginator.
     *
     * [host] is created ONCE by [run] and passed in here, reused across every survey in the
     * walk — a headless WebView per survey (the original draft of this function) is expensive
     * enough to matter once the corpus is more than a handful of surveys (correction #10).
     */
    private suspend fun renderHtmlToPdf(host: HeadlessWebView, context: Context, html: ByteArray): ByteArray? = runCatching {
        withContext(Dispatchers.Main) {
            host.webView.loadDataWithBaseURL(
                "https://anyror.gujarat.gov.in/", String(html, Charsets.UTF_8), "text/html", "utf-8", null,
            )
        }
        host.awaitNextLoad()
        WebViewCapture.renderPdf(host.webView, context.cacheDir)
    }.onFailure { android.util.Log.w("LR", "projection render failed: ${it.message}") }.getOrNull()

    private suspend fun projectVf712(
        context: Context, db: androidx.sqlite.db.SupportSQLiteDatabase, surveyUid: String,
        d: String, t: String, v: String, surveyNo: String, relDir: String,
    ) {
        val rows = SyncDb.query(db, "SELECT * FROM vf_scan WHERE survey_uid = ? AND deleted = 0 ORDER BY uid", surveyUid)
        if (rows.isEmpty()) return
        val store = VfScansStore.dir(context, d, t, v, surveyNo).apply { mkdirs() }
        val parts = ArrayList<ByteArray>()
        val entries = ArrayList<VfScansStore.ScanEntry>()
        // ScanEntry.index is documented 1-based (oldest -> newest); forEachIndexed's index is
        // 0-based, so every restored scan would print one position behind its real one in the
        // Scans list (correction #13) without the `+ 1`.
        rows.forEachIndexed { i0, r ->
            val i = i0 + 1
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
            writeVisible(context, relDir, LandRecordsStorage.pdfName(RecordType.VF712), "application/pdf", it)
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
        d: String, t: String, v: String, surveyNo: String, relDir: String,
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
            writeVisible(context, relDir, LandRecordsStorage.pdfName(RecordType.IRCMS), "application/pdf", it)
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
