package com.landrecords.app.ui.survey

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.landrecords.app.data.LandRecordsRepository
import com.landrecords.app.data.PlaceRow
import com.landrecords.app.data.RecordSetRow
import com.landrecords.app.data.SurveyRow
import com.landrecords.app.data.model.RecordType
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class SurveyDetailUiState(
    val survey: SurveyRow? = null,
    val place: PlaceRow? = null,
    val breadcrumb: List<String> = emptyList(),
    val villageGu: String = "",
    val villageLatin: String = "",
    // Stable English storage keys (the .../source/<D>/<T>/<V>/ path) — used to look up per-item
    // stores AND (Task 8 Step 5) to derive the Documents/LandRecords folder for the View/Share
    // pills. Read through PlaceRow.englishName ONLY — the same derivation Task 7's projection
    // and the fetch filer use; a second one here would just disagree with them silently.
    val district: String = "",
    val taluka: String = "",
    val village: String = "",
    val records: Map<RecordType, RecordSetRow?> = emptyMap(),
    val loaded: Boolean = false,
)

class SurveyDetailViewModel(
    private val repo: LandRecordsRepository,
    private val context: Context,
    private val surveyUid: String,
) : ViewModel() {

    /** Set or clear a record's export colour mark (see the leading dot on each record card). */
    fun setMark(recordSetUid: String, mark: String?) {
        viewModelScope.launch { repo.setMarkOn(recordSetUid, mark) }
    }

    val uiState: StateFlow<SurveyDetailUiState> = combine(
        repo.observeSurveyRow(surveyUid),
        repo.observeRecordSets(surveyUid),
        repo.observePlaces(),
    ) { survey, records, places ->
        val place = places.firstOrNull { it.placeId == survey?.placeId }
        val d = place?.englishName(context, PlaceRow.Level.DISTRICT).orEmpty()
        val t = place?.englishName(context, PlaceRow.Level.TALUKA).orEmpty()
        val v = place?.englishName(context, PlaceRow.Level.VILLAGE).orEmpty()
        SurveyDetailUiState(
            survey = survey,
            place = place,
            breadcrumb = place?.let {
                listOf(
                    it.districtGu?.takeIf { g -> g.isNotBlank() } ?: it.districtEn.orEmpty(),
                    it.talukaGu?.takeIf { g -> g.isNotBlank() } ?: it.talukaEn.orEmpty(),
                    it.villageGu?.takeIf { g -> g.isNotBlank() } ?: it.villageEn.orEmpty(),
                )
            } ?: emptyList(),
            villageGu = place?.villageGu?.takeIf { g -> g.isNotBlank() } ?: v,
            villageLatin = place?.let { "$v · $t" } ?: "",
            district = d, taluka = t, village = v,
            records = RecordType.entries.associateWith { rt -> records.firstOrNull { it.type == rt } },
            loaded = true,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), SurveyDetailUiState())
}
