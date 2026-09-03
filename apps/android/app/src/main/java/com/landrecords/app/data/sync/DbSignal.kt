package com.landrecords.app.data.sync

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * What replaces Room's InvalidationTracker once Room is only an open helper.
 *
 * Every write in this app funnels through SyncDb.upsertAll, so one counter there is enough to
 * make every hand-written read reactive: a repository flow is `DbSignal.generation.map { query() }`.
 * Without it the Library and Survey Detail screens go STATIC — a Backfill or a queue fetch lands
 * rows that never appear until the process restarts, which reads as data loss.
 *
 * App-only display plumbing: it touches no row, no column and no content hash, so it does not
 * make SyncDb.kt diverge from packages/core/sync-db.mjs in anything the fixture measures.
 */
object DbSignal {
    private val _generation = MutableStateFlow(0L)
    val generation: StateFlow<Long> = _generation.asStateFlow()
    fun tick() { _generation.value = _generation.value + 1 }
}
