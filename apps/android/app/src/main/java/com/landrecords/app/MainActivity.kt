package com.landrecords.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import com.landrecords.app.ui.nav.AppNav
import com.landrecords.app.ui.theme.Land
import com.landrecords.app.ui.theme.LandTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        resumeFetchQueue()
        setContent {
            val appState = (application as LandRecordsApp).appState
            LandTheme(themeMode = appState.themeMode, lang = appState.lang) {
                Surface(modifier = Modifier.fillMaxSize(), color = Land.colors.bg) {
                    AppNav()
                }
            }
        }
    }

    /**
     * Resume the durable fetch queue (spec §6: "survives reboot and app death; resumes").
     *
     * Triggered from the ACTIVITY, not Application.onCreate: a foreground service may only be
     * started while the app is itself foreground on Android 12+, and Application.onCreate races
     * the activity coming up — a race we lost intermittently, leaving a queue full of pending
     * work idle until the user re-triggered it by hand. onCreate here runs with the activity
     * already foreground, so the start is always permitted.
     *
     * This used to also run a one-time Room→synced-tables migration and a NOTFOUND→Empty
     * record repair (both behind their own prefs flags). Both are deleted in the schema
     * collapse — the legacy tables themselves are DROPped by AppDatabase's v3→v4 onUpgrade, and
     * a device's real corpus comes back through Settings → Backfill data instead of a local
     * migration. Per spec §7 step 5: on a clean install, nothing but that Backfill tap writes
     * data.
     */
    private fun resumeFetchQueue() {
        val app = application as LandRecordsApp
        kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launch {
            runCatching {
                val n = com.landrecords.app.fetch.FetchQueue.pendingCount(app)
                android.util.Log.i("LR", "resumeFetchQueue: pending=$n")
                if (n > 0) com.landrecords.app.fetch.FetchService.start(app)
            }.onFailure { android.util.Log.w("LR", "queue resume failed: ${it.message}") }
        }
    }
}
