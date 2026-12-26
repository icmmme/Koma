# Koma SQLite Collector

Node Collector 是自建服务入口，使用 Node.js 24 自带的 SQLite。业务查询和上报在 [domain](domain/) 中，建表和索引见 [migrations](migrations/)。不需要部署 Worker 或安装 Wrangler。仓库的 `cloud/` 仍是健康桥接配置、凭据和增量状态的本机存放位置，升级时请保留。

## Web 主入口

客户端功能优先在 [web/src/hosted.tsx](../web/src/hosted.tsx) 和 [BrowserVisits.tsx](../web/src/journal/BrowserVisits.tsx) 等共享 journal 组件中实现。使用 `pnpm.cmd --dir web run dev:web` 开发，使用 `pnpm.cmd --dir web run build:web` 生成 `web/dist-web`。桌面版保留原有构建入口。

网页只使用同源 API。只读密钥仅在登录时通过 `Authorization` 发送，浏览器使用 Secure、HttpOnly、SameSite=Strict 会话 Cookie。普通登录固定 12 小时。勾选「信任此设备」后，登录有效期为 30 天，读取私密日视图、概览或同步状态时每 24 小时最多续期一次，首次登录满 180 天须重新认证。两类会话均不能用于上报或 MCP。构建完成后可运行 `node server/check-web.mjs`。

登录状态单独保存在 `KOMA_DB_PATH` 旁的 `.sessions` SQLite 文件中，例如 `collector.db.sessions`。其中仅保存会话令牌摘要、密钥标记和期限。服务重启保留未过期会话。主动退出立即撤销当前会话，更换或移除 `KOMA_READ_TOKEN` 并重启 Collector 后撤销所有旧会话。活动库的备份和恢复不包含登录状态，请勿复制会话文件到其他环境。

`GET /api/private/journal` 和 `GET /api/public/journal` 接受 `date` 和可选的 `device_id`。响应包含 `stats`、`activity_stats`、`app_breakdown`、`swimlanes` 和 `health`，私有日视图还提供位置和网站时段。旧客户端仍可访问 `overview` 和 `day`，按小时拆分的 `hourly_activities` 只在旧 `day` 中返回。升级时先部署 Collector，再更新托管页面，确保只读会话允许访问新接口。

## 构建与验证

在仓库根目录使用 Node.js 24、npm 和 Python 3。`npm test` 会重新打包 `server/dist/collector.mjs` 并使用临时数据库验证读写和恢复。只打包可用 `npm.cmd --prefix server run build`。本地启动前设置 `KOMA_DB_PATH`、`KOMA_INGEST_TOKEN` 和 `KOMA_READ_TOKEN`，开发时不要指向生产库。默认监听 `127.0.0.1:4823`。

```powershell
npm.cmd --prefix server ci
npm.cmd --prefix server test
npm.cmd --prefix server start
```

入口配置见 [koma.nginx.conf](koma.nginx.conf)。先验证 DNS 和 HTTP-01，再启用证书配置。部署时将单文件产物放到 `/opt/koma/server/collector.mjs`，使用 [koma-collector.service](koma-collector.service)。在 `/etc/koma/collector.env` 设定 `KOMA_DB_PATH=/var/lib/koma/collector.db`，备份服务的路径配置应与其一致。

- `KOMA_INGEST_TOKEN` 用于桌面读写，`KOMA_PHONE_TOKEN` 用于 Android 上报，`KOMA_BAND_TOKEN` 用于手环写入，`KOMA_READ_TOKEN` 用于只读访问。每个密钥独立随机生成，至少 24 字符。
- `/healthz` 可匿名检查。默认情况下即使脱敏日视图也需要鉴权。仅在确需公开活动和健康摘要时才设置 `KOMA_PUBLIC=1`。

## 数据保留

| 数据 | 默认保留方式 |
| --- | --- |
| 设备状态、活动时段、位置、解锁、手环汇总与网站时段 | 设备状态持续更新，其余按各自的采样时间或区间保存。服务端不跟随手机和 Windows 的清理周期删记录。 |
| `/v1/events` 中的心跳、活动、位置和健康事件 | 只在业务数据发生变化时归档，重复补传仍可确认。新写入的私密活动只保留脱敏信息。日志包含历史版本，无法从日视图还原全部内容。默认不自动过期。 |
| `/v1/events/batch` 的幂等回执 | 长期保留，避免长期离线的设备再次提交同一批数据。 |
| SQLite 在线快照 | 每小时一次，保留最近 14 份。升级前快照、历史导出和旧数据库另存。 |

要缩减事件日志，先备份，再在已设置 `KOMA_DB_PATH` 的环境中预览。下例中的 30 天按服务接收时间计算。第二条命令会实际删除超期事件，不影响活动表、位置表、健康统计、网站时段或回执。未清理的旧日志和备份仍可能含历史敏感信息。SQLite 会复用空闲页，文件大小未必马上下降。

```sh
node server/dist/collector.mjs prune-events 30
node server/dist/collector.mjs prune-events 30 --apply
```

## 升级和恢复

1. 将 `koma-backup.py` 和 `recovery.py` 放在 `/opt/koma/server/`，部署 [备份服务](koma-backup.service) 和 [定时器](koma-backup.timer)，执行 `systemctl daemon-reload` 和 `systemctl enable --now koma-backup.timer`。已有定时器执行 `systemctl restart koma-backup.timer` 以启用整点调度。两个服务共用 `/etc/koma/collector.env`，默认写入 `/var/lib/koma`。备份目录只供定时快照使用。恢复目标的父目录要已存在并支持硬链接。
2. 升级前运行 `systemctl start koma-backup.service`，确认成功后将本次快照单独保存到轮转目录之外。用下面的恢复命令生成一个全新数据库，核对最新日期、设备与网站记录。备份和恢复均校验 SQLite 完整性。恢复目标不得是 `KOMA_DB_PATH`、已有文件或存在 SQLite 边车文件的路径。
3. 保留旧程序及快照。替换 Collector 并重启，检查 `/healthz`、私有日视图、旧客户端的 `day` 和 `overview`，再部署 Web 和客户端。现有 Node 库启动时会补齐表和索引，早期计划列原样保留。新库不建计划列，旧版程序回滚时需使用匹配的旧库。从内存会话版本首次升级后，Web 需要重新登录一次。
4. 若要切回快照，暂停上报，停止 Collector 和备份定时器并等待正在进行的备份结束。保留原库和对应的 `-wal`、`-shm`，将 Collector 和备份服务的 `KOMA_DB_PATH` 一起切到已恢复的新路径，再启动、核对并恢复上报。快照之后的写入只存在于原库，切换前应先核对差异。

```sh
# 从仓库根目录运行。源文件路径为示例，目标必须尚不存在。
python3 server/koma-backup.py backup
python3 server/koma-backup.py restore /srv/koma-upgrade/before.db /var/lib/koma/restored.db
```

### 历史数据

将私有日导出按 `YYYY-MM-DD.json` 命名，可以同时提供 `health.json`。用 `python3 server/import_history.py EXPORT_DIR NEW_DB` 导入全新离线库，需要同目录的 `recovery.py` 和 `migrations/`。导出文件能恢复的内容受当时导出字段限制，完整迁移请优先用 SQLite 快照。

仅有睡眠摘要时会恢复成一条记录。心率缺少精确采样时间时使用五分钟桶起点，缺少样本数时按 1 条处理。同一桶有多条详细记录时会中止导入。

旧 Python HTTP 服务使用不同的表结构。不要把旧库当作 Node 服务的工作库。将 `KOMA_DB_PATH` 指向离线的迁移目标后，运行 `node server/dist/collector.mjs replay OLD_PYTHON_DB` 可按接收顺序回放 `health_payloads` 中的完整心率窗口和健康记录。源库只读，失败则撤销本批写入。该命令只处理健康数据，其他旧记录须保留源库和日导出。

## 浏览器时段

桌面端通过 `POST /v1/browser/events` 提交经隐私规则筛选的前台区间。按设备和区间起点更新，重传同一时段不会累计。仅私有日视图返回 `browser_segments`。`GET /v1/browser/summary` 支持日期、设备和最多 31 天的时间范围查询。

## MCP

MCP 有两种只读接入方式。本地 stdio 使用 `server/mcp-server.mjs`，客户端通过 `node` 启动并使用 `KOMA_API_URL`、`KOMA_READ_TOKEN_FILE` 或 `KOMA_READ_TOKEN` 配置只读凭据。远程使用无状态 Streamable HTTP 的 `POST https://koma.3652424.xyz:8443/mcp`，仅接受 `Authorization: Bearer <KOMA_READ_TOKEN>`。写入 Token 会被拒绝，`GET` 和 `DELETE` 返回 `405`。

提供 9 个只读工具：

- `device_status`，包含 `is_idle` 和 `is_charging`
- `presence_snapshot`
- `recent_activity`
- `activity_timeline`
- `activity_summary`
- `health_summary`
- `browser_summary`
- `data_freshness`
- `daily_review`

全部工具声明 `readOnlyHint: true`、`destructiveHint: false`。`presence_snapshot` 和 `recent_activity` 严格脱敏，不含窗口标题、URL 参数或经纬度。

验证 MCP：

```powershell
node --test server/presence.test.mjs server/mcp-http.test.mjs
node server/check-mcp.mjs
```

## 集成测试

先构建 Web 和 Collector，准备 Playwright Chromium 和桌面端 Rust 测试可执行文件。运行 `node server/check-browser.mjs <测试程序路径>`。测试使用独立浏览器配置、回环地址和临时 SQLite，不会向线上写入测试网站。
