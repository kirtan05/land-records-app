package com.landrecords.app.data.place

import android.content.Context
import com.landrecords.app.data.identity.Identity
import com.landrecords.app.ui.property.CascadeData

/**
 * **The** place_id resolver. Every caller must use this one function.
 *
 * The fetch filer, the auto-fetch queue and the sync-parent writer all have to derive the same
 * id for the same village — a disagreement would give one survey two `survey_uid`s and silently
 * duplicate every row hanging off it. Centralised here for exactly that reason; do not re-derive
 * it inline.
 *
 * Lifted out of LegacyMigration (which this plan deletes) unchanged in behaviour, and
 * re-signatured off six name strings rather than a PropertyEntity, because the entity goes too.
 */
object PlaceResolve {

    /** Resolve to cascade codes, or null when the catalogue cannot do it unambiguously. */
    fun resolveCodes(context: Context, district: String, taluka: String, village: String): Triple<String, String, String>? {
        // 1. Codes AnyRoR itself gave us — authoritative: the site's own option values.
        PlaceCodes.lookup(context, district, taluka, village)?.let { return it }
        // 2. Otherwise the bundled catalogue, matched the tolerant way the live cascade does.
        val d = CascadeMatch.pick(district, CascadeData.districts(context)) { listOf(it.en, it.gu) } ?: return null
        val t = CascadeMatch.pick(taluka, CascadeData.talukasFor(context, d.code).orEmpty()) { listOf(it.en, it.gu) } ?: return null
        val v = CascadeMatch.pick(village, CascadeData.villagesFor(context, d.code, t.code).orEmpty()) { listOf(it.en, it.gu) } ?: return null
        return Triple(d.code, t.code, v.code)
    }

    /** The four-attempt order, with the resolver injected so it can be tested without a Context. */
    fun bothWith(
        resolve: (String, String, String) -> Triple<String, String, String>?,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ): Triple<String, String, String>? =
        resolve(district, taluka, village)
            ?: resolve(districtGu, talukaGu, villageGu)
            ?: resolve(district, talukaGu, villageGu)
            ?: resolve(districtGu, taluka, village)

    fun resolveCodesBoth(
        context: Context,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ): Triple<String, String, String>? =
        bothWith({ d, t, v -> resolveCodes(context, d, t, v) }, district, taluka, village, districtGu, talukaGu, villageGu)

    fun placeIdOf(
        context: Context,
        district: String, taluka: String, village: String,
        districtGu: String, talukaGu: String, villageGu: String,
    ): String {
        val codes = resolveCodesBoth(context, district, taluka, village, districtGu, talukaGu, villageGu)
        return if (codes != null) Identity.placeId(codes.first, codes.second, codes.third)
        else Identity.provisionalPlaceId(district, taluka, village)
    }
}
