# Koma 桌面 IPC 契约

[开发与维护](README.md) · [主界面交接](Koma-主界面设计交接.md)

## 窗口和前端入口

[Tauri 配置](../src-tauri/tauri.conf.json) 定义无边框主窗口 `main`。[App.tsx](../web/src/App.tsx) 挂载 `JournalView`。后台进程管理托盘、采集、存储、同步和更新。打开主面板时才创建界面进程，关闭窗口会结束界面进程。托盘菜单提供「打开主面板」「仅计时 15 分钟」和「退出 Koma」。退出 Koma 会停止采集并关闭面板。

本机日视图直接读取活动片段。新数据库只初始化原始事件、活动片段、采集检查点和迁移版本表。升级时保留已有计划和 AI 归属数据，桌面端不再读取或上传这些字段。保留期到期后删除过期的原始事件，清除已完整过期的活动片段标题，保留时长。保留天数设为 0 可关闭自动清理。

## 数据契约

[界面进程](../src-tauri/src/panel.rs) 通过父子进程的匿名管道向后台请求数据，窗口操作在界面进程内完成。维护命令时对照 [数据调用](../web/src/api/bridge.ts)、[窗口和更新调用](../web/src/api/tauri.ts)、[本机日视图类型](../web/src/types/journal.ts) 和 [多端监测类型](../web/src/types/monitor.ts)。

### 本机日视图

`get_journal_day` 返回 `LocalJournalDay`。`segments` 包含当天已记录和仍在进行的活动，以本机时区的零点为界，含起点、不含终点。`current` 表示当前活动。`first_date` 和 `last_date` 覆盖完整记录范围。

`get_journal_status` 返回 `JournalStatus`。`collector` 提供采集状态、最近采样和写入时间。`settings` 提供采集隐私、保留期和云端同步配置。

### 刷新时机

Windows 客户端在页面可见期间每 30 秒刷新本机状态，页面恢复可见时立即刷新。本机模式同时读取所选日期的活动。连接服务后每 60 秒刷新云端记录。读取失败时优先显示同一来源、同一日期的上次结果，没有缓存时读取本机日视图。

## 已注册的桌面命令

| 类别 | Command | 主要入参 | 返回 | 说明 |
| --- | --- | --- | --- | --- |
| **日视图** | `get_journal_status` | — | `JournalStatus` | 读取采集状态和设置 |
| | `get_journal_day` | `{ date?: string \| null }` | `LocalJournalDay` | 读取指定日期的时间片、当前活动和日期范围，默认今天 |
| **设置与数据** | `save_privacy_settings` | `{ partial }` | `PrivacySettingsDto` | 更新黑名单、保留期、启动项和云端同步配置 |
| | `open_data_folder` | — | `void` | 在系统文件管理器中打开本地数据目录 |
| | `trigger_cloud_sync_now` | — | `CloudSyncResultDto` | 向已启用的同步服务上报设备心跳、电量与待传记录 |
| | `fetch_cloud_monitor_bundle` | `{ date?: string \| null }` | `MonitorDayDto` | 使用本机 DPAPI 加密凭证读取云端日视图，包含统计和明细 |
| **窗口控制** | `start_main_drag` | — | `void` | 触发主面板原生标题栏拖拽 |
| | `minimize_main_panel` | — | `void` | 最小化主面板 |
| | `toggle_maximize_main_panel` | — | `bool` | 切换主面板最大化并返回状态 |
| | `close_main_panel` | — | `void` | 结束面板进程，保留后台记录和同步 |
| **版本更新** | `get_app_version` | — | `string` | 读取当前桌面端版本号 |
| | `check_for_update` | — | `UpdateInfoDto` | 检查 GitHub Releases 更新 |
| | `install_update` | — | `bool` | 下载并安装可用更新 |
