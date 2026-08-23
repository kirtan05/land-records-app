package com.landrecords.app.data.sync

import android.content.Context
import com.landrecords.app.data.db.AppDatabase
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.data.storage.CasesStore
import com.landrecords.app.data.storage.EntriesStore
import com.landrecords.app.data.storage.VfScansStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Back-fills colour marks made before the mark ever synced.
 *
 * Colour marks shipped in v0.8.1 (2026-08-08); [MarkSync] — the dual-write that mirrors a
 * mark into the synced `mark` table — only shipped in v0.13.0 (2026-08-15). [LegacyMigration]
 * populates place, survey, record_set and blob, but never `mark`. So every mark set in that
 * window lives ONLY in its display copy — Room's `records.mark` and the per-item JSON
 * manifests — and [SyncDb.exportBundle] does not carry it.
 *
 * That is invisible until it matters: an export would report a plausible count and silently
 * omit a week of dad's decisions, discovered only after the phone had been wiped. This is the
 * missing [LegacyMigration] step, run on demand rather than on every launch so that fixing
 * the export does not change first-launch behaviour for everyone.
 *
 * Safe to run repeatedly. Every write goes through [MarkSync] → [MergeEngine], which NOOPs a
 * row whose content already matches, and each uid is a pure function of content — the same
 * two properties that make [LegacyMigration] re-runnable.
 *
 * Marks are only ever written, never cleared. An unmark made after v0.13.0 already wrote its
 * tombstone through [MarkSync], and a tombstone is content (§3) — re-asserting the stale
 * display copy over it would resurrect a mark dad deliberately removed.
 */
object MarkBackfill {

    data class Report(
        val records: Int = 0,
        val cases: Int = 0,
        val scans: Int = 0,
        val entries: Int = 0,
    ) {
        val total: Int get() = records + cases + scans + entries
    }

    suspend fun run(context: Context): Report = withContext(Dispatchers.IO) {
        val db = AppDatabase.get(context)
        var records = 0
        var cases = 0
        var scans = 0
        var entries = 0

        for (property in db.propertyDao().allOnce()) {
            val placeId = LegacyMigration.placeIdOf(context, property)
            for (survey in db.surveyDao().forPropertyOnce(property.id)) {
                val surveyUid = Identity.surveyUid(placeId, survey.surveyNo)
                val d = property.district
                val t = property.taluka
                val v = property.village
                val no = survey.surveyNo

                // Whole-record marks (Room). Same uid the repository's setMark writes.
                for (record in db.recordDao().markedForSurveyOnce(survey.id)) {
                    val color = record.mark ?: continue
                    MarkSync.set(context, Identity.recordSetUid(surveyUid, record.type.name), color)
                    records++
                }

                // Per-item marks (JSON manifests). Each uid is derived exactly as the screen
                // that sets it does, so a back-filled row and a live one are the same row.
                for (case in CasesStore.read(context, d, t, v, no)) {
                    val color = case.mark ?: continue
                    // A case with no data_id has no synced row to point at (IrcmsCasesScreen).
                    if (case.dataId.isBlank()) continue
                    MarkSync.set(context, Identity.caseUid(surveyUid, case.dataId), color)
                    cases++
                }

                for (scan in VfScansStore.read(context, d, t, v, no)) {
                    val color = scan.mark ?: continue
                    MarkSync.set(
                        context,
                        Identity.vfScanUid(surveyUid, scan.period, scan.thok, scan.block, scan.oldSurvey),
                        color,
                    )
                    scans++
                }

                for (entry in EntriesStore.read(context, d, t, v, no)) {
                    val color = entry.mark ?: continue
                    MarkSync.set(context, Identity.entryUid(surveyUid, entry.number), color)
                    entries++
                }
            }
        }

        Report(records, cases, scans, entries)
    }
}
