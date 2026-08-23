package com.landrecords.app.data.storage

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import com.landrecords.app.data.db.AppDatabase
import com.landrecords.app.data.sync.MarkBackfill
import com.landrecords.app.data.sync.SyncDb
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * One-shot handover, for the cutover: everything on this phone that a re-fetch cannot
 * recover, in the format the laptop already speaks.
 *
 * Survey numbers are re-fetchable — that is what the sync Worker is for. Dad's colour marks
 * and his old-survey `survey_link` decisions are not: they are user-authored
 * ([com.landrecords.app.data.sync.SyncSchema.USER_AUTHORED]), they exist only here, and a
 * rejected link is knowledge in its own right — it is stored precisely so auto-matching
 * cannot re-propose the same wrong link forever. Uninstalling loses all of it.
 *
 * The payload is [SyncDb.exportBundle] verbatim, not a bespoke "just the marks" file. That
 * NDJSON is what [SyncDb.importBundle] reads, and `tools/identity/test-sync.mjs` already
 * round-trips it against real SQLite — so importing this on the laptop is one call. A
 * hand-rolled format would drop `content_hash`, `updated_at` and `origin`, which are exactly
 * the fields the merge engine needs to fold the phone's rows in without duplicating or
 * clobbering what the laptop already holds.
 *
 * `sinceUpdatedAt = 0` on purpose: this is a full capture, not a delta.
 */
object HandoverExport {

    data class Result(
        val file: File,
        /** table → rows in the bundle. Empty means there was nothing to hand over. */
        val counts: Map<String, Int>,
        /** Where the visible copy landed, or null if the library write was not possible. */
        val libraryPath: String?,
        /** Marks recovered from their display copies on the way out. */
        val backfilled: Int,
    ) {
        val total: Int get() = counts.values.sum()
    }

    /**
     * Row counts per table in a bundle.
     *
     * Deliberately lenient: a malformed or truncated line is skipped rather than thrown on,
     * because reporting "export failed" for a file that still holds nearly all of dad's
     * knowledge would be the worse failure. Tombstones are counted — a deletion is content
     * (§3), and an unmark is a decision that has to travel.
     */
    fun summarize(bundle: String): Map<String, Int> {
        val counts = LinkedHashMap<String, Int>()
        for (line in bundle.lineSequence()) {
            if (line.isBlank()) continue
            val table = runCatching { JSONObject(line).optString("t", "") }.getOrDefault("")
            if (table.isEmpty()) continue // the header line, or an unreadable one
            counts[table] = (counts[table] ?: 0) + 1
        }
        return counts
    }

    private fun handoverDir(context: Context) = File(context.filesDir, "handover").apply { mkdirs() }

    /**
     * Writes the bundle and returns what it holds.
     *
     * Two copies, on purpose. The one in `filesDir` backs the share sheet and lets the row be
     * tapped again if the send fails. The one in `Documents/LandRecords/` is the insurance:
     * this is a capture taken immediately before an uninstall, so a copy that a file manager
     * or a USB cable can reach is worth having. The library write is best-effort — it must
     * never be able to stop the share, which is the actual transport.
     */
    suspend fun build(context: Context): Result = withContext(Dispatchers.IO) {
        // BEFORE exporting, not after: marks made between v0.8.1 and v0.13.0 exist only in
        // their display copies and would otherwise be missing from the bundle entirely — the
        // one failure this whole export exists to prevent.
        val backfilled = runCatching { MarkBackfill.run(context).total }.getOrDefault(0)

        val db = AppDatabase.get(context).openHelper.writableDatabase
        SyncDb.createTables(db)
        val bundle = SyncDb.exportBundle(db)

        val stamp = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val name = "handover-$stamp.ndjson"
        val file = File(handoverDir(context), name).apply { writeText(bundle) }

        val libraryPath = runCatching {
            LibraryWriter(context).writeToLibraryRoot(name, "text/plain", bundle.toByteArray())
        }.getOrNull()

        Result(file, summarize(bundle), libraryPath, backfilled)
    }

    /** Builds the bundle and opens the share sheet. Returns null if nothing could be built. */
    suspend fun share(context: Context): Result? {
        val result = runCatching { build(context) }.getOrNull() ?: return null

        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", result.file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_TITLE, result.file.name)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(send, "Handover").apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
        context.startActivity(chooser)
        return result
    }

    /** A one-line human summary for the toast: the three tables that carry user knowledge. */
    fun describe(counts: Map<String, Int>): String {
        val parts = listOf(
            "survey" to "surveys",
            "mark" to "marks",
            "survey_link" to "links",
        ).mapNotNull { (table, label) -> counts[table]?.takeIf { it > 0 }?.let { "$it $label" } }
        return if (parts.isEmpty()) "nothing to hand over" else parts.joinToString(" · ")
    }
}
