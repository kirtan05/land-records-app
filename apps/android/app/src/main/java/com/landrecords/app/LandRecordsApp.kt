package com.landrecords.app

import android.app.Application
import com.landrecords.app.data.LandRecordsRepository
import com.landrecords.app.data.db.AppDatabase

class LandRecordsApp : Application() {

    val repository: LandRecordsRepository by lazy { LandRecordsRepository(AppDatabase.get(this), this) }

    val appState: AppState by lazy { AppState(this) }

    val libraryWriter: com.landrecords.app.data.storage.LibraryWriter by lazy {
        com.landrecords.app.data.storage.LibraryWriter(this)
    }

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
        // pdfbox needs its resource loader wired to a context before any merge — retained: Task
        // 7's projection merges VF-7/12 scans and iRCMS orders on the restore path, and
        // web/PdfMerge.kt is still reachable from SurveyDetailScreen/Exporter/FetchFiler.
        // Deleting this turns every merge into a null return with a warning in the log.
        com.tom_roush.pdfbox.android.PDFBoxResourceLoader.init(applicationContext)
        // Everything else that used to run here — seedIfEmpty (fabricated Bharoda/Sundalpura/
        // Valetva rows), the bundled desktop SeedImporter, stripPlaceCodeSuffixes,
        // migrateCrossScriptPlaces, mergeDuplicateProperties — is deleted in the schema
        // collapse, not ported: it was all Room-era place-name dedup machinery, and a place is
        // now `place.uid`, a code triple, with `place_merge` handling provisional→real. Per spec
        // §7 step 5, a clean install stays empty until Settings → Backfill data runs; nothing
        // else may write data on launch.
        //
        // NB: the fetch-queue resume lives in MainActivity.resumeFetchQueue(), not here — a
        // foreground service can only be started while the app is foreground (Android 12+),
        // which Application.onCreate cannot guarantee.
    }
}
