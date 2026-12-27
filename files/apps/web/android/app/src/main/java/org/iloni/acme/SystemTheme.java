package org.iloni.acme;

import android.content.Context;
import android.content.res.Configuration;
import android.content.res.Resources;

/**
 * Keeps the app on the phone's light or dark theme when it changed in the background.
 *
 * The activity handles `uiMode` itself, so it lives on through a change. Android holds back the
 * application's configuration while the process is cached, and once the app is opened again the
 * activity can get the new one first. AppCompat follows the system by reading the application's,
 * so it then puts the activity back to the old theme. The application's change arrives a moment
 * later, but nothing looks at the theme again: the page, whose `prefers-color-scheme` WebView
 * takes from the activity's theme, the system bars and the window all keep the old one.
 *
 * This is only for an app that never sets a night mode with AppCompatDelegate.
 */
final class SystemTheme {
    private SystemTheme() {}

    /**
     * Gives the application the night mode that the activity was just given. Call it first in the
     * activity's `onConfigurationChanged`, before `super` lets AppCompat read the application's.
     */
    // AppCompat updates the activity's own resources the same way.
    @SuppressWarnings("deprecation")
    static void changed(Context activity, Configuration given) {
        int night = given.uiMode & Configuration.UI_MODE_NIGHT_MASK;
        if (night == Configuration.UI_MODE_NIGHT_UNDEFINED) return;
        Resources application = activity.getApplicationContext().getResources();
        Configuration config = new Configuration(application.getConfiguration());
        if ((config.uiMode & Configuration.UI_MODE_NIGHT_MASK) == night) return;
        config.uiMode = (config.uiMode & ~Configuration.UI_MODE_NIGHT_MASK) | night;
        application.updateConfiguration(config, null);
    }
}
