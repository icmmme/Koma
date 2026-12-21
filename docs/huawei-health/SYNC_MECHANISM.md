# 华为运动健康手机端主动上云研究

2026-12-08 · OPPO Reno9 Pro+（PGW110、Android 16）· 华为运动健康 `com.huawei.health` 17.0.11.300（1700011300）

## 已验证的突破方案

**可以通过普通 USB ADB 操作华为运动健康的官方手动同步界面，主动上传手机上已有的待同步健康记录。** 15:18:37 确认，15:18:40 进入手动同步任务，15:18:44 收到心率批次成功响应。确认到成功为 **7.16 秒**。无需 Root、替换安装包、重配手环或改变配对。这个时长是该次手动操作到上传确认的实测，手机还未收到的手环采样不在本次确认范围内。

| 北京时间 | ADB 观察 | 解释 |
| --- | --- | --- |
| 15:15:05 | 第一次点击 `syn_circle_progress`。随后只观测到同步服务和配置任务日志。 | 没有记录到该次手动健康数据确认，不能算一次心率上传成功。 |
| 15:18:31.311 | 点击按钮前，从 `:PhoneService` 已出现一次 `dataType=22`。 | 同一时段存在其他同步任务，须按时间、进程和数据类型分开。 |
| 15:18:34.868 → 15:18:37.257 | 点击「同步」控件，再点击系统界面显示的确认。 | 官方 UI 触发，ADB 只操作可见控件。 |
| 15:18:40.474–15:18:40.495 | `R_AppSettingUtil` 进入 `part data`，`HiHealthNativeApi` 和 `:DaemonService` 中的 `HiSyncControl`、`HiSyncService` 都记录 `action=0, dataType=20000`。 | 真正的手动云同步路径。 |
| 15:18:44.421、15:18:45.365 | `HiH_HiSyncMltHlth` 的 `Multi addDataToCloud OK` 分别出现于类型 7 与 11。 | 心率、压力上传被华为接口接受。类型 16 另有血氧上传相关成功信号，未按同一精确日志断言。 |
| 15:21:04–15:21:37 | 在「今日」页面做一次独立的下拉操作。 | 这次未捕获同样的云同步启动或上传确认。此前单纯回到前台曾观察到同步活动。 |

日志只留时间、进程、分类标记和数据类型，未保存正文、账号标识或测量值。确认时刻为电脑端发送点击的时间，上传确认使用手机日志时钟。各时刻在同一北京时间显示，秒级差值供本轮实验参考。样本上传成功的依据是 App 对响应的处理，实验未调用华为写入接口重放或造数据。

## 真实云同步与写入链

### 手动同步与自动同步

`AppSettingActivity.onClick` 识别 `syn_circle_progress`，调用 `ac()`。它检查网络并按条件弹出确认框。随后 `AppSettingUtil.e()` 经内部 SDK 刷新回调进入 `c()`，根据账号和区域判断选择两个分支，最后调用 `HiHealthNativeApi.synCloud()`。

- 普通手动分支 `AppSettingUtil.d()` 设定同步请求为 `action=0`、`dataType=20000`、`syncManual=1`。名称是 `part data`，真机上已观察到它上传心率和压力。
- 另一个 `AppSettingUtil.b()` 分支还设置 `syncDataArea=1` 和 `forceSync=true`。这一分支受区域和账号状态判断，本机成功试验用的是普通分支。
- Native API 经 Binder 的 `lne.synCloud()` 将任务交给 `map`（日志名 `HiSyncControl`），后者在 App 自己的身份内启动 `:DaemonService` 中的 `HiSyncService`。手动与自动共用此服务和上传器。控制器对非零 action 才调用自动同步门槛。action 0 仍要满足公共检查，可能被已有任务互斥挡住。只有符合条件的手动请求能替换某个正在运行的全区域任务。
- 默认自动选项 `HiSyncOption.getDefaultAutoSyncOption()` 使用 action 1。前台和其他内部事件也会构造 action 0，因此日志里的 action 0 单独不足以认定为用户点了同步。需要与 UI 和 `R_AppSettingUtil` 联合判断。

本地反编译定位为 `AppSettingActivity.java:1005–1059,1089–1096`，`AppSettingUtil.java:60–163`，`HiHealthNativeApi.java:1009–1040`，`lne.java:719–756` 和 `map.java:667–766`。

### 手环入库与待上传标记

- 手环传输层有单独的设备任务队列。`nzm`（`SyncTaskManager`）串行执行 `AbstractSyncTask`，去重并通过各类回调移除已结束任务。`HwBasicSyncManager`（`nlp`）和 `HwFitnessManager`（`mst`）的健身数据保存路径对接本地 HiHealth 服务。HiHealth 插入操作 `lmq.e()` 做客户端匹配后调用 `lzs.bulkSaveDetailHiHealthData()`，并把记录交给本地派生统计，再由 `lni` 调用 `map.b(appId, records)` 检查是否应以运动数据增长触发同步。该分支检查数据种类、计数、步数或热量及时间门槛。不能从一条心率记录入库推断此分支立即发起云同步。Band 10 每一种心率消息到上述插入操作的交叉引用仍待补齐。
- 心率等点数据存入 SQLite 表 `sample_point_health`。建索引、组装行的 `lot` 与读写 DAO `lqr` 显示，记录携带 `client_id`、`type_id`、`sync_status` 和 `modified_time`。**上传队列在这条链上是持久化的待同步行**。上传器按来源、类型查询 `sync_status=0`，心率每页最多 200 条，并与当前许可上传的来源列表取交集。
- 成功路径按 `_id` 和原 `modified_time` 把记录置为 `sync_status=1`。如果读出待传后本地记录又发生修改，陈旧响应不会把新版本误标为已传。云端下载的数据进入本地时也可直接标记为 1。这里依据的是 APK 的 SQL 与写入代码，实验没有读取私有 SQLite 数据库。

本地反编译定位为 `nzm.java:137–210`，`lmq.java:261–286`，`lni.java:308–320`，`map.java:1168–1271`，`lzs.java:333–405`，`lot.java:33–75`，`lqr.java:315–363` 和 `mbg.java:466–538,721–755`。

### 上传函数与接口

| 数据 | 上传实现与内部路由 |
| --- | --- |
| 心率、压力等点数据 | `HiSyncService` → `mbg.pushData()` → `mbg.b()` 建立 `AddHealthDataReq` → `mla.d()` 使用官方客户端的认证工厂发送 `/dataSync/health/addHealthData`。 |
| 采样序列与部分字典指标 | `HiSyncDictionaryDataDetail.pushData()` 按类型分派，`uploadSequenceData` 读取待传批次，`AddSampleSequenceReq` 走 `/dataSync/sequence/addSampleSequence`。同一处理器还有点数据与周期报告分支。 |
| 运动数据与统计 | APK 还声明 `/dataSync/sport/addSportsData`、`/dataSync/health/addHealthStat`、`/dataSync/health/addHealthStatistics`。请求模型证实路由存在，不能仅由路由名判定某次运行发送了哪条。 |

路由通过客户端区域配置选择服务。点数据在提交前检查健康数据云同步隐私开关，成功分支通过响应检查再输出 `Multi addDataToCloud OK`。普通失败有有界重试，部分参数校验错误有独立处理。ADB 试验使用官方 UI 和官方 App 已授权的写入会话，心率成功信号来自写入函数对响应的检查。

## 触发条件和时间门槛

| 入口 | 当前 APK 中的条件 |
| --- | --- |
| 前台冷启动 | `SyncCloudUtils.e(long,int)` 要求距上次冷启动全量增量处理超过 **30 分钟**，每天该分支最多 **20 次**。需要登录。 |
| 前台热启动 | `SyncCloudUtils.c(long,int)` 超过 **10 分钟**才走 `20000` 全类型流程。间隔内只请求类型 `1` 与 `10004` 的活动核心数据。这解释了频繁打开 App 未必推进心率。 |
| 默认自动同步 | `map.c(action,user)` 对 action 1、6 走时间和计数检查。不同模式、设备数和 action 分支实际出现 **1 分钟、10 分钟、2 小时、5 小时**门槛，5 小时常量取自 APK 内 `WorkRequest.MAX_BACKOFF_MILLIS=18000000`。非所有模式都会命中每个门槛。计数 `appAutoSyncTimes` 达到条件时会拒绝，代码有按日重置。 |
| 定时及网络恢复 | 控制器的一条 `AlarmManager.setRepeating` 分支使用 **60 分钟加 0–5 分钟随机量**。网络错误另有 **10 分钟**重试定时器和网络变化监听。休眠、系统调度与环境判断会影响这些任务实际落地。 |
| 统计型分支 | `map.e(long)` 在设备交互态用 **1 分钟**比较，非交互态一般 **10 分钟**，其中 21:30–22:30 有单独分支。它是统计门槛。心率明细另有入口。 |
| 手环任务跑完 | `nzm.i()` 在手动且全量的设备任务队列结束后会提交 action 0 的云同步；距上次此路径 **至少 30 分钟**才把 `forceSync` 设为真，间隔内仍会提交非强制请求。 |
| App 后台快速重复调用 | Native API 对类型 20000 有 **10 秒**后台调用保护，命中时返回 28。这个门槛独立于冷、热启动和自动同步的分钟级规则。 |

公共检查包括系统信息授权、华为账号登录、可用云模式、网络、部分温控和用户睡眠状态，以及任务互斥。健康数据隐私开关在上传器处再检查。源码中的阈值混合多个路径，尚无证据表明当前手机在所有后台条件只使用同一个周期。

本地反编译定位为 `SyncCloudUtils.java:67–131`，`map.java:821–967,979–1018,1080–1140`，`HiCommonUtil.java:126–135` 和 `nzm.java:173–196`。

## 外部入口与权限边界

| 入口 | 已确认的范围 |
| --- | --- |
| 官方 UI 或 ADB | 普通 ADB 可操作已解锁手机上的官方 UI。通过设置里的同步控件和确认，已得到心率与压力成功响应。手机锁屏时，试验的焦点和可交互检查会停住。 |
| Activity 与 DeepLink | 手动页面 `AppSettingActivity` 在 Manifest 里是 `exported=false`，ADB 直接打开时报 `Permission Denial`。本次解析 1,210 个组件声明，相关导出候选包括 Health Binder、授权桥接页和 NFC 器材路由。当前证据没有连到一个受支持、可直接提交数据的 DeepLink，通用动态路由仍有待补证。 |
| 直接启动服务 | `HiSyncService`、`SyncCloudRemoteWorkerService` 都非导出。真机上普通 ADB 直接启动前者得到 `Requires permission not exported`。同机尝试 `run-as` 返回 `package not debuggable`。 |
| 导出 Binder 与 SDK | `HiHealthService` 公开部分绑定入口，但 Native 同步 Binder 的 `lne.synCloud()` 调用 `lni.d()`，通过实际 Binder UID 解析调用方包名再判断允许范围，普通第三方分支为 `-1`，返回 17。部分合作 Binder 另有签名检查。华为旧公开 SDK 的 `DataController.syncAll()` 在 6.15.0.300 仍有方法且标记弃用，目前未证实该 SDK 能触发官方 App 名下的手环待传记录。 |
| Receiver、Provider 与 Android SyncAdapter | 手动进度事件使用进程内 `LocalBroadcastManager`。它没有跨包广播的契约。当前 manifest 和实现中未找到允许普通第三方提交该上传队列的 Provider。`AccountSyncService.onPerformSync()` 的直接动作是唤起私有 `DaemonService`，不构成自己选定健康类型和立即提交的接口。 |
| 华为服务端推送 | **APK 确实实现收到云推送后请求同步的链。** `HiSyncMsgReceiver.processPushMsg()` 走 action 2 的模式，另一条 `hka.processPushMsg()` 同时向设备侧发起同步，并进入 `SyncCloudUtils`。接收者是 App 内消息分发对象。源码中的 `PushMessageToDeviceReq` 使用设备代理的 `deviceLinkStartNotify` 路由，不能由名字推断出普通第三方可请求健康同步推送。迄今没有找到可由 Koma 用正常公开权限调用的发送入口。 |

[Android 服务导出规则](https://developer.android.com/guide/topics/manifest/service-element#exported) · [Android 应用沙箱](https://source.android.com/docs/security/app-sandbox) · [华为 SDK 版本历史](https://developer.huawei.com/consumer/en/doc/hmscore-guides/version-change-history-0000001057072287/)

## 可落地方案

| 方案 | 实现条件与当前结论 |
| --- | --- |
| **桌面通过 ADB 主动同步** | 使用已授权连接，检测解锁及华为 App 焦点，按资源 ID 找「我的 → 设置 → 同步」，只在目标页面和目标提示明确匹配时点确认。按本轮已验证的响应分类记录是否真的上传。适合需要时立即同步，以及手机本来就在亮屏互动时的有限自动化。允许正式连接的 USB 或无线 ADB，后者尚未在本机另做实验。 |
| **Android 伴侣应用里的用户触发** | 可用用户明确开启的无障碍服务，在可交互时执行同一套 UI 操作。代码路径与已验证的 ADB 操作一致，仍需验证授权、界面改版和后台限制。开发时可用 ADB 核验服务端响应，伴侣 App 的反馈则需要从可见完成状态或受支持回调获得。普通 Android App 无法用 `READ_LOGS` 读取华为进程日志。 |
| **无人值守、锁屏时主动提交** | 当前已验证的 UI 方案要求可交互。下一项最有区分度的是用正常华为开发者权限验证受支持 SDK 是否能触发 Band 10 的已存记录。开放授权通过后仍需观察类型 7 的实际上传确认。华为自有推送入口也需要厂商提供发送能力。 |
| **Root 测试机的进程内验证** | 研究上可在经授权的专用测试机进一步验证 App 进程内触发原有手动入口，由官方客户端完成已有登录、隐私判断、排队和写入。未在当前手机运行。Root 本身不能创建服务端权限，也不能保证后台持续可靠。优先保留目前无需 Root 的已验证路径。 |

**验收应该是「同一条新鲜待上传记录，从用户触发到官方写入成功」，按类型和多轮统计。** 现阶段已证实可以主动提交并取得秒级响应，仍需覆盖连续多轮、无待传时、已有同步任务、锁屏和不同网络条件，才能量化自动化稳定性。

[Android 无障碍服务的用户启用与界面访问机制](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService) · [系统日志权限](https://developer.android.com/reference/android/Manifest.permission#READ_LOGS)

本机保留 APK、Manifest、按 DEX 解出的关键类、ADB 试验脚本以及脱敏 JSON，目录为 `%LOCALAPPDATA%\KomaResearch\huawei-health\17.0.11.300-1700011300\analysis\`。APK SHA-256 为 `5dd48e63aac10dbf28ad089cc53b3f0e45619cb162c4c95f860dcfcca2b9703a`，有效签名与上游参考版本同签名证书。原 APK 与反编译源码均未提交到仓库。

## 复用 Koma Android 采集端

2026-12-08 补查 · OPPO Reno9 Pro+ · Android 16 · Koma 0.2.0（`com.koma.monitor`）

**Koma 可以承载新的健康读取任务。当前安装、授权和华为账户组合无法实现后台每 3～5 分钟读取华为手环健康数据或主动上云。** 进程调度和健康数据访问有各自的验证条件。

### 已有能力和实机差异

- 真机 Koma APK 与仓库 `android/koma-android.apk` 的 SHA-256 一致。当前 `targetSdk=34`。应用有 `dataSync` 前台服务、单线程定时执行器、`START_STICKY`、解锁时触发及满足配置时的开机启动入口。源码每轮结束后等 60 秒，每五轮同步一次活动。网络处理与采集共用线程，间隔包含上一轮耗时。当前健康读取没有独立入口，现有 `syncOnce()` 会在缺少 Koma 写入配置时提前退出。
- 真机通知、粗略与精确定位权限已授予，Koma 与华为运动健康都在系统电池优化白名单中。Koma 的 `GET_USAGE_STATS` 返回 `default`，当前代码只有 `MODE_ALLOWED` 才采集应用用量。Manifest 没有声明任何健康读取权限、无障碍服务或 Shizuku 集成，也没有 `WAKE_LOCK`。
- 15:38 真机的 Koma 偏好保存为服务已启用，Android 包状态为 `stopped=true`，无 Koma PID 或运行的前台服务。Android 的状态未给出谁触发了停止，不能仅据此归因给锁屏或 ColorOS。USB 检查时手机在充电，本轮没有完成拔线自然待机的连续节奏试验。

[前台服务与定时执行](../../android/app/src/main/java/com/koma/monitor/KomaMonitorService.java#L37) · [使用情况授权判断](../../android/app/src/main/java/com/koma/monitor/UsageCollector.java#L66) · [开机入口](../../android/app/src/main/java/com/koma/monitor/BootReceiver.java#L10) · [Manifest](../../android/app/src/main/AndroidManifest.xml) · [SDK 配置](../../android/app/build.gradle)

### 数据来源与触发权限

| 路径 | 本机源码与真机结论 |
| --- | --- |
| 轮询华为本地数据库 | 用已安装的调试版 Koma 进入其自身应用 UID，只对华为私有数据库目录做 `stat`，结果 `Permission denied`。同一台手机的普通 ADB shell 也被拒绝。这个边界与采集周期和电池白名单无关。 |
| ContentProvider | Manifest 里的 `com.huawei.health.aliveProvider` 不导出，`DummyContentProvider.query()` 也没有健康查询实现。普通 ADB 查询得到 `not exported`。从 Koma UID 通过 shell 的 `content` 调试工具测试时，工具自身还要经过 `ACCESS_CONTENT_PROVIDERS_EXTERNALLY` 检查，不能把这个错误当成对所有公开 Provider 的授权结论。当前 APK 中没有找到可授权读取原始健康记录的通用 Provider。 |
| Binder、SDK 与主动上云 | `HiHealthService` 有公开的 Kit 绑定动作，旧 Native Binder 则会检查实际调用 UID 和应用身份。前一轮已核对 `lne.synCloud()`、`lni` 和 `mdv` 的过滤。本轮用真实 Koma UID 尝试启动 `HiSyncService`，Android 返回组件非导出。系统可见华为的 SyncAdapter 注册，APK 中 `AccountSyncService.onPerformSync()` 的直接动作是启动华为守护服务，没有指定要提交的健康队列。官方 SDK 的 `DataController.syncAll()` 已弃用，尚无它可以提交这个账号下 Band 10 队列的实测。 |
| Health Connect | OPPO 系统有 `healthconnect` 服务，系统健康管理页面可解析。华为 17.0.11.300 仅为步数、活动热量、睡眠声明写权限，本机均未授权。当前 APK 的 `HealthConnectActivity` 申请这三类，`yvu` 实际调用 `HealthConnectClient.insertRecords()`。本地变化通知走 `mde → HealthConnectProviderApi → yxn.isSupportHealthConnect() → yuy.j()`。这条入口明文要求华为账户地区为 `JP`、Android 14 或更高以及 SDK 可用。用于项目的华为云账号已核实为中国大陆，当前没有其在手机上走通该出口的证据。即使满足地区和授权，该版出口也不含心率、血氧或压力。 |
| 华为公开 Health Service Kit / 扩展能力 | 可在现有 Koma App 中接入的正式候选，需要当前应用身份、华为开放权限及用户授权。手机当前未检测到 Android HMS Core 包，Koma 也没有对应 SDK 和授权配置。常规 `DataController` FAQ 把华为 App 到云的数据同步列为可读条件，不能据此把该 API 当成未上云数据的来源。扩展能力官方支持读取一定范围的 App 本地数据，公开兼容表只列 Android 6–13，当前 OPPO 为 Android 16。文档还将血氧列为小时级，需分别验证每个数据类型的授权与新鲜度。 |
| 无障碍 | Koma 当前未声明相关服务，也没启用该权限。用户开启后可在可交互状态操作已验证的官方按钮。安全锁屏与熄屏时没有可直接操作的华为页面，且界面跳转与用户的无干扰目标冲突。 |
| Shizuku（无 Root） | 本机未安装。其无 Root 模式提供 ADB shell 身份，可以辅助诊断，仍受本机已经实测的私有目录及非导出组件限制。Android 11 起可通过无线调试在手机上启动，重启后仍需重新启动，不能作为健康权限或常驻恢复机制。 |

[华为 Android 读取权限和数据来源说明](https://developer.huawei.com/consumer/en/doc/hmscore-guides/faq-0000001477339981/) · [华为 Health Service Kit 扩展能力](https://developer.huawei.com/consumer/cn/doc/hmscore-guides/extended-introduction-0000001050060843/) · [Health Connect 后台读取](https://developer.android.com/codelabs/health-connect) · [Shizuku UID 和启动方式](https://github.com/RikkaApps/Shizuku-API)

### 同一 App 内的验证顺序

先在有审批或测试范围的华为官方 SDK 中，用现有 Koma 包获取一种目标指标的最小读取权限。验证 App 已显示、华为尚未上云的新样本能否通过授权接口读到，分别测试正常使用和屏幕锁定。仅拿到云端已上传数据的接口不能证实本地读取。Health Connect 也需核对实际记录来源和可用类型，只有系统模块存在不足以建立来源。

授权读取成立后，将健康读取作为独立任务接进现有 `KomaMonitorService`，授权入口放在现有 `MainActivity`。读操作独立于 Koma 写入 Token 和心跳的网络等待，以每五分钟作为目标频率。分别记录实际唤醒间隔、读取结果和样本时间，评估熄屏、未充电、深度待机、重启后的覆盖率和最大空档。

现有前台服务提高进程优先级，但没有独立唤醒机制，也已观察到包停止。固定延时执行器随进程和 CPU 调度，电池白名单只能部分减轻待机限制。WorkManager 周期任务最短 15 分钟。将来如升级到 `targetSdk 35+`，现用的 `dataSync` 类型还会受后台每日累计时限和开机广播启动限制。3～5 分钟频率需在真实使用中验证。

[Android Doze 与电池优化](https://developer.android.com/training/monitoring-device-state/doze-standby) · [周期任务约束](https://developer.android.com/reference/androidx/work/PeriodicWorkRequest) · [Android 15 前台服务限制](https://developer.android.com/develop/background-work/services/fgs/service-types)
