package com.landrecords.app.fetch

import com.landrecords.app.data.storage.CasesStore
import org.json.JSONObject

/** A case row scraped from the iRCMS list — metadata only; each PDF is captured separately. */
internal data class ScrapedCase(
    val casekey: String,
    /**
     * iRCMS's own case id, off the row button's `data-id`. This is the case's IDENTITY
     * (spec §1.3: `uid("ic", survey_uid, "ircms", data_id)`) and the same value the desktop
     * scraper dedupes on, so a case fetched on the phone and on the laptop collides instead
     * of duplicating. Blank only if the site ever stops emitting the attribute.
     */
    val dataId: String,
    val offcode: String,
    val sr: String,
    val caseNo: String,
    val status: String,
    val office: String,
    val dtv: String,
    val parties: String,
    val survno: String,
)

/** Parse readCasesJs output → (token, ordered unique cases in table order). */
internal fun parseCaseList(json: String): Pair<String, List<ScrapedCase>> {
    return try {
        val o = JSONObject(json)
        val token = o.optString("token", "")
        val arr = o.optJSONArray("cases") ?: return token to emptyList()
        val out = ArrayList<ScrapedCase>(arr.length())
        val seen = HashSet<String>()       // by iRCMS key (data-id:offcode:survno)
        val seenIdent = HashSet<String>()  // by visible identity — fallback when data-id is missing
        val seenDataId = HashSet<String>() // by iRCMS's own case id — the real identity
        for (i in 0 until arr.length()) {
            val c = arr.getJSONObject(i)
            val key = c.optString("casekey", "")
            if (key.isBlank() || !seen.add(key)) continue // dedupe exact repeated key rows
            val caseNo = c.optString("caseNo", "")
            val office = c.optString("office", "")
            val dtv = c.optString("dtv", "")
            val parties = c.optString("parties", "")
            val dataId = c.optString("dataId", "")
            // The casekey includes the survey number, so the SAME case listed under two survey
            // numbers has two different keys. Collapse on data-id — iRCMS's own case id, and
            // what the desktop scraper dedupes on (src/scrape.mjs:144) — so both machines drop
            // exactly the same rows. Only when the attribute is missing do we fall back to the
            // old comparison of display text, which drifts with spacing and spelling.
            val fresh = if (dataId.isNotBlank()) {
                seenDataId.add(dataId)
            } else {
                seenIdent.add(CasesStore.identity(caseNo, parties, office, dtv))
            }
            if (!fresh) continue
            out.add(
                ScrapedCase(
                    casekey = key,
                    dataId = dataId,
                    offcode = c.optString("offcode", ""),
                    sr = c.optString("sr", "").ifBlank { (out.size + 1).toString() },
                    caseNo = caseNo,
                    status = c.optString("status", ""),
                    office = office,
                    dtv = dtv,
                    parties = parties,
                    survno = c.optString("survno", ""),
                ),
            )
        }
        token to out
    } catch (e: Exception) {
        android.util.Log.w("LR", "parseCaseList failed: ${e.message}")
        "" to emptyList()
    }
}
