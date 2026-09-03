package com.landrecords.app.fetch

import org.junit.Assert.assertEquals
import org.junit.Test

class IrcmsCaseListTest {

    @Test
    fun readsTokenAndRowsInTableOrder() {
        val (token, cases) = parseCaseList(
            """{"token":"tok-1","cases":[
              {"casekey":"k1","dataId":"d1","offcode":"o","sr":"1","caseNo":"C/1","status":"S","office":"O","dtv":"D","parties":"P","survno":"221"},
              {"casekey":"k2","dataId":"d2","offcode":"o","sr":"2","caseNo":"C/2","status":"S","office":"O","dtv":"D","parties":"Q","survno":"222"}
            ]}""",
        )
        assertEquals("tok-1", token)
        assertEquals(listOf("C/1", "C/2"), cases.map { it.caseNo })
    }

    /**
     * The casekey embeds the survey number, so the SAME case listed under two surveys has two
     * keys. iRCMS's own data-id is the identity, and the desktop scraper dedupes on it too
     * (packages/core/scrape.mjs) — both machines must therefore drop exactly the same rows.
     */
    @Test
    fun collapsesOneCaseListedUnderTwoSurveys() {
        val (_, cases) = parseCaseList(
            """{"token":"t","cases":[
              {"casekey":"k1","dataId":"same","caseNo":"C/1","parties":"P","office":"O","dtv":"D","survno":"221"},
              {"casekey":"k2","dataId":"same","caseNo":"C/1","parties":"P","office":"O","dtv":"D","survno":"222"}
            ]}""",
        )
        assertEquals(1, cases.size)
    }

    /**
     * The failure path logs before it returns, and the unit-test `android.jar` is a stub whose
     * `Log.w` throws "not mocked" unless the build says otherwise. Task 1 Step 2 put
     * `testOptions { unitTests.isReturnDefaultValues = true }` in build.gradle.kts for exactly
     * this test — without it this fails on the LOGGING, with a message that names neither the
     * function nor the assertion.
     */
    @Test
    fun malformedInputIsEmpty() {
        assertEquals("" to emptyList<ScrapedCase>(), parseCaseList("not json"))
        assertEquals(0, parseCaseList("""{"token":"t"}""").second.size)
    }
}
