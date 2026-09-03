package com.landrecords.app.ui.survey

import android.os.Build
import android.os.Environment
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.MyLocation
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.landrecords.app.R
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.storage.EntriesStore
import com.landrecords.app.data.storage.LandRecordsStorage
import com.landrecords.app.data.storage.LibraryAccess
import com.landrecords.app.fetch.FetchQueue
import com.landrecords.app.sync.SyncRemote
import com.landrecords.app.web.PdfMerge
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import com.landrecords.app.ui.components.BlueprintHeader
import com.landrecords.app.ui.components.DashedButton
import com.landrecords.app.ui.components.MetaChip
import com.landrecords.app.ui.components.ParcelPlate
import com.landrecords.app.ui.components.PathBreadcrumb
import com.landrecords.app.ui.components.PillButton
import com.landrecords.app.ui.components.RecordCard
import com.landrecords.app.ui.components.SquareIconButton
import com.landrecords.app.ui.components.areaLatinHelper
import com.landrecords.app.ui.components.guToLatinDigits
import com.landrecords.app.ui.landApp
import com.landrecords.app.ui.theme.Dp4
import com.landrecords.app.ui.theme.Land
import com.landrecords.app.ui.theme.LandSize
import com.landrecords.app.ui.theme.LandType
import com.landrecords.app.ui.theme.Lr

@Composable
fun SurveyDetailScreen(
    surveyUid: String,
    justAddedType: RecordType?,
    onBack: () -> Unit,
    onSiteVisit: (String) -> Unit,
) {
    val app = landApp()
    val context = androidx.compose.ui.platform.LocalContext.current
    val vm: SurveyDetailViewModel = viewModel(
        factory = viewModelFactory { initializer { SurveyDetailViewModel(app.repository, app, surveyUid) } },
    )
    val state by vm.uiState.collectAsStateWithLifecycle()
    val survey = state.survey
    val scope = rememberCoroutineScope()

    // Merge every captured entry scan into one PDF and open it — the "View all entries" action.
    fun viewAllEntries() {
        val sn = survey?.surveyNo ?: return
        scope.launch {
            val merged = withContext(Dispatchers.IO) {
                val items = EntriesStore.read(app, state.district, state.taluka, state.village, sn)
                    .filter { it.file.isNotBlank() }
                val parts = items.mapNotNull { e ->
                    EntriesStore.filePath(app, state.district, state.taluka, state.village, sn, e.file)
                        ?.let { runCatching { File(it).readBytes() }.getOrNull() }
                }
                val bytes = PdfMerge.merge(parts, app.cacheDir) ?: return@withContext null
                File(app.cacheDir, "AllEntries_${sn.replace('/', '_')}.pdf").apply { writeBytes(bytes) }
            }
            if (merged == null) {
                android.widget.Toast.makeText(context, "Nothing to view", android.widget.Toast.LENGTH_SHORT).show()
                return@launch
            }
            if (!LibraryAccess.view(context, merged.absolutePath, "${state.villageLatin.ifBlank { "Land" }} $sn Entries.pdf")) {
                android.widget.Toast.makeText(context, "Can't open this file", android.widget.Toast.LENGTH_SHORT).show()
            }
        }
    }

    // How many entry (નોંધ) scans are on record — gates the "View all entries" action on the
    // Integrated card. Re-reads when the integrated record's doc count changes (i.e. after a
    // re-fetch). "Entries" (the per-item list) and "Deeds" have no destination any more — Task 8
    // only flips Library + Survey Detail; those screens still key on the legacy Long id and
    // nothing here can produce one, so their pills are hidden (RecordCard.onEntries/onDeeds = null)
    // until Task 10 converts them to survey_uid.
    var entriesCount by androidx.compose.runtime.remember { androidx.compose.runtime.mutableIntStateOf(0) }
    val integratedDocs = state.records[RecordType.INTEGRATED]?.docCount ?: 0
    androidx.compose.runtime.LaunchedEffect(state.village, survey?.surveyNo, integratedDocs) {
        val sn = survey?.surveyNo
        entriesCount = if (sn != null && state.village.isNotBlank())
            com.landrecords.app.data.storage.EntriesStore.count(app, state.district, state.taluka, state.village, sn)
        else 0
    }

    // Unit shown on the area chip; tapping it cycles through the four.
    var areaUnit by androidx.compose.runtime.remember {
        androidx.compose.runtime.mutableStateOf(com.landrecords.app.data.jantri.LandArea.Unit.HA_A_M)
    }

    // Jantri (ASR-2011) rate for this survey number, if the village is covered.
    var jantri by androidx.compose.runtime.remember {
        androidx.compose.runtime.mutableStateOf<com.landrecords.app.data.jantri.JantriResult?>(null)
    }
    androidx.compose.runtime.LaunchedEffect(state.village, state.villageGu, survey?.surveyNo) {
        val sn = survey?.surveyNo
        jantri = if (sn != null) com.landrecords.app.data.jantri.JantriRates.lookup(
            app, state.village, state.villageGu, state.taluka, sn,
        ) else null
    }

    // The path each held record type would open at — null until BOTH a document exists somewhere
    // in the corpus (blob_sha) AND its bytes are actually projected onto this device (the file
    // stat). Re-resolved through PlaceRow.englishName + LandRecordsStorage.pdfName, the SAME
    // derivation Task 7's projection and LibraryWriter use — a second one here would just
    // disagree with them silently and show a pill that opens nothing.
    var pdfPaths by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf<Map<RecordType, String>>(emptyMap()) }
    androidx.compose.runtime.LaunchedEffect(state.place, survey?.surveyNo, state.records) {
        val place = state.place
        val sn = survey?.surveyNo
        pdfPaths = if (place != null && sn != null) withContext(Dispatchers.IO) {
            RecordType.entries.mapNotNull { t ->
                resolvePdfPath(context, place, sn, t)?.let { t to it }
            }.toMap()
        } else emptyMap()
    }

    Column(Modifier.fillMaxSize().background(Land.colors.bg)) {
        BlueprintHeader(modifier = Modifier.statusBarsPadding()) {
            Column(Modifier.padding(start = 16.dp, end = 20.dp, top = 12.dp, bottom = 16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SquareIconButton(Icons.Outlined.ChevronLeft, onBack, "Back", size = LandSize.backButton)
                    Spacer(Modifier.width(12.dp))
                    if (state.breadcrumb.isNotEmpty()) PathBreadcrumb(state.breadcrumb)
                }
                if (survey != null) {
                    Spacer(Modifier.height(14.dp))
                    ParcelPlate(modifier = Modifier.fillMaxWidth()) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(Lr(R.string.survey_gu, R.string.survey_en).uppercase(), style = LandType.label, color = Land.colors.ink3)
                                Text(survey.surveyNo, style = LandType.surveyHero, color = Land.colors.ink)
                            }
                            Column(horizontalAlignment = Alignment.End) {
                                Text(state.villageGu, style = LandType.bodyStrong, color = Land.colors.ink)
                                Text(state.villageLatin, style = LandType.label, color = Land.colors.ink3)
                            }
                        }
                    }
                }
            }
        }

        if (survey == null) return@Column

        LazyColumn(
            modifier = Modifier.fillMaxWidth(),
            contentPadding = PaddingValues(20.dp),
            verticalArrangement = Arrangement.spacedBy(Dp4.cardGap),
        ) {
            item {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(Dp4.chipGap), verticalArrangement = Arrangement.spacedBy(Dp4.chipGap)) {
                    // Tap the area chip to cycle ha-a-m² → acre → guntha → m².
                    MetaChip(
                        Lr(R.string.meta_area_gu, R.string.meta_area_en),
                        survey.area.orEmpty(),
                        com.landrecords.app.data.jantri.LandArea.format(survey.area.orEmpty(), areaUnit)
                            .ifBlank { areaLatinHelper(survey.area.orEmpty()) },
                        modifier = if (survey.area.isNullOrBlank()) Modifier
                        else Modifier.clickable { areaUnit = areaUnit.next() },
                    )
                    MetaChip(Lr(R.string.meta_assessment_gu, R.string.meta_assessment_en), survey.assessment.orEmpty(), survey.assessment.orEmpty().guToLatinDigits())
                    MetaChip(Lr(R.string.meta_tenure_gu, R.string.meta_tenure_en), survey.tenure.orEmpty(), tenureLatin(survey.tenure.orEmpty()))
                    MetaChip(Lr(R.string.meta_landuse_gu, R.string.meta_landuse_en), survey.landUse.orEmpty(), landUseLatin(survey.landUse.orEmpty()))
                }
            }
            jantri?.let { j ->
                item { JantriCard(j, com.landrecords.app.data.jantri.LandArea.toSqm(survey.area.orEmpty())) }
            }
            // On-site capture: dad taps this when standing on the plot (GPS fix + geo-tagged photo).
            item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    PillButton(
                        com.landrecords.app.ui.theme.L("સાઇટ મુલાકાત", "Site visit"),
                        onClick = { onSiteVisit(surveyUid) },
                        leadingIcon = Icons.Outlined.MyLocation,
                    )
                }
            }
            // DEEDS has no card of its own: it is a section of the Integrated page, captured in the
            // same pass, and surfaces as a pill on the Integrated card. Its record row still exists
            // (so the I·V·D·C stamp strip keeps working) — it just isn't separately fetchable.
            items(RecordType.entries.filter { it != RecordType.DEEDS }) { type ->
                val record = state.records[type]
                val pdfPath = pdfPaths[type]
                RecordCard(
                    type = type,
                    docCount = record?.docCount ?: 0,
                    // record_set.as_of is written null on purpose (the site's stamp goes on the
                    // SURVEY row, not the per-type record) — read the survey's, render "—" if null.
                    asOfGu = survey.asOf ?: "",
                    asOfLatin = (survey.asOf ?: "").guToLatinDigits(),
                    // "Just added" only when something was actually added; a record row with 0
                    // docs means "checked, none found" (e.g. no iRCMS cases / no deeds).
                    justAdded = type == justAddedType && (record?.docCount ?: 0) > 0,
                    checked = record != null,
                    mark = record?.mark,
                    onSetMark = { newMark -> record?.let { vm.setMark(it.uid, newMark) } },
                    onView = pdfPath?.let { path ->
                        {
                            val vil = state.villageLatin.ifBlank { "Land" }
                            val typeName = when (type) {
                                RecordType.INTEGRATED -> "Integrated Record"
                                RecordType.VF712 -> "VF 7-12"
                                RecordType.DEEDS -> "Deeds"
                                RecordType.IRCMS -> "iRCMS Cases"
                            }
                            val ok = LibraryAccess.view(context, path, "$vil ${survey.surveyNo} $typeName.pdf")
                            if (!ok) android.widget.Toast.makeText(context, "Can't open this file", android.widget.Toast.LENGTH_SHORT).show()
                        }
                    },
                    onRegenerate = null, // no destination — RegenerateScreen has no survey_uid caller yet
                    onShare = pdfPath?.let { path ->
                        {
                            val typeTag = when (type) {
                                RecordType.INTEGRATED -> "Integrated_Survey_Record"
                                RecordType.VF712 -> "VF_7_12"
                                RecordType.DEEDS -> "Registered_Deeds"
                                RecordType.IRCMS -> "iRCMS_Cases"
                            }
                            val vil = state.villageLatin.ifBlank { "Land" }
                            val shareName = "${vil}_${survey.surveyNo}_$typeTag.pdf"
                            val ok = LibraryAccess.share(context, path, shareName)
                            if (!ok) android.widget.Toast.makeText(context, "Nothing to share yet", android.widget.Toast.LENGTH_SHORT).show()
                        }
                    },
                    onGet = {
                        scope.launch {
                            FetchQueue.enqueue(context, surveyUid, listOf(type.name))
                            SyncRemote.postJob(surveyUid)
                            android.widget.Toast.makeText(context, "Queued", android.widget.Toast.LENGTH_SHORT).show()
                        }
                    },
                    onCases = null,
                    onScans = null,
                    onEntries = null,
                    onViewAllEntries = if (type == RecordType.INTEGRATED && entriesCount > 0) ({ viewAllEntries() }) else null,
                    onDeeds = null,
                    deedCount = 0,
                )
            }
            item {
                DashedButton(
                    text = Lr(R.string.get_more_records_gu, R.string.get_more_records_en),
                    onClick = {
                        scope.launch {
                            FetchQueue.enqueue(context, surveyUid, com.landrecords.app.fetch.FetchService.ALL_TYPES)
                            SyncRemote.postJob(surveyUid)
                            android.widget.Toast.makeText(context, "Queued", android.widget.Toast.LENGTH_SHORT).show()
                        }
                    },
                    modifier = Modifier.padding(top = 6.dp),
                )
            }
        }
    }
}

/**
 * The path a held record type's PDF would live at, IF the bytes have actually been projected
 * onto this device — a MediaStore-relative path on Q+ ("Documents/LandRecords/…"), an absolute
 * File path below it. Mirrors [com.landrecords.app.data.storage.LibraryWriter.writeRecord]'s own
 * `relDir` formula exactly (NOT [LandRecordsStorage.surveyDir], which leaves the survey number's
 * '/' intact and would nest a folder nothing else reads) — never a second/fourth derivation.
 *
 * `blob_sha != null` says a document exists somewhere in the corpus; [LibraryAccess.contentUriFor]
 * finding it says it is on THIS device, right here. Only the second fact unhides a pill: showing
 * View/Share on the first alone means a tap that opens nothing.
 */
private fun resolvePdfPath(context: android.content.Context, place: PlaceRow, surveyNo: String, type: RecordType): String? {
    val d = place.englishName(context, PlaceRow.Level.DISTRICT)
    val t = place.englishName(context, PlaceRow.Level.TALUKA)
    val v = place.englishName(context, PlaceRow.Level.VILLAGE)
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

private fun tenureLatin(gu: String): String = when {
    gu.contains("બીન ખેતી") -> "Non-agri eligible"
    gu.contains("જુની શરત") -> "Old tenure"
    else -> ""
}

private fun landUseLatin(gu: String): String = if (gu.contains("ખેતીલાયક")) "Agricultural" else ""
