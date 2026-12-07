# Koma 主界面设计交接

## 当前设计

- 首页「我的设备」是每日概览。顶部是在线设备、所选日期的使用时长和数据保存摘要，下方是设备卡片、身体状态、最近活动和按应用汇总的用时。
- 「时间线」展示所选日期的 24 小时设备活动。可以按设备和小时看明细，切换是否显示空闲，并导出当前日期、设备和时段范围内的 CSV。点击首页设备卡片会带着设备筛选进入时间线。时间轴底部显示当前筛选，可同时清除设备和时段。键盘可用左右方向键移动到其他小时，再按 Enter 选择。
- 主界面统一采用「纸页」配色。背景暖灰白，卡片米白，使用时段用鼠尾草绿，单次记录用暖棕。颜色变量集中在 `journal.css` 的 `.journal-frame`。
- 独立的「时间账本」页面已从主界面撤下。旧链接 `?view=ledger` 进入现有时间线。目标设置仍可在「计划与规则」中管理，本地记录可在偏好设置导出。

## 改动入口

| 要改的内容 | 文件 |
| --- | --- |
| 首页摘要、设备卡片、身体状态、最近活动和应用用时 | [JournalOverview.tsx](../web/src/journal/JournalOverview.tsx) |
| 首页网格、卡片、应用用时图和窄屏排版 | [overview.css](../web/src/journal/overview.css) |
| 日期与设备筛选、24 小时时间线、明细、位置与身体详情、CSV | [JournalView.tsx](../web/src/journal/JournalView.tsx) |
| 纸页配色、侧栏、日期控件和时间线样式 | [journal.css](../web/src/journal/journal.css) |
| 侧栏入口、首页选择、旧链接兼容和桌面窗口外壳 | [App.tsx](../web/src/App.tsx) |
| 分时计算、按应用聚合、本机数据转换和浏览器示例 | [model.ts](../web/src/journal/model.ts) |

共享控件和设置页样式在 [styles.css](../web/src/styles.css)，本地记录导出入口在 [PrivacyView.tsx](../web/src/v4/PrivacyView.tsx)。仓库里仍可查阅旧页面 [TodayLedgerView.tsx](../web/src/v4/TodayLedgerView.tsx) 和 [MonitorHubView.tsx](../web/src/v4/MonitorHubView.tsx)。当前主界面挂载的是 `JournalView`。

## 数据怎么接

- 有监测服务地址时，`JournalView` 通过 [monitor.ts](../web/src/api/monitor.ts) 读取 `/api/public/overview` 与 `/api/public/day`。从「数据保存」打开私密视图后，切换到对应的 `/api/private/*` 路径。字段契约见 [types/monitor.ts](../web/src/types/monitor.ts)，服务端路由见 [cloud/src/index.ts](../cloud/src/index.ts)。
- 服务地址可在「数据保存 → 监测服务」填写，也可通过 `?api=` 或 `VITE_CLOUD_API_URL` 提供。Tauri 中还能使用偏好设置里的云同步地址。首次请求以服务端返回的日期和时区为准。
- 浏览器在未配置服务时使用 `demoJournal`，页面显示「示例数据」。Tauri 在未配置服务时通过 [bridge.ts](../web/src/api/bridge.ts) 读取本机 `AppSnapshot`，由 `localJournal` 转成相同的页面数据结构。

## 预览与交接检查

在仓库根目录运行：

```powershell
pnpm.cmd --dir web install
pnpm.cmd --dir web dev
```

打开 [首页](http://localhost:1420/) 或 [时间线](http://localhost:1420/?view=monitor)。前端校验使用 `pnpm.cmd --dir web build` 和 `pnpm.cmd --dir web test`。

浏览器已验证日期、设备与时段筛选、CSV 导出、旧链接和窄屏布局。公开与私密视图用本地模拟接口验证过，实际云服务和 Tauri 原生窗口仍待联调。交接的是当前工作区，提交或迁移时记得纳入 Git 尚未跟踪的 `web/src/journal/`、`web/src/api/monitor.ts`、`web/src/types/monitor.ts` 和本交接文档。
