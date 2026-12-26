package com.odo.fieldvisits;

import android.app.AppOpsManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Checks the phone for signs of location faking. Sent with every visit
 * and with background location uploads; the manager sees the result.
 *  - spoofApps:    installed apps that can fake location (they request the
 *                  mock-location permission, or are well-known fake-GPS apps)
 *  - mockSelected: the app chosen in Developer options → "Select mock location app"
 *  - root:         the phone is rooted (root can hide fake GPS from apps)
 *  - devMode:      Developer options are switched on
 *  - autoTime:     the phone takes its time from the network
 */
public final class PhoneCheck {

    private static JSONObject cached = null;
    private static long cachedAt = 0;

    /** Well-known fake-GPS / location changer apps (also caught by permission). */
    private static final Set<String> KNOWN = new HashSet<>(Arrays.asList(
        "com.lexa.fakegps", "com.incorporateapps.fakegps.fre", "com.incorporateapps.fakegps",
        "com.theappninjas.fakegpsjoystick", "com.theappninjas.gpsjoystick", "com.blogspot.newapphorizons.fakegps",
        "com.fakegps.mock", "com.gsmartstudio.fakegps", "com.hopefactory2021.fakegpslocation",
        "com.just4funtools.fakegpslocationprofessional", "com.evezzon.fakegps", "com.rosteam.gpsemulator",
        "com.divi.fakeGPS", "org.hola.gpslocation", "com.pe.fakegps", "com.marlon.floating.fake.location",
        "com.usefullapps.fakegpslocationpro", "fr.dvilleneuve.lockito", "ru.gavrikov.mocklocations",
        "com.location.changer.fake.gps.spoof.emulator", "com.mock.location.fakegps", "com.locationchanger",
        "com.tim.apps.mockgps", "net.marcoromano.mockgps", "com.dreamer.fakegpsgo", "com.applabstudios.fakegps",
        "com.fake.gps.location.spoofer", "com.gps.location.changer", "com.virtual.location.changer"
    ));

    private static final String[] ROOT_FILES = {
        "/system/xbin/su", "/system/bin/su", "/sbin/su", "/su/bin/su", "/data/local/xbin/su",
        "/data/local/bin/su", "/data/local/su", "/system/sd/xbin/su", "/system/bin/failsafe/su",
        "/system/app/Superuser.apk", "/system/app/SuperSU.apk", "/data/adb/magisk", "/sbin/.magisk", "/cache/.disable_magisk"
    };
    private static final String[] ROOT_APPS = {
        "com.topjohnwu.magisk", "eu.chainfire.supersu", "com.koushikdutta.superuser", "com.noshufou.android.su",
        "com.thirdparty.superuser", "com.kingroot.kinguser", "com.kingo.root", "io.github.vvb2060.magisk",
        "me.weishu.kernelsu", "com.devadvance.rootcloak", "de.robv.android.xposed.installer", "org.lsposed.manager"
    };

    private PhoneCheck() {}

    /** Result is reused for 5 minutes (scanning apps takes a moment). */
    public static synchronized JSONObject check(Context c) {
        long now = System.currentTimeMillis();
        if (cached != null && now - cachedAt < 5 * 60000L) return cached;
        JSONObject o = new JSONObject();
        try {
            PackageManager pm = c.getPackageManager();
            ContentResolver cr = c.getContentResolver();
            JSONArray spoof = new JSONArray();
            String selected = "";
            boolean rootApp = false;
            List<PackageInfo> pkgs;
            try { pkgs = pm.getInstalledPackages(PackageManager.GET_PERMISSIONS); }
            catch (Exception e) { pkgs = java.util.Collections.emptyList(); }
            AppOpsManager ops = Build.VERSION.SDK_INT >= 23 ? (AppOpsManager) c.getSystemService(Context.APP_OPS_SERVICE) : null;
            for (PackageInfo p : pkgs) {
                if (p == null || p.packageName == null || p.packageName.equals(c.getPackageName())) continue;
                for (String r : ROOT_APPS) if (r.equals(p.packageName)) rootApp = true;
                ApplicationInfo ai = p.applicationInfo;
                boolean system = ai != null && (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
                boolean mockPerm = false;
                if (p.requestedPermissions != null)
                    for (String perm : p.requestedPermissions)
                        if ("android.permission.ACCESS_MOCK_LOCATION".equals(perm)) { mockPerm = true; break; }
                boolean known = KNOWN.contains(p.packageName);
                if (!(known || (mockPerm && !system))) continue;
                String label = p.packageName;
                try { if (ai != null) label = String.valueOf(pm.getApplicationLabel(ai)); } catch (Exception ignore) {}
                JSONObject a = new JSONObject();
                a.put("pkg", p.packageName);
                a.put("name", label);
                spoof.put(a);
                // Is this the app picked in Developer options → "Select mock location app"?
                if (ops != null && ai != null) {
                    try {
                        if (ops.checkOpNoThrow(AppOpsManager.OPSTR_MOCK_LOCATION, ai.uid, p.packageName) == AppOpsManager.MODE_ALLOWED)
                            selected = label;
                    } catch (Exception ignore) {}
                }
            }
            if (Build.VERSION.SDK_INT < 23) {
                try {
                    if ("1".equals(Settings.Secure.getString(cr, Settings.Secure.ALLOW_MOCK_LOCATION))) selected = "on";
                } catch (Exception ignore) {}
            }
            boolean rootFile = false;
            for (String f : ROOT_FILES) { try { if (new File(f).exists()) { rootFile = true; break; } } catch (Exception ignore) {} }
            boolean testKeys = Build.TAGS != null && Build.TAGS.contains("test-keys");
            int dev = 0, autoTime = 1;
            try { dev = Settings.Global.getInt(cr, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0); } catch (Exception ignore) {}
            try { autoTime = Settings.Global.getInt(cr, Settings.Global.AUTO_TIME, 1); } catch (Exception ignore) {}
            o.put("spoofApps", spoof);
            o.put("mockSelected", selected);
            o.put("root", rootFile || rootApp || testKeys);
            o.put("devMode", dev == 1);
            o.put("autoTime", autoTime == 1);
            o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            o.put("sdk", Build.VERSION.SDK_INT);
            o.put("v", 5);
        } catch (Exception ignore) {}
        cached = o;
        cachedAt = now;
        return o;
    }

    /** Forget the cached result (e.g. when the app comes back to the screen). */
    public static synchronized void reset() { cached = null; }
}
