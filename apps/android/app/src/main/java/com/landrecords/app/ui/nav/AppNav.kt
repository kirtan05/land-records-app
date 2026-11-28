package com.landrecords.app.ui.nav

import android.net.Uri
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.runtime.Composable
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.landrecords.app.data.model.RecordType
import com.landrecords.app.ui.library.LibraryScreen
import com.landrecords.app.ui.maps.MapsScreen
import com.landrecords.app.ui.marked.MarkedScreen
import com.landrecords.app.ui.property.AddPropertyScreen
import com.landrecords.app.ui.settings.SettingsScreen
import com.landrecords.app.ui.site.SiteVisitScreen
import com.landrecords.app.ui.survey.SurveyDetailScreen
import com.landrecords.app.ui.theme.LandMotion

private object Routes {
    const val LIBRARY = "library"
    const val SURVEY = "survey?uid={uid}&justAdded={justAdded}"
    const val ADD = "add_property"
    const val SETTINGS = "settings"
    const val MARKED = "marked"
    const val MAPS = "maps"
    /** On-site capture: GPS fixes + geo-tagged photos filed under a survey (local only). */
    const val SITE = "site?uid={uid}"

    fun survey(uid: String, justAdded: String? = null) =
        "survey?uid=${Uri.encode(uid)}&justAdded=${justAdded ?: ""}"
    fun site(uid: String) = "site?uid=${Uri.encode(uid)}"
}

/**
 * survey_uid carries ':' and '/'. Navigation decodes a query value once; some versions do not.
 * Decoding twice, or not at all, yields a uid that matches no row and the screen renders empty
 * — silently, with no error anywhere. Hence the guarded single decode.
 */
private fun uidArg(raw: String?): String {
    val v = raw.orEmpty()
    return if (v.contains("%3A") || v.contains("%2F")) Uri.decode(v) else v
}

@Composable
fun AppNav(navController: NavHostController = rememberNavController()) {
    val enter = fadeIn(tween(LandMotion.screenEnterMs)) + slideInVertically(tween(LandMotion.screenEnterMs)) { it / 24 }
    val exit = fadeOut(tween(LandMotion.screenEnterMs / 2))

    NavHost(
        navController = navController,
        startDestination = Routes.LIBRARY,
        enterTransition = { enter },
        exitTransition = { exit },
        popEnterTransition = { enter },
        popExitTransition = { exit },
    ) {
        composable(Routes.LIBRARY) {
            LibraryScreen(
                onOpenSurvey = { navController.navigate(Routes.survey(it)) },
                onAddProperty = { navController.navigate(Routes.ADD) },
                onSettings = { navController.navigate(Routes.SETTINGS) },
                onMarked = { navController.navigate(Routes.MARKED) },
                onMaps = { navController.navigate(Routes.MAPS) },
            )
        }
        composable(
            Routes.SURVEY,
            arguments = listOf(
                navArgument("uid") { type = NavType.StringType; defaultValue = "" },
                navArgument("justAdded") { type = NavType.StringType; defaultValue = "" },
            ),
        ) { entry ->
            val uid = uidArg(entry.arguments?.getString("uid")).takeIf { it.isNotBlank() } ?: return@composable
            val justAdded = entry.arguments?.getString("justAdded").orEmpty()
                .takeIf { it.isNotBlank() }?.let { runCatching { RecordType.valueOf(it) }.getOrNull() }
            SurveyDetailScreen(
                surveyUid = uid,
                justAddedType = justAdded,
                onBack = { navController.popBackStack() },
                onSiteVisit = { navController.navigate(Routes.site(uid)) },
            )
        }
        composable(Routes.ADD) {
            AddPropertyScreen(
                onBack = { navController.popBackStack() },
                onSaved = { navController.popBackStack() },
            )
        }
        composable(
            Routes.SITE,
            arguments = listOf(navArgument("uid") { type = NavType.StringType; defaultValue = "" }),
        ) { entry ->
            val uid = uidArg(entry.arguments?.getString("uid")).takeIf { it.isNotBlank() } ?: return@composable
            SiteVisitScreen(surveyUid = uid, onBack = { navController.popBackStack() })
        }
        composable(Routes.SETTINGS) {
            SettingsScreen(onBack = { navController.popBackStack() })
        }
        composable(Routes.MARKED) {
            MarkedScreen(onBack = { navController.popBackStack() })
        }
        composable(Routes.MAPS) {
            MapsScreen(onBack = { navController.popBackStack() })
        }
    }
}
