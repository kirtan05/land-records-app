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
     *
     * `GeoItem` (district/village) and `TalukaItem` (taluka) are unrelated classes — there is no
     * common supertype with an `.en` — so the reverse-lookup returns the name from INSIDE each
     * branch rather than assigning the found item to a shared `Any?` and reading `.en` off that
     * afterwards; the latter does not compile (correction #2).
     */
    fun englishName(context: Context, level: Level): String {
        val en = when (level) {
            Level.DISTRICT -> districtEn
            Level.TALUKA -> talukaEn
            Level.VILLAGE -> villageEn
        }
        en?.takeIf { it.isNotBlank() }?.let { return it }
        when (level) {
            Level.DISTRICT -> {
                val code = districtCode ?: return districtGu.orEmpty()
                CascadeData.districts(context).firstOrNull { it.code == code }
                    ?.en?.takeIf { it.isNotBlank() }?.let { return it }
            }
            Level.TALUKA -> {
                val d = districtCode
                val code = talukaCode
                if (d != null && code != null) {
                    CascadeData.talukasFor(context, d).orEmpty().firstOrNull { it.code == code }
                        ?.en?.takeIf { it.isNotBlank() }?.let { return it }
                }
            }
            Level.VILLAGE -> {
                val d = districtCode
                val t = talukaCode
                val code = villageCode
                if (d != null && t != null && code != null) {
                    CascadeData.villagesFor(context, d, t).orEmpty().firstOrNull { it.code == code }
                        ?.en?.takeIf { it.isNotBlank() }?.let { return it }
                }
            }
        }
        val gu = when (level) {
            Level.DISTRICT -> districtGu
            Level.TALUKA -> talukaGu
            Level.VILLAGE -> villageGu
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
 * One colour-marked iRCMS case, VF-7/12 scan, or entry (નોંધ) scan — the Task 9 fan-out of
 * [MarkedRow] over the OTHER three markable tables (`mark.target_uid` is polymorphic: a
 * record_set / ircms_case / vf_scan / entry uid, and every kind gets its own join+shape here
 * rather than one query trying to paper over four different tables).
 *
 * Carries enough of the source row (case_no/office/dtv/parties, period/thok/block/old_survey,
 * entry_number) to recompute the SAME identity string the JSON manifests use
 * ([com.landrecords.app.data.storage.CasesStore.identity] etc.) — never a second identity
 * scheme for the same item.
 */
data class MarkedCaseRow(
    val targetUid: String, val color: String, val surveyNo: String, val token: String, val placeId: String,
    val caseNo: String, val office: String, val dtv: String, val parties: String,
)

data class MarkedScanRow(
    val targetUid: String, val color: String, val surveyNo: String, val token: String, val placeId: String,
    val period: String, val thok: String, val block: String, val oldSurvey: String,
)

data class MarkedEntryRow(
    val targetUid: String, val color: String, val surveyNo: String, val token: String, val placeId: String,
    val entryNumber: String,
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

    val MARKED_CASES = """
        SELECT m.target_uid, m.color, s.survey_no, s.token, s.place_id,
               c.case_no, c.office, c.dtv, c.parties
          FROM mark m
          JOIN ircms_case c ON c.uid = m.target_uid AND c.deleted = 0
          JOIN survey s ON s.uid = c.survey_uid AND s.deleted = 0
         WHERE m.deleted = 0
         ORDER BY m.color, s.place_id, s.token
    """.trimIndent()

    val MARKED_SCANS = """
        SELECT m.target_uid, m.color, s.survey_no, s.token, s.place_id,
               v.period, v.thok, v.block, v.old_survey
          FROM mark m
          JOIN vf_scan v ON v.uid = m.target_uid AND v.deleted = 0
          JOIN survey s ON s.uid = v.survey_uid AND s.deleted = 0
         WHERE m.deleted = 0
         ORDER BY m.color, s.place_id, s.token
    """.trimIndent()

    val MARKED_ENTRIES = """
        SELECT m.target_uid, m.color, s.survey_no, s.token, s.place_id, e.entry_number
          FROM mark m
          JOIN entry e ON e.uid = m.target_uid AND e.deleted = 0
          JOIN survey s ON s.uid = e.survey_uid AND s.deleted = 0
         WHERE m.deleted = 0
         ORDER BY m.color, s.place_id, s.token
    """.trimIndent()

    /**
     * Every query this file defines, keyed by name — the input to
     * `LandQueriesTest.everyQueryFiltersTombstones`, which asserts a `deleted = 0` predicate for
     * every table each query touches.
     *
     * Correction #12: Task 9 adds `MARKED_CASES` / `MARKED_SCANS` / `MARKED_ENTRIES` (marks on
     * an `ircms_case` / `vf_scan` / `entry` target rather than a `record_set`) — those queries
     * MUST be added to this map when they are written. Leaving a query out of [ALL] means it is
     * untested rather than exempt; the tombstone rule applies to it regardless, so the safe
     * default is always "join it here", never "it's fine, it's new". They are in.
     */
    val ALL = mapOf(
        "PLACES" to PLACES, "PLACE_BY_ID" to PLACE_BY_ID, "SURVEYS_IN" to SURVEYS_IN,
        "SURVEY_BY_UID" to SURVEY_BY_UID, "RECORD_SETS" to RECORD_SETS,
        "SURVEY_CARDS" to SURVEY_CARDS, "MARKED" to MARKED,
        "MARKED_CASES" to MARKED_CASES, "MARKED_SCANS" to MARKED_SCANS, "MARKED_ENTRIES" to MARKED_ENTRIES,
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

    fun toMarkedCase(r: Map<String, Any?>) = MarkedCaseRow(
        targetUid = r["target_uid"] as String, color = s(r, "color").orEmpty(),
        surveyNo = s(r, "survey_no").orEmpty(), token = s(r, "token").orEmpty(), placeId = s(r, "place_id").orEmpty(),
        caseNo = s(r, "case_no").orEmpty(), office = s(r, "office").orEmpty(),
        dtv = s(r, "dtv").orEmpty(), parties = s(r, "parties").orEmpty(),
    )

    fun toMarkedScan(r: Map<String, Any?>) = MarkedScanRow(
        targetUid = r["target_uid"] as String, color = s(r, "color").orEmpty(),
        surveyNo = s(r, "survey_no").orEmpty(), token = s(r, "token").orEmpty(), placeId = s(r, "place_id").orEmpty(),
        period = s(r, "period").orEmpty(), thok = s(r, "thok").orEmpty(),
        block = s(r, "block").orEmpty(), oldSurvey = s(r, "old_survey").orEmpty(),
    )

    fun toMarkedEntry(r: Map<String, Any?>) = MarkedEntryRow(
        targetUid = r["target_uid"] as String, color = s(r, "color").orEmpty(),
        surveyNo = s(r, "survey_no").orEmpty(), token = s(r, "token").orEmpty(), placeId = s(r, "place_id").orEmpty(),
        entryNumber = s(r, "entry_number").orEmpty(),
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
        val touched = HashSet<String>()
        for (row in SyncDb.allRows(db, "survey").filter { live(it) && it["place_id"] == placeId }) {
            tombstoneSurvey(db, row["uid"] as String)
        }
        // place_name is a child of place and was missing from the first draft: without this the
        // village keeps its names, they re-export, and the next backfill re-creates a named place
        // with no surveys under it — a ghost village card.
        tomb(db, "place_name", SyncDb.allRows(db, "place_name").filter { live(it) && it["place_id"] == placeId })
        // deed is keyed by place_id, NOT survey_uid (one deed legitimately touches several
        // surveys — Bhalej 174/પૈકી1), so tombstoneSurvey's SURVEY_CHILDREN walk never reaches
        // it. Missing this left `deed` and its `deed_party` children un-tombstoned forever: they
        // re-export on the next push and resurrect on the next backfill after a village delete.
        val deeds = SyncDb.allRows(db, "deed").filter { live(it) && it["place_id"] == placeId }
        val deedUids = deeds.map { it["uid"] as String }.toSet()
        touched += deedUids
        if (deedUids.isNotEmpty()) {
            val parties = SyncDb.allRows(db, "deed_party").filter { live(it) && it["deed_uid"] in deedUids }
            parties.forEach { touched.add(it["uid"] as String) }
            tomb(db, "deed_party", parties)
        }
        tomb(db, "deed", deeds)
        SyncDb.rowsByUid(db, "place", listOf(placeId))[placeId]?.takeIf(::live)?.let {
            tomb(db, "place", listOf(it))
        }
        tombstoneMarksFor(db, touched)
        // place_merge rows pointing at this place are deliberately LEFT: they are the record that
        // a provisional id resolved here, and they are what stops the same provisional id being
        // re-resolved somewhere else. A merge record outlives the row it merged.
    }
}
