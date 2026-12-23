# Android 伴侣

Android 伴侣以前台服务采集手机活动，使用本地 SQLite v3 持久化，通过 Node Collector 同步。远程服务需使用 HTTPS，HTTP 仅限本机回环地址。采集进度与上传队列按服务地址和设备 ID 隔离。切换目标时需要重新填写密钥，原队列留在本机。

新库的 `collection_state` 仅保存目标、采集起点、扫描进度和清理时间。已有 v3 库原地沿用，v2 升级时保留旧记录，无法确定归属的 v1 和 v2 请求继续隔离。无需清除应用数据。最近心跳、应用上传和尝试结果仍按目标显示。上传失败时保留队列并累计重试次数，界面会提示 Token 验证失败、HTTP 状态码或网络错误。

当前目标的 `raw_events` 通常保留 14 天，已确认的 `activity_segments` 保留 30 天。尚未排队的解锁事件与未确认活动会继续保留。`outbox` 对普通心跳覆盖保留最新 1 条，活动、解锁和位置请求分别排队。

跨天增量补采首次覆盖 48 小时，后续覆盖 72 小时，并保留 5 分钟重叠。`RecoveryJob` 与 `AlarmManager` 提供兜底恢复，`BOOT_COMPLETED` 和 `MY_PACKAGE_REPLACED` 会重新注册恢复任务。

## 本地验证

在 `android/` 目录打开 PowerShell，设置 `JAVA_HOME` 指向 JDK 11。以下两组纯 Java 测试覆盖跨天重建、锁屏与解锁、目标隔离和配置切换，无需 Android SDK 或 Gradle。

```powershell
$out = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
$src = 'app\src\main\java\com\koma\monitor'
$test = 'app\src\test\java\com\koma\monitor'
New-Item -ItemType Directory -Path $out | Out-Null
try {
    & "$env:JAVA_HOME\bin\javac.exe" -encoding UTF-8 -d $out `
        "$src\ActivityRebuilder.java" "$src\SyncTarget.java" `
        "$test\ActivityRebuilderTest.java" "$test\SyncTargetTest.java"
    if ($LASTEXITCODE) { throw 'Java 编译失败' }
    foreach ($name in 'ActivityRebuilderTest', 'SyncTargetTest') {
        & "$env:JAVA_HOME\bin\java.exe" -cp $out "com.koma.monitor.$name"
        if ($LASTEXITCODE) { throw "$name 失败" }
    }
} finally {
    Remove-Item -Recurse -Force $out
}
```

安装 Android SDK 34 和 Gradle 7.6.4 后，使用 `gradle :app:assembleDebug` 构建调试 APK。依赖已缓存时可加 `--offline`。

要验证 SQLite 升级与重试，在测试设备上让旧版离线积压几条记录，再用相同签名的调试包覆盖安装，保留应用数据。

```powershell
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

打开应用，查看待同步与隔离批次。切换到另一目标后，原队列应计入隔离批次。切回原目标，用无效 Token 同步应提示验证失败；恢复有效 Token 并立即同步后，待同步批次应减少，最近心跳和上传时间应随成功请求更新。可在 Android Studio 的 Database Inspector 中查看 `koma_upload_queue.db`，确认旧 v3 库保留原列，全新安装的 `collection_state` 只有 `target_key`、`since_ms`、`last_scanned_ms` 和 `cleaned_ms`。
