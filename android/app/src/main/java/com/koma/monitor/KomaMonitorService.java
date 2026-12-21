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
    private final java.util.concurrent.atomic.AtomicBoolean uploading = new java.util.concurrent.atomic.AtomicBoolean();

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
        if (!prefs.isServiceEnabled() || prefs.getToken().isEmpty()) {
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
        collect(this, locationAreaResolver, includeLocation, unlock);
        if (uploading.compareAndSet(false, true) && !uploader.isShutdown()) {
            uploader.execute(() -> {
                try {
                    syncNetwork(this);
                } finally {
                    uploading.set(false);
                }
            });
        }
    }

    // Serialize service and job scans only. Never wait for HTTP while holding this lock.
    static synchronized void collect(Context context, LocationAreaResolver resolver,
                                     boolean includeLocation, Long unlock) {
        Prefs prefs = new Prefs(context);
        if (!prefs.isServiceEnabled() || Thread.currentThread().isInterrupted()) return;
        try {
            long now = System.currentTimeMillis();
            KomaStore store = KomaStore.get(context);
            long from = store.scanFrom(now);
            java.util.List<ActivityRebuilder.RawEvent> events;
            try {
                events = UsageCollector.collectRange(context, from, now);
            } catch (RuntimeException unavailable) {
                events = null;
            }
            // Android 8 has no KEYGUARD_HIDDEN. On newer versions USER_PRESENT
            // wakes the scanner, and the overlapping query supplies the exact time.
            Long fallback = events == null || Build.VERSION.SDK_INT < 28 ? unlock : null;
            store.persist(prefs, events, from, now, UsageCollector.isScreenInteractiveUnlocked(context),
                    UsageCollector.readBattery(context), fallback);
            recordAttempt(context, prefs, events == null ? "应用记录不可用，保留扫描进度" : "已保存到本地");
            if (includeLocation && prefs.isLocationEnabled()) {
                try {
                    Location loc = UsageCollector.readLastKnownLocation(context);
                    if (loc != null) store.location(prefs, loc, resolver.resolve(loc));
                } catch (Exception failure) {
                    recordAttempt(context, prefs, "位置记录失败，其他记录已保存");
                }
            }
        } catch (Exception failure) {
            android.util.Log.e("Koma", "Local collection failed", failure);
            recordAttempt(context, prefs, "本地采集失败，保留上次进度");
        }
    }

    static void syncNetwork(Context context) {
        Prefs prefs = new Prefs(context);
        if (!prefs.isServiceEnabled() || Thread.currentThread().isInterrupted()) return;
        try {
            int sent = UploadQueue.drain(context);
            if (sent > 0) recordAttempt(context, prefs, "已同步 " + sent + " 批记录");
        } catch (Exception failure) {
            recordAttempt(context, prefs, "待重试 · " + describeFailure(failure));
        }
    }
    private static String describeFailure(Exception e) {
        if (e instanceof CloudClient.UploadException) {
            CloudClient.UploadException failure = (CloudClient.UploadException) e;
            if (failure.dailyWriteLimitReached) return "云端今日写入额度已用完";
            if (failure.statusCode == 401) return "写入 Token 未通过验证";
            return "HTTP " + failure.statusCode;
        }
        if (e instanceof SocketTimeoutException) return "网络请求超时";
        if (e instanceof IOException) return "无法连接云端";
        return "处理记录时出错";
    }

    private static void recordAttempt(Context context, Prefs prefs, String text) {
        String time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM).format(new Date());
        prefs.setLastSyncText(time + " · " + text);
        context.sendBroadcast(new Intent(ACTION_STATUS_UPDATED).setPackage(context.getPackageName()));
    }

    private void notifyStatusChanged() {
        sendBroadcast(new Intent(ACTION_STATUS_UPDATED).setPackage(getPackageName()));
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "Koma 后台同步",
                    NotificationManager.IMPORTANCE_LOW
            );
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(
                this,
                0,
                openIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return builder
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
