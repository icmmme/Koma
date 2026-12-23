package com.koma.monitor;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;

import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;

public final class MainActivity extends AppCompatActivity {
    private Prefs prefs;
    private TextView tvStatus;
    private TextView tvLastHeartbeat;
    private TextView tvLastActivityUpload;
    private TextView tvLastSync;
    private TextView tvPermStatus;
    private Button btnToggleService;
    private EditText etCloudUrl;
    private EditText etDeviceName;
    private EditText etDeviceId;
    private EditText etToken;
    private CheckBox cbLocation;
    private BroadcastReceiver statusReceiver;
    private boolean startFailed;
    private int statusRevision;
    private final java.util.concurrent.ExecutorService statusReader =
            java.util.concurrent.Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = new Prefs(this);
        RecoveryJob.schedule(this);

        tvStatus = findViewById(R.id.tvStatus);
        tvLastHeartbeat = findViewById(R.id.tvLastHeartbeat);
        tvLastActivityUpload = findViewById(R.id.tvLastActivityUpload);
        tvLastSync = findViewById(R.id.tvLastSync);
        tvPermStatus = findViewById(R.id.tvPermStatus);
        btnToggleService = findViewById(R.id.btnToggleService);
        Button btnSyncNow = findViewById(R.id.btnSyncNow);
        Button btnGrantUsage = findViewById(R.id.btnGrantUsage);
        Button btnGrantBattery = findViewById(R.id.btnGrantBattery);
        Button btnGrantLocation = findViewById(R.id.btnGrantLocation);
        Button btnSaveConfig = findViewById(R.id.btnSaveConfig);

        etCloudUrl = findViewById(R.id.etCloudUrl);
        etDeviceName = findViewById(R.id.etDeviceName);
        etDeviceId = findViewById(R.id.etDeviceId);
        etToken = findViewById(R.id.etToken);
        cbLocation = findViewById(R.id.cbLocation);

        showTarget(prefs.target());

        btnSaveConfig.setOnClickListener(v -> {
            SyncTarget previous = prefs.target();
            SyncTarget saved = saveFields();
            if (saved == null) return;
            if (!previous.key.equals(saved.key) && saved.since > 0) {
                Toast.makeText(this, "已切换目标，旧记录保留在原队列。仅采集切换后的新记录", Toast.LENGTH_LONG).show();
            } else {
                Toast.makeText(this, "已保存配置", Toast.LENGTH_SHORT).show();
            }
            if (prefs.active(saved) && !KomaMonitorService.isRunning) startMonitorService(false);
            refreshUi();
        });

        btnToggleService.setOnClickListener(v -> {
            if (prefs.isServiceEnabled()) {
                prefs.setServiceEnabled(false);
                RecoveryJob.cancel(this);
                stopService(new Intent(this, KomaMonitorService.class));
                startFailed = false;
            } else {
                if (!saveForSync()) return;
                prefs.setServiceEnabled(true);
                startMonitorService(false);
            }
            refreshUi();
        });

        btnSyncNow.setOnClickListener(v -> {
            if (!saveForSync()) return;
            prefs.setServiceEnabled(true);
            if (startMonitorService(true)) {
                Toast.makeText(this, "已触发同步", Toast.LENGTH_SHORT).show();
            }
            refreshUi();
        });

        btnGrantUsage.setOnClickListener(v ->
                startActivity(new Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)));

        btnGrantBattery.setOnClickListener(v -> {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + getPackageName()));
            startActivity(i);
        });

        btnGrantLocation.setOnClickListener(v -> requestRuntimePermissions());

        statusReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                refreshUi();
            }
        };
    }

    private void showTarget(SyncTarget target) {
        etCloudUrl.setText(target.url);
        etDeviceName.setText(target.name);
        etDeviceId.setText(target.device);
        etToken.setText("");
        etToken.setHint(target.token.isEmpty() ? "粘贴 INGEST_TOKEN" : "已保存，同一目标留空沿用");
        cbLocation.setChecked(target.locationEnabled);
    }

    private SyncTarget saveFields() {
        try {
            SyncTarget saved = prefs.saveConfig(etCloudUrl.getText().toString(), etDeviceName.getText().toString(),
                    etDeviceId.getText().toString(), etToken.getText().toString(), cbLocation.isChecked());
            showTarget(saved);
            return saved;
        } catch (IllegalArgumentException | IllegalStateException invalid) {
            Toast.makeText(this, invalid.getMessage(), Toast.LENGTH_LONG).show();
            return null;
        }
    }

    private boolean saveForSync() {
        SyncTarget saved = saveFields();
        if (saved == null) return false;
        if (!saved.token.isEmpty()) return true;
        etToken.setError("请先填入写入 Token（INGEST_TOKEN）");
        etToken.requestFocus();
        return false;
    }

    private boolean startMonitorService(boolean syncNow) {
        RecoveryJob.schedule(this);
        Intent svc = new Intent(this, KomaMonitorService.class);
        if (syncNow) svc.setAction(KomaMonitorService.ACTION_SYNC_NOW);
        try {
            startForegroundService(svc);
            startFailed = false;
            return true;
        } catch (IllegalStateException | SecurityException e) {
            startFailed = true;
            return false;
        }
    }

    private void requestRuntimePermissions() {
        List<String> list = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            list.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            list.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            list.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (list.isEmpty()) {
            Toast.makeText(this, "通知与定位权限均已就绪", Toast.LENGTH_SHORT).show();
        } else {
            requestPermissions(list.toArray(new String[0]), 200);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(statusReceiver, new IntentFilter(KomaMonitorService.ACTION_STATUS_UPDATED), Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(statusReceiver, new IntentFilter(KomaMonitorService.ACTION_STATUS_UPDATED));
        }
        if (prefs.active(prefs.target()) && !KomaMonitorService.isRunning) {
            startMonitorService(false);
        }
        refreshUi();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (statusReceiver != null) {
            unregisterReceiver(statusReceiver);
        }
    }

    @Override protected void onDestroy() {
        statusReader.shutdownNow();
        super.onDestroy();
    }

    private void refreshUi() {
        int revision = ++statusRevision;
        SyncTarget target = prefs.target();
        boolean enabled = prefs.isServiceEnabled();
        boolean running = KomaMonitorService.isRunning;
        String serviceStatus = "已关闭";
        if (target.urlError != null) {
            serviceStatus = "同步已暂停，" + target.urlError;
        } else if (enabled) {
            if (target.token.isEmpty()) {
                serviceStatus = "待配置当前目标的写入 Token";
            } else if (running) {
                serviceStatus = "正在后台监控";
            } else if (startFailed) {
                serviceStatus = "启动失败，可点击「立即同步一次」重试";
            } else {
                serviceStatus = "已启用，服务暂未运行";
            }
        }
        String status = "采集服务：" + serviceStatus + "\n当前目标：" + target.url + " · " + target.device;
        tvStatus.setText(status);
        statusReader.execute(() -> {
            try {
                KomaStore store = KomaStore.get(this);
                int count = store.size(target.key);
                int other = store.otherPending(target.key);
                runOnUiThread(() -> {
                    if (isDestroyed() || revision != statusRevision) return;
                    tvStatus.setText(status + "\n此目标待同步 " + count + " 批"
                            + (other == 0 ? "" : " · 已隔离其他或未知目标 " + other + " 批"));
                });
            } catch (android.database.SQLException failure) {
                android.util.Log.e("Koma", "Cannot read queue size", failure);
            }
        });
        btnToggleService.setText(enabled ? "停止后台监控" : "启动后台监控");
        tvLastHeartbeat.setText("最近心跳：" + uploadTime(prefs.getLastHeartbeatAt()));
        long activityAt = prefs.getLastActivityUploadAt();
        String activityText = uploadTime(activityAt);
        if (activityAt > 0) {
            activityText += " · " + prefs.getLastActivityUploadCount() + " 条时段";
        }
        tvLastActivityUpload.setText("最近一批应用记录：" + activityText);
        tvLastSync.setText("最近尝试：" + prefs.getLastSyncText());

        boolean hasUsage = UsageCollector.hasUsageStatsPermission(this);
        boolean hasBattery = UsageCollector.isIgnoringBatteryOptimizations(this);
        boolean hasLoc = checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        tvPermStatus.setText(
                "应用记录：" + (hasUsage ? "已授权" : "未授权（必须）")
                        + "  ·  后台防杀：" + (hasBattery ? "已加入白名单" : "未设置")
                        + "  ·  定位：" + (hasLoc ? "已授权" : "未授权")
        );
    }

    private String uploadTime(long timestamp) {
        if (timestamp <= 0) return "暂无确认时间";
        return DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM)
                .format(new Date(timestamp));
    }
}
