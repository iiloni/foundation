package org.iloni.acme;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.app.Application;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.content.res.Resources;
import android.content.res.TypedArray;
import android.os.Bundle;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import java.util.Locale;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36}, qualifiers = "notnight")
public class SystemThemeTest {
    /** Follows the system through AppCompat as the app's activity does, without its WebView. */
    public static class FollowingActivity extends AppCompatActivity {
        /** On a device an activity has resources of its own; Robolectric shares the application's. */
        @Override
        protected void attachBaseContext(Context base) {
            Configuration own = new Configuration();
            own.smallestScreenWidthDp = base.getResources().getConfiguration().smallestScreenWidthDp + 1;
            super.attachBaseContext(base.createConfigurationContext(own));
        }

        @Override
        protected void onCreate(Bundle state) {
            setTheme(androidx.appcompat.R.style.Theme_AppCompat_DayNight_NoActionBar);
            super.onCreate(state);
        }

        @Override
        public void onConfigurationChanged(@NonNull Configuration config) {
            SystemTheme.changed(this, config);
            super.onConfigurationChanged(config);
        }
    }

    private Application application;
    private FollowingActivity activity;

    @Before
    public void setup() {
        application = RuntimeEnvironment.getApplication();
        ActivityInfo info = new ActivityInfo();
        info.packageName = application.getPackageName();
        info.name = FollowingActivity.class.getName();
        info.applicationInfo = application.getApplicationInfo();
        info.configChanges = ActivityInfo.CONFIG_UI_MODE;
        shadowOf(application.getPackageManager()).addOrUpdateActivity(info);
        activity = Robolectric.buildActivity(FollowingActivity.class).setup().get();
        assertNotSame(application.getResources(), activity.getResources());
    }

    private static int night(Resources resources) {
        return resources.getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
    }

    /** What WebView takes the page's `prefers-color-scheme` from, in the theme as it resolves now. */
    private boolean isLightTheme() {
        Resources.Theme current = activity.getResources().newTheme();
        current.applyStyle(androidx.appcompat.R.style.Theme_AppCompat_DayNight_NoActionBar, true);
        TypedArray theme = current.obtainStyledAttributes(new int[] { android.R.attr.isLightTheme });
        try {
            return theme.getBoolean(0, true);
        } finally {
            theme.recycle();
        }
    }

    private static Configuration with(Resources resources, int night) {
        Configuration config = new Configuration(resources.getConfiguration());
        config.uiMode = (config.uiMode & ~Configuration.UI_MODE_NIGHT_MASK) | night;
        return config;
    }

    /** Android gives the activity a new theme before the application's update has arrived. */
    @SuppressWarnings("deprecation")
    private void changeActivity(int night) {
        Configuration config = with(activity.getResources(), night);
        activity.getResources().updateConfiguration(config, null);
        activity.onConfigurationChanged(config);
    }

    // Android 7 has no dark theme to follow, and its themes don't say whether they are light.
    @Test
    @Config(sdk = 36)
    public void theActivityKeepsAThemeItGetsBeforeTheApplication() {
        assertTrue(isLightTheme());

        changeActivity(Configuration.UI_MODE_NIGHT_YES);
        assertEquals(Configuration.UI_MODE_NIGHT_YES, night(activity.getResources()));
        assertFalse(isLightTheme());

        changeActivity(Configuration.UI_MODE_NIGHT_NO);
        assertEquals(Configuration.UI_MODE_NIGHT_NO, night(activity.getResources()));
        assertTrue(isLightTheme());
    }

    @Test
    @SuppressWarnings("deprecation")
    public void onlyTheApplicationsNightModeChanges() {
        Configuration before = new Configuration(application.getResources().getConfiguration());
        before.setLocale(Locale.forLanguageTag("nl-NL"));
        before.fontScale = 1.3f;
        application.getResources().updateConfiguration(before, null);
        before = new Configuration(application.getResources().getConfiguration());

        Configuration given = with(application.getResources(), Configuration.UI_MODE_NIGHT_YES);
        given.setLocale(Locale.forLanguageTag("de-DE"));
        given.fontScale = 2f;
        given.orientation = Configuration.ORIENTATION_LANDSCAPE;
        SystemTheme.changed(activity, given);

        Configuration after = application.getResources().getConfiguration();
        assertEquals(Configuration.UI_MODE_NIGHT_YES, night(application.getResources()));
        assertEquals(ActivityInfo.CONFIG_UI_MODE, before.diff(after));
    }

    @Test
    public void aChangeWithoutANightModeIsIgnored() {
        SystemTheme.changed(activity, new Configuration());
        assertEquals(Configuration.UI_MODE_NIGHT_NO, night(application.getResources()));
    }
}
