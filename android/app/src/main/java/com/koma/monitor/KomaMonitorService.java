package com.koma.monitor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;

import java.io.IOException;
import java.net.SocketTimeoutException;
import java.text.DateFormat;
import java.util.Date;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

public final class KomaMonitorService extends Service {
    public static final String ACTION_SYNC_NOW = "com.koma.monitor.ACTION_SYNC_NOW";
    public static final String ACTION_STATUS_UPDATED = "com.koma.monitor.ACTION_STATUS_UPDATED";
    private static final String CHANNEL_ID = "koma_monitor_channel";
    private static final int NOTIF_ID = 101;
    private static final long ACTIVITY_INTERVAL_MS = TimeUnit.MINUTES.toMillis(5);

    public static volatile boolean isRunning = false;

    private ScheduledExecutorService scheduler;
    private ScheduledFuture<?> periodicSync;
    private BroadcastReceiver unlockReceiver;
    private long nextActivitySyncAt;
    private LocationAreaResolver locationAreaResolver;
    private final ScheduledExecutorService uploader = Executors.newSingleThreadScheduledExecutor();
    private final java.util.concurrent.atomic.AtomicReference<SyncTarget> pendingUpload =
            new java.util.concurrent.atomic.AtomicReference<>();

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        Notification notif = buildNotification("正在后台记录手机活动与电量");
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        scheduler = Executors.newSingleThreadScheduledExecutor();
        locationAreaResolver = new LocationAreaResolver(this);
        RecoveryJob.schedule(this);
        unlockReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (Intent.ACTION_USER_PRESENT.equals(intent.getAction()) && scheduler != null) {
                    long when = System.currentTimeMillis();
                    scheduler.execute(() -> syncOnce(true, when));
                }
            }
        };
        registerReceiver(unlockReceiver, new IntentFilter(Intent.ACTION_USER_PRESENT));

        isRunning = true;
        notifyStatusChanged();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Prefs prefs = new Prefs(this);
        if (!prefs.active(prefs.target())) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        boolean syncNow = intent != null && ACTION_SYNC_NOW.equals(intent.getAction());
        if (periodicSync == null) {
            periodicSync = scheduler.scheduleWithFixedDelay(
                    () -> syncOnce(SystemClock.elapsedRealtime() >= nextActivitySyncAt, null),
                    syncNow ? 60 : 2, 60, TimeUnit.SECONDS
            );
        }
        if (syncNow) {
            scheduler.execute(() -> syncOnce(true, null));
        }
        return START_STICKY;
    }

    private void syncOnce(boolean includeLocation, Long unlock) {
        if (includeLocation) nextActivitySyncAt = SystemClock.elapsedRealtime() + ACTIVITY_INTERVAL_MS;
        Prefs prefs = new Prefs(this);
        SyncTarget target = prefs.target();
        collect(this, prefs, target, locationAreaResolver, includeLocation, unlock);
        // Coalesce waiting drains, but let a new target run immediately after an in-flight request.
        if (prefs.active(target) && pendingUpload.getAndSet(target) == null && !uploader.isShutdown()) {
            uploader.execute(() -> syncNetwork(this, prefs, pendingUpload.getAndSet(null)));
        }
    }

    // Serialize service and job scans only. Never wait for HTTP while holding this lock.
    static synchronized void collect(Context context, Prefs prefs, SyncTarget target, LocationAreaResolver resolver,
                                     boolean includeLocation, Long unlock) {
        if (!prefs.active(target)) return;
        try {
            KomaStore store = KomaStore.get(context);
            SyncTarget.Scan scan = store.scan(target, System.currentTimeMillis());
            java.util.List<ActivityRebuilder.RawEvent> events;
            try {
                events = scan.from > scan.now ? java.util.Collections.emptyList()
                        : UsageCollector.collectRange(context, scan.from, scan.now);
            } catch (RuntimeException unavailable) {
                events = null;
            }
            // Android 8 has no KEYGUARD_HIDDEN. On newer versions USER_PRESENT
            // wakes the scanner, and the overlapping query supplies the exact time.
            Long fallback = events == null || Build.VERSION.SDK_INT < 28 ? unlock : null;
            store.persist(prefs, target, events, scan, UsageCollector.isScreenInteractiveUnlocked(context),
                    UsageCollector.readBattery(context), fallback);
            recordAttempt(context, prefs, target, events == null ? "应用记录不可用，保留扫描进度" : "已保存到本地");
            if (includeLocation && target.locationEnabled && prefs.active(target)) {
                try {
                    Location loc = UsageCollector.readLastKnownLocation(context);
                    if (loc != null && scan.owns(loc.getTime())) {
                        store.location(prefs, target, scan, loc, resolver.resolve(loc));
                    }
                } catch (Exception failure) {
                    recordAttempt(context, prefs, target, "位置记录失败，其他记录已保存");
                }
            }
        } catch (Exception failure) {
            android.util.Log.e("Koma", "Local collection failed", failure);
            recordAttempt(context, prefs, target, "本地采集失败，保留上次进度");
        }
    }

    static void syncNetwork(Context context, Prefs prefs, SyncTarget target) {
        if (!prefs.active(target)) return;
        try {
            int sent = UploadQueue.drain(context, prefs, target);
            if (sent > 0) recordAttempt(context, prefs, target, "已同步 " + sent + " 批记录");
        } catch (Exception failure) {
            recordAttempt(context, prefs, target, "待重试 · " + describeFailure(failure));
        }
    }

    private static String describeFailure(Exception e) {
        if (e instanceof CloudClient.UploadException) {
            CloudClient.UploadException failure = (CloudClient.UploadException) e;
            if (failure.statusCode == 401) return "写入 Token 未通过验证";
            return failure.getMessage();
        }
        if (e instanceof SocketTimeoutException) return "网络请求超时";
        if (e instanceof IOException) return "无法连接云端";
        return "处理记录时出错";
    }

    private static void recordAttempt(Context context, Prefs prefs, SyncTarget target, String text) {
        if (!prefs.active(target)) return;
        String time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM).format(new Date());
        prefs.setLastSyncText(target, time + " · " + text);
        context.sendBroadcast(new Intent(ACTION_STATUS_UPDATED).setPackage(context.getPackageName()));
    }

    private void notifyStatusChanged() {
        sendBroadcast(new Intent(ACTION_STATUS_UPDATED).setPackage(getPackageName()));
    }

    private void createChannel() {
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Koma 后台同步",
                NotificationManager.IMPORTANCE_LOW
        );
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.createNotificationChannel(ch);
    }

    private Notification buildNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(
                this,
                0,
                openIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );
        return new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("Koma 手机伴侣")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_menu_recent_history)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }

    @Override
    public void onDestroy() {
        isRunning = false;
        uploader.shutdownNow();
        if (unlockReceiver != null) {
            unregisterReceiver(unlockReceiver);
        }
        if (scheduler != null) {
            scheduler.shutdownNow();
        }
        if (locationAreaResolver != null) {
            locationAreaResolver.close();
        }
        notifyStatusChanged();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
