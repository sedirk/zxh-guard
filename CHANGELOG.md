# 变更记录

## 2.0.1

- **修复控制面轮询阻塞事件循环、磁盘全量哈希风暴与请求日志污染（`lib/gateway.js` + `lib/net-isolate.js` + `packages/core-node/lib/core-service.js` + `apps/core-tauri/src-tauri/src/vpn.rs`）**：
  - 网关请求统计与 `requests.jsonl` / `recentRequests` 排除 `/api/v2/*`、`/status`、`/health*`、`/quota`、`/proxy.pac`、`/vpn/*` 与 `OPTIONS` 预检，彻底消除高频控制面轮询冲没真实 AI 请求记录与同步写盘阻塞。
  - 为 `lib/net-isolate.js` 的实时 `os.networkInterfaces()` 探测增加 10 秒 TTL 缓存（显式传入接口对象时直通不缓存，`resetAgents()` 与 `/api/v2/probe` 自动失效刷新），消除单次 6–12ms 的事件循环同步卡顿。
  - `/api/v2/status` 默认复用 5 秒内已同步的 Rust VPN 快照（带 `?refresh=1` 时强制同步），且 Rust `vpn.rs` 的 `snapshot()` 对 `zju-connect.exe` 的 SHA-256 校验增加路径/大小/修改时间元数据缓存，避免停机直连态每轮轮询同步读盘哈希整个二进制文件。
- **修复校外 VPN 隧道热路径、布尔返回值语义、`Degraded` 状态误判与日志监控（`lib/vpn-provider.js` + `lib/gateway.js` + `apps/core-tauri/src-tauri/src/vpn.rs` + `apps/core-tauri/src-tauri/src/control_server.rs`）**：
  - `RustVpnTunnelProxy.ensureReady()` 返回值恢复为与 1.x `TunnelManager` 一致的严格布尔值（修复返回 `{ ok: false }` 真值对象导致 `gateway.js` 6 处 `if (ok)` 误判成功并继续打向失效端口的问题），并增加缓存窗口快路径、并发去重与 `touch()` 5 秒节流。
  - 修复 `gateway.js` 的 `recoverTunnelRoute()` 对 Rust 托管隧道误按无主外部隧道跳过重启的问题。
  - 优化 Rust `vpn.rs` 的 `ensure_ready()`：就绪态走无全局 `op_lock` 排队与免读盘快路径；`Degraded` 状态先复探或干净停机再重建，避免落入 `start_locked` 误报端口占用；恢复内部重启时保留 `pinned_by_user` 状态；修复 `start_locked` 未接入 `attach_log_stream` 导致日志分类与异地互踢检测失效的缺陷；支持 `skipDomainResource` 配置并提取 `build_zju_connect_args` 单测；`control_server.rs` 启用 `TCP_NODELAY`。

## 2.0.0

- **品牌升级与核心解耦（`zxh-guard` → `zxh-nuaa-connect` v2.0.0 Monorepo）**：
  - 拆分为独立运行主核（`apps/core-tauri` + `packages/core-node`）与轻量 PI-Desktop 薄桥接插件（`packages/pi-desktop-plugin`，插件 ID `local.zxh-nuaa-connect`）。
  - 独立数据目录迁至 `%APPDATA%\zxh-nuaa-connect`（首次启动无损迁移旧插件 `config.json`），运行态发现文件写入 `%LOCALAPPDATA%\zxh-nuaa-connect\core-runtime.json`。
- **Tauri 2 + Rust 独立主核（`apps/core-tauri`）**：
  - 内置系统托盘、暗色五页签工作台（概览与 VPN 守护 / 多账号号池与双开关端点 / 实时模型定价与多客户端一键接入 / 网关与安全配置 / 诊断与实时日志）、独立本地控制面（`control_server.rs`，提供 `/proxy.pac`、`/internal/health`、`/internal/vpn/*` 与 `/internal/window/show`）及受管 Node Sidecar 生命周期（`sidecar.rs`）。
  - 完整继承 1.12.0 多账号轮询、按周期重置自动编排、RPM 同层分流、顺序/并发双开关热协调与实时模型单价/峰谷查询；修复冷启动配置加载竞态、暗色模式下模型卡片/复制态/Toast 高对比度样式，以及 5 秒状态轮询保留代码/日志选区不打断复制。
  - **统一单会话 Rust VPN 守护（`vpn.rs` + `job_guard.rs` + `sysproxy.rs` + `pac.rs`）**：Windows Job Object（`KILL_ON_JOB_CLOSE`）根除孤儿进程；用真实校内 HTTPS 业务探活替代仅端口检测；识别异地登录踢下线进入 `kicked` 终态防重连风暴；原生 WinINet API 代理切换带快照备份与退出恢复；Node 后端通过 `lib/vpn-provider.js` 委托 Rust 唯一 VPN 会话，彻底消灭多实例互踢断联。
- **多客户端接入支持（`packages/core-node/lib/client-presets.js` + `lib/gateway.js` + `lib/responses-compat.js`）**：
  - 保证 **PI-Desktop** 原功能零退化，并新增 **Codex（CC Switch / OpenAI Responses）**、**Antigravity（CC Switch / OpenAI & Anthropic）** 与 **DSH（参考原版 `zxh-guard`）** 一键接入预设。
  - 网关新增共享容量冷却窗口（冷却期内 200 空流自动转 HTTP 429 + `Retry-After` + `retry_after_seconds`，非冷却期保持 502）、占位密钥剥离与 `Authorization` / `x-api-key` 双头注入、以及 Codex OpenAI Responses 完整请求/流式兼容增强。
- **薄桥接 PI-Desktop 插件（`packages/pi-desktop-plugin`）**：
  - 零本地网关与零 VPN 进程依赖，通过 `core-runtime.json` 自动发现主核，完整保留 8 项快捷命令、上下文状态浮卡（离线优雅回退）、实时模型定价快捷查询、协议桥接通知轮询与唤起独立 Tauri 2 主核窗口。

## 1.12.0
- **彻底移除「1214+峰谷计费模式 (实验性)」并保持旧配置向后兼容（`lib/ds1214-bypass.js` 已删除 + `lib/config.js` + `lib/config-admin.js` + `lib/gateway.js` + `main.js` + `renderer/config.html` + `config.example.json` + `manifest.json` + `README.md`）**：
  - 鉴于智小航上游 `1214` 权重路由与思考池持续漂移，彻底删除实验性 `ds1214Only` 模块、双通道锁定拦截逻辑、配置面板开关/警告/专用芯片/诊断行、上下文浮卡状态行及全部 1214 提示文案。
  - 旧版 `config.json` 中若残留 `ds1214Only` 字段，加载时静默忽略绝不报错，在配置面板执行保存时自动清理该废弃键。
- **流式稳定性与诊断全面加固（`lib/gateway.js` + `renderer/config.html` + `test/run-tests.js`）**：
  - **空流重试止损与防误切隧道**：按单次尝试时长与累计请求耗时引入空流止损阈值（默认单次静默 `>=15s` 或累计 `>=20s` 直接止损返回带 `stop_loss` / `attempt_ms` / `elapsed_ms` / `bytes` 诊断信息的 HTTP 502），避免上游长静默被重复重试导致连环超时或触发客户端二次发包；收到上游 `text/event-stream` 空流或上游响应头超时/长静默断连时，不再误判为校外网络故障而强切私有 VPN 隧道。
  - **客户端中止立即短路与状态精准区分**：`pumpStream` / `pumpBridgedStream` 与 `readBody` 实时响应 `abort.signal` 并在客户端取消时立即销毁上游连接并短路返回，不再污染 `emptyStreamRetries` 或继续重试/切隧道；区分正常 200 完成（`finish` / `writableEnded`）、上游中途断流（`streamError`）与真实客户端取消（`aborted`），消除正常响应或上游断流被误标为 `[已取消]`。
  - **`hasContentPayload` 转义字符与思考/工具事件修复 + 有界流内存**：支持 `\n`、`\"` 等 JSON 转义字符开头的正文与思考内容，补齐 `reasoning` / `thinking` / `partial_json`、OpenAI Responses `response.reasoning*.delta` / `refusal.delta` 及 Anthropic `text_delta` / `thinking_delta` / `tool_use` 识别（不误匹配对象元数据与错误响应）；`pumpStream` 首包写出后立即释放缓冲文本，避免长流内存持续增长。
  - **通用流诊断遥测**：为所有模型与协议记录轻量 `streamDiag`（`ttfbMs` / `ttftMs` / `streamMs` / `bytes` / `chunks` / `sawReasoning` / `sawContent` / `sawToolCall` / `returnedModel`），并在配置面板「最近转发记录」中直观展示 `[首字...]`、`[思考]`、`[工具]`、`[空流重试]`、`[空流止损]`、`[上游断流]` 标签。
- **实时模型列表直接展示精确生效单价（`lib/quota.js` + `renderer/config.html` + `test/run-tests.js`）**：
  - `parseModelPricing()` 补齐 `cache_read_price` / `cache_write_price`、多档 `pricing_profile.tiers` 识别与 `1 元 = 100 算力值` 换算（`effectiveInputPoints` / `effectiveCacheReadPoints` / `effectiveOutputPoints`），并修复 `null` 未标价虚拟路由模型（如 `smart`）被误转为 `0` 的问题。
  - 配置面板「列出当前上游全部可用模型」卡片直接以两行紧凑形式展示各模型当前实时生效的 **输入 / 缓读 / 输出 算力值/M**（含多档阶梯标识与免费/未标价区分），悬停 tooltip 同步补充 `¥/M`、基准目录价与阶梯明细，并在拉取后自动把实时单价同步到上方常用预设模型芯片与峰谷/加成提示栏。

## 1.11.4

- **PI-Desktop `0.25.2` 默认适配：`/v1/models` 动态上下文窗口探测对齐（`lib/gateway.js` + `test/run-tests.js` + `manifest.json` + `README.md`）**：
  - 对齐 PI-Desktop `0.25.2` PR `#3063`（本地 OpenAI-compatible 引擎动态探测读取顶层 `max_model_len` 与 `meta.n_ctx`）：`enrichModelsListPayload()` 新增统一窗口解析 `readContextWindow()`，在顶层与 `model_info` 内同时识别 `context_window` / `context_length` / `inputTokenLimit` / `contextWindow` / `max_model_len` 以及 `meta.n_ctx`（全部经 `positiveFiniteNumber` 正有限数校验，拒绝 0、负数与字符串）。
  - 模型条目已有或提升得到有效上下文窗口时补齐顶层 `context_window`，顶层缺少有效 `max_model_len` 时一并补齐；绝不覆盖上游已提供的有效值，原 `model_info` 保持不变，继续严守「绝不把 `model_info.max_tokens` 误提升为 `max_output_tokens`」保护规则。
  - `manifest.json` 版本升至 `1.11.4`，`engines.piDesktop` 保持 `>=0.24.0`（向下兼容，默认面向 `0.25.2`）。

## 1.11.3

- **「1214+峰谷计费模式 (实验性)」文案与提示同步更新（`renderer/config.html` + `main.js` + `lib/ds1214-bypass.js` + `manifest.json` + `README.md` + `test/run-tests.js`）**：
  - 鉴于智小航上游 `deepseek-flash` 三协议已全面切换至 `1214` 权重（全天固定价），原实验性通道开关的核心差异化价值在于锁定 `deepseek-v4.1-flash × POST /v1/responses` 实现 **1214 权重 + 峰谷半价计费**（并保留 `deepseek-flash × POST /v1/chat/completions` 作为稳定固定价对照通道）；统一将配置面板开关、状态徽标、诊断栏、上下文浮卡、命令提示、拦截提示与文档中的模式名称更新为「**1214+峰谷计费模式 (实验性)**」，同步明确标注两通道计费差异（峰谷半价 vs 全天固定价），底层配置键 `ds1214Only` 与路由行为完全保持向后兼容。

## 1.11.2

- **隧道 `HTTP 403/483 text/html` 0-Token 基线探针分流与双路自愈 + 诊断日志增强（`lib/gateway.js` + `lib/waf-learn.js` + `lib/sanitize.js` + `test/run-tests.js`）**：
  - **0-Token 极短基线探针分流（`lib/gateway.js`）**：当 `route=tunnel` 收到非 5xx 的 `HTTP 403/483` HTML/拦截页（含带有“访问被禁止 / 仅限校内访问”字样的 403 分支）时，不再直接返回 `502 ZHIXIAOHANG_OFF_CAMPUS` 耗尽客户端重试，而是先经同一隧道发 1 次无效鉴权头的极短 `"ok"`（或原方法 GET）0-Token 基线探针：
    - 若基线返回 `HTTP 401/400/200` 非 HTML API 响应（证明隧道完全健康、系当前请求正文触发校内 WAF 403/483）→ 强制归类为 WAF 拦截并进入 `tryWafAutoRecover()` 透明二分打散自愈（且自学习探针同步识别该状态码 HTML 拦截页；关闭自学习或无法自愈时精准返回 `HTTP 403 ZHIXIAOHANG_WAF_BLOCKED`）；
    - 若基线同样返回 `403/483` / HTML 拦截页或隧道网络错（证明该条 VPN 隧道会话/出口软失效）→ 标记隧道降级并通过并发单飞锁 `recoverTunnelRoute(..., { forceRestart: true })` 重启私有隧道并透明重试当次请求（每请求最多 1 次，防死循环）。
  - **WAF 识别补齐（`lib/waf-learn.js`）**：扩展标题匹配覆盖 `访问被禁止` / `403 Forbidden`，并为不含校内认证提醒词的隧道 `HTTP 403 text/html` 增加 `suspected`（`tunnel-http403-html`）识别分支（含校内认证提醒词的 403/483 仍交由网关基线探针动态裁决）。
  - **脱敏诊断摘要日志（`lib/sanitize.js` + `lib/gateway.js`）**：新增 `summarizeHtmlResponse()`，在 `sanitizedResponse()` 日志中安全记录上游 `Server` 头、HTML `<title>` 与白名单提取的提示句摘要（绝不回显任意私有正文），便于第一时间定位拦截来源。

## 1.11.1

- **校内 WAF 深度自修复加固（`lib/sanitize.js` + `lib/waf-learn.js` + `lib/gateway.js` + `test/run-tests.js`）**：
  - **符号边界零宽打散与 JSON 转义模式修复（`lib/sanitize.js`）**：新增 `neutralizeTextWithMarker()` 并接入 `splitMatchedKeyword()`，除字母数字词段外同步打散常见 WAF 符号组合（`<?`、`<%`、`<!`、`</`、`${`、`$(`、`$_`、`..`、`/*`、`*/`、`--`、`||`、`&&`、`func(`），实测覆盖 `${jndi:`、`eval(`、`subprocess.Popen(` 等符号敏感规则；新增仅当次请求生效的 `exactReplacements` 窗口级替换，严格保护 `PROTECTED_VALUE_KEYS` 与独立/内联 `data:...;base64,...` 载荷；修复含引号/反斜杠/换行等 JSON 需转义字符的关键词被 `rawText` 快速拒绝跳过的缺陷。
  - **长上下文尾部优先分组二分 + 同段多触发点验证修复（`lib/waf-learn.js`）**：重构分组定位为 `locateBlockedGroup()`（尾部优先 1 探针快检 + 倒序 60KB 分批 + 批内右侧优先二分 + 已验证安全组缓存跳过），避免 100+ 步长上下文在历史无害段烧光探针；默认预算提升至 `maxRounds=6 / maxProbes=96 / timeoutMs=12000` 并为验证阶段预留探针；修复边界二分 off-by-one，并将 Step 5 验证收敛至首触发前缀 `verifyBase = targetSeg.slice(0, end)`，彻底解决同段多触发点相互干扰误判失败的问题；无法提炼安全通用短词时自动回退为本次请求专用的 `exactReplacements` 窗口级零宽中和，保活长链路子 Agent 且不污染 `waf-learned.json`。
  - **单请求多轮透明自修复（`lib/gateway.js`）**：`tryWafAutoRecover()` 接入 `exactReplacements` 与新预算，请求主循环 3 处 WAF 拦截捕获分支由单次尝试升级为最多 3 轮透明自修复（`MAX_WAF_RECOVER_ATTEMPTS = 3`），继续保持 0 Token 无效鉴权探针与流式/非流式回包无损剥离 `U+2060`。

## 1.11.0

- **校内 WAF 精准识别、防误报加固与轻量自学习透明自愈（`lib/waf-learn.js` + `lib/sanitize.js` + `lib/gateway.js` + `lib/config.js` + `lib/config-admin.js` + `main.js` + `renderer/config.html`）**：
  - **精准识别校内 WAF 拦截，杜绝误报 `ZHIXIAOHANG_OFF_CAMPUS`**：`detectWafBlock()` 准确区分校内 WAF 拦截页（`HTTP 200 text/html`「访问禁止 / 检测到可疑访问，事件编号：...」、隧道模式下无校内认证提示的 `200 text/html`，以及疑似 WAF 的 `HTTP 502` + `Server: none`）与真正的校园网掉线/认证过期；未自愈或关闭自学习时返回明确的 `HTTP 403 ZHIXIAOHANG_WAF_BLOCKED`（附 WAF 事件编号与“隧道正常”提示），不再误导排查隧道故障。
  - **0 Token 消耗二分自学习与透明打散重发**：新增 `lib/waf-learn.js` 并在 `gateway` 接入并发单飞自学习闭环（默认开启，可由 `sanitize.wafAutoLearn` 控制）；仅在请求真实撞到 WAF 拦截时触发，先以无效鉴权探针（`Authorization: Bearer zxh-guard-waf-probe`，0 Token / 0 额度消耗）校验 `"ok"` 基线排除上游真 502，再通过分组与二分搜索定位最小触发子串并验证多段 `U+2060` 绕过有效性，随后在同一次请求内透明打散重发；流式/非流式回包自动无损剥离 `U+2060`。
  - **多段零宽打散升级与本地 LRU 规则库**：`lib/sanitize.js` 的 `splitMatchedKeyword()` 升级为对复合触发特征中的每个词段插入 `U+2060`（兼容原有 `phpmyadmin` / `adminer`）；安全过滤短词/停用词/JSON 保留字后持久化至数据目录 `waf-learned.json`（上限由 `sanitize.wafMaxLearnedRules` 控制，默认 100 条），后续命中 0 探针直接绕过。
  - **配置面板与观测联动**：面板新增「校内 WAF 自动识别与轻量自学习」开关、已学规则数量/预览与「清空已学规则」按钮（`waf:clear` RPC）；状态摘要、`/health` 快照与最近请求列表同步展示 WAF 自愈计数及 `[WAF自愈]` / `[WAF拦截]` 标签；`.gitignore` 与 `scripts/check-publication.js` 同步将 `waf-learned.json` 纳入运行时排除名单。

## 1.10.1

- **私有隧道防卡死与 VPN 多端互踢加固（`lib/config.js` + `config.example.json` + `lib/transport.js` + `lib/tunnel.js` + `lib/gateway.js` + `renderer/config.html`）**：
  - **收紧隧道建连/TLS 握手与空闲连接超时**：新增独立配置项 `tunnel.connectTimeoutMs`（默认 `8000` ms，覆盖 TCP 建连、HTTP `CONNECT` 与 `tls.connect` 握手全阶段，超时抛出 `ETUNNELTIMEOUT`）、`tunnel.freeSocketTimeoutMs`（默认 `12000` ms，缩短空闲连接池存活以防半死连接复用）与 `tunnel.stallCheckMs`（默认 `5000` ms）。
  - **等待响应头阶段死隧道巡检（不误杀慢推理）**：`sendUpstream` 在等待上游响应头期间按 `stallCheckMs` 巡检隧道健康度，仅当隧道已标记降级/失活时立即中断并抛出 `ETUNNELSTALL`，避免偶发几十秒硬卡顿，同时绝不误杀隧道健康时的正常慢推理请求。
  - **实时识别 `SHUTDOWN`/多端登录互踢与指标拆分**：`TunnelManager` 实时解析 `zju-connect` 日志中的 `SHUTDOWN` / 多端互踢 / `KeepAlive` 连续失败与 `panic`，立即标记降级（`isHealthy() === false`）并在下次请求前主动重启假活进程，同时加入 5 分钟高频互踢温和退避；将重启计数细分为 `startAttempts`（启动）、`idleStops`（正常闲置停机）、`abnormalExits`（异常退出）与 `kickCount`（疑似多端互踢）。
  - **两级自愈 + 并发单飞重建锁**：`gateway` 在 `recoverTunnelRoute()` 中引入单飞锁 `tunnelRecoverInflight`；Level 1 在端口存活且隧道健康时仅驱逐旧连接池快速重试，Level 2 在握手/首字节卡死、端口失效或隧道已降级时共享单飞锁强杀重建一次，并发模式下多路请求同时撞死隧道也不触发重连风暴。
  - **面板诊断与状态可视化**：配置面板新增降级态徽章（`会话已失活（待重建）` / `隧道待重建`），诊断栏细分展示 `启动 / 闲置停 / 异常退 / 互踢` 统计，便于第一时间识别多端 VPN 互踢。

## 1.10.0

- **「顺序」与「并发」双独立端点开关热切换（`lib/config.js` + `lib/config-admin.js` + `lib/gateway.js` + `main.js` + `renderer/config.html`）**：
  - 新增独立布尔配置 `sequentialEndpointEnabled`（默认 `true`）与 `concurrentEndpointEnabled`（默认 `false`），同时派生并向后兼容 `endpointMode`（`"single"` | `"multi"` | `"both"`）：
    - **顺序端点（默认开启，主端口 `:41900`）**：单入口自动按策略轮询多账号池、额度耗尽无感切号、按重置时间自动编排与同层 RPM 拥塞分流；主端口被占时自动顺延并避让并发槽位端口。
    - **并发端点（默认关闭，槽位端口 `:41901` / `:41902` / …）**：按 `apiKeys` 顺序固定映射至 `gatewayPort + 1, +2, +3...`；启用且填有 Key 的槽位开启监听，禁用槽位停监听且不串号；发往槽位端口的请求**严格锁定对应账号**，禁止跨账号故障转移或 RPM 分流，各账号保持独立 `per-account RPM` 限流窗口，适合为不同子 Agent 分配独立端口并发执行。
    - **支持单开或同时开启（`both`）与防双关兜底**：两个开关可同时打开——顺序主端口走多号轮询池、并发槽位端口严格锁定对应账号，互不干扰；前端与配置校验阻止同时关闭，手动改写配置双关时自动兜底恢复开启顺序端点并记录警告。
  - **热协调不中断隧道**：在 `classifyConfigChanges()` 中区分 `needListenerReconcile`，切换「顺序 / 并发」开关或调整槽位启停/顺序时，通过 `gateway.reconcileListeners()` 热协调监听端口，**不重启已连通的 `zju-connect` 隧道且不清空算力额度缓存**。
- **独立全局「仅 DS 1214 模式 (实验性)」开关（`lib/ds1214-bypass.js` + `lib/gateway.js` + `main.js` + `renderer/config.html`）**：
  - 新增 `ds1214Only` 配置项（默认 `false`），在配置面板、命令输出、上下文浮卡与日志中均明确标注「**(实验性)**」（上游不稳定且变化频繁）。
  - 开启后对**所有当前活跃端点**（顺序主端口与全部并发槽位端口同时生效）即时热生效，严格锁定实测有效的 DS 1214 双通道直透传：① `POST /v1/responses` 锁定 `model === "deepseek-v4.1-flash"`（峰谷半价主力，预期上游返回标签 `deepseek/deepseek-flash`，强制规范化 `store: false` 并拦截非空 `previous_response_id`）；② `POST /v1/chat/completions` 锁定 `model === "deepseek-flash"`（全天 1× 标准 Chat，预期上游返回标签 `deepseek-v4.1-flash-1214`）；`GET /v1/models` 过滤仅返回这两款模型并精确声明各自单协议 `inbound`。彻底禁用 `Responses → Chat` 自动桥接与 404 回退，本地拦截会落回 `1017` 权重的交叉组合（如 `deepseek-flash × responses`、`deepseek-v4.1-flash × chat`）及其他路径（如 `/v1/messages`），原样保留 `reasoning` / `tools` / `prompt_cache_key` 以保护 KV 前缀缓存，并附加诊断响应头 `x-zxh-ds1214-mode: experimental` / `x-zxh-ds1214-route` / `x-zxh-ds1214-blocked`、上游模型漂移检测与 `/health` 放行/拦截/双池/缓存统计。
- **配置面板、浮卡与可观测性升级**：
  - 配置面板第 3 步升级为「运行模式与模型面板端点」，提供「顺序端点（主端口 `:41900`）」与「并发端点（槽位端口 `:41901+`）」两个独立开关卡片（默认开顺序、可同时开）以及「仅 DS 1214 模式 (实验性)」开关卡片；开启并发端点时账号池每行展示固定槽位端口徽标（`:41901`、`:41902`…）并提供逐槽位「复制端点 / 复制说明」按钮，双开时同时展示顺序主端口卡片与并发槽位列表，诊断区新增 DS 1214 放行/拦截统计条；PI-Desktop `0.24.0+` 原生上下文浮卡同步呈现顺序/并发/双开端点汇总、各账号映射端口及 `仅 DS 1214 模式 (实验性)` 状态行。
## 1.9.2

- **撤除 `deepseek/deepseek-v4.1-flash` 快捷预设与示例（`renderer/config.html` + `main.js` + `test/run-tests.js`）**：
  - 上游调整后 `deepseek/deepseek-v4.1-flash` 不再具备默认免思考优势且综合体验已全面弱于 `deepseek-v4.1-flash`，从配置面板快捷复制芯片（调整为 3 个全天 `1×` 主力模型 + `deepseek-v4.1-flash` 分时峰谷）及「显示可编辑兼容服务配置」示例中正式撤除。
- **接口协议指引改为建议优先使用 Chat Completions（`renderer/config.html` + `main.js` + `README.md`）**：
  - 将配置面板步骤 ②、可编辑兼容服务复制文案及 README 指引由“可选 OpenAI Responses 或 Chat Completions（双协议兼容）”更新为**建议优先选择 `Chat Completions`**（上游各模型对 Chat 协议支持与多轮前缀缓存命中更完善），同时注明网关仍保留 OpenAI Responses ↔ Chat 透明兼容桥接能力。

## 1.9.1

- **修复开启自动优先级等配置保存后全部账号报错 `connect ECONNREFUSED 127.0.0.1:11081` 与额度回退原序兜底（`main.js` + `lib/tunnel.js` + `lib/transport.js` + `lib/gateway.js` + `lib/quota.js` + `renderer/config.html`）**：
  - **非隧道/非端口变更热生效（`main.js`）**：新增 `classifyConfigChanges()` 精细判定；在配置面板开启/关闭 `quota.autoPriorityByReset`（自动优先级模式）、调整多号策略/RPM 拥塞分流或增改 API Key 时，直接热重载配置生效，不再无故杀掉健康运行中的 `zju-connect` 隧道或清空已缓存的算力额度。
  - **修复 `TunnelManager.stop()` 异步杀进程竞态（`lib/tunnel.js` + `lib/transport.js`）**：Windows 下 `stop()` 通过 `taskkill /T /F` 结束隧道时等待进程退出并通过新增的 `waitForPortClosed()` 等待本地 `11081` 端口真正释放，且 `ensureReady()` 自动等待在途 `stop()` 完成，彻底杜绝新实例在 50–300ms 窗口内误把垂死旧进程当成外部隧道缓存 30 秒进而全部撞上 `ECONNREFUSED 127.0.0.1:11081` 的问题。
  - **路由探测 singleflight 与额度查询隧道自愈（`lib/gateway.js` + `lib/quota.js`）**：`resolveRoute()` 为冷启动探测与隧道恢复引入 singleflight 去重（多 Key 并发刷额度共享一次探测/重连）；`/v1/me` 经隧道遇到 `ECONNREFUSED` / `ECONNRESET` 等异常时自动触发 `recoverTunnelRoute`（清除失效连接池与外部探活节流缓存、核验端口并按需重启隧道后重试），消除连环失败。
  - **配置面板同步与展示修正（`renderer/config.html`）**：消除保存后 `load()` 与 `fetchQuota()` 的并发重复触发竞态（热生效且缓存齐全时直接复用已有额度立即呈现真实自动排序）；全员查询失败时顶部汇总栏明确展示「查询失败」而非误报「尚未同步 / 未查询」；优化自动优先级模式下每行额度副行的左对齐排版。

## 1.9.0

- **自动优先级模式：冻结手动顺序并按周期重置剩余时间自动编排（`lib/config.js` + `lib/config-admin.js` + `lib/quota.js` + `lib/gateway.js` + `main.js` + `renderer/config.html`）**：
  - 新增 `quota.autoPriorityByReset` 配置项（布尔，默认关闭 `false`）：开启后**无损冻结**用户手动维护的 `apiKeys` 顺序与 `priority`（不改写原配置顺序，关闭后立即原样恢复），运行时按各账号每日周期额度重置剩余时间升序动态编排有效优先级（`effectivePriority`），优先消耗即将重置的周期额度、减少过期浪费。
  - 确定性回退与正交兼容：对重置时间相同、未查询、已过重置点、缺少 `budget_reset_at` 或仅剩临时额度（`wallet_only`）的账号严格回落至冻结的手动优先级；与 `quota.strategy`（`daily_first` / `priority`）及 `quota.overflowOnRpm`（同层 RPM/429 冷却分流）完全正交兼容。
  - 观测与界面联动：`GET /quota` 与 `GET /health` 快照同步暴露 `autoPriorityByReset` 与每 Key `effectivePriority`；配置面板策略区新增「自动优先级模式」开关卡片，开启时展示冻结提示条与实时生效队列预览，各行以 `自动#N` + `🔒#原序` 双徽标显示并锁定手动 `↑`/`↓` 调序按钮；PI-Desktop `0.24.0+` 原生会话上下文浮卡同步标注 `按重置自动` 并按有效优先级展示 `自动#N(原#M)`。

## 1.8.0

- **实时算力额度查询与主动智能选 Key 调度（`lib/quota.js` + `lib/config.js` + `lib/config-admin.js` + `lib/gateway.js`）**：
  - 对接智小航 `GET https://token.nuaa.edu.cn/v1/me`（换算倍率 `1 CNY = 100 算力值`，兼容 PostgreSQL 格式 `budget_reset_at` 解析与本地重置倒计时），内置 60 秒 TTL 缓存、singleflight 并发去重与越过重置时间自动复活。
  - 支持两种多号调度策略，默认 **`daily_first`（周期额度优先）**：优先依次消耗各账号每日周期额度（`dailyRemaining > 0`），全部周期额度耗尽后再按优先级动用临时额度（`wallet_balance`）；也可切换为 **`priority`（严格优先级）**。
  - 主动预判与被动兜底联动：主动跳过缓存已知耗尽的 Key；保留 `isQuotaExhausted()` 实时兜底切 Key，并即时联动写入被动耗尽冷却（超过 `budget_reset_at`、手动刷新或余额回升时自动解除）；关闭 `quota.enabled` 时退回 v1.7.0 纯无状态模式。
  - 新增本地 `GET /quota`（支持 `?refresh=1`）脱敏额度接口，`/health` 同步暴露多 Key 聚合 `rateLimit`、`quota` 与 `rpmOverflows` 计数。
- **每 Key 独立 RPM 滑动窗口、429 非额度限流同层反馈闭环与拥塞分流（`lib/rate-limit.js` + `lib/gateway.js` + `lib/quota.js`）**：
  - 升级限流器为按 `keyId` 独立维护 28 RPM 滑动窗口（`Map<keyId, pacer>`），多账号并行总吞吐线性叠加、互不阻塞。
  - 新增 `quota.overflowOnRpm` 开关（**默认关闭 `false`**）：开启后仅在同额度层级（周期→周期 / 临时→临时）首选号满载时自动分流至同层空闲号，绝不为了分流而提前动用临时额度。
  - 新增 **429 异常反馈闭环**：当上游返回非额度型 `HTTP 429`（容量/限流）时，立即对当前 Key 标记本地冷却（`markCooldown`），后续请求在冷却期内优先避开该 Key；开启 `overflowOnRpm` 时，立即在同一额度层级内切至未冷却的空闲 Key 重试（仍严守不跨层级动用临时额度），同层无空闲 Key 时回落至原倒计时重试。
- **`/v1/models` 峰谷与高倍率渠道加成实时解析、面板提示与快捷模型更新（`lib/quota.js` + `main.js` + `renderer/config.html`）**：
  - 零额外请求直接解析上游 `/v1/models` 中的 `model_info.discounts.default` 与 `model_info.pricing_profile.schedule`（按 `Asia/Shanghai` 实时判定高峰/谷时/渠道加成及下次倍率切换时间）。
  - 更新快捷复制模型与引导示例为当前主力 5 个模型（`minimax-m4`、`deepseek/deepseek-v4.1-flash`、`glm-5.4`、`step-5` + 支持分时峰谷半价的 `deepseek-v4.1-flash`），实时模型抽屉与快捷按钮联动展示倍率徽标、悬停单价与峰谷/高倍率汇总提醒。
- **API 账号池统一外框、算力可视化与原生浮卡优化（`renderer/config.html` + `main.js`）**：
  - 将账号池标题/手动刷新按钮、全池总余量条、每 Key 列表与底部「添加新账号 / API Key」表单整体封装在 `.api-pool-shell` 统一外框内，消除视觉割裂；每行展示状态 pill、周期进度条（>25% 绿 / ≤25% 黄 / ≤10% 红）、周期与临时算力余额、重置倒计时与单 Key 独立 RPM 占用；下方提供调度策略下拉与 RPM 拥塞分流开关。
  - 新增 `quota:status` / `quota:refresh` IPC 通道与窗口聚焦节流同步（不做高频轮询）；PI-Desktop `0.24.0+` 原生会话上下文浮卡新增实时算力额度摘要行、多号（启用 Key ≥ 2）逐 Key 分额度/独立 RPM 明细行，并在校内直连按需待机（`tunnel.state === 'stopped'`）时自动隐藏隧道行以减少冗余信息；诊断区新增「RPM 分流」计数与 `[RPM分流]` 请求标签。
## 1.7.0

- **多后端 API Key 优先级无状态轮询（`lib/config.js` + `lib/config-admin.js` + `lib/retry.js` + `lib/gateway.js` + `renderer/config.html`）**：
  - 支持在配置面板或 `config.json` 的 `apiKeys` 中维护多个后端 API Key（添加、删除、启用/停用、↑↓ 调整优先级、备注与掩码留空保留），同时向后兼容旧版单 `apiKey` 配置；`scripts/check-publication.js` 同步覆盖 `apiKeys` 全量防泄漏扫描。
  - 每次新请求均无状态从优先级 `#1` 开始尝试（不记忆额度状态），**仅在上游明确返回额度/余额用尽（`isQuotaExhausted`）时**自动切至下一启用 Key；其他错误（401、400、404、5xx、普通 429 限流、非额度 403 等）照常返回绝不切 Key；全部用尽后原样返回额度用尽错误。
  - `/health` 快照、浮卡与配置面板实时诊断区新增 `apiPool` 与「额度切 Key」观测计数及最近请求切 Key 标记。
- **VPN 账密单填与极简隐私说明**：
  - 学号密码保持单填不轮询，在配置面板、模板与文档中简明标注仅本地用于登录学校 VPN、绝不上传或外发。
- **直连优先、不可用切专属 VPN 选路规则（`tunnel.directFirst`）**：
  - 明确并暴露 `tunnel.directFirst`（默认 `true`）：校园网直连探测可用时优先直连不启动 VPN，直连不可用时自动切换专属 VPN 通道；设为 `false` 时跳过直连测试强制走专属 VPN。

## 1.6.0

- **零硬编码 OpenAI Responses ↔ Chat Completions 透明协议兼容层（彻底修复 `minimax-m4` 等仅开通 Chat 协议的新模型 404 不可用，未来上线新模型自动适配）**：
  - 新增 `lib/responses-compat.js` 并在 `lib/gateway.js` 接入双保险自动发现机制：
    1. **主动发现**：透传 `GET /v1/models` 时解析 `model_info.inbound` 协议声明表，若模型仅声明 `openai:chat` 而未开通 `openai:responses`（如 `minimax-m4`、`glm-5.4`、`kimi-k3`、`mimo-v2.6-*`、`step-5` 等），客户端发起 `POST /v1/responses` 时直接透明转换为 `/v1/chat/completions` 请求，零额外 404 往返。
    2. **兜底自学习回退**：即使尚未刷新 `/v1/models` 或上游刚上线全新模型，若 `POST /v1/responses` 收到上游 `HTTP 404 gateway.no_route` / `405` / `501`（显式排除 `model_not_found` 防止误重试），网关即时在同一次请求内自动回退至 `/v1/chat/completions` 并写入 30 分钟 TTL 缓存；后续若学校为该模型开通原生 Responses 路由，刷新 `/v1/models` 或缓存过期后自动恢复直连。
  - 完整双向协议转换：覆盖 `developer`/`system` 指令、多模态图片、`reasoning_content` 思考链、`function_call` / `function_call_output` 工具调用、非流式 JSON 与标准 OpenAI Responses 流式 SSE（含 `usage` 缓存与推理 token 明细、出站防拦截标记流式还原与空流/HTML 重试），并自动过滤 `reasoning_effort: "none"` 避免触发上游 `400005` 错误。
- **自动回退与协议桥接可视化提示**：
  - **即时 Toast 提示（`main.js`）**：首次触发运行时 404 自动回退时弹出 `warning` 提示，首次启用主动兼容桥接时弹出 `info` 提示，内置按模型 10 分钟防刷屏冷却。
  - **会话上下文浮卡与配置面板诊断（`main.js` + `renderer/config.html`）**：右上角 `0.24.0+` 原生浮卡新增「协议自动桥接 · Responses → Chat」状态行并标注最近请求的回退/桥接标签；配置面板实时诊断区新增「协议桥接」计数卡片、生效横幅提示及最近请求列表中的 `[自动回退→Chat]` / `[桥接→Chat]` 标签；`/health` 快照与响应头同步暴露 `protocolBridge` 状态与 `x-zxh-protocol-bridge` / `x-zxh-bridge-reason`。

## 1.5.0

- **全面拥抱 PI-Desktop `0.24.0` 正式版（最低宿主版本提升至 `>=0.24.0`）**：
  - **接入 `0.24.0` 原生会话上下文浮卡与全局视图作用域（`manifest.json` + `main.js`，对齐 PR `#2648` / `#2650`）**：新增 `ui.contextCards` 权限与 `zhixiaohang-guard-status` 上下文卡片（导出 `onContextCardItems` / `onContextCardAction`），在对话右上角原生浮卡中一键直览网关运行态、当前路由与 RPM 排队、上游熔断冷却倒计时/守护计数、私有隧道状态及最近请求，点选直达配置面板；右边栏配置视图显式声明 `scope: "global"`，跨项目/跨会话保持常驻不丢失。
  - **`/v1/models` 顶层元数据自动提升（`lib/gateway.js`，对齐 PR `#2484` 与 `reportedContextWindow` 发现）**：上游智小航将 `display_name` 与 `context_window` 嵌套在 `model_info` 字段内，网关在透传 `GET /v1/models` 200 响应时自动按需提升至顶层（保留原 `model_info` 完整不变，且不盲目提升等于 `context_window` 的 `max_tokens`），让 PI-Desktop `0.24.0+` 添加自定义端点时零手动配置即可自动识别模型中文/规范显示名与真实上下文窗口。
  - 包含 `1.4.2` 的全部上游熔断器全局共享冷却闸门与保守超长输入本地保护能力。

## 1.4.2

- **上游熔断器全局共享冷却闸门（修复触发熔断后 5–17s 内小请求反复撞墙续期）**：
  - 扩展 `lib/retry.js` 新增 `parseCircuitSignal` / `parseBlockedUntilMs` / `parseInputLengthExceeded`，识别上游 `400` / `502` / `429` / `503` 非 HTML 响应中的熔断信号（如 `upstream_client_error_circuit_open`、`circuit.client_error`、`retry_after_seconds`、`blocked_until`，并在本机时钟偏差过大时自动回退相对秒数）。
  - 在 `lib/gateway.js` 建立网关级共享冷却闸门：一旦上游进入熔断窗口，所有在途与新到请求先在限流之外本地等待至冷却结束（带 250ms 防踩边界余量，支持客户端随时中止），不再在窗口内继续撞墙连累正常小请求；同时将单个请求的熔断自动重发上限收敛为默认 `1` 次（`retry.circuitMaxRetries`），避免自身超限的大请求陷入死循环。
  - 上游返回的确定性 `400` 输入超限与预算耗尽后的熔断 JSON 均原样透传（保留原始 `code` / `type` / `retry_after_seconds` / `blocked_until`），并在 `/status`、状态通知及最近请求列表中展示 `circuitBreaker` 倒计时与 `circuitWaits` / `inputTooLongBlocked` 观测计数。
- **可配置本地超长输入保护（防止明显超限的巨型会话触发上游全局熔断）**：
  - 新增 `sanitize.estimateInputTokensLowerBound` 与配置项 `sanitize.maxInputTokens`（默认 `1048576`，支持面板或 `config.json` 自定义，填 `0` 关闭）：对 `< 2 MB` 请求零开销快路径直通，跳过独立/内联图片 `data:...;base64,...` 区间，采用极保守下界系数（CJK `0.45`、其他字符 `0.18`）保证 1M 以内正常请求零误杀；仅对铁定超限的失控巨型会话本地返回 `HTTP 400`（`code: context_length_exceeded`），彻底阻断“超限 → 400 → 熔断连累全站 17 秒”的连锁反应。

## 1.4.1

- **出站请求体防拦截无感脱敏与回包还原（修复含 `phpmyadmin` / `adminer` 会话永久 `504` 卡死）**：
  - 针对南航校园网串联设备对明文请求体中的特定 Web 管理工具名（默认 `["phpmyadmin", "adminer"]`，大小写不敏感子串匹配）静默丢包，导致前端网关超时返回 `HTTP 504/502` 且污染会话历史后每轮重发永久卡死的问题，新增 `sanitize.rewriteOutboundPayload` 在发往上游前自动于命中词中间插入零宽词连接符 `U+2060` 打断字节特征（自动跳过并保护 `data:...;base64,...` 附件区间，未命中请求零 `JSON.parse` 开销直通）。
  - 回包（含普通 JSON 与流式 SSE 分片跨块转义）若模型原样复述该连接符，由 `stripOutboundMarker` / `createOutboundMarkerStreamCleaner` 自动剥离还原，确保工具调用路径、代码块复制与本地 `.jsonl` 会话文件零不可见字符污染；已中毒的历史旧会话无需手改 `.jsonl` 或切换服务即可直接恢复对话。
  - 支持在配置面板「4. 服务与限流设置」或 `config.json` 的 `sanitize.outboundKeywords` 自定义增删词表，并在 `/status` 与最近请求观测中展示 `outboundRewrites` 脱敏计数。

## 1.4.0

- **网关与隧道链路加固**：
  - 修复校内上游临时返回 5xx（如 Nginx 502/504）时探测误判校外而拉起 `zju-connect` 的横跳问题。
  - `ConnectTunnelAgent` 增加 TCP `keepAlive`（15s）与闲置 25s 主动驱逐，配合网关 `ECONNRESET` / 管道断开自动淘汰死连接池或重连隧道重试一次。
  - 新增 `SHUTDOWN (cmd 0x08)`、端口占用、认证失败的人类可读故障提示，以及 Clash/Sing-box TUN 虚拟网卡分流提醒（仅诊断提示，绝不修改用户网络配置）。
- **融合 `antigravity-acp` 运行时与三步走体验**：
  - 支持 `zju-connect v1.3.1` 数据目录持久化（`<dataPath>/runtime/zju-connect.exe`），升级 `slim` 包不再丢失引擎；面板内置一键官方源下载与固定 SHA-256 校验。
  - 启动时仅清理插件自身记录的崩溃残留隧道进程，绝不触碰独立托盘 `zju-connect.exe`。
  - 全新「三步走」配置面板与右边栏快捷视图（`ui.view`），内置实时上游模型列表拉取、最近请求观测，以及基于原生无 BOM `UTF-16LE` `clip.exe` 的后端免权限一键复制（彻底解决面板内点击「复制端点」或模型 ID 无效的问题）。

## 1.3.1

- **复用外部 zju-connect 时不再死守 ready**：`external=true` 的隧道没有子进程可监听 `exit`，
  用户把自己的 zju-connect 关掉或掉线后，`state` 会一直停在 `ready`，网关持续往死端口发包。
  现在 `ensureReady()` 会按 `tunnel.externalCheckMs`（默认 30s，可校验范围 3s–10min）探一次端口，
  探不到就降级为自己拉起；`start()` 的预检仍会优先复用刚恢复的外部隧道。
- 新增测试「外部隧道消失后不再死守 ready，改为自己拉起」，覆盖复用、节流、降级三条路径（离线 30/30）。
- 配置面板改为分区卡片：**账号与凭据 / 服务与端点 / 校园网隧道** 三组，标题独占整行、卡片内两列、窄屏单列。

## 1.3.0

可观测性收口（网关行为不变）：

- `GET /health` 作为 `/healthz` / `/status` 的别名，快照里新增 `lastRequest`
- 最近一轮请求记录：`at` / `path` / `route` / `upstreamStatus` / `ms` / `aborted`
- 每次转发追加 `requests.jsonl`（数据目录，5MB 轮转），便于区分「隧道故障」与「上游故障」
- 新增本变更记录

## 1.2.0

- 配置面板成为唯一编辑入口：`config.json` 只在插件数据目录，旧根目录配置只迁移一次
- 面板支持保存并重启、掩码显示密码/API Key、端口与监控项校验

## 1.1.5

- 5xx 不再被误判为凭据问题：`ZHIXIAOHANG_UPSTREAM_ERROR` 带上游状态与 route，且不强制隧道重登录
- 校外/计费页/垃圾响应的清洗与短提示保持

## 1.1.4

- PAC 端口分离（API 11081/11080，浏览 11091/11090），PAC 内容校验，去掉 file URL 兜底

## 1.1.x 之前

- 网关骨架：忽略系统代理、按需私有隧道、28 RPM 节奏控制、HTML/base64 清洗、
  429 与空流重试、`/v1/chat/completions` 与 `/v1/responses`
- 独立托盘：无需 PI-Desktop 常驻即可启停隧道、切 PAC、与 v2rayN 共存
