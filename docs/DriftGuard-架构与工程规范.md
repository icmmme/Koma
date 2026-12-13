# 早期架构与工程规范 · DriftGuard

> 本文记录 [早期产品设计](./DriftGuard-产品设计.md) 对应的架构和工程约束。当前模块入口、构建与发布步骤见 [开发与维护](README.md)，桌面接口见 [IPC 契约](DriftGuard-前端设计与IPC契约.md)。

> **v0.1.1 历史记录**
> - 数据库迁移 `0001..0004` 已统一收拢至根目录 `migrations/`（`0004_daily_plan_totals.sql` 已合并归位）；
> - 前端（`web/src/v4/` + `KomaGlanceWidget`）已收敛为 Koma V4 界面并与 `src-tauri` 对接，前端/Rust DTO 目前为同构手写维护（`ts-rs` / `tauri-specta` 自动化尚未接入，待下一步结构收口）；
> - Windows DPAPI 主密钥已落地，SQLCipher 编译集成依 [ADR 0002](./adr/0002-dpapi-and-sqlcipher-deferral.md) 延后启用。

---

## 1. 核心架构设计

### 1.1 静态模块与依赖边界

采用 **Functional Core, Imperative Shell（纯函数内核 + 命令式外壳）**：所有状态机、切片切块、防摸鱼结算、规则/BM25 匹配和按日汇总逻辑全部收敛到零外部依赖的 `dg-core`；Windows API、数据库 IO、模型网络请求和前端界面全部隔离在外层，依赖箭头严格单向。

```mermaid
flowchart TB
    subgraph UI["表现与入口层 (薄壳)"]
        TAURI["src-tauri (Tauri + WebView2 浮窗与主面板)"]
        CLI["dg-cli (阶段 0 无界面原型 + 离线回放评测)"]
        EXT["browser-ext (Chrome / Edge 可选扩展)"]
    end

    subgraph SHELL["命令式外壳 (脏活与外部 IO 隔离)"]
        RUNTIME["dg-runtime (唯一 Actor 事件循环 + 异步 Worker 池)"]
        WIN["dg-win (Win32 Hook / UIA / Core Audio / OCR / 截图)"]
        STORAGE["dg-storage (SQLite WAL / SQLCipher + DPAPI)"]
        LLM["dg-llm (OpenAI 兼容接口 / 脱敏 / 外发日志 / 预算)"]
    end

    subgraph CORE["纯函数内核 (100% 纯 Rust)"]
        ENGINE["dg-core (空闲状态机 / 切片切块 / 防摸鱼 / 规则与 BM25 / 汇总)"]
        CFG["configs/rules.toml (声明式应用规则 / 黑白名单 / Prompt 模板)"]
    end

    TAURI --> RUNTIME
    CLI --> RUNTIME
    EXT -. "127.0.0.1 HTTP/WS + Token" .-> RUNTIME

    RUNTIME --> ENGINE
    RUNTIME --> WIN
    RUNTIME --> STORAGE
    RUNTIME --> LLM

    WIN --> ENGINE
    STORAGE --> ENGINE
    LLM --> ENGINE
    ENGINE -. "读取只读配置" .-> CFG
```

#### Crate 职责与依赖约束

| 模块 | 职责 | 允许依赖 | 严禁引入的依赖 |
| --- | --- | --- | --- |
| `dg-core` | 核心领域模型、时间类型、空闲状态机、时间片/活动块切分、防摸鱼双门槛结算、规则/BM25 匹配、预算调度、按日汇总 | 纯 Rust 标准库、序列化/正则/基础工具库 | `windows`、`tokio`、`rusqlite`、`reqwest`、`tauri`、任何文件或网络 IO |
| `dg-win` | `SetWinEventHook`、低频心跳、`GetLastInputInfo`、按需音频 `IAudioMeterInformation`、低频画面变化检测、UIA/COM 适配器、裁剪截图与 `Windows.Media.Ocr` | `dg-core`、`windows` crate | `rusqlite`、`reqwest`、`tauri` |
| `dg-storage` | SQLite WAL 单写者队列、Schema 迁移、阶段 1 接入 SQLCipher + Windows DPAPI 密钥管理、事实查询与派生落盘 | `dg-core`、`rusqlite` / `sqlcipher`、`windows`（仅 DPAPI） | `reqwest`、`tauri`、UI/Hook 逻辑 |
| `dg-llm` | OpenAI 兼容客户端、外发前文本脱敏、`outbound_log` 记录、离线队列、Prompt 渲染与结构化 JSON 校验 | `dg-core`、`reqwest`、`serde_json` | `windows`、`rusqlite`（通过 `dg-runtime` 落盘）、`tauri` |
| `dg-runtime` | 唯一 Actor 事件循环、统一 `mpsc` 事件队列、异步 Worker 池调度与超时熔断、本地 HTTP/WS 服务（供扩展直连） | `dg-core`、`dg-win`、`dg-storage`、`dg-llm`、`tokio` | UI 渲染逻辑、`unsafe` Win32 细节 |
| `dg-cli` | 阶段 0 无界面采集原型入口、脱敏日志导出、离线回放评测（`replay`）与覆盖率/错归率统计 | `dg-runtime`、`dg-core`、`dg-storage` | `tauri` |
| `src-tauri` | 薄壳：窗口生命周期（浮窗常驻、主面板关闭即销毁）、IPC 命令转发、系统托盘 | `dg-runtime`、`dg-core`、`tauri` | 业务状态机、账本统计/汇总计算 |
| `browser-ext` | 可选 Chrome/Edge 扩展：监听 Tab 切换与页面加载，上报完整 URL、DOM 摘要、无痕状态与媒体播放状态 | 浏览器 WebExtensions API | 直接读写本地数据库或绕过 Token 校验 |

---

### 1.2 运行时数据流（单一 Actor + 事实与派生分离）

- **唯一写状态核心**：外部所有输入事件全部排入 `mpsc` 队列，由 `dg-runtime` 的唯一 Actor 顺序送入 `dg-core` 处理，彻底消除多线程共享状态锁。
- **事实只追加，派生可重算**：只有 `raw_event` 和 `user_correction` 是不可变事实源；`segment`、`block`、`auto_attribution` 和日报均是从事实流确定性派生的结果，支持随时按天重算。
- **叠加优先级硬隔离**：查询与汇总视图严格按 `用户修正 > 最终自动 > 暂定自动` 叠加，深度层永远只写自动归属，从结构上杜绝覆盖用户决定。

```mermaid
flowchart LR
    subgraph IN["外部事件源"]
        E1["Win32 切窗与心跳"]
        E2["GetLastInputInfo 秒级密度"]
        E3["浏览器扩展本地推送"]
        E4["用户手动修正"]
    end

    Q["统一 mpsc 事件队列"]
    ACTOR["核心引擎 Actor (独占状态, 无锁)"]

    subgraph FACT["事实层 (只追加, 永不篡改)"]
        F1[("raw_event")]
        F2[("user_correction")]
    end

    subgraph WORKER["异步 Worker 池 (带超时熔断)"]
        W1["UIA / 音频 / 截图 OCR"]
        W2["文本与视觉模型批量分析"]
    end

    subgraph DERIVE["派生层 (随时可按天重算)"]
        D1[("segment / block")]
        D2[("auto_attribution (暂定与最终)")]
        D3["日报叠加视图: 用户修正 > 最终 > 暂定"]
    end

    E1 --> Q
    E2 --> Q
    E3 --> Q
    E4 --> Q
    Q --> ACTOR

    ACTOR -->|"只追加"| F1
    ACTOR -->|"只追加"| F2
    ACTOR -->|"派发耗时任务"| W1
    ACTOR -->|"按预算派发"| W2
    W1 -->|"结果回传"| Q
    W2 -->|"结果回传"| Q

    ACTOR --> D1
    ACTOR --> D2
    F2 --> D3
    D2 --> D3
```

---

## 2. 推荐仓库目录结构

```text
driftguard/
├── Cargo.toml                 # Workspace 配置与统一 lints（禁 unwrap/expect 等）
├── crates/
│   ├── dg-core/               # 纯函数内核（#![forbid(unsafe_code)]）
│   ├── dg-win/                # Windows 采集与适配（唯一允许 unsafe 的 crate）
│   ├── dg-storage/            # SQLite / SQLCipher 持久化与迁移执行器
│   ├── dg-llm/                # 模型客户端、脱敏、外发日志与 Prompt 校验
│   ├── dg-runtime/            # Actor 事件循环、Worker 调度与本地扩展接口
│   └── dg-cli/                # 阶段 0 原型入口 & replay 离线评测工具
├── src-tauri/                 # Tauri 壳 + React 前端（浮窗 / 主面板 / 设置）
├── browser-ext/               # Chrome / Edge 可选浏览器扩展
├── configs/
│   ├── rules.toml             # 声明式应用规则、黑白名单、阅读白名单
│   └── prompts/               # 版本化文本与视觉 Prompt 模板（*.md）
├── migrations/                # 递增式 SQLite 迁移脚本（0001_init.sql ...）
└── docs/
    ├── DriftGuard-产品设计.md
    ├── DriftGuard-架构与工程规范.md
    └── adr/                   # 重大技术取舍记录（Architecture Decision Records）
```

---

## 3. 六条硬工程规范

### 规范 1：依赖与 `unsafe` 物理围栏
- **强制禁用不安全代码**：除 `dg-win` 外，其余所有 crate 根文件首行强制声明 `#![forbid(unsafe_code)]`。
- **`unsafe` 最小化与说明**：`dg-win` 中每处 `unsafe` 块必须紧贴 `// SAFETY:` 说明前置不变量；严禁将原始 Win32 句柄（如 `HWND`、`HANDLE`）或 COM 接口泄漏到 `dg-win` 之外，必须翻译成 `dg-core` 的标准事件枚举。
- **前后端契约自动生成**：Rust 到前端的 IPC DTO 必须通过 `ts-rs` 或 `tauri-specta` 自动生成 TypeScript 类型，禁止手写两份结构定义；前端（React）严禁实现任何时长计算、跨天拆分或防摸鱼结算逻辑。

### 规范 2：时间与账本不变量
- **强类型时间戳**：禁止用裸 `i64`/`u64` 传递时间，必须使用强类型 `UtcMs`（墙钟展示与本地日期定位）和 `MonoMs`（单调时钟算时长），防止用户修改系统时间或切换时区导致负时长。跨午夜拆分只在「按日聚合」这一处统一完成。
- **三条强制账本不变量（每次提交必跑单测断言）**：
  1. 任意 `segment` 区间无重叠、无负时长；
  2. 每个 `block` 满足 `sum(attribution.duration_ms) == block.duration_ms`；
  3. 日报所有分类时长之和严格等于当日电脑使用总时长。
- **递增数据库迁移**：所有表结构变更必须新增 `migrations/000N_<desc>.sql`，严禁修改已发布的旧迁移文件。

### 规范 3：并发、超时与永不崩溃原则
- **核心路径无锁化**：引擎状态由 `dg-runtime` 的唯一 Actor 独占持有，严禁跨线程 `Arc<Mutex<EngineState>>`；耗时任务全部交给无状态后台 Worker，结果通过 `mpsc` 通道回传。
- **外部操作强制超时熔断**：UIA/COM 读取 ≤ `200ms`、系统 OCR ≤ `1s`、模型请求 ≤ `30s`。遇到管理员权限窗口（UIPI `ACCESS_DENIED`）、超时或接口异常一律静默降级返回 `None`，绝不阻塞采集主循环或事件泵。
- **生产代码禁用 panic 原语**：在 Workspace `Cargo.toml` 中通过 Clippy 强制开启 `unwrap_used = "deny"` 和 `expect_used = "deny"`（仅单元测试与基准代码豁免）。库层使用 `thiserror` 定义明确错误枚举，二进制入口使用 `anyhow`。

### 规范 4：类型级隐私防泄漏
- **敏感文本包装类型**：为窗口标题、完整 URL、页面 DOM 摘要与 OCR 文本定义 `Redacted<String>` 包装类型，其 `Debug` 与 `Display` 默认只输出字节长度或哈希摘要，从类型层面杜绝调试日志误打印用户隐私。
- **统一日志通道**：生产代码禁止使用 `println!` / `eprintln!` / `dbg!`，统一走 `tracing`；调试日志文件严禁记录任何敏感文本。
- **金丝雀隐私测试（Canary Test）**：集成测试必须向黑名单应用或无痕窗口注入唯一随机标记串，跑通采集 → 落盘 → 分析 → 外发整条链路后，断言该标记串在数据库、调试日志与 `outbound_log` 中出现次数全部为 `0`。

### 规范 5：规则与 Prompt 版本化 + 离线回归
- **配置外置**：应用标题正则、默认黑白名单、阅读类白名单及模型 Prompt 模板均存放在 `configs/` 下版本化管理，不把易变规则硬编码进 Rust 的大段 `if-else`；每次归属记录关联所用 `rule_version` 或 `prompt_version`。
- **先评测再合入**：凡修改活动块切分规则、空闲阈值、防摸鱼双门槛、BM25 权重或 Prompt，必须先对阶段 0 留存的 3 天脱敏评测集运行 `dg-cli replay`，对比自动归类覆盖率、错归率与 Token 消耗无明显退化后方可合并。

### 规范 6：本地质量门禁与变更纪律
- **提交前一键门禁**：每次提交前必须全部通过：
  - `cargo fmt --check`
  - `cargo clippy --workspace --all-targets -- -D warnings`
  - `cargo test --workspace`
- **提交与里程碑纪律**：结构性重构与新功能开发分提交；每个阶段验收通过后打里程碑 Tag（`v0.0-proto` → `v0.1-recorder` → `v0.2-mvp` → `v0.3-depth`）；遇到重大架构调整（如引入本地 ONNX 增强包、更换浮窗渲染方式）必须在 `docs/adr/` 记录半页纸背景与取舍。

---

## 4. 分阶段开发与并行协作策略

- **阶段 0（无界面原型）与阶段 1 早期 — 单线锁定契约**：此时仓库刚开始搭建，`SystemSignal`、`SideEffect`、`UtcMs/MonoMs`、Actor 通道及核心数据库表结构尚未冻结，应单线推进，优先跑通「采集 → 落盘 → 3 天脱敏日志回放」，把契约与门禁钉死。
- **阶段 2 与阶段 3（契约稳定后）— 按 crate 边界并行**：待 `dg-core` 接口与生成的 TS DTO 稳定后，各外围模块彻底解耦，可并行拆分为独立任务推进（或使用多智能体协作）：
  - 前端 UI：`src-tauri` + React 浮窗/主面板（仅消费生成的 TS DTO）；
  - 浏览器增强：`browser-ext`（本地 HTTP/WebSocket + Token/Origin 校验）；
  - 系统适配：`dg-win` 高级适配器（UIA 地址栏、Office COM、音频/低频画面检测）；
  - 模型接入与验证：`dg-llm`（OpenAI 兼容接入、脱敏、外发日志）与 `dg-core` 金丝雀/边界测试。
