# Koma SQLite Collector

当前入口为 `https://koma.3652424.xyz:8443`。DNS 仅解析域名。海外 VPS 的 Nginx 监听 8443，直接转发给同机的 127.0.0.1:4823。80 端口提供 HTTP-01 验证，443 保留给原有服务。客户端地址无需额外路径。

## Web 主入口

客户端功能优先在 web/src/hosted.tsx 和共享的 journal 组件中实现。使用 `pnpm.cmd --dir web run dev:web` 在 127.0.0.1:1421 开发，API 请求代理到本机 Collector 的 4823 端口。使用 `pnpm.cmd --dir web run build:web` 生成 web/dist-web，把构建产物部署到海外 VPS 的 /var/www/koma/current。桌面版保留原有构建入口。

网页只使用同源 API。只读密钥仅在登录时通过 Authorization 发送，浏览器使用 Secure、HttpOnly、SameSite=Strict 会话 Cookie。会话保存在单个 Collector 进程内，最多 12 小时，仅允许读取日视图、概览和同步状态。退出后服务器立即撤销该会话。

构建完成后，使用具备 Playwright 和 Chromium 的环境执行 `node server/check-web.mjs`。测试使用临时数据库和随机凭据，不连接生产服务。

## 构建与验证

在仓库根目录使用 Node.js 24 和已安装的 cloud 依赖。构建时复用 cloud 内的 SQL、写入和查询模块，运行时无需 Worker 或 D1。

```powershell
pnpm.cmd --dir cloud install --frozen-lockfile
pnpm.cmd --dir cloud exec node -e "require(require.resolve('esbuild',{paths:[require.resolve('wrangler')]})).buildSync({entryPoints:['../server/collector.mjs'],bundle:true,platform:'node',format:'esm',loader:{'.sql':'text'},outfile:'../server/dist/collector.mjs'})"
python -m unittest discover -s server
```

入口配置见 [koma.nginx.conf](koma.nginx.conf)。先验证 DNS 和 HTTP-01，再启用证书配置。服务端部署构建产物到 `/opt/koma/server/collector.mjs`。systemd 从 `/etc/koma/collector.env` 读取配置，数据库位于 `/var/lib/koma/collector.db`。旧版 Python 服务仅用于过渡期回滚，数据库结构不同。

- `KOMA_INGEST_TOKEN` 用于桌面读写，`KOMA_PHONE_TOKEN` 用于 Android 上报，`KOMA_BAND_TOKEN` 用于手环写入，`KOMA_READ_TOKEN` 用于只读访问。每个密钥独立随机生成，至少 24 字符。
- `/healthz` 可匿名检查。默认情况下即使脱敏日视图也需要鉴权。仅在确需公开活动和健康摘要时才设置 `KOMA_PUBLIC=1`。
- 每小时通过 SQLite 在线备份生成快照，保留最近 14 份。旧数据库及迁移前导出单独保留。

## 浏览器时段

桌面端通过 `POST /v1/browser/events` 提交经隐私规则筛选的前台区间。按设备和区间起点更新，重传同一时段不会累计。仅私有日视图返回 `browser_segments`。网站用时已经包含在设备用时里。

`GET /v1/browser/summary` 默认上海自然日，可指定 `date=YYYY-MM-DD`、`device_id`，或用 `from` 和 `to` 给出左闭右开的 Unix 毫秒范围，上限 31 天。`audible_ms` 代表前台标签页有声音的时长。

## MCP

在仓库根目录运行 `npm.cmd ci --prefix server`。使用 Node 24，MCP 客户端启动命令为 `node`，参数为 `server/mcp-server.mjs` 的绝对路径。通过环境变量 `KOMA_API_URL` 指定 Collector，`KOMA_READ_TOKEN_FILE` 指向只读密钥文件，或通过 `KOMA_READ_TOKEN` 注入凭据。不要向客户端提供写入密钥。

已实现 device_status、activity_timeline、activity_summary、health_summary、browser_summary、data_freshness 和 daily_review。运行 `node server/check-mcp.mjs` 可以用只读权限逐个调用并检查结果。每日复盘按设备累计用时和合并后的活跃区间分别计算，网站时长单独显示。

## 集成测试

先构建 Web 和 Collector，准备 Playwright Chromium 和桌面端 Rust 测试可执行文件。运行 `node server/check-browser.mjs <测试程序路径>`。测试使用独立浏览器配置、回环地址和临时 SQLite，模拟 Windows 前台时段。不会向线上写入测试网站。

MCP 同时提供无状态 Streamable HTTP 只读端点 `POST /mcp`。远程客户端（如 PA）可使用 `StreamableHTTPClientTransport` 直连 `https://koma.3652424.xyz:8443/mcp`，通过 `Authorization: Bearer <KOMA_READ_TOKEN>` 提供只读密钥。
