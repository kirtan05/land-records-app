package com.landrecords.app.ui.settings

import android.widget.Toast
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.landrecords.app.R
import com.landrecords.app.data.storage.BackupExport
import com.landrecords.app.data.storage.HandoverExport
import com.landrecords.app.data.sync.MergeEngine
import com.landrecords.app.sync.Backfill
import com.landrecords.app.ui.components.BlueprintHeader
import com.landrecords.app.ui.components.SegmentedPills
import com.landrecords.app.ui.components.SquareIconButton
import com.landrecords.app.ui.landApp
import com.landrecords.app.ui.theme.Dp4
import com.landrecords.app.ui.theme.L
import com.landrecords.app.ui.theme.Land
import com.landrecords.app.ui.theme.LandShape
import com.landrecords.app.ui.theme.LandSize
import com.landrecords.app.ui.theme.LandType
import com.landrecords.app.ui.theme.Lang
import com.landrecords.app.ui.theme.Lr
import com.landrecords.app.ui.theme.ThemeMode
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(onBack: () -> Unit) {
    val app = landApp()
    val appState = app.appState
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val version = remember {
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: ""
    }
    var exporting by remember { mutableStateOf(false) }
    var handing by remember { mutableStateOf(false) }
    var showAbout by remember { mutableStateOf(false) }
    var showPdfInfo by remember { mutableStateOf(false) }
    var reporting by remember { mutableStateOf(false) }
    var checking by remember { mutableStateOf(false) }
    var update by remember { mutableStateOf<com.landrecords.app.web.Updater.Update?>(null) }
    var installing by remember { mutableStateOf(false) }
    // Backfill lives on the application scope and survives this screen, so its progress is read
    // from the object, never held here: leaving Settings mid-restore and coming back must show
    // the run that is still going, not a fresh IDLE row.
    val backfill by Backfill.state.collectAsStateWithLifecycle()
    var showBackfillResult by remember { mutableStateOf(false) }
    var confirmReplay by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().background(Land.colors.bg)) {
        BlueprintHeader(modifier = Modifier.statusBarsPadding()) {
            Row(
                Modifier.fillMaxWidth().padding(start = 12.dp, end = 20.dp, top = 12.dp, bottom = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SquareIconButton(Icons.Outlined.ChevronLeft, onBack, "Back", size = LandSize.backButton)
                Spacer(Modifier.width(12.dp))
                Text(Lr(R.string.settings_gu, R.string.settings_en), style = LandType.screenTitle, color = Land.colors.ink)
            }
        }

        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SettingCard {
                Text(Lr(R.string.language_gu, R.string.language_en), style = LandType.bodyStrong, color = Land.colors.ink)
                Spacer(Modifier.height(10.dp))
                SegmentedPills(
                    options = listOf(
                        Lr(R.string.lang_gu_gu, R.string.lang_gu_en),
                        Lr(R.string.lang_both_gu, R.string.lang_both_en),
                        Lr(R.string.lang_en_gu, R.string.lang_en_en),
                    ),
                    selectedIndex = when (appState.lang) { Lang.GU -> 0; Lang.BOTH -> 1; Lang.EN -> 2 },
                    onSelect = { appState.setLang(listOf(Lang.GU, Lang.BOTH, Lang.EN)[it]) },
                )
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.language_note), style = LandType.meta, color = Land.colors.ink3)
            }

            SettingCard {
                Text(Lr(R.string.theme_gu, R.string.theme_en), style = LandType.bodyStrong, color = Land.colors.ink)
                Spacer(Modifier.height(10.dp))
                SegmentedPills(
                    options = listOf(
                        Lr(R.string.theme_system_gu, R.string.theme_system_en),
                        Lr(R.string.theme_light_gu, R.string.theme_light_en),
                        Lr(R.string.theme_dark_gu, R.string.theme_dark_en),
                    ),
                    selectedIndex = when (appState.themeMode) { ThemeMode.SYSTEM -> 0; ThemeMode.LIGHT -> 1; ThemeMode.DARK -> 2 },
                    onSelect = { appState.setTheme(listOf(ThemeMode.SYSTEM, ThemeMode.LIGHT, ThemeMode.DARK)[it]) },
                )
            }

            SettingCard {
                Text(Lr(R.string.storage_gu, R.string.storage_en), style = LandType.bodyStrong, color = Land.colors.ink)
                Spacer(Modifier.height(4.dp))
                Text("Documents/LandRecords", style = LandType.metaMono, color = Land.colors.ink2)
                Text(stringResource(R.string.storage_note), style = LandType.meta, color = Land.colors.ink3)
            }

            NavRow(
                label = if (exporting) L("નિકાસ થઈ રહ્યું છે…", "Exporting…") else Lr(R.string.backup_gu, R.string.backup_en),
                enabled = !exporting,
                onClick = {
                    exporting = true
                    scope.launch {
                        val n = BackupExport.exportZip(context)
                        exporting = false
                        val msg = when {
                            n > 0 -> "Exported $n PDFs"
                            n == 0 -> "No records to export yet"
                            else -> "Export failed"
                        }
                        Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                    }
                },
            )
            NavRow(
                label = if (backfill.running) L("પાછું લાવી રહ્યું છે…", "Restoring…")
                else Lr(R.string.backfill_gu, R.string.backfill_en),
                enabled = !backfill.running,
                // The sub-line is the whole of the progress UI. Counts are DATA, so they stay
                // Latin and monospaced whatever the chrome language is — a byte count is not a
                // label to translate.
                sub = when {
                    backfill.running -> "${backfill.objectsSeen} · ${Backfill.humanBytes(backfill.bytesDownloaded)}"
                    // A blank token, a RemoteException(0) and a 401 are ONE thing to dad: an APK
                    // built without the sync key. None of them is a network fault he can retry
                    // away, so none of them may say "Network error" and invite a retry loop.
                    backfill.unconfigured || backfill.error == "unconfigured" || backfill.error == "unauthorized" ->
                        L("સિંક સેટ નથી", "Sync not configured")
                    // Anything else keeps the partial progress: the cursor is persisted, so the
                    // row stays tappable and "try again" is a resume, not a restart.
                    backfill.error != null -> L("નેટવર્ક ભૂલ", "Network error")
                    backfill.phase == Backfill.Phase.DONE -> Backfill.summary(backfill)
                    else -> null
                },
                onClick = {
                    // Application scope, NOT rememberCoroutineScope: navigating away from
                    // Settings must not kill a restore that is minutes and megabytes deep.
                    Backfill.start(app)
                    showBackfillResult = true
                },
                // The replay, and the only gesture that can prove idempotence. An ordinary second
                // tap resumes from the persisted cursor, is handed nothing by the Worker, applies
                // nothing, and would report every action NOOP because it did no work rather than
                // because content_hash is stable across the wire. Long-press clears the cursor and
                // re-applies the whole manifest, which is the claim that actually matters.
                // A diagnostic, so it hides behind a long-press: dad never needs it, and the one
                // person who does knows where it is.
                onLongClick = { confirmReplay = true },
            )
            NavRow(
                label = if (handing) L("તૈયાર થઈ રહ્યું છે…", "Preparing…") else Lr(R.string.handover_gu, R.string.handover_en),
                enabled = !handing,
                onClick = {
                    handing = true
                    scope.launch {
                        val r = HandoverExport.share(context)
                        handing = false
                        val msg = when {
                            r == null -> "Couldn't build the handover"
                            r.total == 0 -> "Nothing to hand over yet"
                            // The recovered count is worth showing: it is the marks that
                            // would have been lost silently without the backfill.
                            r.backfilled > 0 -> "${HandoverExport.describe(r.counts)} (+${r.backfilled} recovered)"
                            else -> HandoverExport.describe(r.counts)
                        }
                        Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
                    }
                },
            )
            NavRow(label = Lr(R.string.pdf_layout_gu, R.string.pdf_layout_en), onClick = { showPdfInfo = true })

            NavRow(
                label = if (checking) L("તપાસ થઈ રહી છે…", "Checking…") else L("અપડેટ તપાસો", "Check for updates"),
                enabled = !checking,
                onClick = {
                    checking = true
                    scope.launch {
                        val u = com.landrecords.app.web.Updater.check(context)
                        checking = false
                        if (u != null) update = u
                        else Toast.makeText(context, "તમે લેટેસ્ટ વર્ઝન પર છો · You're on the latest version", Toast.LENGTH_SHORT).show()
                    }
                },
            )
            NavRow(
                label = if (reporting) L("તૈયાર થઈ રહ્યું છે…", "Preparing…") else L("ભૂલ / સમસ્યા જણાવો", "Report a problem"),
                enabled = !reporting,
                onClick = {
                    reporting = true
                    scope.launch {
                        val ok = com.landrecords.app.data.storage.DiagnosticsReport.share(context)
                        reporting = false
                        if (!ok) Toast.makeText(context, "Couldn't build the report", Toast.LENGTH_SHORT).show()
                    }
                },
            )
            // Migration now runs automatically on first launch (MainActivity.resumeFetchQueue),
            // and fetch controls live on the Fetch-status screen reached from the top bar — so
            // Settings no longer carries those rows.
            NavRow(label = Lr(R.string.about_gu, R.string.about_en), onClick = { showAbout = true })

            Spacer(Modifier.height(4.dp))
            Text(
                "${stringResource(R.string.settings_footer)} · v$version",
                style = LandType.stamp, color = Land.colors.ink3,
            )
        }
    }

    if (showPdfInfo) {
        InfoDialog(
            title = Lr(R.string.pdf_layout_gu, R.string.pdf_layout_en),
            body = L(
                "રેકોર્ડ A4 લેન્ડસ્કેપ PDF તરીકે સાચવવામાં આવે છે — AnyRoR ડેસ્કટૉપ જેવું આખું-પહોળું લેઆઉટ, પેજ-બ્રેક સાચવીને.",
                "Records are saved as A4-landscape PDFs matching the AnyRoR desktop layout — full-width tables, page-break aware.",
            ),
            onDismiss = { showPdfInfo = false },
        )
    }
    if (showAbout) {
        InfoDialog(
            title = Lr(R.string.about_gu, R.string.about_en),
            body = L(
                "તમારા જમીન રેકોર્ડ — સંકલિત ૭/૧૨, જૂનું સ્કેન થયેલ ૭/૧૨, અને iRCMS જમીન કેસ — AnyRoR અને iRCMS પરથી મેળવીને PDF તરીકે સાચવેલ.\n\nસંસ્કરણ $version",
                "Your land records — Integrated 7/12, old scanned VF-7/12, and iRCMS land cases — fetched from AnyRoR & iRCMS and saved as PDFs.\n\nVersion $version",
            ),
            onDismiss = { showAbout = false },
        )
    }
    update?.let { u ->
        AlertDialog(
            onDismissRequest = { if (!installing) update = null },
            confirmButton = {
                TextButton(
                    enabled = !installing,
                    onClick = {
                        installing = true
                        scope.launch {
                            val apk = com.landrecords.app.web.Updater.download(context, u)
                            installing = false
                            if (apk != null) {
                                com.landrecords.app.web.Updater.install(context, apk); update = null
                            } else {
                                Toast.makeText(context, "Download failed", Toast.LENGTH_SHORT).show()
                            }
                        }
                    },
                ) {
                    Text(
                        if (installing) L("ડાઉનલોડ થઈ રહ્યું છે…", "Downloading…") else L("હમણાં અપડેટ કરો", "Update now"),
                        color = Land.colors.accent,
                    )
                }
            },
            dismissButton = {
                TextButton(enabled = !installing, onClick = { update = null }) {
                    Text(L("પછી", "Later"), color = Land.colors.ink3)
                }
            },
            title = { Text(L("નવું અપડેટ", "Update available") + " · v${u.versionName}", style = LandType.bodyStrong, color = Land.colors.ink) },
            text = { Text(u.notes.ifBlank { L("નવું વર્ઝન ઉપલબ્ધ છે.", "A newer version is available.") }, style = LandType.body, color = Land.colors.ink2) },
            containerColor = Land.colors.surface,
        )
    }

    if (confirmReplay) {
        AlertDialog(
            onDismissRequest = { confirmReplay = false },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmReplay = false
                        Backfill.rerunFromZero(app)
                        showBackfillResult = true
                    },
                ) { Text(L("ફરી ચલાવો", "Replay"), color = Land.colors.accent) }
            },
            dismissButton = {
                TextButton(onClick = { confirmReplay = false }) {
                    Text(L("રદ કરો", "Cancel"), color = Land.colors.ink3)
                }
            },
            title = {
                Text(
                    L("શરૂઆતથી ફરી લાવવું?", "Replay everything from the start?"),
                    style = LandType.bodyStrong, color = Land.colors.ink,
                )
            },
            text = {
                Text(
                    L(
                        "બધી હરોળ ફરી તપાસશે. કંઈ ભૂંસાશે નહીં, અને જે ફાઇલો પહેલેથી છે તે ફરી ઉતરશે નહીં.",
                        "Re-reads every batch and re-checks every row. Nothing is deleted, and files already on this device are not downloaded again.",
                    ),
                    style = LandType.body, color = Land.colors.ink2,
                )
            },
            containerColor = Land.colors.surface,
        )
    }
    if (showBackfillResult) {
        // NOOP is the interesting number on a replay and meaningless on a first run, so it is in
        // the dialog and not on the row: dad reads the row, the replay is read here.
        val noop = backfill.rowCounts[MergeEngine.Action.NOOP] ?: 0
        // IDLE means the tap has landed but the coroutine has not emitted yet — it is the
        // beginning of this run, never the end of a previous one.
        val starting = backfill.running || backfill.phase == Backfill.Phase.IDLE
        val unconfigured = backfill.unconfigured ||
            backfill.error == "unconfigured" || backfill.error == "unauthorized"
        AlertDialog(
            onDismissRequest = { showBackfillResult = false },
            confirmButton = {
                TextButton(onClick = { showBackfillResult = false }) {
                    // Dismissing hides the dialog; it never cancels the restore, which is on the
                    // application scope. Saying so is the difference between dad waiting and dad
                    // tapping again.
                    Text(
                        if (backfill.running) L("પાછળ ચાલુ રાખો", "Keep going in background")
                        else L("બંધ કરો", "Close"),
                        color = Land.colors.accent,
                    )
                }
            },
            title = {
                Text(
                    when {
                        starting -> L("પાછું લાવી રહ્યું છે…", "Restoring…")
                        // Not a failure dad can retry — say what it is, not "couldn't finish".
                        unconfigured -> L("સિંક સેટ નથી", "Sync not configured")
                        backfill.phase == Backfill.Phase.FAILED -> L("પૂરું ન થયું", "Couldn't finish")
                        else -> Lr(R.string.backfill_gu, R.string.backfill_en)
                    },
                    style = LandType.bodyStrong, color = Land.colors.ink,
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        when {
                            starting -> L(
                                "વાદળમાંથી રેકોર્ડ ઉતારી રહ્યું છે. બીજે જાવ તો પણ ચાલુ રહેશે.",
                                "Pulling your records from the cloud. Leaving this screen is fine — it keeps going.",
                            )
                            unconfigured -> L(
                                "આ એપમાં સિંક ચાવી નથી. નવી એપ ફાઇલ જોઈશે.",
                                "This build carries no sync key, so it cannot reach the cloud. It needs a rebuilt APK.",
                            )
                            backfill.error != null -> L(
                                "અધૂરું રહ્યું. જેટલું આવ્યું તે સચવાયું છે — ફરી દબાવો, ત્યાંથી જ આગળ ચાલશે.",
                                "Stopped part-way. Everything already downloaded is kept — tap again and it resumes from there.",
                            )
                            else -> L(
                                "રેકોર્ડ પાછા આવી ગયા.",
                                "Your records are back on this device.",
                            )
                        },
                        style = LandType.body, color = Land.colors.ink2,
                    )
                    // Counts are DATA: Latin numerals, IBM Plex Mono, never translated.
                    Text(
                        if (starting) {
                            "${backfill.objectsSeen} objects · ${Backfill.humanBytes(backfill.bytesDownloaded)}"
                        } else {
                            "${Backfill.summary(backfill)} · $noop unchanged"
                        },
                        style = LandType.metaMono, color = Land.colors.ink3,
                    )
                    if (!starting) {
                        // The replay proof reads off this line: batchesApplied back to its
                        // first-run number, every blob already held, zero downloaded.
                        Text(
                            "${backfill.batchesApplied} batches · ${backfill.blobsSkipped} already held",
                            style = LandType.metaMono, color = Land.colors.ink3,
                        )
                    }
                    // A referenced document whose bytes exist only on another device is a fact
                    // about that corpus, not a failure of this restore — it is reported so it can
                    // be chased, and it never aborts the run.
                    if (!starting && backfill.blobsMissing + backfill.blobsFailed > 0) {
                        Text(
                            L(
                                "થોડી ફાઇલો હજી બીજા ઉપકરણ પર છે.",
                                "Some documents are still only on another device.",
                            ),
                            style = LandType.meta, color = Land.colors.ink3,
                        )
                    }
                    if (backfill.phase == Backfill.Phase.FAILED && !unconfigured && backfill.error != null) {
                        Text(backfill.error.orEmpty(), style = LandType.metaMono, color = Land.colors.ink3)
                    }
                }
            },
            containerColor = Land.colors.surface,
        )
    }
}

@Composable
private fun InfoDialog(title: String, body: String, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onClick = onDismiss) { Text(L("બંધ કરો", "Close"), color = Land.colors.accent) } },
        title = { Text(title, style = LandType.bodyStrong, color = Land.colors.ink) },
        text = { Text(body, style = LandType.body, color = Land.colors.ink2) },
        containerColor = Land.colors.surface,
    )
}

@Composable
private fun SettingCard(content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(LandShape.card)
            .background(Land.colors.surface)
            .border(1.dp, Land.colors.line, LandShape.card)
            .padding(Dp4.cardPadding),
        content = content,
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun NavRow(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean = true,
    /** Live progress or the last result, under the label. Counts are DATA — mono, Latin. */
    sub: String? = null,
    /**
     * A diagnostic gesture, never the primary action. Null leaves the row exactly the plain tap
     * target every other row in this screen is — `combinedClickable` with a null `onLongClick`
     * behaves as `clickable` did, ripple and all.
     */
    onLongClick: (() -> Unit)? = null,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(LandShape.card)
            .background(Land.colors.surface)
            .border(1.dp, Land.colors.line, LandShape.card)
            .combinedClickable(enabled = enabled, onClick = onClick, onLongClick = onLongClick)
            .padding(Dp4.cardPadding),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = LandType.body, color = Land.colors.ink)
            // The sub-line only exists when there is something to say, so a row without progress
            // keeps its original single-line height and the card grid does not jump.
            if (sub != null) Text(sub, style = LandType.metaMono, color = Land.colors.ink3)
        }
        Icon(Icons.Outlined.ChevronRight, contentDescription = null, tint = Land.colors.ink3)
    }
}
