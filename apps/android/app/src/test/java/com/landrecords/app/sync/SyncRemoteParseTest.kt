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

    /**
     * Correction #12 / Task 2's `cursorAfter`, held here because it is the SAME rule as
     * `unchangedCursorIsTheTerminator` seen from the other end: the cursor advances to the end
     * of the RAW page, including objects the planner will skip or drop. A cursor computed off
     * only the objects that were downloaded stalls for ever on a page whose last object is
     * already held — the manifest keeps returning it and the walk keeps classifying it away.
     */
    @Test
    fun cursorAdvancesPastEveryObjectOnThePage() {
        val page = SyncRemote.parseManifest(sample)
        assertEquals(2L, SyncRemote.cursorAfter(page.objects))
        // Out-of-order pages are not expected from `ORDER BY seq`, but max() is what makes the
        // guarantee ("never re-ask for a seq we have seen") independent of that assumption.
        assertEquals(9L, SyncRemote.cursorAfter(page.objects + page.objects.first().copy(seq = 9)))
        assertEquals(0L, SyncRemote.cursorAfter(emptyList()))
    }
}
