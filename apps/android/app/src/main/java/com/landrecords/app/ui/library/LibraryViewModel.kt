package com.landrecords.app.ui.library

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.landrecords.app.data.LandRecordsRepository
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.SurveyCard
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class VillageChip(
    val placeId: String,
    val name: String,
    val helper: String,
    val selected: Boolean,
    // English storage keys (villages.json / the folder tree are keyed on these, never on Gujarati).
    val district: String,
    val taluka: String,
    val village: String,
)

data class LibraryUiState(
    val breadcrumb: List<String> = listOf("ગુજરાત"),
    val villages: List<VillageChip> = emptyList(),
    val surveys: List<SurveyCard> = emptyList(),
    val query: String = "",
    val totalCount: Int = 0,
    val searching: Boolean = false,
    val villageForSurvey: Map<String, String> = emptyMap(),
    val queuedProperties: Set<String> = emptySet(),
)

class LibraryViewModel(
    private val repo: LandRecordsRepository,
    private val context: Context,
) : ViewModel() {
    private val selectedId = MutableStateFlow<String?>(null)
    private val query = MutableStateFlow("")

    val uiState: StateFlow<LibraryUiState> = combine(
        repo.observePlaces(),
        repo.observeSurveyCards(),
        selectedId,
        query,
    ) { places, cards, sel, q ->
        val selId = sel ?: places.firstOrNull()?.placeId
        val place = places.firstOrNull { it.placeId == selId }
        val countFor = { pid: String -> cards.count { it.survey.placeId == pid } }
        // "queued" (spec §1's Ready / Getting it / Waiting word): the place has surveys but not
        // one of them carries any record_set row yet — every count map is empty.
        val queued = places.filter { p -> cards.filter { it.survey.placeId == p.placeId }.all { it.counts.isEmpty() } && countFor(p.placeId) > 0 }
            .map { it.placeId }.toSet()

        val villages = places.map { p ->
            VillageChip(
                placeId = p.placeId,
                name = p.villageGu?.takeIf { it.isNotBlank() } ?: p.villageEn.orEmpty(),
                helper = "${p.englishName(context, PlaceRow.Level.VILLAGE)} · ${countFor(p.placeId)}",
                selected = p.placeId == selId,
                district = p.englishName(context, PlaceRow.Level.DISTRICT),
                taluka = p.englishName(context, PlaceRow.Level.TALUKA),
                village = p.englishName(context, PlaceRow.Level.VILLAGE),
            )
        }

        val list = if (q.isBlank()) {
            cards.filter { it.survey.placeId == selId }
        } else {
            cards.filter { c ->
                val cp = places.firstOrNull { it.placeId == c.survey.placeId }
                c.survey.surveyNo.contains(q, ignoreCase = true) ||
                    c.survey.token.contains(q.uppercase()) ||
                    cp?.villageEn?.contains(q, ignoreCase = true) == true ||
                    cp?.villageGu?.contains(q) == true
            }
        }

        LibraryUiState(
            breadcrumb = place.breadcrumb(),
            villages = villages,
            surveys = list,
            query = q,
            totalCount = cards.size,
            searching = q.isNotBlank(),
            villageForSurvey = places.associate { it.placeId to (it.villageGu?.takeIf { g -> g.isNotBlank() } ?: it.villageEn.orEmpty()) },
            queuedProperties = queued,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), LibraryUiState())

    fun selectVillage(placeId: String) {
        selectedId.value = placeId
        query.value = ""
    }

    /** Remove a village card and all its surveys/records from the library (tombstones, CLAUDE.md). */
    fun deleteProperty(placeId: String) {
        viewModelScope.launch {
            repo.deletePlaceId(placeId)
            if (selectedId.value == placeId) selectedId.value = null
        }
    }

    /** Remove a single survey number (its records) from the library. */
    fun deleteSurvey(surveyUid: String) {
        viewModelScope.launch { repo.deleteSurveyUid(surveyUid) }
    }

    fun setQuery(value: String) {
        query.value = value
    }
}

private fun PlaceRow?.breadcrumb(): List<String> =
    if (this == null) listOf("ગુજરાત")
    else listOf(
        "ગુજરાત",
        districtGu?.takeIf { it.isNotBlank() } ?: districtEn?.takeIf { it.isNotBlank() } ?: "—",
        talukaGu?.takeIf { it.isNotBlank() } ?: talukaEn?.takeIf { it.isNotBlank() } ?: "—",
        villageGu?.takeIf { it.isNotBlank() } ?: villageEn?.takeIf { it.isNotBlank() } ?: "—",
    )
