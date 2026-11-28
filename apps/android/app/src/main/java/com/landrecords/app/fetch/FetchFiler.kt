package com.landrecords.app.fetch

import android.content.Context
import com.landrecords.app.data.LandQueries
import com.landrecords.app.data.LandRecordsRepository
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.SurveyRow
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.storage.BlobStore
import com.landrecords.app.data.storage.CasesStore
import com.landrecords.app.data.storage.DeedsStore
import com.landrecords.app.data.storage.LibraryWriter
import com.landrecords.app.data.sync.SyncDb
import com.landrecords.app.data.sync.SyncParents
import com.landrecords.app.web.DeedsDownloader
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Files what a driver captured — the half of §6 that turns bytes into rows.
 *
 * Task 10: this used to write BOTH the legacy Room rows (via `repo.saveFetchedRecord` and
 * `repo.updateSurveyMeta`, keyed on a Room row id) AND the synced tables — two rows for one
 * fact, kept in step by hand. Room's half is deleted here, not merely stopped: `saveFetchedRecord`
 * and `updateSurveyMeta` are themselves deleted in Task 11 and nothing may still call them. The
 * synced `record_set`/`survey` rows are now the ONLY record of a fetch, and `writeRecord`'s
 * folder names come from exactly one place — [PlaceRow.englishName] — never re-derived here.
 */
class FetchFiler(
    private val context: Context,
    private val repo: LandRecordsRepository,
    private val writer: LibraryWriter,
) {

    private val db by lazy {
        com.landrecords.app.data.db.AppDatabase.get(context).openHelper.writableDatabase
    }

    /** The queue item's survey_uid IS the row key — no scan, no re-derivation, no drift. */
    suspend fun resolve(surveyUid: String): SurveyRow? = withContext(Dispatchers.IO) {
        SyncDb.rowsByUid(db, "survey", listOf(surveyUid))[surveyUid]
            ?.takeIf { (it["deleted"] as? Number)?.toInt() != 1 }
            ?.let(LandQueries::toSurvey)
    }

    /** The place row behind a survey uid. Its English names are the folder names — see
     *  PlaceRow.englishName, the ONE answer (Task 6 Step 6). Never re-derive a folder name here. */
    suspend fun place(surveyUid: String): PlaceRow? =
        repo.placeById(surveyUid.substringBeforeLast('/'))

    /**
     * Ensure the place + survey PARENT sync rows exist before any child row is written (DB review
     * B1). By this point in the cutover the survey/place rows [resolve]/[place] just read almost
     * always already satisfy this — a queued surveyUid only exists because SOME earlier write
     * (the add path, or an imported sync row) already created them — so this is now a defensive
     * best-effort re-merge, not the sole writer it was. It deliberately does NOT touch the
     * `place` row's cascade codes: a fetch has no cascade codes to offer, and writing null over
     * ones already resolved by the add path would be a silent data loss the size of a codes
     * column, not an idempotent no-op.
     */
    suspend fun ensureParents(surveyUid: String) {
        runCatching {
            val survey = resolve(surveyUid) ?: return@runCatching
            val p = place(surveyUid) ?: return@runCatching
            val names = SyncParents.PlaceNames6(
                district = p.englishName(context, PlaceRow.Level.DISTRICT),
                taluka = p.englishName(context, PlaceRow.Level.TALUKA),
                village = p.englishName(context, PlaceRow.Level.VILLAGE),
                districtGu = p.districtGu.orEmpty(),
                talukaGu = p.talukaGu.orEmpty(),
                villageGu = p.villageGu.orEmpty(),
            )
            SyncParents.upsert(db, survey.placeId, names, listOf(survey))
        }.onFailure { android.util.Log.w("LR", "sync parents (fetch) failed: ${it.message}") }
    }

    /**
     * File an AnyRoR capture. One page yields the integrated record, the VF-6 entry list and the
     * deed rows, so all three are recorded from a single fetch (§6).
     */
    suspend fun fileAnyRor(
        surveyUid: String,
        recordType: RecordType,
        survey: SurveyRow,
        place: PlaceRow,
        capture: AnyRorDriver.Capture,
    ): Boolean = runCatching {
        // The PDF path is not recorded anywhere: it is a LOCAL fact (two machines' identical
        // records must not differ over it) and Survey Detail derives it the same way Task 8 does.
        writer.writeRecord(
            district = place.englishName(context, PlaceRow.Level.DISTRICT),
            taluka = place.englishName(context, PlaceRow.Level.TALUKA),
            village = place.englishName(context, PlaceRow.Level.VILLAGE),
            surveyNo = survey.surveyNo, type = recordType,
            pdfBytes = capture.pdf, rawHtml = capture.rawHtml,
        )

        // Header metadata (area / આકાર / tenure / land use) onto the synced survey row.
        if (capture.summaryJson.isNotBlank()) {
            runCatching {
                updateSurveyMeta(surveyUid, org.json.JSONObject(capture.summaryJson.ifBlank { "{}" }))
            }
        }

        // The captured page, content-addressed — store the RAW HTML's sha (land.mjs:918), not
        // the PDF's: the PDF is a render, the page is the record. Without this a restore on
        // another device downloads a document it cannot identify.
        val blobSha = BlobStore.put(context, capture.rawHtml.toByteArray(Charsets.UTF_8))
        mergeRecordSet(surveyUid, recordType, docCount = 1, blobSha = blobSha)

        // Deeds ride the same type-8 page — no separate fetch (§6, and the memory note).
        if (recordType == RecordType.INTEGRATED) {
            runCatching { fileDeeds(surveyUid, survey, place, capture, blobSha) }
                .onFailure { android.util.Log.w("LR", "deeds side-save failed: ${it.message}") }
            runCatching { fileEntries(surveyUid, survey, place, capture) }
                .onFailure { android.util.Log.w("LR", "entries side-save failed: ${it.message}") }
        }
        true
    }.onFailure { android.util.Log.e("LR", "fileAnyRor failed", it) }.getOrDefault(false)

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

    /** The one `record_set` writer every filer function below goes through. */
    private fun mergeRecordSet(surveyUid: String, type: RecordType, docCount: Int, blobSha: String?) {
        SyncDb.merge(
            db, "record_set",
            listOf(
                SyncDb.stamp(
                    db, "record_set",
                    mapOf(
                        "uid" to Identity.recordSetUid(surveyUid, type.name),
                        "survey_uid" to surveyUid,
                        "record_type" to type.name,
                        "doc_count" to docCount.toLong(),
                        "as_of" to null,
                        "blob_sha" to blobSha,
                    ),
                    origin = "app",
                ),
            ),
        )
    }

    private suspend fun fileDeeds(
        surveyUid: String,
        survey: SurveyRow,
        place: PlaceRow,
        capture: AnyRorDriver.Capture,
        pageBlobSha: String,
    ) {
        val deeds = DeedsStore.parse(capture.deedRowsJson)
        // Try the scanned files too. The GARVI server usually answers "Document Record Not
        // Found", so an empty result is the NORMAL case and must never cost us the details.
        val scans = if (deeds.isNotEmpty() && capture.deedForm != "NONE") {
            runCatching {
                DeedsDownloader.fetchAll(capture.deedForm, context.cacheDir).associate { it.id to it.pdf }
            }.getOrDefault(emptyMap())
        } else emptyMap()

        DeedsStore.save(
            context,
            place.englishName(context, PlaceRow.Level.DISTRICT),
            place.englishName(context, PlaceRow.Level.TALUKA),
            place.englishName(context, PlaceRow.Level.VILLAGE),
            survey.surveyNo, deeds, scans,
        )
        // 0 records "checked, none found" rather than "not fetched", so the card reads "No deeds".
        // blob_sha is the SAME captured page the deed rows were parsed from when there is one —
        // there is no separate deeds document; null when nothing was found on the page.
        mergeRecordSet(surveyUid, RecordType.DEEDS, docCount = deeds.size, blobSha = if (deeds.isNotEmpty()) pageBlobSha else null)

        val placeId = surveyUid.substringBeforeLast('/')
        val rows = deeds.mapNotNull { d ->
            val office = deedField(d, "office")
            val year = deedField(d, "year")
            val no = deedField(d, "no")
            if (office.isBlank() && year.isBlank() && no.isBlank()) return@mapNotNull null
            // A deed's identity is place+office+year+no, NEVER the survey: one document can
            // touch several surveys and several parties (confirmed at Bhalej 174/પૈકી1).
            mapOf<String, Any?>(
                "uid" to Identity.deedUid(placeId, office, year, no),
                "place_id" to placeId, "office" to office, "doc_year" to year, "doc_no" to no,
                "doc_date" to deedField(d, "date"), "doc_type" to deedField(d, "type"),
                "detail" to d.toString(),
            )
        }
        if (rows.isNotEmpty()) {
            SyncDb.merge(db, "deed", rows.map { SyncDb.stamp(db, "deed", it, "app") })
            // …and the many-to-many link back to this survey.
            SyncDb.merge(
                db, "deed_link",
                rows.map { r ->
                    SyncDb.stamp(
                        db, "deed_link",
                        mapOf(
                            "uid" to Identity.deedLinkUid(r["uid"] as String, surveyUid),
                            "deed_uid" to r["uid"], "survey_uid" to surveyUid,
                        ),
                        origin = "app",
                    )
                },
            )
        }
    }

    /**
     * File the VF-6 નોંધ entries captured on the INTEGRATED page: each entry's scan PDF + the
     * entries.json manifest (via EntriesStore), the entry blobs, and the synced `entry` rows.
     */
    private suspend fun fileEntries(
        surveyUid: String,
        survey: SurveyRow,
        place: PlaceRow,
        capture: AnyRorDriver.Capture,
    ) {
        val entries = capture.entries
        if (entries.isEmpty()) return
        // Entries are part of the INTEGRATED record (the stamp strip is I·V·D·C — no separate
        // entries slot), so they get no record row of their own; they live in EntriesStore and
        // the synced `entry` table, and the survey's Entries screen reads them.
        com.landrecords.app.data.storage.EntriesStore.save(
            context,
            place.englishName(context, PlaceRow.Level.DISTRICT),
            place.englishName(context, PlaceRow.Level.TALUKA),
            place.englishName(context, PlaceRow.Level.VILLAGE),
            survey.surveyNo, entries,
        )

        val rows = entries.mapNotNull { e ->
            val bytes = e.pdf ?: return@mapNotNull null
            mapOf<String, Any?>(
                "uid" to Identity.entryUid(surveyUid, e.number),
                "survey_uid" to surveyUid, "entry_number" to e.number,
                "entry_date" to null, "entry_type" to null, "detail" to null,
                "blob_sha" to Identity.blobUid(bytes),
            )
        }
        if (rows.isNotEmpty()) SyncDb.merge(db, "entry", rows.map { SyncDb.stamp(db, "entry", it, "app") })
    }

    /** Best-effort field read off a DeedsStore row, whatever its concrete shape. */
    private fun deedField(row: Any, name: String): String = runCatching {
        val f = row.javaClass.getDeclaredField(name).apply { isAccessible = true }
        f.get(row)?.toString().orEmpty()
    }.getOrDefault("")

    /**
     * File a VF-7/12 capture: each kept scan (period + bytes), the merged View-all PDF, and the
     * synced `vf_scan` rows keyed on (survey, period, thok, block, oldSurvey).
     */
    suspend fun fileVf712(
        surveyUid: String,
        survey: SurveyRow,
        place: PlaceRow,
        scans: List<com.landrecords.app.data.storage.VfScansStore.ScanCapture>,
        rawHtml: String,
    ): Boolean = runCatching {
        com.landrecords.app.data.storage.VfScansStore.save(
            context,
            place.englishName(context, PlaceRow.Level.DISTRICT),
            place.englishName(context, PlaceRow.Level.TALUKA),
            place.englishName(context, PlaceRow.Level.VILLAGE),
            survey.surveyNo, scans,
        )
        val merged = com.landrecords.app.web.PdfMerge.merge(scans.mapNotNull { it.pdf }, context.cacheDir)
        if (merged != null && merged.isNotEmpty()) {
            writer.writeRecord(
                district = place.englishName(context, PlaceRow.Level.DISTRICT),
                taluka = place.englishName(context, PlaceRow.Level.TALUKA),
                village = place.englishName(context, PlaceRow.Level.VILLAGE),
                surveyNo = survey.surveyNo, type = RecordType.VF712, pdfBytes = merged, rawHtml = rawHtml,
            )
        }

        val rows = scans.mapNotNull { s ->
            val bytes = s.pdf ?: return@mapNotNull null
            mapOf<String, Any?>(
                "uid" to Identity.vfScanUid(surveyUid, s.period, s.thok, s.block, s.oldSurvey),
                "survey_uid" to surveyUid, "period" to s.period, "thok" to s.thok,
                "block" to s.block, "old_survey" to s.oldSurvey,
                "blob_sha" to Identity.blobUid(bytes),
            )
        }
        if (rows.isNotEmpty()) SyncDb.merge(db, "vf_scan", rows.map { SyncDb.stamp(db, "vf_scan", it, "app") })

        // The VF-7/12 document itself hangs off each vf_scan row's own blob_sha, not this row's.
        mergeRecordSet(surveyUid, RecordType.VF712, docCount = scans.size, blobSha = null)

        // Record the scanned old surveys as curation candidates (VF-7/12 review #3), so they show
        // survey-no-wise on the old-survey screen. Never overrules a rejection (fromScraper).
        Vf712Curation.proposeCandidates(context, surveyUid, scans.map { it.oldSurvey })
        true
    }.onFailure { android.util.Log.e("LR", "fileVf712 failed", it) }.getOrDefault(false)

    /** File an iRCMS capture: the per-case PDFs, the manifest, and the synced case rows. */
    suspend fun fileIrcms(
        surveyUid: String,
        survey: SurveyRow,
        place: PlaceRow,
        captures: List<CasesStore.CaseCapture>,
    ): Boolean = runCatching {
        CasesStore.save(
            context,
            place.englishName(context, PlaceRow.Level.DISTRICT),
            place.englishName(context, PlaceRow.Level.TALUKA),
            place.englishName(context, PlaceRow.Level.VILLAGE),
            survey.surveyNo, captures,
        )

        val merged = com.landrecords.app.web.PdfMerge.merge(
            captures.flatMap { listOfNotNull(it.detailPdf, it.orderPdf) }, context.cacheDir,
        )
        if (merged != null && merged.isNotEmpty()) {
            writer.writeRecord(
                district = place.englishName(context, PlaceRow.Level.DISTRICT),
                taluka = place.englishName(context, PlaceRow.Level.TALUKA),
                village = place.englishName(context, PlaceRow.Level.VILLAGE),
                surveyNo = survey.surveyNo, type = RecordType.IRCMS,
                pdfBytes = merged, rawHtml = "",
            )
        }

        // Keyed on data_id — iRCMS's own case id — so a case scraped on the laptop and on the
        // phone is ONE row. Cases whose data_id is missing are skipped rather than keyed on
        // display text, which drifts with spacing and spelling.
        val rows = captures.filter { it.dataId.isNotBlank() }.map { c ->
            mapOf<String, Any?>(
                "uid" to Identity.caseUid(surveyUid, c.dataId),
                "survey_uid" to surveyUid, "data_id" to c.dataId,
                "case_no" to c.caseNo, "case_status" to c.status, "office" to c.office,
                "dtv" to c.dtv, "parties" to c.parties, "survno" to c.survno,
                "disposal_date" to null, "disposal_type" to null,
                "no_appellant" to null, "court_no" to null,
            )
        }
        if (rows.isNotEmpty()) SyncDb.merge(db, "ircms_case", rows.map { SyncDb.stamp(db, "ircms_case", it, "app") })

        // The iRCMS document(s) hang off ircms_order.blob_sha, not this row's.
        mergeRecordSet(surveyUid, RecordType.IRCMS, docCount = captures.size, blobSha = null)
        true
    }.onFailure { android.util.Log.e("LR", "fileIrcms failed", it) }.getOrDefault(false)

    /** Record "checked, and there is nothing" so the card reads correctly and we don't re-queue. */
    suspend fun markEmpty(surveyUid: String, type: RecordType) {
        // Never let a "checked, nothing there" result erase a record we already hold: a transient
        // empty/NOTFOUND from the site must not downgrade a held record to "Not available", and must
        // not propagate doc_count=0 over the sync layer either. If we already have docs, keep them.
        // `survey.id` no longer exists post-cutover, so the guard reads the synced record_set
        // directly — the same completeness signal the UI and the gap sweep read.
        if ((repo.recordSetFor(surveyUid, type)?.docCount ?: 0) > 0) {
            android.util.Log.i("LR", "markEmpty skipped: ${type.name} already held for $surveyUid")
            return
        }
        mergeRecordSet(surveyUid, type, docCount = 0, blobSha = null)
    }
}
