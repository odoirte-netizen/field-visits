package com.odo.fieldvisits;

import android.location.GnssStatus;
import android.location.LocationManager;
import android.os.Handler;

import androidx.annotation.RequiresApi;

/**
 * Counts the GPS satellites actually used while a location is being taken.
 * A real GPS fix needs satellites; a fake-GPS app produces "GPS" positions
 * with no satellites at all. Android 7.0+ (API 24).
 */
@RequiresApi(24)
final class GnssWatch {
    private final LocationManager lm;
    private GnssStatus.Callback cb;
    volatile int maxUsed = -1;     // -1 = unknown (no satellite report yet)
    volatile int maxSeen = 0;

    GnssWatch(LocationManager lm) { this.lm = lm; }

    void start(Handler h) {
        cb = new GnssStatus.Callback() {
            @Override public void onStarted() { if (maxUsed < 0) maxUsed = 0; }
            @Override public void onSatelliteStatusChanged(GnssStatus s) {
                int used = 0, n = s.getSatelliteCount();
                for (int i = 0; i < n; i++) if (s.usedInFix(i)) used++;
                if (used > maxUsed) maxUsed = used;
                if (n > maxSeen) maxSeen = n;
            }
        };
        try { lm.registerGnssStatusCallback(cb, h); } catch (Exception ignore) { cb = null; }
    }

    void stop() {
        if (cb != null) try { lm.unregisterGnssStatusCallback(cb); } catch (Exception ignore) {}
        cb = null;
    }
}
