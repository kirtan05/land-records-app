package com.landrecords.app.ui.marked

import android.content.Context
import android.os.Build
import android.os.Environment
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.landrecords.app.data.LandRecordsRepository
import com.landrecords.app.data.MarkedCaseRow
import com.landrecords.app.data.MarkedEntryRow
import com.landrecords.app.data.MarkedRow
import com.landrecords.app.data.MarkedScanRow
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.storage.CasesStore
import com.landrecords.app.data.storage.EntriesStore
import com.landrecords.app.data.storage.LandRecordsStorage
import com.landrecords.app.data.storage.LibraryAccess
import com.landrecords.app.data.storage.VfScansStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import java.io.File

/**
 * Backs the Marked / batch-export screen.
 *
 * `mark.target_uid` is polymorphic — a record_set / ircms_case / vf_scan / entry uid — so
 * every kind of mark gets its own reactive query (Task 6's [com.landrecords.app.data.LandQueries.MARKED]
 * plus this task's MARKED_CASES/MARKED_SCANS/MARKED_ENTRIES) and this class unions the four into
 * one flat [Row] list. There is no on-demand filesystem walk any more: the OLD version crawled
 * every survey folder under filesDir/source looking for a truthy `mark` field in each JSON
 * manifest (`MarkedItems.collect`), which cost one full walk per screen-open and needed an
 * explicit `reload()` the screen had to remember to call. The mark table IS the reactive index
 * now; the manifests stay only as the display copy the legacy per-item screens still read.
 */
class MarkedViewModel(
    private val repo: LandRecordsRepository,
    private val context: Context,
) : ViewModel() {

    /** Where an unmark applies. Every kind carries the mark's OWN target uid (for the tombstone)
     *  plus, for a case/scan/entry, the JSON-manifest coordinates the legacy per-item screens
     *  still read (so an unmark here keeps their coloured dot in sync — a display-only mirror). */
    sealed interface Handle {
        data class Record(val recordSetUid: String) : Handle
        data class Case(
            val targetUid: String,
            val district: String, val taluka: String, val village: String,
            val surveyNo: String, val itemId: String,
        ) : Handle
        data class Scan(
            val targetUid: String,
            val district: String, val taluka: String, val village: String,
            val surveyNo: String, val itemId: String,
        ) : Handle
        data class Entry(
            val targetUid: String,
            val district: String, val taluka: String, val village: String,
            val surveyNo: String, val itemId: String,
        ) : Handle
    }

    /**
     * One export row on the Marked screen. [line2Gu]/[line2En] is the record-type label (localised)
     * or, for a case/scan/entry, its own iRCMS/VF/entry descriptor (land data — same in both
     * languages). [pdfPath] is "" when the mark exists but no file is on this device (§3): the row
     * still shows, without Send/Print, rather than vanishing — the fix is a re-run of Backfill,
     * never a silent drop.
     */
    data class Row(
        val mark: String,
        val villageGu: String,
        val villageEn: String,
        val surveyNo: String,
        val line2Gu: String,
        val line2En: String,
        val pdfPath: String,
        val exportName: String,
        val handle: Handle,
    )

    val rows: StateFlow<List<Row>> = combine(
        repo.observePlaces(),
        repo.observeMarkedRows(),
        repo.observeMarkedCases(),
        repo.observeMarkedScans(),
        repo.observeMarkedEntries(),
    ) { places, records, cases, scans, entries ->
        val byPlace = places.associateBy { it.placeId }
        val out = ArrayList<Row>(records.size + cases.size + scans.size + entries.size)
        for (r in records) out.add(recordRow(r, byPlace[r.placeId]))
        for (c in cases) out.add(caseRow(c, byPlace[c.placeId]))
        for (sc in scans) out.add(scanRow(sc, byPlace[sc.placeId]))
        for (e in entries) out.add(entryRow(e, byPlace[e.placeId]))
        out.sortedBy { it.mark }
    }.flowOn(Dispatchers.IO).stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    /** Clear a row's colour: the sync tombstone always, plus the JSON mirror for a case/scan/entry. */
    fun unmark(row: Row) {
        viewModelScope.launch {
            when (val h = row.handle) {
                is Handle.Record -> repo.setMarkOn(h.recordSetUid, null)
                is Handle.Case -> {
                    repo.setMarkOn(h.targetUid, null)
                    CasesStore.setMark(context, h.district, h.taluka, h.village, h.surveyNo, h.itemId, null)
                }
                is Handle.Scan -> {
                    repo.setMarkOn(h.targetUid, null)
                    VfScansStore.setMark(context, h.district, h.taluka, h.village, h.surveyNo, h.itemId, null)
                }
                is Handle.Entry -> {
                    repo.setMarkOn(h.targetUid, null)
                    EntriesStore.setMark(context, h.district, h.taluka, h.village, h.surveyNo, h.itemId, null)
                }
            }
        }
    }

    // ---- per-kind row builders --------------------------------------------

    private fun d(place: PlaceRow?) = place?.englishName(context, PlaceRow.Level.DISTRICT).orEmpty()
    private fun t(place: PlaceRow?) = place?.englishName(context, PlaceRow.Level.TALUKA).orEmpty()
    private fun v(place: PlaceRow?) = place?.englishName(context, PlaceRow.Level.VILLAGE).orEmpty()
    private fun guName(place: PlaceRow?, en: String) = place?.villageGu?.takeIf { it.isNotBlank() } ?: en

    private fun recordRow(r: MarkedRow, place: PlaceRow?): Row {
        // record_set has no per-item JSON manifest — its own PDF derivation stays synchronous.
        val vEn = v(place)
        val path = resolveRecordSetPdfPath(context, d(place), t(place), vEn, r.surveyNo, r.type).orEmpty()
        return Row(
            mark = r.color, villageGu = guName(place, vEn), villageEn = vEn, surveyNo = r.surveyNo,
            line2Gu = r.type.gujaratiLabel, line2En = r.type.englishLabel,
            pdfPath = path, exportName = "$vEn ${r.surveyNo} ${exportLabel(r.type)}.pdf",
            handle = Handle.Record(r.targetUid),
        )
    }

    private suspend fun caseRow(c: MarkedCaseRow, place: PlaceRow?): Row {
        val dEn = d(place); val tEn = t(place); val vEn = v(place)
        val itemId = CasesStore.identity(c.caseNo, c.parties, c.office, c.dtv)
        val entry = if (dEn.isNotBlank() && tEn.isNotBlank() && vEn.isNotBlank()) {
            runCatching {
                CasesStore.read(context, dEn, tEn, vEn, c.surveyNo)
                    .firstOrNull { CasesStore.identity(it.caseNo, it.parties, it.office, it.dtv) == itemId }
            }.getOrNull()
        } else null
        // The synced schema carries no per-case detail blob (Projection's own note) — only the
        // order scan may exist. Prefer the detail file when one is on disk; fall back to the order.
        val fileName = entry?.detailFile?.takeIf { it.isNotBlank() } ?: entry?.orderFile.orEmpty()
        val path = if (fileName.isNotBlank()) CasesStore.filePath(context, dEn, tEn, vEn, c.surveyNo, fileName).orEmpty() else ""
        val clean = cleanCaseNo(c.caseNo)
        return Row(
            mark = c.color, villageGu = guName(place, vEn), villageEn = vEn, surveyNo = c.surveyNo,
            line2Gu = "iRCMS · $clean", line2En = "iRCMS · $clean",
            pdfPath = path, exportName = "$vEn ${c.surveyNo} case $clean.pdf",
            handle = Handle.Case(c.targetUid, dEn, tEn, vEn, c.surveyNo, itemId),
        )
    }

    private suspend fun scanRow(sc: MarkedScanRow, place: PlaceRow?): Row {
        val dEn = d(place); val tEn = t(place); val vEn = v(place)
        val entry = if (dEn.isNotBlank() && tEn.isNotBlank() && vEn.isNotBlank()) {
            runCatching {
                VfScansStore.read(context, dEn, tEn, vEn, sc.surveyNo).firstOrNull {
                    it.period == sc.period && it.thok == sc.thok && it.block == sc.block && it.oldSurvey == sc.oldSurvey
                }
            }.getOrNull()
        } else null
        val itemId = entry?.index?.toString().orEmpty()
        val path = entry?.file?.takeIf { it.isNotBlank() }
            ?.let { VfScansStore.filePath(context, dEn, tEn, vEn, sc.surveyNo, it).orEmpty() } ?: ""
        val period = sc.period.ifBlank { "—" }
        return Row(
            mark = sc.color, villageGu = guName(place, vEn), villageEn = vEn, surveyNo = sc.surveyNo,
            line2Gu = "VF 7-12 · $period", line2En = "VF 7-12 · $period",
            pdfPath = path, exportName = "$vEn ${sc.surveyNo} scan $period.pdf",
            handle = Handle.Scan(sc.targetUid, dEn, tEn, vEn, sc.surveyNo, itemId),
        )
    }

    private suspend fun entryRow(e: MarkedEntryRow, place: PlaceRow?): Row {
        val dEn = d(place); val tEn = t(place); val vEn = v(place)
        val item = if (dEn.isNotBlank() && tEn.isNotBlank() && vEn.isNotBlank()) {
            runCatching {
                EntriesStore.read(context, dEn, tEn, vEn, e.surveyNo).firstOrNull { it.number == e.entryNumber }
            }.getOrNull()
        } else null
        val path = item?.file?.takeIf { it.isNotBlank() }
            ?.let { EntriesStore.filePath(context, dEn, tEn, vEn, e.surveyNo, it).orEmpty() } ?: ""
        return Row(
            mark = e.color, villageGu = guName(place, vEn), villageEn = vEn, surveyNo = e.surveyNo,
            line2Gu = "નોંધ · ${e.entryNumber}", line2En = "Entry · ${e.entryNumber}",
            pdfPath = path, exportName = "$vEn ${e.surveyNo} entry ${e.entryNumber}.pdf",
            handle = Handle.Entry(e.targetUid, dEn, tEn, vEn, e.surveyNo, e.entryNumber),
        )
    }

    /** Trim the scraped case string to its clean head (mirrors the Cases screen's row title). */
    private fun cleanCaseNo(caseNo: String): String {
        val head = caseNo.split(Regex("-{2,}")).firstOrNull()?.trim().orEmpty()
        val stripped = head.replace(Regex("\\s*\\((PENDING|DISPOSED)\\).*$", RegexOption.IGNORE_CASE), "").trim()
        return stripped.ifBlank { caseNo.trim().ifBlank { "—" } }
    }

    /** Short, filename-friendly English label per record type (used for the exported PDF names). */
    private fun exportLabel(type: RecordType): String = when (type) {
        RecordType.INTEGRATED -> "Integrated Record"
        RecordType.VF712 -> "VF 7-12"
        RecordType.DEEDS -> "Deeds"
        RecordType.IRCMS -> "iRCMS Cases"
    }
}

/**
 * The Documents/LandRecords path a record_set's PDF would live at, if it has actually been
 * projected onto this device — SAME `relDir`/name formula as
 * [com.landrecords.app.data.storage.LibraryWriter.writeRecord] and Task 7's projection (never a
 * second one). Null when the folder can't even be named (a blank D/T/V) or the file isn't
 * actually there ([LibraryAccess.contentUriFor] finds nothing) — `blob_sha` existing in the
 * corpus is not the same fact as the bytes being on THIS device.
 */
private fun resolveRecordSetPdfPath(context: Context, d: String, t: String, v: String, surveyNo: String, type: RecordType): String? {
    if (d.isBlank() || t.isBlank() || v.isBlank()) return null
    val safeSurvey = surveyNo.trim().replace('/', '_')
    val relDir = "$d/$t/$v/Survey $safeSurvey"
    val name = LandRecordsStorage.pdfName(type)
    val path = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        "${Environment.DIRECTORY_DOCUMENTS}/${LandRecordsStorage.ROOT_DIR_NAME}/$relDir/$name"
    } else {
        File(LandRecordsStorage.libraryRoot(), relDir).let { File(it, name) }.absolutePath
    }
    return path.takeIf { LibraryAccess.contentUriFor(context, it) != null }
}
