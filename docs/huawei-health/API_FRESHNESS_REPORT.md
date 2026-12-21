# 华为健康云端接口时效审计

## 审计范围

基准为 VPS 上的 `Ithrael/huawei-health-cloud-export` 版本 `2c1edfa09aef7b0f3ead8c1a4442aec917ca4119`，也是本次核对时的上游 `main`。VPS 工作树有 Web 浏览器输出读取与 Windows 文件锁兼容补丁。对照忽略权限位和行尾后，`health.py`、`export.py` 和接口目录与上游一致。数据探测沿用已绑定的中国大陆自有账号与导出器正常鉴权，不更新会话文件，只保留时间、行数和状态。

源码中的证据分为请求模型与可用性两层。目录的 `source_call_chain` 来自上游所分析的 17.0.10.300 APK，`runtimeStatus` 是上游实测状态。本文另外记录 2026-12-08 在 Koma 账号上的复测。

[接口目录](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/skill/references/api-catalog.json) · [接口说明](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/skill/references/interfaces.md) · [会话与只读调用约束](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/skill/scripts/health.py#L22-L38)

## 接口语义和当前结果

| 接口 | 用途与证据 | Koma 账号复测 |
| --- | --- | --- |
| `getSyncVersions` | 用 `syncKeys` 按类型查询目标版本。上游按最多 25 个键分组。仅返回版本元数据。 | 心率、睡眠、压力、血氧、睡眠详情及活动片段都有目标版本。心率版本 `1796706421855`，数值按毫秒日期解释为 13:07:01。版本的时间含义和更新延迟没有公开保证。 |
| `getHealthDataLatest` | 按 `type/dataType` 及 `counts`、时间参数返回有限条点记录。上游已证实睡眠，HRV 用过的参数返回失败。 | 心率 `type=7` 返回 5 条，最新区间 12:40–12:41。睡眠 `type=9` 返回 1 条，最新结束时间 09:16。 |
| `getHealthDataByVersion` | 通过 `currentVersion` 翻页。当前目录的响应模型只声明 `currentVersion` 和 `detailInfos`。 | 心率返回的最新区间也是 12:40–12:41。以已经读到的目标版本再查，响应 0 条且未给出可用的 `currentVersion`。睡眠最新结束时间 09:16。 |
| `getSampleSequenceByVersion` | 睡眠详情、RRI 等有独立序列流。模型声明 `currentVersion`、`detailInfos`、`deleteInfos`。 | 睡眠详情 `type=700013` 返回 4 条，最新结束时间 09:16，目标版本读齐。本轮 `deleteInfos` 无记录。 |
| `getSampleSequenceLatest` | 模型声明 `counts/days/timestamp/type/dataType`。上游对睡眠详情的已试请求得到业务错误 `1001`，目录标记 `failed`。 | 部署版客户端依据目录在发送前拦截该路由。本轮没有产生华为侧响应。 |
| `getHealthData` | 按毫秒事件窗口读取。上游曾验证 7 天成功，30 天参数失败，当前实现每段最多 7 天。 | 查询近 2 小时的心率得到 35 条，最新区间仍为 12:40–12:41。 |

[目录与实测口径](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/skill/references/interfaces.md#L9-L55) · [请求计划](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/skill/scripts/export.py#L182-L242) · [本次实验记录](EXPERIMENTS.md)

## 新鲜度判断

13:10:07–13:10:09 在同一账号上依次查了三条心率接口。Latest 耗时 0.75 秒，按时间耗时 0.87 秒，按版本耗时 1.24 秒。三条接口返回的最新心率区间完全相同，约在查询前 29 分钟结束。13:13 复测结果相同，Latest 的五条记录也出现在另外两条接口的响应里。在 13:07–13:08 的批量查询中，睡眠 Latest 与按版本也给出同一最新结束时间。小窗口 Latest 和轻量版本探测可减少拉取工作。连续多个同步批次能否从某一路提前看到记录，仍需在首次可见前持续做成对观测。

这些快照也隔离了 Koma 的轮询等待。在 13:09:33，Worker 最新心率还是 11:55，而云侧查询已看到 12:40。13:09:49 定时桥接结束后，13:10:22 Worker 已返回 12:40。这一轮先有华为侧数据陈旧，随后又有等下一轮 Koma 桥接的时间。云端首次可见时刻在这组快照里只有上界。

## 批量导出与 Collector 的边界

- `export.py` 先抓目标版本，再按类型从时间窗口前一天对应的毫秒种子开始回放。它用事件时间裁切导出范围，并把一组汇总和窗口查询一起运行。相同的 Web 请求会重新执行这个计划。
- Web `POST /api/v1/health` 当前暴露账号、`days` 与 `types`。分页版本由导出器内部计算，已有调用方无法在请求中传入持久化游标。唯一查询锁会使并发请求返回 `503 query_in_progress`。
- `manifest.status=partial` 表示整个 App 的接口覆盖尚未验证。具体流是否读齐由数据集 `complete`、版本目标和异常共同判断。列表为空、HTTP 200 或某类型版本变化本身都不能证明拿到了最新采样。

[版本分页](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/skill/scripts/export.py#L107-L131) · [Web 参数与读取](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/web/service.py#L48-L66) · [Web 查询锁与鉴权](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa/web/service.py#L314-L347)
