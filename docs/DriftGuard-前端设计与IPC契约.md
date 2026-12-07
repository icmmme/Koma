# Koma 前端设计与 IPC 契约（原 DriftGuard）

本文档已按当前 **Koma v0.2.0 + V4 桌面端界面** 对齐更新，记录窗口生命周期、V4 界面视觉/交互规范、Tauri 事件推送以及 `src-tauri/src/lib.rs` 实际注册的前后端契约。

---

## 1. 视觉与交互原则

- **克制冷静的个人时间账本（Things 3 × Linear 取向）**：只呈现真实记录、归属依据与时间分布，不做效率打分、红色催促或重型仪表盘卡片墙。
- **状态清晰可读**：用 `8px` 实心圆点代表已入账分类、虚线琥珀圆环代表待归类、「暂定」标签区分词面/模型初步判断；所有时长统一使用等宽数字（`font-variant-numeric: tabular-nums`）。
- **前端零算账**：React 端不做按天汇总、跨午夜拆分、混合块切分或防摸鱼结算，核心统计与明细直接消费 Rust 端传回的 `AppSnapshotDto`。
- **防误触键盘流**：数字快捷键（`1`–`9`）仅在焦点处于当前已展开片段或时间轴选中块及其操作区内时才生效；离开当前行后按数字键绝不误改旧账。

---

## 2. 窗口架构与生命周期（Tauri 2 + WebView2）

| 窗口 | 生命周期 | 尺寸与形态 | 职责 |
| --- | --- | --- | --- |
| **常驻浮窗** (`widget`, `index.html?window=widget`) | 随应用常驻，始终置顶，全屏应用自动隐身 | 无边框透明窗口；默认 `top_island`（`360×124px` 预留展开空间）或 `free` 桌面摆件，全表面可拖拽持久化坐标 | 渲染纯观测浮窗 `KomaGlanceWidget`，呈现当前归属/临时「仅计时」倒计时、今日总览与双击打开主面板 |
| **主面板** (`main`, `index.html?window=main`) | 按需创建，关闭/隐藏释放占用 | **无边框窗口**（`decorations(false)`，默认 `1140×760px`，最小 `840×580px`），自带 `.koma-titlebar` 拖拽与最小化/最大化/关闭 | 承载 Koma V4 主面板全部视图（`今天`、`计划与规则`、`偏好设置`） |

- 自身进程跳过：`dg-win` 自动忽略 Koma 自身 PID 窗口，切回浮窗或主面板不会打断原有时间记录。

---

## 3. Koma V4 前端界面结构（`web/src/v4/`）

### 3.1 左侧栏 + 主画布响应骨架与全局浮层（`KomaOverlays.tsx`）
- **宽屏（`> 820px`）**：固定 `232px` 侧栏 + 居中最大 `700px` 呼吸主画布，支持 **浅色 (`paper`)** 与 **暗色 (`dark`)** 切换。
- **窄屏 / 桌面分屏（`≤ 820px`）**：侧栏自动收起为左滑抽屉（`☰` 呼出），标题栏不挤压换行。
- **侧栏「目标账目」直接管理**：标题旁提供 `+` 按钮直开 `PlanEditorDialog` 新建目标（支持选填「每日参考投入（分钟）」`daily_target_ms`）；设置每日参考投入后，目标项左侧 `.ring-icon` 呈现当日完成进度环，目标视图副标题展示克制的「今日目标」参考提示；悬停渐显 `⋯`（替换右侧时长显示，零布局抖动）或右键触发 `ActionMenu`，支持编辑（`update_plan`）与删除（`delete_plan`，经 `ConfirmDialog` 确认且保留已记录时长）。
- **侧栏底部常驻状态**：实时显示「记录中 / 仅计时」状态，点击「切换为仅计时」（或按 `P`）直接调用 `set_darkroom_timer(15 / 0)`。

### 3.2 主面板三大板块
1. **今天（`TodayLedgerView`）**
   - **历史日期切换与导出**：顶栏内置日期步进器（前一天 / 后一天 / 回到今天）与近 7 天快捷日期胶囊，联动 `get_app_snapshot(date)` 浏览任意历史单日账本；右上角提供 `导出` 菜单（`export_day_ledger`），支持导出或复制当日 Markdown 日报与 CSV 明细。
   - 顶部分段切换 **清单 / 时间轴（`V`）**，支持按「今天 / 待归类 / 已入账明细 / 各长期目标 / 仅计时」过滤视图；选中具体目标时右上角提供 `⋯` 管理菜单。
   - **当日索引**（清单态展示）：可折叠，含真实时刻比例带（空白处诚实代表无记录时段）与上/下午跳转列表。
   - **行内渐进展开、AI 条目描述与快捷操作**：当片段存在 AI 生成的一句话摘要（`AttributionDto.summary`）时，在泛化标题与展开抽屉中优先展示；清单条目悬停轻显 `⋯` 与删除图标，清单行与时间轴色块均支持右键弹出 `ActionMenu` 快速归类或删除；展开抽屉内首屏置顶主操作与 `Del` 快捷删除；删除操作统一经居中 `ConfirmDialog`（`Enter` 确认 / `Esc` 取消）执行 `delete_block`；改账与操作反馈以**底部居中非遮挡浮条（`.toast`）**呈现（改账支持 `Ctrl+Z` / `Z` 撤回）。
2. **计划与规则（`RulesView`）**：展示长期目标（含可选每日参考投入）及其仓库/域名/关键词线索，复用 `PlanEditorDialog` 与 `ActionMenu` 进行新建/编辑/删除，以及生效中的 `rule_cache` 一键拉黑（`blacklist_rule_cache`）。
3. **偏好设置（`PrivacyView`）**：采用克制自然中文文案，分为 4 个主分区与 1 个默认折叠区：
   - **AI 整理与模型**：默认 `local_only`（「仅用本地规则」），可切换为「规则 + AI 补充」（`text_only` / `allow_screenshots`）；提供 Ollama 本地模型一键预设、文本/视觉模型地址与模型名配置、基于 Windows DPAPI 加密存储的 API Key 录入/清除（前端仅显示 `****xxxx` 掩码提示，永不落盘明文）、`AI 生成条目描述`（`ai_descriptions_enabled`）开关，以及 `立即整理待归类`（`run_ai_classify_now`）触发按钮。
   - **隐私与记录保留**：维护「隐藏内容的应用」（进程黑名单，行内防重校验不顶掉撤销条）与敏感标题关键词，以及 `明细保留时长`（`retention_days`）选择。
   - **桌面浮窗**：切换 3 种桌面浮窗形态（顶部灵动岛 / 桌面小块 / 仅快捷键呼出）并说明 `Alt + D` 快捷键。
   - **关于与更新**：展示当前版本号与 Tauri 自动更新检查/安装控制。
   - **AI 调用记录（默认折叠）**：展开后按当日 `outbound_logs` 查看每次模型调用的脱敏摘要、token 与估算费用。

---

## 4. 前后端实际 IPC 契约（同步自 `src-tauri/src/lib.rs` & `web/src/types/ledger.ts`）

> 说明：当前 Rust 与 TypeScript DTO 采用同构手写契约（`AppSnapshot` / `AppSnapshotDto`），后续阶段可按架构规范引入 `ts-rs` 或 `tauri-specta` 自动生成。

### 4.1 核心聚合快照模型与关键扩展字段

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

### 4.2 后端事件推送（Tauri v2 Event）

- **`ledger-updated`**：所有写账、目标/待办变更、设置/密钥保存、暗房计时切换以及定时/手动 AI 归类完成后，Rust 端均会发送 `app.emit("ledger-updated", ())`。前端通过零依赖封装 `tauriListen("ledger-updated", ...)` 立即按当前 `selectedDate` 刷新快照，后台兜底轮询周期放宽至 `30s`。

### 4.3 已注册的全部 31 个 Tauri Commands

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
| **窗口控制** | `open_main_panel` | — | `void` | 按需创建并聚焦无边框主面板 |
| | `set_widget_dock_mode` | `{ mode, width, height }` | `void` | 切换浮窗形态并重定位 |
| | `set_widget_always_on_top` | `{ enabled }` | `void` | 设置浮窗置顶状态 |
| | `resize_widget_window` | `{ width, height, anchorRight }` | `void` | 动态调整浮窗尺寸 |
| | `sync_widget_skin` | `{ skin, width, height }` | `void` | 同步浮窗尺寸状态 |
| | `start_widget_drag` | — | `void` | 触发浮窗原生窗口拖拽 |
| | `start_main_drag` | — | `void` | 触发主面板原生标题栏拖拽 |
| | `minimize_main_panel` | — | `void` | 最小化主面板 |
| | `toggle_maximize_main_panel` | — | `bool` | 切换主面板最大化并返回状态 |
| | `hide_main_panel` | — | `void` | 隐藏/关闭主面板窗口 |
| **版本更新** | `get_app_version` | — | `string` | 读取当前桌面端版本号 |
| | `check_for_update` | — | `UpdateInfoDto` | 检查 GitHub Releases 更新 |
| | `install_update` | — | `bool` | 下载并安装可用更新 |
