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

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

public final class KomaMonitorService extends Service {
    public static final String ACTION_SYNC_NOW = "com.koma.monitor.ACTION_SYNC_NOW";
    public static final String ACTION_STATUS_UPDATED = "com.koma.monitor.ACTION_STATUS_UPDATED";
    private static final String CHANNEL_ID = "koma_monitor_channel";
    private static final int NOTIF_ID = 101;

    public static volatile boolean isRunning = false;

    private ScheduledExecutorService scheduler;
    private BroadcastReceiver unlockReceiver;
    private final AtomicInteger tickCount = new AtomicInteger(0);

    @Override
    public void onCreate() {
        super.onCreate();
        isRunning = true;
        createChannel();
        Notification notif = buildNotification("正在后台记录手机活动与电量");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        unlockReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (Intent.ACTION_USER_PRESENT.equals(intent.getAction()) && scheduler != null) {
                    scheduler.execute(() -> syncOnce(true, "手机解锁"));
                }
            }
        };
        registerReceiver(unlockReceiver, new IntentFilter(Intent.ACTION_USER_PRESENT));

        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleWithFixedDelay(() -> {
            int n = tickCount.getAndIncrement();
            boolean syncActivity = (n % 5 == 0);
            syncOnce(syncActivity, null);
        }, 2, 60, TimeUnit.SECONDS);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_SYNC_NOW.equals(intent.getAction()) && scheduler != null) {
            scheduler.execute(() -> syncOnce(true, null));
        }
        return START_STICKY;
    }

    private void syncOnce(boolean includeActivity, String unlockLabel) {
        Prefs prefs = new Prefs(this);
        String url = prefs.getCloudUrl();
        String token = prefs.getToken();
        if (url.isEmpty() || token.isEmpty()) {
            updateStatus(prefs, "请先填写写入 Token");
            return;
        }
        try {
            UsageCollector.BatterySnapshot battery = UsageCollector.readBattery(this);
            UsageCollector.UsageSnapshot usage = UsageCollector.collectTodayUsage(this);
            CloudClient.postHeartbeat(
                    url,
                    token,
                    prefs.getDeviceId(),
                    prefs.getDeviceName(),
                    battery,
                    usage.currentApp,
                    usage.idle,
                    unlockLabel
            );

            String summary = "心跳成功 (" + usage.currentApp + ")";
            if (includeActivity) {
                Location loc = prefs.isLocationEnabled() ? UsageCollector.readLastKnownLocation(this) : null;
                int segCount = CloudClient.postActivity(
                        url,
                        token,
                        prefs.getDeviceId(),
                        prefs.getDeviceName(),
                        usage.todaySegments,
                        loc
                );
                summary = "已同步 " + segCount + " 条应用时段";
            }
            String clock = new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date());
            updateStatus(prefs, clock + " · " + summary);
        } catch (Exception e) {
            String clock = new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date());
            updateStatus(prefs, clock + " · 同步失败: " + e.getMessage());
        }
    }

    private void updateStatus(Prefs prefs, String text) {
        prefs.setLastSyncText(text);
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
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
