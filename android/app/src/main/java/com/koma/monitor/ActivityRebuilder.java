package com.koma.monitor;

import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** UsageEvents wire values, kept independent of the Android SDK. */
public final class ActivityRebuilder {
    static final int RESUMED = 1, PAUSED = 2, INTERACTIVE = 15, SCREEN_OFF = 16,
            LOCKED = 17, UNLOCKED = 18, SHUTDOWN = 26, STARTUP = 27;
    static final long MIN_SEGMENT_MS = 5_000L, MERGE_GAP_MS = 10_000L;

    public static final class RawEvent {
        final long timestamp;
        final int type;
        final String pkg, label;

        public RawEvent(long timestamp, int type, String pkg, String label) {
            this.timestamp = timestamp;
            this.type = type;
            this.pkg = pkg == null ? "" : pkg;
            this.label = label;
        }
    }

    public static final class AppSegment {
        final long startUtcMs;
        long endUtcMs;
        final String packageName, appName;

        AppSegment(long start, long end, String pkg, String label) {
            startUtcMs = start;
            endUtcMs = end;
            packageName = pkg;
            appName = label;
        }
    }

    public static final class Result {
        final List<AppSegment> segments = new ArrayList<>();
        final List<Long> unlocks = new ArrayList<>();
        RawEvent open;
        private AppSegment previous;

        private void close(long from, long end, ZoneId zone) {
            RawEvent event = open;
            open = null;
            if (event == null || event.label == null || end - event.timestamp < MIN_SEGMENT_MS) return;
            // Filter before splitting so a short piece either side of midnight survives.
            long start = Math.max(from, event.timestamp);
            while (start < end) {
                long midnight = midnight(start, zone);
                long next = Instant.ofEpochMilli(start).atZone(zone).toLocalDate()
                        .plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli();
                long stop = Math.min(next, end);
                if (previous != null && previous.startUtcMs >= midnight
                        && previous.packageName.equals(event.pkg) && start - previous.endUtcMs <= MERGE_GAP_MS) {
                    previous.endUtcMs = stop;
                } else {
                    previous = new AppSegment(start, stop, event.pkg, event.label);
                    segments.add(previous);
                }
                start = stop;
            }
        }
    }

    static long midnight(long time, ZoneId zone) {
        return Instant.ofEpochMilli(time).atZone(zone).toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli();
    }

    public static Result rebuild(List<RawEvent> events, long fromMs, long toMs, boolean active) {
        ZoneId zone = ZoneId.systemDefault();
        Result result = new Result();
        Set<String> seen = new HashSet<>();
        long last = Long.MIN_VALUE;
        boolean locked = false, screenOff = false;
        RawEvent waiting = null;
        for (RawEvent e : events) {
            if (e.timestamp > toMs) break;
            if (last != e.timestamp) seen.clear();
            last = e.timestamp;
            if (!seen.add(e.type + ":" + e.pkg)) continue;
            switch (e.type) {
                case RESUMED:
                    if (result.open != null && result.open.pkg.equals(e.pkg)) break;
                    result.close(fromMs, last, zone);
                    if (!locked && !screenOff) result.open = e;
                    else waiting = e;
                    break;
                case PAUSED:
                    if (waiting != null && waiting.pkg.equals(e.pkg)) waiting = null;
                    if (result.open != null && result.open.pkg.equals(e.pkg)) result.close(fromMs, last, zone);
                    break;
                case LOCKED:
                case SCREEN_OFF:
                case SHUTDOWN:
                case STARTUP:
                    result.close(fromMs, last, zone);
                    result.previous = null;
                    waiting = null;
                    if (e.type == LOCKED) locked = true;
                    if (e.type == SCREEN_OFF) screenOff = true;
                    if (e.type == SHUTDOWN || e.type == STARTUP) locked = screenOff = false;
                    break;
                case INTERACTIVE:
                    screenOff = false;
                    break;
                case UNLOCKED:
                    locked = screenOff = false;
                    if (last >= fromMs && (result.unlocks.isEmpty()
                            || result.unlocks.get(result.unlocks.size() - 1) != last)) result.unlocks.add(last);
                    break;
            }
            // Some devices resume an activity just before dismissing the keyguard.
            if (!locked && !screenOff && waiting != null) {
                result.open = new RawEvent(last, RESUMED, waiting.pkg, waiting.label);
                waiting = null;
            }
        }
        RawEvent tail = result.open;
        if (active) result.close(fromMs, toMs, zone);
        result.open = active ? tail : null;
        return result;
    }
}