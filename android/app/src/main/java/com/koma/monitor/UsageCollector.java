package com.koma.monitor;

import android.app.AppOpsManager;
import android.app.KeyguardManager;
import android.app.usage.UsageEvents;
import android.app.usage.UsageStatsManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.Process;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class UsageCollector {

    public static final class BatterySnapshot {
        public final Integer percent;
        public final boolean charging;

        public BatterySnapshot(Integer percent, boolean charging) {
            this.percent = percent;
            this.charging = charging;
        }
    }

    private UsageCollector() {}

    public static boolean hasUsageStatsPermission(Context context) {
        AppOpsManager appOps = (AppOpsManager) context.getSystemService(Context.APP_OPS_SERVICE);
        if (appOps == null) return false;
        int mode;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            mode = appOps.unsafeCheckOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    context.getPackageName());
        } else {
            mode = appOps.checkOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    context.getPackageName());
        }
        return mode == AppOpsManager.MODE_ALLOWED;
    }

    public static boolean isIgnoringBatteryOptimizations(Context context) {
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (pm == null) return false;
        return pm.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    public static BatterySnapshot readBattery(Context context) {
        Intent intent = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        if (intent == null) {
            return new BatterySnapshot(null, false);
        }
        int level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
        int scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
        int status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
        Integer pct = (level >= 0 && scale > 0) ? Math.min(100, Math.max(0, Math.round(level * 100f / scale))) : null;
        boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING
                || status == BatteryManager.BATTERY_STATUS_FULL;
        return new BatterySnapshot(pct, charging);
    }

    public static boolean isScreenInteractiveUnlocked(Context context) {
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        boolean interactive = pm == null || pm.isInteractive();
        KeyguardManager km = (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
        boolean locked = km != null && km.isKeyguardLocked();
        return interactive && !locked;
    }

    /** Null means the scan was unavailable and the checkpoint must stay put. */
    public static List<ActivityRebuilder.RawEvent> collectRange(Context context, long fromMs, long toMs) {
        if (!hasUsageStatsPermission(context)) return null;
        UsageStatsManager manager = context.getSystemService(UsageStatsManager.class);
        if (manager == null) return null;
        UsageEvents events = manager.queryEvents(fromMs, toMs + 1);
        if (events == null) return null;
        PackageManager pm = context.getPackageManager();
        Map<String, String> labels = new HashMap<>();
        List<ActivityRebuilder.RawEvent> raw = new ArrayList<>();
        UsageEvents.Event event = new UsageEvents.Event();
        while (events.hasNextEvent() && events.getNextEvent(event)) {
            int type = event.getEventType();
            switch (type) {
                case UsageEvents.Event.ACTIVITY_RESUMED:
                case UsageEvents.Event.ACTIVITY_PAUSED:
                case UsageEvents.Event.SCREEN_INTERACTIVE:
                case UsageEvents.Event.SCREEN_NON_INTERACTIVE:
                case UsageEvents.Event.KEYGUARD_SHOWN:
                case UsageEvents.Event.KEYGUARD_HIDDEN:
                case UsageEvents.Event.DEVICE_SHUTDOWN:
                case UsageEvents.Event.DEVICE_STARTUP:
                    String pkg = event.getPackageName();
                    raw.add(new ActivityRebuilder.RawEvent(event.getTimeStamp(), type, pkg,
                            type == UsageEvents.Event.ACTIVITY_RESUMED ? resolveAppLabel(pm, labels, pkg) : null));
            }
        }
        return raw;
    }
    private static String resolveAppLabel(PackageManager pm, Map<String, String> cache, String pkg) {
        if (pkg == null || pkg.isEmpty()) return null;
        if ("com.android.systemui".equals(pkg) || "android".equals(pkg)) return null;
        if (cache.containsKey(pkg)) return cache.get(pkg);
        String label = pkg;
        try {
            ApplicationInfo info = pm.getApplicationInfo(pkg, 0);
            CharSequence seq = pm.getApplicationLabel(info);
            if (seq != null && seq.length() > 0) {
                label = seq.toString().trim();
            }
        } catch (Exception ignored) {
            // fallback to package name
        }
        cache.put(pkg, label);
        return label;
    }

    public static Location readLastKnownLocation(Context context) {
        boolean fine = context.checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
        boolean coarse = context.checkSelfPermission(android.Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
        if (!fine && !coarse) return null;

        LocationManager lm = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return null;

        Location best = null;
        long cutoff = System.currentTimeMillis() - 30 * 60_000L;
        for (String provider : lm.getProviders(true)) {
            try {
                Location loc = lm.getLastKnownLocation(provider);
                if (loc != null && loc.getTime() >= cutoff) {
                    if (best == null || loc.getTime() > best.getTime()) {
                        best = loc;
                    }
                }
            } catch (SecurityException ignored) {
                // ignore
            }
        }
        return best;
    }
}
