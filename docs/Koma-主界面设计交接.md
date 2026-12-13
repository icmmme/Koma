# Koma 主界面交接

[开发与维护](README.md) · [桌面 IPC 契约](DriftGuard-前端设计与IPC契约.md)

## 页面和代码

[App.tsx](../web/src/App.tsx) 管理侧栏、当前日期和窗口外壳。[JournalView.tsx](../web/src/journal/JournalView.tsx) 负责选择数据来源、保留设备筛选并切换下列页面。默认进入「我的设备」，`?view=monitor` 和旧链接 `?view=ledger` 都进入「时间线」。

| 页面 | 主要行为 | 实现 |
| --- | --- | --- |
| 我的设备 | 点击设备卡片在首页筛选，再次点击取消。「查看设备时间线」带着当前设备和日期打开时间线。 | [JournalOverview.tsx](../web/src/journal/JournalOverview.tsx) · [overview.css](../web/src/journal/overview.css) |
| 时间线 | 点击设备或小时查看明细。可切换空闲记录、展开应用用时排行和导出 CSV。 | [JournalView.tsx](../web/src/journal/JournalView.tsx) · [journal.css](../web/src/journal/journal.css) |
| 身体状态 | 汇总当日活动、睡眠和最近测量。分时步数图显示有记录的时段数，缺少采样时显示空状态。 | [JournalHealth.tsx](../web/src/journal/JournalHealth.tsx) |
| 数据保存 | 展示记录范围和监测服务。Windows 端还可配置同步、隐私排除、开机自启和版本更新。 | [JournalDataPanel.tsx](../web/src/journal/JournalDataPanel.tsx) |

页面共用的纸页配色定义在 `journal.css` 的 `.journal-frame`。截图见 [我的设备](images/overview.png) 和 [时间线](images/timeline.png)。

## 如何核对统计

- 首页两栏使用同一个 `previewLimit`。左栏按时间倒序展示非空闲记录，含单次事件。右栏先汇总所选设备的全天活动，再截取前 8 个应用。
- 时间线的「应用使用时长」列出当前范围内的全部应用。选中一个小时后，跨小时的活动按与该小时的重叠比例计入。下方明细的分页独立于排行。
- [model.ts](../web/src/journal/model.ts) 中的 `appBreakdown` 按应用显示名合并时长，排除空闲和非正时长。横条长度以首项用时为基准。不同设备同时使用时，时长会累计。
- 「导出设备记录」使用当前设备和时段的全部匹配记录，包含空闲项。CSV 保留原记录起止时间，跨时段的行与用时排行采用不同口径。

## 数据从哪里来

| 场景 | 记录来源 |
| --- | --- |
| 浏览器，未配置服务 | `demoJournal` 提供示例。浏览器预览不会采集 Windows 的活动。 |
| Windows，未配置服务 | [bridge.ts](../web/src/api/bridge.ts) 读取本机快照，`localJournal` 将活动块转换为日视图。 |
| 配置公开读取地址 | [monitor.ts](../web/src/api/monitor.ts) 读取 `/api/public/overview` 和 `/api/public/day`。公开视图隐藏位置与窗口标题，仍可包含应用名和健康摘要。 |
| Windows 已启用同步，并保存了服务地址和密钥 | 桌面命令 `fetch_cloud_monitor_bundle` 使用本机凭证读取私密数据。位置列表优先显示地点名，其次显示地区名。仅有坐标时显示「未识别地点」，可展开查看详情。 |

浏览器依次尝试 `?api=`、已保存的服务地址、`VITE_CLOUD_API_URL`。Windows 已配置私密同步时优先使用其服务地址。接口字段见 [监测类型](../web/src/types/monitor.ts)，服务端行为见 [路由](../cloud/src/index.ts) 和 [查询](../cloud/src/query.ts)。

## 界面改动后怎么检查

1. 按 [开发与维护](README.md) 启动本地预览。切换日期和设备，核对首页两栏与完整排行。选一个无记录的日期检查空状态。
2. 进入时间线，点选小时，再次点击取消。用左右方向键移动焦点，按 Enter 选择。检查切换日期后小时筛选已清除。
3. 展开「应用使用时长」，在宽屏和窄屏分别检查应用名、时长和横条。导出 CSV，核对设备和时段范围。
4. 涉及同步时，用测试数据分别检查公开响应和已授权的私密响应。涉及托盘、本机设置或更新时，在 Windows 客户端验证。
