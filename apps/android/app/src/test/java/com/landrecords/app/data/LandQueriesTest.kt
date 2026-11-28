package com.landrecords.app.data

import com.landrecords.app.data.model.RecordType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The SQL cannot be executed on the JVM tier (no SQLite, no Robolectric), so the two things
 * that CAN be tested are tested hard: the shape of the SQL as text, and the row->model fold.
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
     * The level of a place_name is only recoverable from the `source` suffix (`legacy:district`,
     * `legacy:taluka`, `legacy:village` — SyncParents.kt:54 and land.mjs:177 agree on the
     * `legacy:` prefix; there is no `anyror:` writer, measured against the live DB). Matching on
     * the FULL value would still be wrong the moment either writer's prefix changes, since the
     * level is the only part either side actually depends on — so it is the suffix that is
     * asserted here, not the prefix.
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

    /**
     * A mark whose own `record_type` is unreadable (e.g. it targets an `ircms_case`/`vf_scan`/
     * `entry` row rather than a `record_set` — MARKED joins only against record_set today) must
     * not throw: [LandQueries.toMarked] falls back to INTEGRATED rather than crashing the marked
     * list over one row it cannot classify.
     */
    @Test
    fun toMarkedFallsBackOnAnUnreadableType() {
        val m = LandQueries.toMarked(
            mapOf("target_uid" to "t", "color" to "red", "record_type" to null,
                "survey_no" to "221", "token" to "221", "place_id" to "gj:15:03:029"),
        )
        assertEquals("t", m.targetUid)
        assertEquals("red", m.color)
        assertEquals(RecordType.INTEGRATED, m.type)
    }
}
