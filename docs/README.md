# Koma 开发与维护

[主页与安装说明](../README.md) · [主界面交接](Koma-主界面设计交接.md) · [桌面 IPC 契约](DriftGuard-前端设计与IPC契约.md) · [版本记录](https://github.com/icmmme/Koma/releases)

## 从哪里开始

| 要改什么 | 先看这里 |
| --- | --- |
| 导航、日期与设备筛选 | [App.tsx](../web/src/App.tsx) 和 [JournalView.tsx](../web/src/journal/JournalView.tsx) |
| Web 优先主入口与浏览器访问 | [hosted.tsx](../web/src/hosted.tsx) 和 [BrowserVisits.tsx](../web/src/journal/BrowserVisits.tsx) |
| 应用排行、分时记录和身体状态 | [界面与数据来源](Koma-主界面设计交接.md) 和 [统计函数](../web/src/journal/model.ts) |
| 桌面命令、托盘和更新 | [后台与托盘](../src-tauri/src/main.rs)、[面板和命令注册](../src-tauri/src/panel.rs)、[前端调用](../web/src/api/tauri.ts) 和 [Tauri 配置](../src-tauri/tauri.conf.json) |
| Windows 采集和本机存储 | [窗口采集](../crates/dg-win/)、[运行时](../crates/dg-runtime/)、[业务逻辑](../crates/dg-core/)、[SQLite](../crates/dg-storage/) 和 [本机迁移](../migrations/) |
| 浏览器同步状态机 | [browser_sync.rs](../src-tauri/src/browser_sync.rs) |
| 自建后端与 MCP | [Collector](../server/collector.mjs)、[日视图和写入](../server/domain/)、[SQLite](../server/database.mjs)、[迁移](../server/migrations/)、[MCP 工具](../server/mcp-tools.mjs) 和 [部署与恢复](../server/README.md) |
| 手机与手环 | [Android 伴侣说明](../android/README.md)、[华为健康调研](huawei-health/)、[华为健康桥接](../scripts/huawei_health_bridge.py) 和 [健康数据处理](../server/domain/health.ts) |
| 命令行与浏览器上下文 | [dg-cli](../crates/dg-cli/) 和 [浏览器扩展说明](../browser-ext/README.md) |

## 在 Windows 上验证

从仓库根目录执行。前端使用 Node.js 和 pnpm，版本可参照 [发布流程](../.github/workflows/release.yml)。桌面端还需要 Rust stable、MSVC C++ 构建工具和 WebView2。

### 前端和桌面端

```powershell
pnpm.cmd --dir web install --frozen-lockfile
pnpm.cmd --dir web run build
pnpm.cmd --dir web run build:web
pnpm.cmd --dir web test
cargo build -p driftguard-desktop --features custom-protocol
.\target\debug\driftguard-desktop.exe
```

调试本机日视图时运行 `pnpm.cmd --dir web run dev`，再从另一个终端运行 `cargo run -p driftguard-desktop`。本机记录需要 Tauri IPC。调试托管页面时使用 `pnpm.cmd --dir web run dev:web`，连接本地 Collector 并用只读密钥登录。

同一可执行文件默认启动后台并打开面板，传入 `--background` 只启动后台。重复启动会复用后台，`--panel` 仅供后台创建子进程。调试版可以将 `KOMA_DEV_DIR` 设为独立的临时目录，使用其下的 `DriftGuard` 数据库、18767 唤起端口和 18768 扩展端口，与已安装的客户端隔离。此模式不修改 Windows 启动项。验证时检查关闭面板后仍有记录写入、托盘能重新打开面板、托盘退出后两个进程均结束。

如果电脑只安装了 MinGW-w64，可用 `rustup override set stable-x86_64-pc-windows-gnu` 为本仓库选择已安装的 GNU 工具链，避免误用 Git 的 `link.exe`。运行 `rustup override unset` 可恢复默认工具链。发布构建仍使用 MSVC。

`dg-cli` 保留 `run`、`summary`、`replay` 和 `export-redacted`。`summary` 读取已保存的活动片段，`replay` 按所选规则从仍保留的原始事件重新计算日汇总。清理过原始事件的日期可能无法完整回放。计划管理、AI 分析和外发审计命令已移除。

### 按改动范围检查

```powershell
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

`server` 使用 Node.js 24、npm 和 Python 3。安装锁定依赖后，`npm test` 包含类型检查、单文件打包、日视图统计、MCP、HTTP 接口、备份和恢复测试。

```powershell
npm.cmd --prefix server ci
npm.cmd --prefix server test
```

`scripts` 的华为健康桥接测试为 `python -m unittest discover -s scripts -p "test_huawei_health_bridge.py"`。

`android` 单测（`ActivityRebuilderTest` 为纯 Java `main` 运行器）和离线 APK 构建命令见 [android/README.md](../android/README.md)。

## 文档怎么跟着版本走

| 变更 | 同一次提交里核对 |
| --- | --- |
| 页面、入口或操作改名 | 更新 [README](../README.md) 的用户步骤和 [主界面交接](Koma-主界面设计交接.md)。用示例数据替换受影响的截图，检查设备名、位置和窗口标题。 |
| 账号、数据上传或可见范围改变 | 对照公开与私密接口的返回字段，更新 README 的「多设备与隐私」。 |
| 新增或移除桌面命令 | 对照 `tauri::generate_handler!` 和前端调用，更新 [IPC 表](DriftGuard-前端设计与IPC契约.md) 的命令、参数和返回值。 |
| 安装或更新路径变化 | 同时检查 README、[发布模板](../.github/workflows/release.yml) 和安装版中的实际按钮。 |

### 更新自建服务

先按照 [升级和恢复步骤](../server/README.md#升级和恢复) 保存独立快照、验证恢复并更新 Collector。确认现有客户端仍能读取旧接口，再部署 `web/dist-web` 和新版客户端。日常备份轮转不应覆盖升级快照。

### 发布 Windows 版本

1. 对齐 [工作区版本](../Cargo.toml)、[锁文件](../Cargo.lock) 和 [Tauri 版本](../src-tauri/tauri.conf.json)。在准备发布的提交上完成构建和测试。
2. 推送对应的 `v主版本.次版本.修订号` 标签会触发「Release Koma」。只更新文档时无需创建版本标签。
3. 在 [Releases](https://github.com/icmmme/Koma/releases) 补充本版具体变化。核对 Windows 安装包、同名 `.sig` 和 `latest.json`，确认上一版客户端能检查到新版本。README 使用稳定的最新版本链接。

## 设计沿革

以下资料记录早期时间账本、浮窗和底层架构的设计背景。当前操作入口见 [主界面交接](Koma-主界面设计交接.md)。

- [早期产品设计](DriftGuard-产品设计.md) · [早期架构与工程规范](DriftGuard-架构与工程规范.md)
- [ADR 0001 · 工作区基础设施](adr/0001-stage0-workspace-foundation.md)
- [ADR 0002 · DPAPI 与 SQLCipher](adr/0002-dpapi-and-sqlcipher-deferral.md)
- [ADR 0003 · 更名与 V4 账本](adr/0003-koma-v4-ui-and-rebrand.md)
