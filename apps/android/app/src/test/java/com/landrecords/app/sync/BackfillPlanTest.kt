package com.landrecords.app.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The restore is a manifest walk, and every decision it makes that does not need a network is
 * a pure function. This is where those are held: what a page classifies to, what still has to
 * advance the cursor, which failures are the object's fault rather than the network's, and what
 * the progress line says.
 */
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
     * presigned and fetched. The walk in [Backfill.run] iterates `p.todo`, and this is the
     * assertion that says so in terms a reader can check against it.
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
        // The rule lives on SyncRemote, beside the type it consumes — Backfill is one caller.
        assertEquals(3L, SyncRemote.cursorAfter(page))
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
        assertEquals(9L, SyncRemote.cursorAfter(page))
    }

    @Test
    fun formatsBytesForTheProgressLine() {
        assertEquals("0 B", Backfill.humanBytes(0))
        assertEquals("38 MB", Backfill.humanBytes(38L * 1024 * 1024))
        assertEquals("1.4 GB", Backfill.humanBytes((1.4 * 1024 * 1024 * 1024).toLong()))
    }

    /**
     * A row can name bytes no manifest object carries. Measured on the real restore: 301 of 305
     * referenced blobs resolved, and the 4 that did not are survey 41's plain `block=41` VF-7/12
     * scans, which exist only on the tablet and were never pushed. A restore that treats that as
     * an error is a restore dad can never finish — the gap is REPORTED, never fatal, and the
     * missing shas are what a later push (or a job) has to fill.
     */
    @Test
    fun aReferencedBlobWithNoBytesIsReportedNotFatal() {
        val missing = Backfill.missingBlobs(
            listOf(shaA, null, "", shaB, shaA, shaB),
        ) { it == shaA }
        // Distinct and sorted, so the log line is stable between runs and a diff means something.
        assertEquals(listOf(shaB), missing)
        assertTrue(Backfill.missingBlobs(listOf(shaA, shaB)) { true }.isEmpty())
    }

    /**
     * 404 is the object saying it is not there; anything else is the network saying so. The
     * first is one blob to skip and count, the second must fail the run so the persisted cursor
     * can resume it — skipping a transient failure advances past bytes we would never re-ask for.
     */
    @Test
    fun onlyA404IsAbsence() {
        assertTrue(Backfill.absentFromR2(RemoteException(404, "not found")))
        assertTrue(Backfill.absentFromR2(RemoteException(410, "gone")))
        assertFalse(Backfill.absentFromR2(RemoteException(403, "signature expired")))
        assertFalse(Backfill.absentFromR2(RemoteException(500, "r2 down")))
        assertFalse(Backfill.absentFromR2(java.io.IOException("connection reset")))
    }

    /** Counts are DATA: Latin numerals whatever the chrome language is, and the gap is named. */
    @Test
    fun summaryNamesTheGap() {
        val done = Backfill.State(blobsDownloaded = 12, bytesDownloaded = 38L * 1024 * 1024)
        assertEquals("0 rows · 12 files · 38 MB", Backfill.summary(done))
        assertEquals(
            "0 rows · 12 files · 38 MB · 4 missing",
            Backfill.summary(done.copy(blobsMissing = 3, blobsFailed = 1)),
        )
    }
}
