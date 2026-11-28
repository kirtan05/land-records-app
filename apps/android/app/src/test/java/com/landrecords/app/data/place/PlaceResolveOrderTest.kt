package com.landrecords.app.data.place

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The four-attempt fallback is real measured behaviour, not defensiveness: "Nadiad Gramya"
 * resolves only through English and વળેટવા only through Gujarati, and the catalogue's own
 * pairing is per-level, so a place whose taluka is findable in one script and whose village is
 * findable in the other still has to resolve rather than fall back to a provisional id.
 *
 * Order matters and is asserted, because a reordering that still "works" on today's data can
 * quietly give one village two place_ids on tomorrow's.
 */
class PlaceResolveOrderTest {

    private val seen = mutableListOf<Triple<String, String, String>>()

    private fun record(hit: Triple<String, String, String>?): (String, String, String) -> Triple<String, String, String>? =
        { d, t, v -> seen.add(Triple(d, t, v)); if (seen.size == 4) hit else null }

    @Test
    fun triesEnglishThenGujaratiThenBothMixes() {
        val out = PlaceResolve.bothWith(
            record(Triple("15", "03", "029")),
            "Nadiad", "Nadiad Gramya", "Valetva",
            "નડિયાદ", "નડિયાદ ગ્રામ્ય", "વળેટવા",
        )
        assertEquals(Triple("15", "03", "029"), out)
        assertEquals(
            listOf(
                Triple("Nadiad", "Nadiad Gramya", "Valetva"),
                Triple("નડિયાદ", "નડિયાદ ગ્રામ્ય", "વળેટવા"),
                Triple("Nadiad", "નડિયાદ ગ્રામ્ય", "વળેટવા"),
                Triple("નડિયાદ", "Nadiad Gramya", "Valetva"),
            ),
            seen,
        )
    }

    @Test
    fun stopsAtTheFirstHit() {
        val out = PlaceResolve.bothWith({ _, _, _ -> Triple("16", "01", "007") }, "a", "b", "c", "d", "e", "f")
        assertEquals(Triple("16", "01", "007"), out)
    }

    /** "Don't know" beats a guess: merging two different villages corrupts real land records. */
    @Test
    fun givesUpRatherThanGuess() {
        assertNull(PlaceResolve.bothWith({ _, _, _ -> null }, "a", "b", "c", "d", "e", "f"))
    }
}
