# Huawei Cloud-Initiated Sync

研究日期为 2026-12-08（北京时间）。设备为 OPPO Reno9 Pro+，Android 16。安装包为 `com.huawei.health` 17.0.11.300（1700011300），SHA-256 为 `5dd48e63aac10dbf28ad089cc53b3f0e45619cb162c4c95f860dcfcca2b9703a`。

## 结论

**现有 Cloud Export 会话没有受支持的云端触发权限。没有找到同时满足免 Root、免开发者资质、锁屏免交互和每 3–5 分钟自动同步的可用路径。**

华为公开支持的路径是由获得专项授权的应用在用户主动触发时打开华为运动健康的同步进度页。APK 另有内部推送同步分支。它提供了接收端证据，发送端仍需要发送权限或华为明确开放的业务接口。官方 `MessageResp` 模型提到创建同步消息，但当前公开参考能确认的 REST 操作是查询同步回执。创建接口的现行可用性、适用平台、调用条件和与 Android 消息类型的映射尚未证实。 [华为实时性接入指南](https://developer.huawei.com/consumer/cn/doc/HMScore-Guides/real-time-data-openness-0000001504559665/) · [REST 数据模型](https://developer.huawei.com/consumer/cn/doc/HMSCore-References/data-model-0000001054556973/)

## 官方权限与 cloudSyncMessages

| 证据 | 确认的能力 |
| --- | --- |
| 实时性接入指南 | 应用先在 Health Service Kit 申请「数据同步 → 手动数据同步」，再让用户通过 OAuth 授予 `https://www.huawei.com/healthkit/huaweihealthdata.cloudsync`。指南要求用户主动触发。Android 指南要求使用自有 App ID 和 scheme 签名，拉起 `huaweischeme://healthapp/router/sync` 的同步进度界面。另需华为运动健康已登录、版本达标并开启数据同步开关。 |
| `GET /healthkit/v2/cloudSyncMessages/receipts?dataType=all` | 无请求体，Health Service Kit Bearer 授权。回执读出 `openId`、`dataType`（目前仅 `all`）和最近同步时间 `latestSyncTime`（毫秒）。**5 分钟约束属于回执查询。** 回执不会下发同步指令，也无法证明某条 Band 10 采样或某种健康指标已上传。 |
| 数据模型中的「创建同步消息接口」 | `MessageResp` 还定义了创建时才返回的 `pushTimestamp`、`hasIOSDevice`。这表明官方模型曾覆盖创建操作，字段本身不提供现行请求方法、URL、授权、Android 支持和送达语义。核查中未发现对应的现行公开请求说明。 |
| 开发者接入资格 | 华为的通用准入允许满足上架、移动应用和基础数据等条件的个人开发者申请。个人开发者与普通消费者账号的权限不同。本次未确认「手动数据同步」专项权限一定向个人开发者开放。 |

[实时性接入指南](https://developer.huawei.com/consumer/cn/doc/HMScore-Guides/real-time-data-openness-0000001504559665/) · [查询最近一次同步时间](https://developer.huawei.com/consumer/cn/doc/HMSCore-References/query-the-synchronization-time-0000001530282026) · [MessageResp 数据模型](https://developer.huawei.com/consumer/cn/doc/HMSCore-References/data-model-0000001054556973/) · [Health Service Kit 接入申请](https://developer.huawei.com/consumer/cn/doc/HMScore-Guides/apply-kitservice-0000001050707556/)

在真机上用包管理器只解析 URI，`/router/sync` 命中 `HwSchemeQrCodeActivity`。APK 的 `ThirdPartySyncDataPretreatmentService.onPretreatment()` 在正常登录分支检查应用签名与回调，且检查隐私同意和基础服务模式。`ThirdPartySyncActivity` 为非导出进度页，调用 `HealthOpenSDK` 与 `AppSettingUtil` 提交云同步，完成时上报 `syncFinishTime`。这与官方指南中的手动触发和回执分工吻合。未启动该界面或做带签名的运行验证。

## APK 的推送接收与同步范围

`HuaweiHealthHmsPushService.onMessageReceived()` 把数据交给 `qrt.e()`，按 `pushType` 分发。`MessageCenterConfig` 注册 `HiSyncMsgReceiver` 和 `hka`。APK 还集成了 Pushwoosh，`PushWooshNotificationServiceExtension` 也能转入同一分发器，启用受登录、地区和环境条件控制。

| 推送分支 | APK 数据流 | 手环范围 |
| --- | --- | --- |
| `3` / `SYNC_DATA` | `HiSyncMsgReceiver.processPushMsg()` → `HiHealthNativeApi.synCloud()` → HiHealth Binder 与 `HiSyncService`。标准 Android 手机分支提交 `action=2`、`dataType=20000`，由既有云同步器决定可同步的本地数据，普通健康批次上传器使用 `/dataSync/health/addHealthData`。 | 手机分支没有直接调用手环读取。Wear 应用包的分支另行处理。 |
| `8002` | `hka.processPushMsg()` 分别启动设备任务和 `SyncCloudUtils.e(0,20000,0)`。设备链为 `mpz → mpe → PhoneService.startSyncWorkOut() → HwExerciseAdviceManager → HwWorkoutServiceManager.getWorkoutRecord()`，最后由设备层发送运动记录读取指令。 | 设备路径检查连接与产品条件，运动管理器另有能力检查及按设备选用的运动/RRI 分支。立即提交的云同步任务不等待这次设备读取完成。没有证据表明可强制拉取 Band 10 最新的全天心率、血氧、睡眠等数据。 |
| `9` | `MessageCenterModule` 注册的 `WifiSyncMsgReceiver` 处理 Wi-Fi 体重设备的消息，并按设置触发相应云同步。 | 这条分支与 Band 10 无关。 |

内部接收模型 `MessagePushBean` 包含 `pushId`（long）、`pushType`（int）和 `msgContext`（String）。它与公开 REST 的 `MessageResp` 属于不同接口，目前没有证据把官方回执里的同步操作映射到 `3` 或 `8002`。

## 注册、发送权限及 App 自用接口

- **接收注册**。APK 用自己的应用身份申请 HMS 安装令牌（HCM），通过 `qrl` 把令牌及账号和设备关联提交到 `messageCenterUrl` 下的 `/messageCenter/savePushToken`。APK 也有 Pushwoosh 设备注册。注册建立消息接收地址。
- **发送权限**。公开 Push Kit REST 以应用身份鉴权，跨应用发送需要由目标应用开发者在 AppGallery Connect 显式授权发送方项目。Pushwoosh 的发送接口同样要求对目标应用具有相应服务端权限。Android 端的 `HuaweiHealthHmsPushService` 为 `exported=false`，外部 HMS 广播接收组件受签名级 `com.huawei.health.permission.PROCESS_PUSH_MSG` 保护。设备所有权和账号登录无法代替这些应用级权限。 [Push Kit 下行 API](https://developer.huawei.com/consumer/en/doc/HMS-References/push-sendapi/) · [多发送者授权](https://developer.huawei.com/consumer/cn/doc/hmscore-guides/multisender-0000001057626308/) · [Pushwoosh API 权限](https://docs.pushwoosh.com/developer/api-reference/api-access-token/)
- **App 自用远程请求**。静态交叉引用确认 `ReconnectUtils → sqx → nbw → mla` 使用 `healthDeviceUrl` 的 `/deviceAgent/deviceLinkStartNotify`，受设备配置中的 `isSupportSeizePush` 判断控制，用于设备连接流程。请求模型为 `reqId`、`udid`、`targetDevice`、`devType`、`timeout`、`reconnectAble`。已定位的客户端用法没有决定健康同步的类型，也没有与手机接收的 `3` 或 `8002` 建立因果链接。
- **Cloud Export 会话**。当前部署核对的上游提交 `2c1edfa09aef7b0f3ead8c1a4442aec917ca4119`。其账号登录产生消费者健康会话，`Client.query()` 根据只读接口清单处理请求。Web 服务校验自己的导出 API key。项目没有申请独立的 Health Service Kit `cloudsync` scope，导出 API key 也不承担推送发送鉴权。未用该会话向未知端点探测。 [Cloud Export 客户端](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa09aef7b0f3ead8c1a4442aec917ca4119/skill/scripts/health.py#L145-L158) · [Cloud Export Web 服务](https://github.com/Ithrael/huawei-health-cloud-export/blob/2c1edfa09aef7b0f3ead8c1a4442aec917ca4119/web/service.py#L314-L347)

## OPPO 锁屏实测

- 17:04:33–17:05:37，USB ADB 被动观察。7 次采样均为熄屏、已锁定、USB 充电、设备空闲状态 `ACTIVE`。华为运动健康主进程、`:DaemonService` 与 `:PhoneService` 均在场。
- 该窗口记录 14 条华为运动健康进程日志，匹配 HMS/Pushwoosh 到达、令牌注册、消息分发、同步接收器与运动记录拉取的事件均为 0。未向目标发送获授权的测试推送，因此无法由此计算锁屏送达率。USB 充电时的 `ACTIVE` 也无法代表拔线后的深度待机。
- 真机未枚举到独立 HMS Core 或华为系统 Push Agent 包。发现 Google Play 服务和 OPPO 消息服务，尚无这两个服务给当前华为运动健康实例投递同步消息的真机证据。华为文档要求非华为设备具备 HMS Core 才支持标准 HMS Push Kit，并说明数据消息交付受后台状态和系统限制影响。 [Push Kit 消息类型与非华为设备限制](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/funtion-description-0000001050148080)

## 可验证的下一道门槛

| 方案 | 继续验证需要的条件 |
| --- | --- |
| Koma 提供用户主动触发的官方同步按钮 | Koma 自有应用获批专项权限，用户授予 `cloudsync`，随后验证签名 DeepLink 和同步回执。这是无需 Root 的交互式方案。 |
| 云端锁屏触发 | 华为提供当前有效、明确支持 Android 并允许无人值守调用的创建同步消息契约，或授予面向官方 App 的发送权限，同时确认 Band 10 支持的数据范围。获得合法测试渠道后，应在断开 USB、锁屏待机下观测发送回执、手机接收、可穿戴读取和实际上传成功，并按步数、心率、血氧、睡眠分别验证。 |

本轮保留的真机证据为本机分析目录下的 `adb-cloud-push-locked-evidence.json`，只含状态、时间及事件计数。
