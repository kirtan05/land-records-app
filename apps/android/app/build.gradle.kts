import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.io.File

plugins {
    // Built-in Kotlin disabled in gradle.properties so kapt (Room) works.
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.kapt)
}

/**
 * The land-worker bearer token for device `dad-phone`.
 *
 * Resolution order: -PlandToken=… , then $LAND_TOKEN, then DEVICE_TOKEN_DAD_PHONE in
 * ~/Desktop/projects/land-worker-secrets.txt — the same file packages/sync/land.mjs reads,
 * which lives OUTSIDE the repo. The repo is shared and its history was purged of secrets, so
 * a token in a .kt file would be a committed secret; this one only ever exists in build/.
 *
 * Empty is a valid outcome: a build on another machine still compiles, and Settings says
 * "Sync not configured" instead of throwing a 401 the user cannot read.
 */
val landSecrets = File(System.getProperty("user.home"), "Desktop/projects/land-worker-secrets.txt")
val landToken: String = (
    providers.gradleProperty("landToken").orNull
        ?: System.getenv("LAND_TOKEN")
        ?: landSecrets.takeIf { it.isFile }
            ?.let { Regex("^DEVICE_TOKEN_DAD_PHONE=(.+)$", RegexOption.MULTILINE).find(it.readText())?.groupValues?.get(1) }
        ?: ""
    ).trim()

android {
    namespace = "com.landrecords.app"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.landrecords.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 28
        versionName = "0.15.0"
        vectorDrawables { useSupportLibrary = true }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // Every target device is arm64; keep other ABIs out of the APK.
        ndk { abiFilters += "arm64-v8a" }

        // Not a secret: the API host and the device id. The token is.
        buildConfigField("String", "LAND_API", "\"https://kirtanjain.com\"")
        buildConfigField("String", "LAND_DEVICE", "\"dad-phone\"")
        buildConfigField("String", "LAND_TOKEN", "\"$landToken\"")
    }

    // Public update APKs ship WITHOUT the 125 MB personal data seed: build with
    // `-Pslim` (see tools/release/release.sh). The private first-install APK is built
    // without the flag and carries the seed.
    val slimBuild = providers.gradleProperty("slim").isPresent

    // Pin the signing key. Every published APK so far is signed with this debug
    // keystore, and Android only allows an in-place update when the signature matches —
    // so changing it would strand every existing install. release.sh verifies the
    // built APK's certificate against the published one before it will publish.
    signingConfigs {
        getByName("debug") {
            storeFile = file(System.getProperty("user.home") + "/.android/debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        // AGP 9 does not generate BuildConfig unless asked. Without this the class does not exist.
        buildConfig = true
    }

    testOptions {
        unitTests {
            // The unit-test android.jar is a stub: every method throws "not mocked" unless this
            // is set. Pure functions in this app log through android.util.Log on their failure
            // paths (SyncRemote.postJob, and later parseCaseList's catch and Backfill.run), so
            // without this a test that drives a failure path fails on the LOGGING rather than on
            // the assertion — and the message names neither. Defaults make Log.w a no-op → 0.
            isReturnDefaultValues = true
        }
    }

    // The 125 MB data seed is already-compressed PDFs — don't let aapt slow-deflate them
    // (keeps build + install time sane, restore works either way).
    androidResources {
        noCompress += "pdf"
        // `-Pslim` drops the seed directory at packaging time (aapt ignores it).
        if (slimBuild) ignoreAssetsPatterns += "seed"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)

    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.material3)
    implementation(libs.androidx.material.icons.extended)
    implementation(libs.androidx.navigation.compose)

    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.room.ktx)
    kapt(libs.androidx.room.compiler)

    // SupportSQLiteDatabase reached the app transitively through room-runtime. Room no longer
    // maps anything (data/db/AppDatabase.kt is a plain SupportSQLiteOpenHelper), so declare
    // what we actually use rather than depend on it silently through Room.
    implementation(libs.androidx.sqlite)
    implementation(libs.androidx.sqlite.framework)

    implementation(libs.androidx.webkit)
    implementation(libs.androidx.documentfile)
    implementation(libs.kotlinx.coroutines.android)

    // Streaming PDF merge (no rasterization) — avoids OOM when combining big scanned records.
    implementation("com.tom-roush:pdfbox-android:2.0.27.0")

    // AnyRoR captcha CNN runs as a pure-Kotlin forward pass (captcha/CaptchaCnn.kt)
    // over assets/anyror_cnn_real.weights — no ONNX Runtime, no native libs.

    // Plain JVM unit tests. The identity layer (data/identity/Identity.kt) is pure Kotlin
    // with no Android dependency, so it is held to tools/identity/vectors.json here rather
    // than on a device — the same fixture the desktop's `node tools/identity/test.mjs` reads.
    // org.json ships only as a throwing stub in the android.jar used for unit tests, so the
    // real implementation is put on the test classpath explicitly.
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")

    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")

    debugImplementation(libs.androidx.compose.ui.tooling)
}

/**
 * tools/identity/vectors.json is the shared cross-language fixture (see
 * data/identity/Identity.kt). It lives outside this module, so Gradle cannot infer that the
 * unit tests depend on it — without this, editing only the fixture leaves the test task
 * UP-TO-DATE and the identity contract silently unverified.
 */
tasks.withType<Test>().configureEach {
    inputs.file(rootProject.file("../../tools/identity/vectors.json"))
        .withPropertyName("identityVectors")
        .withPathSensitivity(PathSensitivity.NONE)
}
