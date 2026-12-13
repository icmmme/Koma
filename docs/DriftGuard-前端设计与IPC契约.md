# Koma 桌面 IPC 契约

[开发与维护](README.md) · [主界面交接](Koma-主界面设计交接.md)

## 窗口和前端入口

[Tauri 配置](../src-tauri/tauri.conf.json) 定义无边框主窗口 `main`。[App.tsx](../web/src/App.tsx) 挂载 `JournalView`。关闭主窗口会将它隐藏，采集进程继续运行。托盘菜单提供「打开主面板」「仅计时 15 分钟」和「退出 Koma」。

当前界面的页面结构和数据来源见 [主界面交接](Koma-主界面设计交接.md)。旧账本及浮窗相关命令仍在 Rust 注册表中。它们用于兼容早期功能，当前侧栏只列出「我的设备」「时间线」「身体状态」「数据保存」。

## 数据契约

维护命令时对照 [Rust 实现](../src-tauri/src/lib.rs)、[Tauri 调用封装](../web/src/api/tauri.ts)、[本机快照类型](../web/src/types/ledger.ts) 和 [多端监测类型](../web/src/types/monitor.ts)。

### 本机快照主要字段

```ts
export interface AppSnapshot {
  summary: DailySummaryDto;
  blocks: BuiltBlockDto[]; // attributions[].summary?: string | null
  plans: PlanDto[];        // 含可选 daily_target_ms?: number | null
  todos: TodoDto[];
  rule_cache: RuleCacheEntryDto[];
  outbound_logs: OutboundLogDto[];
  activities: ActivityBreakdownItemDto[];
  heatmap: HeatmapDayDto[];
  settings: PrivacySettingsDto; // 含 ai_descriptions_enabled、has_*_api_key、*_api_key_hint
  widget: WidgetStateDto;       // 含可选 darkroom_remaining_ms
}
```

### 后端事件推送

Windows 客户端收到 `ledger-updated` 后会按当前选中日期重新读取本机快照。[App.tsx](../web/src/App.tsx) 还会每 30 秒刷新一次本机快照。云端记录由 [JournalView.tsx](../web/src/journal/JournalView.tsx) 独立刷新。

## 已注册的桌面命令

| 类别 | Command | 主要入参 | 返回 | 说明 |
| --- | --- | --- | --- | --- |
| **账本读写** | `get_app_snapshot` | `{ date?: string \| null }` | `AppSnapshotDto` | 拉取指定日期（默认今天，`YYYY-MM-DD`）完整前端快照 |
| | `export_day_ledger` | `{ date?: string \| null, format }` | `string` | 直接基于当日快照导出 `"markdown"` 或 `"csv"` 文本 |
| | `add_todo` | `{ title, planId }` | `AppSnapshotDto` | 新增日常待办 |
| | `toggle_todo` | `{ todoId }` | `AppSnapshotDto` | 切换待办完成态 |
| | `add_plan` | `{ input }` | `AppSnapshotDto` | 新增长期目标与线索（支持可选 `daily_target_ms`） |
| | `update_plan` | `{ input }` | `AppSnapshotDto` | 编辑已有目标名称、线索与 `daily_target_ms` |
| | `delete_plan` | `{ planId }` | `AppSnapshotDto` | 删除目标并清理关联映射（保留已记录时长） |
| | `submit_correction` | `{ blockKey?, blockKeys?, planId }` | `AppSnapshotDto` | 写入用户手动修正并返回最新快照 |
| | `delete_block` | `{ blockKey, startUtcMs, endUtcMs }` | `AppSnapshotDto` | 彻底删除单段活动记录并同步扣减当日总时长 |
| | `blacklist_rule_cache` | `{ featureKey }` | `AppSnapshotDto` | 拉黑误学缓存规则 |
| | `save_privacy_settings` | `{ partial }` | `AppSnapshotDto` | 持久化归类方式、隐私排除、保留时长、空闲超时、开机自启与模型配置 |
| | `save_model_api_key` | `{ kind, apiKey }` | `AppSnapshotDto` | 通过 Windows DPAPI 加密保存或清除 `"text"` / `"vision"` 模型 API Key 或 `"cloud_sync"` 写入 Token（仅回传掩码提示） |
| | `open_data_folder` | — | `void` | 在系统文件管理器中打开本地数据目录 |
| | `purge_history_details_now` | — | `AppSnapshotDto` | 立即抹除历史窗口标题与原始事件明细（保留每日汇总与目标累计） |
| | `run_ai_classify_now` | `{ date?: string \| null }` | `AppSnapshotDto` | 立即对指定日期（默认今天）待归类时段执行一次 AI 补充归类并落库 |
| | `trigger_cloud_sync_now` | — | `CloudSyncResultDto` | 立即向已配置的云端 Worker 异步上报一次设备电量/心跳及今日脱敏活动明细 |
| | `fetch_cloud_monitor_bundle` | `{ date?: string \| null }` | `MonitorBundle` | 使用本机 DPAPI 加密凭证从已配置云端 Worker 拉取跨设备完整概览与当日明细 |
| | `set_darkroom_timer` | `{ minutes }` | `u64` | 开启或取消临时「仅计时」时段 |
| **窗口控制** | `open_main_panel` | — | `void` | 显示并聚焦主面板，必要时创建窗口 |
| | `set_widget_dock_mode` | `{ mode, width, height }` | `void` | 切换浮窗形态并重定位 |
| | `set_widget_always_on_top` | `{ enabled }` | `void` | 设置浮窗置顶状态 |
| | `resize_widget_window` | `{ width, height, anchorRight }` | `void` | 动态调整浮窗尺寸 |
| | `sync_widget_skin` | `{ skin, width, height }` | `void` | 同步浮窗尺寸状态 |
| | `start_widget_drag` | — | `void` | 触发浮窗原生窗口拖拽 |
| | `start_main_drag` | — | `void` | 触发主面板原生标题栏拖拽 |
| | `minimize_main_panel` | — | `void` | 最小化主面板 |
| | `toggle_maximize_main_panel` | — | `bool` | 切换主面板最大化并返回状态 |
| | `hide_main_panel` | — | `void` | 隐藏主面板窗口 |
| **版本更新** | `get_app_version` | — | `string` | 读取当前桌面端版本号 |
| | `check_for_update` | — | `UpdateInfoDto` | 检查 GitHub Releases 更新 |
| | `install_update` | — | `bool` | 下载并安装可用更新 |
