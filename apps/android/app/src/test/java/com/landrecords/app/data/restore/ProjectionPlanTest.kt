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
