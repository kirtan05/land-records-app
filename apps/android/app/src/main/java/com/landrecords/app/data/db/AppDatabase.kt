package com.landrecords.app.data.db

import android.content.Context
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import com.landrecords.app.data.sync.SyncDb
import com.landrecords.app.data.sync.SyncSchema
import com.landrecords.app.fetch.FetchQueue

/**
 * The database. ONE schema: the 16 synced tables from SyncSchema, and nothing else.
 *
 * Room is gone from this file. The synced tables are raw SQL, not entities, so a Room
 * `@Database` had nothing left to describe — and an empty `entities` list is a kapt processor
 * ERROR, not a warning. What Room actually provided here was the connection, the threading and
 * the SupportSQLiteDatabase handle that SyncDb already writes through, so that is all that is
 * kept: a plain open helper. Reads are hand-written in LandQueries; writes go through
 * SyncDb.merge. `openHelper.writableDatabase` is unchanged, which is why every existing caller
 * compiles untouched.
 *
 * Version 4, NOT 1. Opening at 1 over the existing Room database (user_version = 3) fires
 * onDowngrade, which drops every table — correct for a deliberate uninstall, but the in-app
 * updater offers this build to EVERY install, so anyone who simply tapped "update" would reach
 * the cutover's point of no return by accident, before ever being told to export. Opening at 4
 * makes that path an UPGRADE: the 16 synced tables already exist, createTables widens them
 * in place, and the rows on the device survive. Backfill then merges the laptop's corpus on top
 * instead of replacing it. The uninstall becomes optional rather than load-bearing, which
 * removes the only irreversible step in the whole cutover.
 *
 * The legacy trio goes by an explicit DROP in onUpgrade, not by a rebuild: it is the one thing
 * this version genuinely removes, and saying so is clearer than inferring it from a version gap.
 * onDowngrade keeps rebuild() — a downgrade can only mean someone side-loaded over a newer
 * install, and there is no migration path backwards.
 */
class AppDatabase private constructor(val openHelper: SupportSQLiteOpenHelper) {

    companion object {
        @Volatile private var instance: AppDatabase? = null

        private val callback = object : SupportSQLiteOpenHelper.Callback(4) {
            override fun onCreate(db: SupportSQLiteDatabase) {
                SyncDb.createTables(db)
                FetchQueue.createTable(db)
            }

            override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) {
                // Keep every synced row. createTables is idempotent AND widens an existing table,
                // so a device arriving from v1/v2/v3 keeps its 16 tables and simply gains any
                // column added since (record_set.blob_sha, today).
                SyncDb.createTables(db)
                FetchQueue.createTable(db)
                // The legacy trio is what this version removes. Their data is not migrated:
                // every row worth having is re-fetched on the laptop and restored from R2, and
                // the survey numbers themselves come from the handover export.
                db.execSQL("DROP TABLE IF EXISTS records")
                db.execSQL("DROP TABLE IF EXISTS surveys")
                db.execSQL("DROP TABLE IF EXISTS properties")
            }

            override fun onDowngrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) {
                rebuild(db)
            }

            private fun rebuild(db: SupportSQLiteDatabase) {
                for (t in SyncSchema.SYNC_TABLES) db.execSQL("DROP TABLE IF EXISTS $t")
                db.execSQL("DROP TABLE IF EXISTS properties")
                db.execSQL("DROP TABLE IF EXISTS surveys")
                db.execSQL("DROP TABLE IF EXISTS records")
                onCreate(db)
            }
        }

        fun get(context: Context): AppDatabase =
            instance ?: synchronized(this) {
                instance ?: AppDatabase(
                    FrameworkSQLiteOpenHelperFactory().create(
                        SupportSQLiteOpenHelper.Configuration.builder(context.applicationContext)
                            .name("land_records.db")
                            .callback(callback)
                            .build(),
                    ),
                ).also { instance = it }
            }
    }
}
