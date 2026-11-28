package com.landrecords.app.data

import androidx.sqlite.db.SupportSQLiteDatabase
import com.landrecords.app.data.db.AppDatabase
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.data.place.PlaceResolve
import com.landrecords.app.data.sync.DbSignal
import com.landrecords.app.data.sync.SyncDb
import com.landrecords.app.data.sync.SyncParents
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

/**
 * Single point of truth for the library data — reads and writes over the synced tables
 * (docs/specs/2026-08-14-unified-db-and-autofetch-design.md §1–§4).
 *
 * The Room-backed name-dedup machinery this class used to carry (seedBharoda/seedQueued,
 * placeKey/tokenOf-based property merging, cross-script place migration, the NOTFOUND→Empty
 * repair) is GONE, not ported: a place is now `place.uid`, a code triple, and `place_merge`
 * handles provisional→real, so none of that dedup work has anything left to do. A clean install
 * stays empty until Settings → Backfill data runs — see CLAUDE.md "Re-fetch, never migrate".
 */
class LandRecordsRepository(
    private val db: AppDatabase,
    /**
     * Application context, used only to queue background fetches (§6) and resolve cascade
     * codes for a newly added place. Nullable so the repository stays constructible in tests
     * and previews without an Android context — when it is absent, adding a property falls
     * back to a provisional place id and does not auto-fetch.
     */
    private val appContext: android.content.Context? = null,
) {

    /** The raw SQLite handle. `AppDatabase.openHelper` is unchanged across the schema collapse. */
    private val sql: SupportSQLiteDatabase get() = db.openHelper.writableDatabase

    /** One-shot read, re-run on every DbSignal tick. This is what replaces Room's reactivity. */
    private fun <T> reactive(read: suspend () -> T): Flow<T> =
        DbSignal.generation.map { read() }.flowOn(Dispatchers.IO).conflate()

    /**
     * Every read goes through SyncDb.query — the ONE row reader (Task 6 Step 3). There is no
     * second cursor walk in this file, and adding one would be a second answer to "is doc_count
     * a Long".
     */
    fun observePlaces(): Flow<List<PlaceRow>> = reactive { SyncDb.query(sql, LandQueries.PLACES).map(LandQueries::toPlace) }
    fun observeSurveyCards(): Flow<List<SurveyCard>> = reactive { LandQueries.foldCards(SyncDb.query(sql, LandQueries.SURVEY_CARDS)) }
    fun observeSurveysIn(placeId: String): Flow<List<SurveyRow>> = reactive { SyncDb.query(sql, LandQueries.SURVEYS_IN, placeId).map(LandQueries::toSurvey) }
    fun observeSurveyRow(uid: String): Flow<SurveyRow?> = reactive { SyncDb.query(sql, LandQueries.SURVEY_BY_UID, uid).firstOrNull()?.let(LandQueries::toSurvey) }
    fun observeRecordSets(surveyUid: String): Flow<List<RecordSetRow>> = reactive { SyncDb.query(sql, LandQueries.RECORD_SETS, surveyUid).map(LandQueries::toRecordSet) }
    fun observeMarkedRows(): Flow<List<MarkedRow>> = reactive { SyncDb.query(sql, LandQueries.MARKED).map(LandQueries::toMarked) }
    fun observeMarkedCases(): Flow<List<MarkedCaseRow>> = reactive { SyncDb.query(sql, LandQueries.MARKED_CASES).map(LandQueries::toMarkedCase) }
    fun observeMarkedScans(): Flow<List<MarkedScanRow>> = reactive { SyncDb.query(sql, LandQueries.MARKED_SCANS).map(LandQueries::toMarkedScan) }
    fun observeMarkedEntries(): Flow<List<MarkedEntryRow>> = reactive { SyncDb.query(sql, LandQueries.MARKED_ENTRIES).map(LandQueries::toMarkedEntry) }

    suspend fun placeById(placeId: String): PlaceRow? = withContext(Dispatchers.IO) {
        SyncDb.query(sql, LandQueries.PLACE_BY_ID, placeId).firstOrNull()?.let(LandQueries::toPlace)
    }

    /** No join: the uid IS the answer, so this is a single primary-key lookup. */
    suspend fun recordSetFor(surveyUid: String, type: RecordType): RecordSetRow? = withContext(Dispatchers.IO) {
        val uid = Identity.recordSetUid(surveyUid, type.name)
        SyncDb.rowsByUid(sql, "record_set", listOf(uid))[uid]
            ?.takeIf { (it["deleted"] as? Number)?.toInt() != 1 }
            ?.let(LandQueries::toRecordSet)
    }

    /** setMark keeps going through MarkSync — `mark` is USER_AUTHORED and has one writer. */
    suspend fun setMarkOn(targetUid: String, color: String?) =
        com.landrecords.app.data.sync.MarkSync.set(appContext!!, targetUid, color)

    suspend fun deleteSurveyUid(uid: String) = withContext(Dispatchers.IO) {
        LandWrites.tombstoneSurvey(sql, uid)
        DbSignal.tick()
    }

    suspend fun deletePlaceId(id: String) = withContext(Dispatchers.IO) {
        LandWrites.tombstonePlace(sql, id)
        DbSignal.tick()
    }

    // ---- add-a-village (correction #3) ------------------------------------
    //
    // The only write path into the synced tables that isn't a fetch or a Backfill import. It
    // used to create a Room PropertyEntity/SurveyEntity pair; both are deleted in this task, so
    // it is re-keyed onto place_id (a String, not a Room row id) and writes straight through
    // PlaceResolve + SyncParents + SyncDb, exactly the way a fetch does.

    /** Outcome of an add: which survey numbers were freshly created vs already present (skipped). */
    data class AddResult(val placeId: String, val added: List<String>, val duplicates: List<String>)

    /**
     * Create (or reuse) the place for this district/taluka/village and add the given survey
     * numbers under it. Dedup is by the *normalized* token, so "174/p2", "174/P2" and "174 p 2"
     * collapse to one survey — an already-present number is never re-written, so a fetched
     * survey's real area/assessment/tenure can never be clobbered back to blank by re-adding it.
     */
    suspend fun addPropertyDetailed(
        district: String, districtGu: String,
        taluka: String, talukaGu: String,
        village: String, villageGu: String,
        surveyNos: List<String>,
    ): AddResult = withContext(Dispatchers.IO) {
        val d = district.trim(); val dGu = districtGu.trim()
        val t = taluka.trim(); val tGu = talukaGu.trim()
        val v = village.trim(); val vGu = villageGu.trim()
        val context = appContext
        val placeId = if (context != null) {
            PlaceResolve.placeIdOf(context, d, t, v, dGu, tGu, vGu)
        } else {
            Identity.provisionalPlaceId(d, t, v)
        }

        val present = SyncDb.query(sql, LandQueries.SURVEYS_IN, placeId).map(LandQueries::toSurvey)
            .map { it.token }.toMutableSet()
        val added = mutableListOf<String>()
        val duplicates = mutableListOf<String>()
        for (no in surveyNos.map { it.trim() }.filter { it.isNotEmpty() }) {
            val tok = Identity.surveyToken(no)
            if (!present.add(tok)) { duplicates.add(no); continue } // already exists → keep, don't overwrite
            added.add(no)
        }

        // §6: when a property is added, everything is fetched automatically. Only the NEWLY
        // added surveys are queued: re-adding a village must not re-fetch every survey already
        // held. Enqueueing is idempotent, so a retry cannot duplicate work.
        if (added.isNotEmpty()) {
            if (context != null) {
                runCatching {
                    SyncParents.upsert(context, sql, d, t, v, dGu, tGu, vGu, added)
                }.onFailure { android.util.Log.w("LR", "sync parents (add) failed: ${it.message}") }
            }
            queueAutoFetch(placeId, added)
        }
        AddResult(placeId, added, duplicates)
    }

    /**
     * Queue every record type for the newly added surveys and wake the fetch service (§6).
     *
     * Best-effort by design: if the service cannot start (no notification permission, or the
     * OS refuses a foreground service right now) the QUEUE ROWS ARE STILL WRITTEN, so the work
     * is picked up on the next start rather than lost. Failing to queue must never fail the
     * add — the user's property is saved either way.
     */
    private suspend fun queueAutoFetch(placeId: String, surveyNos: List<String>) {
        val context = appContext ?: return
        runCatching {
            for (no in surveyNos) {
                val surveyUid = Identity.surveyUid(placeId, no)
                com.landrecords.app.fetch.FetchQueue.enqueue(
                    context, surveyUid, com.landrecords.app.fetch.FetchService.ALL_TYPES,
                )
                // Announce it so the laptop can take it too. Idempotent server-side and a failure
                // is not fatal (§1 guarantees the phone proceeds without the Worker) — this
                // repository has no CoroutineScope of its own (correction #5: queueAutoFetch is
                // already suspend), so runCatching here rather than a fire-and-forget launch.
                runCatching { com.landrecords.app.sync.SyncRemote.postJob(surveyUid) }
            }
            com.landrecords.app.fetch.FetchService.start(context)
        }.onFailure { android.util.Log.w("LR", "auto-fetch queueing failed: ${it.message}") }
    }
}
