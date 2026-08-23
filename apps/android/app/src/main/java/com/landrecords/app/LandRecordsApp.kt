package com.landrecords.app

import android.app.Application
import com.landrecords.app.data.LandRecordsRepository
import com.landrecords.app.data.db.AppDatabase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class LandRecordsApp : Application() {

    val repository: LandRecordsRepository by lazy { LandRecordsRepository(AppDatabase.get(this), this) }

    val appState: AppState by lazy { AppState(this) }

    val libraryWriter: com.landrecords.app.data.storage.LibraryWriter by lazy {
        com.landrecords.app.data.storage.LibraryWriter(this)
    }

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        // Persist our own LR trace to a capped file so "Report a problem" has real logs later.
        com.landrecords.app.data.storage.AppLog.start(this)
        // Persist fatal crash stacks to a file so the Settings "Report a problem" button can attach
        // them later (this is what would have captured the OOM). Chain the default handler so the
        // app still crashes/reports normally.
        val prevHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, ex ->
            runCatching {
                val f = com.landrecords.app.data.storage.DiagnosticsReport.crashLogFile(this)
                val ts = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US).format(java.util.Date())
                f.appendText("\n=== $ts · thread ${thread.name} ===\n" + android.util.Log.getStackTraceString(ex) + "\n")
            }
            prevHandler?.uncaughtException(thread, ex)
        }
        // pdfbox needs its resource loader wired to a context before any merge.
        com.tom_roush.pdfbox.android.PDFBoxResourceLoader.init(applicationContext)
        appScope.launch {
            // The seed and the bundled desktop import plant rows this build did not fetch, and
            // SyncDb.stamp gives them `max(now, watermark)` — a timestamp that BEATS every row
            // restored from R2. MergeEngine then answers KEEP_LOCAL for each colliding uid and
            // silently discards the authoritative row, `record_set.blob_sha` included: the bytes
            // arrive in BlobStore and the only pointer to them is thrown away. Measured against
            // the real corpus, that lost the blob_sha of all 9 Bharoda INTEGRATED records and
            // replaced real area/tenure/as_of with fabricated seed values.
            //
            // So a build that can restore from the corpus must not fabricate. Both are deleted
            // outright later in the cutover; until then this guard is what makes Backfill safe.
            if (!com.landrecords.app.sync.SyncRemote.isConfigured()) {
                repository.seedIfEmpty()
                // Backfill the already-generated desktop records (pushed to the app's files dir).
                com.landrecords.app.data.storage.SeedImporter.run(this@LandRecordsApp, repository, libraryWriter)
            }
            // Clean AnyRoR "- <code>" suffixes off village names, then collapse duplicate cards.
            repository.stripPlaceCodeSuffixes()
            // Collapse a village saved twice in two scripts (Bharoda vs ભરોડા) — moves its files
            // and rewrites its stored paths — before the plain same-script duplicate merge.
            repository.migrateCrossScriptPlaces(this@LandRecordsApp)
            repository.mergeDuplicateProperties()
            // NB: the fetch-queue resume lives in MainActivity.resumeFetchQueue(), not here — a
            // foreground service can only be started while the app is foreground (Android 12+),
            // which Application.onCreate cannot guarantee.
        }
    }
}
