package org.iloni.acme;

import android.content.ComponentCallbacks2;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.WebView;

/**
 * Puts the page back on screen when the app returns from the background (a warm resume).
 *
 * While the app is hidden, Android WebView gives up the page's tiles under memory pressure.
 * Its compositor only draws when something asks it to, and on return nothing does: the window
 * shows the WebView's background until the first tap or drag makes it draw the page that was
 * there all along. A warm resume asks for a frame of the page's current state, which makes the
 * compositor commit and raster it again, and redraws the view once that frame is ready.
 *
 * A cold start has nothing to repaint; the launch screen waits for the first frame itself.
 */
final class ResumeRepaint {
    private final WebView webView;
    private final Handler mainThread = new Handler(Looper.getMainLooper());
    private final Runnable repaint = this::repaint;
    private boolean stopped;
    private boolean awaitingFocus;
    private boolean destroyed;

    ResumeRepaint(WebView webView) {
        this.webView = webView;
    }

    /** The activity stopped: its window is hidden and the page may lose its tiles. */
    void stopped() {
        stopped = true;
    }

    /** The activity resumed. Its window becomes visible once `onResume` returns. */
    void resumed() {
        if (!stopped || destroyed) return;
        stopped = false;
        awaitingFocus = true;
        mainThread.removeCallbacks(repaint);
        mainThread.post(repaint);
    }

    /**
     * The window gained focus. After a warm resume this is when the window is surely shown, so
     * it asks once more in case the first request reached the page while it was still hidden.
     */
    void focused() {
        if (!awaitingFocus || destroyed) return;
        awaitingFocus = false;
        repaint();
    }

    /**
     * The app handled a request to trim memory. From `TRIM_MEMORY_BACKGROUND` up, WebView drops
     * its renderer and Android the window's graphics context, even when the window is already
     * shown again. Neither redraws the page, so the window's next draw replays the WebView's last
     * one without a renderer behind it and only the background shows. Drawing the view again
     * makes a new renderer, and Chromium sends it the whole page.
     */
    void trimmed(int level) {
        if (destroyed || level < ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) return;
        // A hidden window's page is drawn again when it is next shown.
        if (webView.getWindowVisibility() == View.VISIBLE) webView.postInvalidateOnAnimation();
    }

    void destroyed() {
        destroyed = true;
        mainThread.removeCallbacks(repaint);
    }

    private void repaint() {
        if (destroyed) return;
        webView.postInvalidateOnAnimation();
        webView.postVisualStateCallback(0, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long requestId) {
                if (!destroyed) webView.postInvalidateOnAnimation();
            }
        });
    }
}
