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

import java.util.ArrayList;
import java.util.List;

public final class MainActivity extends AppCompatActivity {
    private Prefs prefs;
    private TextView tvStatus;
    private TextView tvLastSync;
    private TextView tvPermStatus;
    private Button btnToggleService;
    private EditText etCloudUrl;
    private EditText etDeviceName;
    private EditText etDeviceId;
    private EditText etToken;
    private CheckBox cbLocation;
    private BroadcastReceiver statusReceiver;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = new Prefs(this);

        tvStatus = findViewById(R.id.tvStatus);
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

        etCloudUrl.setText(prefs.getCloudUrl());
        etDeviceName.setText(prefs.getDeviceName());
        etDeviceId.setText(prefs.getDeviceId());
        etToken.setText(prefs.getToken());
        cbLocation.setChecked(prefs.isLocationEnabled());

        btnSaveConfig.setOnClickListener(v -> {
            saveFields();
            Toast.makeText(this, "已保存配置", Toast.LENGTH_SHORT).show();
        });

        btnToggleService.setOnClickListener(v -> {
            saveFields();
            if (KomaMonitorService.isRunning) {
                prefs.setServiceEnabled(false);
                stopService(new Intent(this, KomaMonitorService.class));
                refreshUi();
            } else {
                if (prefs.getToken().isEmpty()) {
                    Toast.makeText(this, "请先填入写入 Token（INGEST_TOKEN）", Toast.LENGTH_SHORT).show();
                    return;
                }
                prefs.setServiceEnabled(true);
                startMonitorService(false);
                refreshUi();
            }
        });

        btnSyncNow.setOnClickListener(v -> {
            saveFields();
            if (prefs.getToken().isEmpty()) {
                Toast.makeText(this, "请先填入写入 Token（INGEST_TOKEN）", Toast.LENGTH_SHORT).show();
                return;
            }
            prefs.setServiceEnabled(true);
            startMonitorService(true);
            Toast.makeText(this, "已触发同步", Toast.LENGTH_SHORT).show();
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

    private void saveFields() {
        prefs.saveConfig(
                etCloudUrl.getText().toString(),
                etDeviceName.getText().toString(),
                etDeviceId.getText().toString(),
                etToken.getText().toString(),
                cbLocation.isChecked()
        );
    }

    private void startMonitorService(boolean syncNow) {
        Intent svc = new Intent(this, KomaMonitorService.class);
        if (syncNow) svc.setAction(KomaMonitorService.ACTION_SYNC_NOW);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svc);
        } else {
            startService(svc);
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
        refreshUi();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (statusReceiver != null) {
            unregisterReceiver(statusReceiver);
        }
    }

    private void refreshUi() {
        boolean running = KomaMonitorService.isRunning;
        tvStatus.setText(running ? "状态：正在后台监控与同步" : "状态：未启动");
        btnToggleService.setText(running ? "停止后台监控" : "启动后台监控");
        tvLastSync.setText("最近同步：" + prefs.getLastSyncText());

        boolean hasUsage = UsageCollector.hasUsageStatsPermission(this);
        boolean hasBattery = UsageCollector.isIgnoringBatteryOptimizations(this);
        boolean hasLoc = checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        tvPermStatus.setText(
                "应用记录：" + (hasUsage ? "已授权" : "未授权（必须）")
                        + "  ·  后台防杀：" + (hasBattery ? "已加入白名单" : "未设置")
                        + "  ·  定位：" + (hasLoc ? "已授权" : "未授权")
        );
    }
}
