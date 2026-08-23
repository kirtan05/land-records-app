package com.landrecords.app.data.storage

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The summary is the "did this actually capture anything" check dad's handover rests on:
 * he taps once, reads a count, and sends the file. A silently-empty bundle that reported
 * success would be discovered only after the phone had been wiped.
 *
 *     cd apps/android && ./gradlew :app:testDebugUnitTest
 */
class HandoverExportTest {

    /** A bundle as SyncDb.exportBundle writes it: a header line, then one tagged row per line. */
    private val bundle = listOf(
        """{"v":1,"since":0,"tables":["survey","survey_link","mark"]}""",
        """{"t":"survey","r":{"uid":"gj:15:03:029/221_P","token":"221_P","deleted":0}}""",
        """{"t":"survey","r":{"uid":"gj:15:03:029/222_1","token":"222_1","deleted":0}}""",
        """{"t":"survey_link","r":{"uid":"a1","current_survey_uid":"gj:15:03:029/221_P","state":"confirmed","deleted":0}}""",
        """{"t":"mark","r":{"uid":"m1","target_uid":"gj:15:03:029/221_P","color":"amber","deleted":0}}""",
    ).joinToString("\n") + "\n"

    @Test
    fun `counts rows per table`() {
        assertEquals(
            mapOf("survey" to 2, "survey_link" to 1, "mark" to 1),
            HandoverExport.summarize(bundle),
        )
    }

    @Test
    fun `does not count the header line`() {
        // The header carries no "t", so a naive line count would report one row too many.
        assertEquals(emptyMap<String, Int>(), HandoverExport.summarize(bundle.lineSequence().first()))
    }

    @Test
    fun `ignores blank lines`() {
        val padded = bundle.replace("\n", "\n\n")
        assertEquals(HandoverExport.summarize(bundle), HandoverExport.summarize(padded))
    }

    /**
     * A truncated write must still summarize what survived. Throwing here would report
     * "export failed" for a file that holds nearly all of dad's knowledge.
     */
    @Test
    fun `skips a malformed line and still counts the rest`() {
        val damaged = bundle + """{"t":"mark","r":{"uid":"m2",""" + "\n"
        assertEquals(mapOf("survey" to 2, "survey_link" to 1, "mark" to 1), HandoverExport.summarize(damaged))
    }

    @Test
    fun `an empty bundle summarizes to nothing`() {
        assertEquals(emptyMap<String, Int>(), HandoverExport.summarize(""))
    }

    /**
     * A tombstone is content (§3) — an unmark dad made is a decision, and it has to travel.
     * So a deleted row counts; the bundle is a record of knowledge, not of live rows.
     */
    @Test
    fun `counts tombstones too`() {
        val withTomb = bundle + """{"t":"mark","r":{"uid":"m3","target_uid":"x","color":null,"deleted":1}}""" + "\n"
        assertEquals(2, HandoverExport.summarize(withTomb)["mark"])
    }
}
