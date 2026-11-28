package com.landrecords.app.sync

import com.landrecords.app.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.GZIPInputStream

/** A non-2xx answer from the Worker. `status` is what tells 401 (bad token) from the rest. */
class RemoteException(val status: Int, message: String) : Exception(message)

/**
 * The land-worker client — spec §2.2/§2.3.
 *
 * ONE device identity: `dad-phone`, role `client`. A client may GET, may presign a GET, and
 * may announce a job. It may NOT claim a job and it may NOT presign a PUT — the laptop is the
 * only worker. There is deliberately no `list`: the D1 manifest exists precisely so no client
 * ever calls R2 LIST (spec §2.1), and adding one here would reintroduce the one cost that
 * scales with sync frequency instead of with new data.
 *
 * HttpURLConnection + org.json, matching web/Updater.kt and web/OrderDownloader.kt. This app
 * has never carried an HTTP library and is not gaining one.
 */
object SyncRemote {

    val api: String get() = BuildConfig.LAND_API
    val device: String get() = BuildConfig.LAND_DEVICE
    private val token: String get() = BuildConfig.LAND_TOKEN

    /** False when the APK was built without a token — Settings must say so, not show a 401. */
    fun isConfigured(): Boolean = token.isNotBlank()

    // ---- pure ------------------------------------------------------------

    data class ManifestObject(
        val seq: Long,
        val key: String,
        val kind: String,
        val size: Long,
        val deviceId: String,
        val lamport: Long?,
        val createdAt: Long,
    )

    /** `cursor` is object.seq — never a timestamp: two objects in one second must still order. */
    data class ManifestPage(val objects: List<ManifestObject>, val cursor: Long)

    fun parseManifest(text: String): ManifestPage {
        val o = JSONObject(text)
        val arr = o.optJSONArray("objects")
        val out = ArrayList<ManifestObject>(arr?.length() ?: 0)
        for (i in 0 until (arr?.length() ?: 0)) {
            val r = arr!!.getJSONObject(i)
            out.add(
                ManifestObject(
                    seq = r.getLong("seq"),
                    key = r.getString("key"),
                    kind = r.optString("kind", ""),
                    size = r.optLong("size", 0),
                    deviceId = r.optString("device_id", ""),
                    lamport = if (r.isNull("lamport")) null else r.optLong("lamport"),
                    createdAt = r.optLong("created_at", 0),
                ),
            )
        }
        return ManifestPage(out, o.optLong("cursor", 0))
    }

    /**
     * Where the cursor lands once a whole page has been applied.
     *
     * Computed off the RAW page, never off the subset that was actually downloaded: an object
     * that was skipped (a blob already held) or dropped (a key namespace this bucket does not
     * own) still has to advance the cursor. Leaving it behind makes a page whose LAST object is
     * skippable replay for ever — the manifest keeps returning it, the walk keeps classifying it
     * away, and the cursor never moves past it.
     *
     * `max` rather than `last` so the guarantee — never re-ask for a seq we have already seen —
     * does not silently depend on the Worker's `ORDER BY seq` (manifest.ts:manifestSince).
     *
     * This lives here, beside `ManifestObject`, rather than on the restore engine: the restore
     * engine is one caller of it, and the rule belongs to the manifest protocol. Note that this
     * is only HALF the terminator — the other half is `page.cursor <= cursor`, which is what
     * stops the walk. An empty `objects` array is NOT the terminator (routes/land.ts:99 returns
     * `cursor == since` when nothing is new), and neither is a page that filters to nothing.
     */
    fun cursorAfter(objects: List<ManifestObject>): Long = objects.maxOfOrNull { it.seq } ?: 0L

    private val SHA = Regex("^[0-9a-f]{64}$")

    /** The sha256 a `blobs/<sha256>` key names, or null for anything else. */
    fun shaOfBlobKey(key: String): String? {
        if (!key.startsWith("blobs/")) return null
        return key.removePrefix("blobs/").takeIf { SHA.matches(it) }
    }

    fun looksGzipped(head: ByteArray): Boolean =
        head.size >= 2 && head[0] == 0x1f.toByte() && head[1] == 0x8b.toByte()

    // ---- transport -------------------------------------------------------

    private fun open(url: String, method: String, authed: Boolean): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 20_000
            readTimeout = 120_000
            instanceFollowRedirects = true
            // A presigned URL carries its signature in the query. Adding an Authorization
            // header to it breaks the signature, so auth is opt-in per call.
            if (authed) setRequestProperty("authorization", "Bearer $token")
            // No transparent gzip — batches are gzip BYTES, and we want them raw.
            setRequestProperty("Accept-Encoding", "identity")
        }

    private suspend fun call(path: String, method: String, body: String?): String =
        withContext(Dispatchers.IO) {
            if (!isConfigured()) throw RemoteException(0, "sync not configured")
            val conn = open(api + path, method, authed = true)
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) }.orEmpty()
            conn.disconnect()
            if (code !in 200..299) {
                // Every Worker error is {"error": "..."} (apps/land-worker/src/http.ts).
                val msg = runCatching { JSONObject(text).optString("error", text) }.getOrDefault(text)
                throw RemoteException(code, msg.ifBlank { "HTTP $code" })
            }
            text
        }

    suspend fun manifest(since: Long, limit: Int = 1000): ManifestPage =
        parseManifest(call("/land/manifest?since=$since&limit=$limit", "GET", null))

    /**
     * Presign IMMEDIATELY before the GET that uses it. The URL lives 900 s; batch-signing a
     * whole manifest up front means the tail of a long restore downloads with dead URLs.
     */
    suspend fun presignGet(key: String): String {
        val body = JSONObject().put("key", key).put("method", "GET").toString()
        return JSONObject(call("/land/presign", "POST", body)).getString("url")
    }

    /** Announce a survey we do not hold. Idempotent server-side; a failure is not fatal. */
    suspend fun postJob(surveyUid: String): Boolean = runCatching {
        call("/land/jobs", "POST", JSONObject().put("survey_uid", surveyUid).toString())
        true
    }.getOrElse {
        android.util.Log.w("LR", "postJob failed: ${it.message}")
        false
    }

    /** Stream a presigned URL to a file. Returns the byte count. No auth header — see [open]. */
    suspend fun downloadTo(url: String, dest: File): Long = withContext(Dispatchers.IO) {
        val conn = open(url, "GET", authed = false)
        val code = conn.responseCode
        if (code !in 200..299) {
            conn.disconnect()
            throw RemoteException(code, "download failed: HTTP $code")
        }
        dest.parentFile?.mkdirs()
        conn.inputStream.use { input -> dest.outputStream().use { input.copyTo(it) } }
        conn.disconnect()
        dest.length()
    }

    /** Fetch a presigned URL as text, gunzipping when the magic says so. */
    suspend fun downloadText(url: String): String = withContext(Dispatchers.IO) {
        val conn = open(url, "GET", authed = false)
        val code = conn.responseCode
        if (code !in 200..299) {
            conn.disconnect()
            throw RemoteException(code, "download failed: HTTP $code")
        }
        val bytes = conn.inputStream.use { it.readBytes() }
        conn.disconnect()
        if (looksGzipped(bytes)) {
            GZIPInputStream(bytes.inputStream()).bufferedReader(Charsets.UTF_8).use { it.readText() }
        } else {
            bytes.toString(Charsets.UTF_8)
        }
    }
}
