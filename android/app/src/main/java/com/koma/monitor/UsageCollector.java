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
import android.provider.Settings;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class UsageCollector {
    private static final long MIN_SEGMENT_MS = 5_000L;
    private static final long MERGE_GAP_MS = 10_000L;

    public static final class BatterySnapshot {
        public final Integer percent;
        public final boolean charging;

        public BatterySnapshot(Integer percent, boolean charging) {
            this.percent = percent;
            this.charging = charging;
        }
    }

    public static final class AppSegment {
        public final long startUtcMs;
        public long endUtcMs;
        public final String appName;

        public AppSegment(long startUtcMs, long endUtcMs, String appName) {
            this.startUtcMs = startUtcMs;
            this.endUtcMs = endUtcMs;
            this.appName = appName;
        }
    }

    public static final class UsageSnapshot {
        public final String currentApp;
        public final boolean idle;
        public final List<AppSegment> todaySegments;

        public UsageSnapshot(String currentApp, boolean idle, List<AppSegment> todaySegments) {
            this.currentApp = currentApp;
            this.idle = idle;
            this.todaySegments = todaySegments;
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

    public static UsageSnapshot collectTodayUsage(Context context) {
        long nowMs = System.currentTimeMillis();
        boolean activeScreen = isScreenInteractiveUnlocked(context);
        if (!hasUsageStatsPermission(context)) {
            return new UsageSnapshot(activeScreen ? "手机使用中" : "锁屏待机", !activeScreen, new ArrayList<>());
        }

        UsageStatsManager usm = (UsageStatsManager) context.getSystemService(Context.USAGE_STATS_SERVICE);
        if (usm == null) {
            return new UsageSnapshot(activeScreen ? "手机使用中" : "锁屏待机", !activeScreen, new ArrayList<>());
        }

        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.HOUR_OF_DAY, 0);
        cal.set(Calendar.MINUTE, 0);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        long midnightMs = cal.getTimeInMillis();

        UsageEvents events = usm.queryEvents(midnightMs, nowMs);
        if (events == null) {
            return new UsageSnapshot(activeScreen ? "手机使用中" : "锁屏待机", !activeScreen, new ArrayList<>());
        }
        PackageManager pm = context.getPackageManager();
        Map<String, String> labelCache = new HashMap<>();

        List<AppSegment> raw = new ArrayList<>();
        String openPkg = null;
        long openStart = 0L;
        String lastForegroundApp = null;

        UsageEvents.Event ev = new UsageEvents.Event();
        while (events.hasNextEvent()) {
            events.getNextEvent(ev);
            int type = ev.getEventType();
            String pkg = ev.getPackageName();
            long ts = ev.getTimeStamp();

            if (type == UsageEvents.Event.ACTIVITY_RESUMED) {
                if (openPkg != null && ts > openStart) {
                    String label = resolveAppLabel(pm, labelCache, openPkg);
                    if (label != null) {
                        raw.add(new AppSegment(openStart, ts, label));
                    }
                }
                openPkg = pkg;
                openStart = ts;
                String lbl = resolveAppLabel(pm, labelCache, pkg);
                if (lbl != null) {
                    lastForegroundApp = lbl;
                }
            } else if (type == UsageEvents.Event.ACTIVITY_PAUSED
                    || type == UsageEvents.Event.SCREEN_NON_INTERACTIVE
                    || type == UsageEvents.Event.KEYGUARD_SHOWN) {
                if (openPkg != null && (type != UsageEvents.Event.ACTIVITY_PAUSED || openPkg.equals(pkg))) {
                    if (ts > openStart) {
                        String label = resolveAppLabel(pm, labelCache, openPkg);
                        if (label != null) {
                            raw.add(new AppSegment(openStart, ts, label));
                        }
                    }
                    openPkg = null;
                    openStart = 0L;
                }
            }
        }

        if (activeScreen && openPkg != null && nowMs > openStart) {
            String label = resolveAppLabel(pm, labelCache, openPkg);
            if (label != null) {
                raw.add(new AppSegment(openStart, nowMs, label));
                lastForegroundApp = label;
            }
        }

        List<AppSegment> merged = new ArrayList<>();
        for (AppSegment seg : raw) {
            long dur = seg.endUtcMs - seg.startUtcMs;
            if (dur < MIN_SEGMENT_MS) continue;
            if (!merged.isEmpty()) {
                AppSegment prev = merged.get(merged.size() - 1);
                if (prev.appName.equals(seg.appName) && seg.startUtcMs - prev.endUtcMs <= MERGE_GAP_MS) {
                    prev.endUtcMs = Math.max(prev.endUtcMs, seg.endUtcMs);
                    continue;
                }
            }
            merged.add(seg);
        }

        String currentApp = activeScreen
                ? (lastForegroundApp != null ? lastForegroundApp : "手机使用中")
                : "锁屏待机";
        return new UsageSnapshot(currentApp, !activeScreen, merged);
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
