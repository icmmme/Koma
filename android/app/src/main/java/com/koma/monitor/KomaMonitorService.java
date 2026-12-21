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
    private UploadQueue uploadQueue;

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
        uploadQueue = new UploadQueue(this);
        unlockReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (Intent.ACTION_USER_PRESENT.equals(intent.getAction()) && scheduler != null) {
                    scheduler.execute(() -> syncOnce(true, "手机解锁"));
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
            scheduler.execute(() -> upload(this, locationAreaResolver, true, null, true));
        }
        return START_STICKY;
    }

    private void syncOnce(boolean includeActivity, String unlockLabel) {
        if (includeActivity) {
            nextActivitySyncAt = SystemClock.elapsedRealtime() + ACTIVITY_INTERVAL_MS;
        }
        upload(this, locationAreaResolver, includeActivity, unlockLabel, false);
    }

    static synchronized void upload(Context context, LocationAreaResolver locationAreaResolver,
                                    boolean includeActivity, String unlockLabel, boolean full) {
        if (Thread.currentThread().isInterrupted()) return;
        Prefs prefs = new Prefs(context);
        if (!prefs.isServiceEnabled()) return;
        String url = prefs.getCloudUrl();
        String token = prefs.getToken();
        if (url.isEmpty() || token.isEmpty()) {
            recordAttempt(context, prefs, "请先填写写入 Token");
            return;
        }
        String deviceId = prefs.getDeviceId();
        String deviceName = prefs.getDeviceName();
        String operation = "心跳";
        try {
            long collectedAt = System.currentTimeMillis();
            UploadQueue queue = new UploadQueue(context);
            queue.drain(url, token);
            UsageCollector.BatterySnapshot battery = UsageCollector.readBattery(context);
            UsageCollector.UsageSnapshot usage = UsageCollector.collectTodayUsage(context);
            try {
                CloudClient.postHeartbeat(url, token, deviceId, deviceName, battery, usage.currentApp, usage.idle, unlockLabel);
            } catch (Exception failure) {
                queue.enqueue("/api/heartbeat", UploadQueue.heartbeat(deviceId, deviceName, battery, usage.currentApp, usage.idle, unlockLabel));
                throw failure;
            }
            prefs.markHeartbeatSent(url, deviceId);

            String summary = "心跳已上报";
            if (includeActivity) {
                operation = "应用记录";
                Location loc = prefs.isLocationEnabled() ? UsageCollector.readLastKnownLocation(context) : null;
                long previous = prefs.getLastActivityUploadAt();
                // Replay recently closed and merged segments. Manual sync repairs the whole day.
                if (!full && previous > 0 && previous <= collectedAt) {
                    usage.todaySegments.removeIf(segment -> segment.endUtcMs < previous - 300_000L);
                }
                int segCount = usage.todaySegments.size();
                if (segCount > 0 || loc != null) {
                    try {
                        segCount = CloudClient.postActivity(
                            url,
                            token,
                            deviceId,
                            deviceName,
                            usage.todaySegments,
                            loc,
                            loc == null ? "" : locationAreaResolver.resolve(loc)
                        );
                    } catch (Exception failure) {
                        queue.enqueue("/api/activity", UploadQueue.activity(deviceId, deviceName, usage.todaySegments, loc, loc == null ? "" : locationAreaResolver.resolve(loc)));
                        throw failure;
                    }
                }
                if (segCount > 0) {
                    prefs.markActivitySent(url, deviceId, segCount, collectedAt);
                    summary = "已上报 " + segCount + " 条应用时段";
                } else if (!UsageCollector.hasUsageStatsPermission(context)) {
                    summary = "应用记录未授权" + (loc != null ? " · 位置已上报" : " · 心跳已上报");
                } else {
                    summary = loc != null ? "位置已上报 · 本轮暂无应用时段" : "心跳已上报 · 本轮暂无应用时段";
                }
            }
            recordAttempt(context, prefs, summary);
        } catch (Exception e) {
            recordAttempt(context, prefs, operation + "上报失败 · " + describeFailure(e));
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
