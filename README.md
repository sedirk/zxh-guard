# zxh-nuaa-connect v2.0.0 — 南航智小航 AI 网关与校园 VPN 主核

`zxh-nuaa-connect`（原 `zxh-guard`，模仿 `zju-connect` 命名以突出**智小航 AI 网关 + 校园 VPN** 双核心能力）在 **v2.0.0** 彻底完成与 PI-Desktop 的架构解耦，拆分为两部分：

1. **独立主核（`apps/core-tauri` + `packages/core-node`）**：基于 **Tauri 2 + Rust** 桌面壳与托管的 1.x Node 网关核心。校园 VPN 守护、真实校内业务探活、异地踢下线识别、Windows Job Object 子进程隔离、原生 WinINet 系统代理与独立 PAC 服务已迁至 Rust，彻底解决原多进程互踢与假在线断联问题；后端完整继承 1.x 顺序/并发双开关端点、多号实时额度调度、429 冷却同层分流、WAF 自愈、Responses ↔ Chat 零硬编码桥接，并新增 **PI-Desktop / Codex（CC Switch）/ Antigravity（CC Switch）/ DSH** 多客户端一键接入预设与冷却期空流转 429 保护。
2. **轻量 PI-Desktop 薄桥接插件（`packages/pi-desktop-plugin`，`local.zxh-nuaa-connect`）**：仅保留与 PI-Desktop 耦合的宿主能力（状态浮卡、8 项快捷命令、桥接面板、唤起主核窗口），通过 `%LOCALAPPDATA%\zxh-nuaa-connect\core-runtime.json` 自动发现并经由 `/api/v2/*` 与 `/internal/window/show` 连接独立主核。

> 本项目非学校官方客户端；仅供拥有合法校园账号和访问权限的用户使用。

## 目录结构（Monorepo）

- `apps/core-tauri/`：Tauri 2 主核前端（`dist/`）与 Rust 核心（`src-tauri/src/{vpn,pac,sysproxy,job_guard,runtime_state,sidecar,control_server,lib}.rs`）
- `packages/core-node/`：独立可运行的 Node 网关后端服务（`bin/zxh-core-server.js`、`/api/v2/*` 控制面、多客户端预设 `lib/client-presets.js`）
- `packages/pi-desktop-plugin/`：PI-Desktop 薄桥接插件（纯 ZIP STORE `.piplug` 打包源）
- `lib/`：共享 1.x/2.x 核心网关、配额、脱敏、WAF、Responses 兼容与 `vpn-provider.js`（Rust 单会话委托代理）
- `test/`：全量自动化测试（`run-tests.js` 57 套件 + `guard-cors-tests.js` + `v2-core-tests.js` + Rust `cargo test` 8 项单测）

## 快速开始与构建

- [源码仓库](https://github.com/sedirk/zxh-nuaa-connect) / [Releases](https://github.com/sedirk/zxh-nuaa-connect/releases)
- **独立运行 Node 主核**：`node .\packages\core-node\bin\zxh-core-server.js`（数据目录默认 `%APPDATA%\zxh-nuaa-connect`，首次自动无损迁移旧插件 `config.json`）
- **构建 Tauri 2 桌面主核**：`cargo build --manifest-path .\apps\core-tauri\src-tauri\Cargo.toml`（Release：`--release`）
- **打包并校验 PI-Desktop 薄桥接插件（纯 ZIP STORE）**：
  ```powershell
  node .\scripts\pack-piplug.js --source .\packages\pi-desktop-plugin --out .\dist\local.zxh-nuaa-connect-2.0.0-bridge.piplug
  node .\scripts\pack-piplug.js --verify .\dist\local.zxh-nuaa-connect-2.0.0-bridge.piplug
  ```
- **运行全量测试**：`node .\test\run-tests.js`、`node .\test\guard-cors-tests.js`、`node .\test\v2-core-tests.js` 与 `cargo test --manifest-path .\apps\core-tauri\src-tauri\Cargo.toml`
- 环境要求：Windows 10/11 x64、WebView2 Runtime、Node.js 22+（主核开发/后端运行）、Rust 1.85+（Tauri 2 主核编译）；PI-Desktop 薄桥接插件适配 `>=0.24.0`（默认 `0.25.2`）。
### 1. 下载 VPN 引擎

在解压后的项目根目录打开 PowerShell：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\bin\install-zju-connect.ps1
```

脚本从 **Mythologyli/zju-connect 官方 GitHub Release v1.3.1** 下载 Windows amd64 版本，核对 EXE SHA-256 后放入 `bin/zju-connect.exe`。不需要管理员权限，也不会改系统代理或启动 VPN。网络必须能访问 GitHub；安装脚本使用系统默认网络设置。

手动下载：[官方 Release](https://github.com/Mythologyli/zju-connect/releases/tag/v1.3.1)。将 Windows amd64 ZIP 内的 `zju-connect.exe` 放到 `bin/`；校验值见安装脚本。该程序使用 **AGPL-3.0**，源码及许可见 [第三方说明](THIRD_PARTY_NOTICES.md)。

### 2. 填写自己的凭据

```powershell
# 仅在首次使用、尚无 config.json 时复制，避免覆盖已有凭据
if (-not (Test-Path .\config.json)) { Copy-Item .\config.example.json .\config.json }
notepad .\config.json
```

填写凭据，其余保持模板默认值（支持多个后端 API Key 按优先级轮询，也向后兼容旧版单个 `apiKey`）：

```json
{
  "studentId": "你的南航学号",
  "password": "你的统一认证密码",
  "apiKeys": [
    { "label": "主力账号", "apiKey": "你的智小航 API Key 1", "enabled": true },
    { "label": "备用账号", "apiKey": "你的智小航 API Key 2", "enabled": true }
  ]
}
```

- **隐私与分工**：`studentId` 与 `password` 仅在本机用于登录学校 VPN（`zju-connect`），绝不上传或外发，且无需轮询（单填即可）；仅使用 VPN 托盘时可留空 `apiKeys`。
- **多后端 API 实时额度感知与智能调度（v1.8.0+ / v1.9.0 自动优先级）**：实时查询 `/v1/me`（60 秒缓存，1 单位 = 100 算力值），默认采用 **`daily_first`（周期额度优先）**——先耗尽各账号每日周期额度再按优先级动用临时额度，也可切为严格优先级（`priority`）；可选开启 **`autoPriorityByReset`（自动优先级模式，默认关闭）**，冻结用户已设置的手动顺序并按各账号周期重置剩余时间升序自动编排有效优先级（关闭后无损恢复手动顺序）；每个 Key 拥有独立的 28 RPM 滑动窗口，并支持显式开关同层 RPM 拥塞分流（默认关闭）；保留上游明确返回额度/余额用尽时的被动兜底切 Key，其他错误（401/400/404/5xx/普通 429 限流等）照常返回绝不切 Key。
- 修改配置后重启插件/托盘以确保生效，保留模板中的 `campusClient` 端口设置。
**`config.json` 是本机明文凭据文件，已被 `.gitignore` 排除。不要分享、截图、提交或连同整个工作目录打包。** 如凭据曾被公开，应立即修改密码/撤销 API Key；删除 Git 文件不能撤销泄露。

## 使用方式

### 独立托盘（无需 PI-Desktop 常驻）

双击 `bin/campus-vpn-tray.cmd`，在系统通知区域打开「校内 VPN」菜单。支持启动/停止/重启、PAC、系统代理与清除代理。快捷方式请自行创建到该 CMD，不含作者电脑的绝对路径。

模板端口：HTTP `127.0.0.1:11081`，SOCKS5 `127.0.0.1:11080`；托盘的 PAC 服务为 `http://127.0.0.1:41980/proxy.pac`。PAC 仅在托盘运行时可用。启用系统代理会影响其他应用，请勿与 v2rayN 等工具同时抢占系统代理设置。

#### PAC 与 IPv6

- PAC 只按**域名**匹配（`nuaa.edu.cn` 及其子域），不做 DNS 解析，因此不会因为 A/AAAA 结果不同而改走直连。
- PAC 返回的代理列表同时包含托盘端口 `11081/11080` 与插件浏览端口 `11091/11090`，哪条隧道在跑都能命中；旧版本只写 `11091`，浏览器会连到未监听的端口。
- `host` 为 IPv6 字面量（含 `:`）时同样走 `PROXY`：校园 IPv6 只能在隧道内访问，落 `DIRECT` 会直接连 AAAA 而失败。
- 托盘只在 PAC 真正可取到、且代理端口与本客户端一致时才写入 `AutoConfigURL`；不再回退到 Chrome 会忽略的 `file://` PAC。取不到时保持系统代理不变并弹窗提示。
- 托盘退出会停止 `41980` 服务；若此时仍启用 PAC，浏览器拿不到 PAC 就会全部直连。需要长期 PAC 时请保持托盘运行，或改用插件网关的 `http://127.0.0.1:41900/proxy.pac`。

#### 连接状态与按钮

| 状态 | 反馈与可用操作 |
| --- | --- |
| 未连接 | 可点击「连接」，托盘启动时不会根据旧代理模式自动登录 |
| 连接中 | 点击后立即禁用连接/重启，显示耗时；可「取消连接」 |
| 正在断开/取消 | 不接受重复操作；等待当前任务结束或超时，再串行清理 |
| 代理就绪 | 仅表示本机 HTTP/SOCKS 端口监听，可断开、重启或显式设置代理；不代表校园 HTTP/网站登录成功 |
| 等待重试 | 显示 15 秒倒计时和失败次数，可取消；连续失败 3 次停止自动重试 |
| 操作失败 | 「查看连接详情」保留最近错误；有残留的自有进程时先重试断开，否则可手动重试连接 |
| 外部代理占用 | 不重复登录、不终止未知/插件进程，也不假定其支持校园浏览；请到原客户端管理 |

重启严格按「停止完成 → 启动」执行；主动断开/取消不会触发重连。短暂就绪不会清空重试预算，持续就绪 60 秒才重置。退出也等待任务清理；停止失败且自有进程仍存在时保留托盘，供用户重试。默认启动超时 30 秒（`campusClient.startTimeoutMs`，3–180 秒），后台任务另有超时兜底。

托盘一次只派发一个后台任务；CLI 用命名互斥锁串行化，重复启动返回忙碌（退出码 75），而不是再次登录。只凭 PID 不会终止进程，还需匹配引擎路径和创建时间。每次启动保留独立的临时日志；「连接详情」显示最近错误。

**已知限制**：上述保护覆盖托盘/PowerShell CLI，**不等于与 Node 插件建立了统一跨进程锁**。PAC 重复切换、代理恢复和 Chrome 实际路由仍待完善；服务端主动关闭会话的根因尚未确认。不要同时发起插件、官方客户端与托盘的 VPN 登录；不要把端口就绪当成校园网站已验证。系统代理行读取当前 Windows 设置，不凭旧模式文件显示“已启用”。

### PI-Desktop 插件

1. 从 Releases 下载 `.piplug`，在 PI-Desktop 插件页面安装；或使用 PI-Desktop 的本地开发插件加载方式选择本目录。
2. 在**实际加载的插件目录**执行上面的 VPN 引擎安装步骤，并从 `config.example.json` 创建、填写 `config.json`。独立托盘优先读取其脚本所在插件目录的 `config.json`；更新后根目录配置缺失时，自动回退到 `plugins\data\<插件ID>\config.json`。
3. 启用插件并按提示授予 `background.service` 权限。从旧版升级时，请用 1.1.5 的 `.piplug` 走插件页安装/更新：安装器会更新版本登记；只覆盖插件目录文件不会更新登记。本版不申请剪贴板权限，所以不会再出现 `clipboard.write` 审批。
4. 插件不再声明只读模型。运行命令「智小航: 显示可编辑兼容服务配置」（能写剪贴板就复制，否则直接显示配置），按下一节的步骤在 PI-Desktop 中手动添加一次普通兼容服务。

插件优先读插件数据目录中的 `config.json`，其次读插件目录。若配置不生效，请检查是否存在旧的数据目录配置。只在自己的电脑上使用本地网关：它没有本地调用方认证，本机其他进程也可能消耗你的 API 配额。

#### 可编辑兼容服务

插件声明的 provider 会被 PI-Desktop 标记为“由插件提供”，设置页只能启用/停用和填写 API Key，不能修改上下文窗口或推理档位。因此本项目不再提供插件模型，改为由你添加普通兼容服务：

1. 设置 → AI 服务 → 添加服务 → 自定义端点。
2. 名称填 `智小航（可编辑）`。
3. Base URL 填 `http://127.0.0.1:41900/v1`。若网关因端口占用改到 41901–41904，以「智小航: 显示网关状态」为准；复制命令会自动使用实际端口。
4. API 风格**建议优先选 `Chat Completions`**（上游各模型对 Chat 协议的支持与多轮缓存更完善；网关仍保留 OpenAI Responses 透明桥接兼容）；认证选无 API Key（留空/免密钥）。
5. 点击“获取模型列表”，选择需要的模型并保存。
6. 在该服务的模型“高级”里设置上下文窗口、最大输出、推理档位；需要时打开“发送 `reasoning_effort`”。

之后在输入框选择这个普通服务即可。它的上下文/推理设置由 PI-Desktop 保存，插件不再覆盖。旧版本安装可能仍保留只读的「南航智小航」provider；安装 1.1.5 后它不再被声明，若宿主仍显示旧行，请停用它。已有会话若绑定旧 provider，请在模型选择器切到新的普通服务。

## 网关功能与配置

- 清理代理环境变量，用自建 Node HTTP/HTTPS Agent；不承诺绕过驱动层 TUN。
- **直连优先 / 不可用切专属 VPN（`tunnel.directFirst` 默认 `true`）**：直连探测可用（校园网内）时优先直连、不拉起 VPN；直连不可用（校外或拦截）时自动按需启动专属 `zju-connect` 隧道（默认仅代理 `token.nuaa.edu.cn`，闲置 20 分钟关闭）；关闭 `directFirst` 可强制始终走专属 VPN。
- 可检测并绑定已有 Sangfor/EasyConnect 网卡；本项目不安装/卸载驱动、不重置 Winsock。
- 每 Key 独立 28 RPM / 60 秒滑动窗口排队（多账号并行不互相阻塞），并可选开启同额度层级 RPM 拥塞分流（默认关闭）。
- 拦截校园认证 HTML / base64 页面，避免污染模型上下文。
- 出站请求体防拦截无感脱敏（默认绕过校园网网关对 `phpmyadmin`、`adminer` 等工具名的静默丢包 `504` 超时，跳过 base64 附件并在 JSON/SSE 回包自动剥离零宽连接符还原）。
- 按服务端提示重试 429/冷却响应，支持空流重试、流式及非流式的 `/v1/chat/completions` 和 `/v1/responses`。
- `/v1/models` 顶层元数据安全提升（默认适配 PI-Desktop `0.25.2` / PR `#3063`）：自动识别顶层与 `model_info` 内的 `context_window`、`context_length`、`max_model_len`、`meta.n_ctx` 等有效窗口并补齐顶层 `context_window` 与 `max_model_len`（不覆盖上游有效值、不改写 `model_info`、绝不把 `model_info.max_tokens` 误提升为 `max_output_tokens`）。
- 浏览功能必须显式启用。模板让托盘与 API 使用同组端口以减少重复登录，但**单会话协调并非完备**；插件的 `campusClient` 配置传递仍有待修复，不建议在托盘运行时再用插件命令启动浏览 VPN。

完整配置见 [config.example.json](config.example.json)。常用项：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `apiKeys` | `[]` | 后端智小航 API Key 优先级列表（对象数组或字符串数组，兼容旧单 `apiKey`） |
| `gatewayPort` | `41900` | 本地基准端口：顺序端点监听主端口（占用时顺延并自动避让并发槽位端口）；并发端点按账号顺序映射到 `+1/+2/+3…` |
| `sequentialEndpointEnabled` | `true` | 是否开启**顺序端点**（默认 `true`）：单入口主端口多号池自动轮询、额度切号、按重置自动编排与 RPM 拥塞分流 |
| `concurrentEndpointEnabled` | `false` | 是否开启**并发端点**（默认 `false`）：按账号顺序固定映射 `41901+`，严格锁定对应账号、禁止切号/分流、每账号独立限流；可与顺序端点同时开启 |
| `endpointMode` | `"single"` | 兼容派生字段：`single`（仅顺序，默认）、`multi`（仅并发）或 `both`（顺序+并发同时开启）；若两个开关同时关闭会自动兜底恢复开启顺序端点 |
| `rateLimit.rpm` | `28` | 单 Key 每分钟请求排队限额（每 Key 独立窗口） |
| `quota.enabled` | `true` | 是否启用 `/v1/me` 实时额度查询与主动选 Key 调度（`false` 时退回纯无状态被动兜底） |
| `quota.strategy` | `"daily_first"` | 多号调度策略：`daily_first`（周期额度优先，默认）或 `priority`（严格优先级） |
| `quota.autoPriorityByReset` | `false` | 自动优先级模式：开启后冻结手动顺序，按周期重置剩余时间升序自动编排有效优先级（关闭后无损恢复） |
| `quota.overflowOnRpm` | `false` | 多号并发 RPM 拥塞分流开关（默认关闭；开启后仅在同额度层级满载时分流） |
| `quota.cacheMs` | `60000` | `/v1/me` 额度本地缓存时长（毫秒，10s–600s） |
| `tunnel.directFirst` | `true` | `true` 时直连优先、直连不可用切专属 VPN；`false` 时强制始终走专属 VPN |
| `tunnel.enabled` | `true` | 是否允许按需启动 API VPN |
| `tunnel.httpBind` / `socksBind` | `127.0.0.1:11081` / `127.0.0.1:11080` | 本机隧道端口 |
| `tunnel.idleTimeoutMs` | `1200000` | API 隧道闲置关闭时间 |
| `tunnel.bindInterface` | 空 | 可选物理接口绑定 |
| `campusClient.domains` | `["nuaa.edu.cn"]` | 独立浏览客户端的校园域名 |
| `retry.maxRetries` | `5` | 429/503 容量冷却重试上限 |
| `retry.circuitBreakerEnabled` | `true` | 是否启用上游熔断器全局共享冷却闸门（识别 `400/502/429/503` `circuit_open` / `blocked_until`） |
| `retry.circuitMaxRetries` | `1` | 熔断冷却结束后单请求最多自动重发次数（防自身超限死循环） |
| `retry.emptyStreamRetries` | `1` | 空流重试上限 |
| `sanitize.outboundKeywords` | `["phpmyadmin", "adminer"]` | 出站防拦截脱敏词表（面板与配置文件均可自定义） |
| `sanitize.maxInputTokens` | `1048576` | 本地超长输入保护上限（极保守下界估算，跳过图片 Base64；填 `0` 关闭） |

### 配置面板与右边栏三步走（v1.4.0+）

可通过命令「智小航: 打开配置面板」或 PI-Desktop 右边栏「智小航 · 配置」图标直接打开三步走面板：

- **第 1 步（校园隧道运行时）**：支持一键从官方源下载并按固定 SHA-256 校验 `zju-connect v1.3.1`，持久化保存在插件数据目录 `runtime/` 下（后续安装 `slim` 更新包也不会丢失引擎）。
- **第 2 步（南航门户与智小航凭据）**：单填学号密码（仅本地用于登录学校 VPN，绝不上传或外发），在统一外框的后端 API 账号池内管理多把 Key、一键刷新并查看各号实时算力余额（周期进度条/临时额度/重置倒计时/单 Key RPM），并配置多号调度策略、自动优先级模式（冻结手动顺序并实时预览按重置时间编排队列）与 RPM 拥塞分流开关，支持一键探测校园网直连、5xx 上游状态与 TUN 网卡分流冲突。
- **第 3 步（运行模式与模型面板端点）**：提供独立「顺序端点（`:41900`）」与「并发端点（`:41901+`）」双开关（默认开顺序、支持单开或同时开启，热切换不中断已连通隧道与额度缓存），实时展示顺序主端口卡片与并发各槽位固定映射地址、一键复制与实时模型列表。
- 表单写入的仍是数据目录 `config.json`，与网关和独立托盘共享同一真相。
- **配置只有一处**：面板写入插件数据目录的 `config.json`；不要手改这个文件。旧版本放在插件根目录的配置会在首次加载时自动迁移一次，之后不再读取。
- 保存前做校验（端口范围、回环绑定、URL 形式），校验失败不落盘；成功后按新配置重启网关。
- 写入保留 `config.json` 里表单未管理的字段。
- 面板与右边栏视图需要 `ui.panel` 与 `ui.view` 权限：从旧版升级到 1.4.0 时，宿主会提示确认新增的视图权限（本插件不申请 `clipboard.write` 权限）。

### 可观测性（1.3.0 起）

- `GET /health`（与 `/healthz`、`/status`、`/` 等价）返回网关快照：`lastRoute`、`lastProbe`、`lastError`、多 Key 聚合 `rateLimit`、`quota` 摘要、计数器、隧道状态，以及**最近一轮请求** `lastRequest`
- `GET /quota`（支持 `?refresh=1` 强制刷新）返回全部账号的脱敏算力额度、重置倒计时与各 Key 独立 RPM 占用
- `lastRequest` 字段：`at`、`path`、`route`（direct / nic / tunnel）、`upstreamStatus`、`ms`、`aborted`
- 每次转发都会往插件数据目录的 `requests.jsonl` 追加一行（超过 5MB 自动轮转成 `.1`），
  排障时不用再翻日志：校外登录页 / 5xx / 隧道故障各是哪一种，一眼能看出来

### 区分隧道故障与上游服务故障

- 隧道 `ready` 只说明本地代理已启动，不代表校园站点或模型 API 已可用。
- 上游返回 HTTP 500/502/503/504 等错误页时，网关保留状态码，返回短 JSON 错误 `ZHIXIAOHANG_UPSTREAM_ERROR`，并附 `upstreamStatus`、本次请求的 `route`；不再把它误报成学号密码错误，也不因该错误页强制重登 VPN。
- 普通 JSON API 错误仍原样转发；带等待提示的容量错误仍按原策略重试。校园认证/拦截页继续净化，不向模型透传 HTML/base64。
- 若经 VPN 且 TLS 校验正常时，站点首页、`/v1/models` 和聊天接口都返回 502，应联系校方检查站点前端/后端链路；该结果不能确认或否定 API Key 的有效性。报障提供时间、状态码、接口和路由即可，不要公开完整日志、凭据或 VPN 会话标识。

## 开发、检查与安全发布

```powershell
node test/run-tests.js
powershell.exe -NoProfile -ExecutionPolicy Bypass -File test/run-vpn-tests.ps1
# git add 后检查暂存区，而不是仅检查工作目录
node scripts/check-publication.js
# full 包额外校验 AGPL 文本、固定哈希的 EXE 与源码包
node scripts/check-publication.js --directory .\dist\<full-package-dir> --full
```

测试主要使用模拟上游，不代表真实 Chrome/PAC 或 VPN 长稳验证。测试不再回写 manifest，建议在干净副本运行，完成后核对 `git diff`。
生命周期套件含 20 项离线测试：纯状态转换、隔离假引擎的并发启动/超时/进程归属清理，以及真实 WinForms 菜单和看门狗事件（模拟副作用）。它不使用真实凭据、不登录 VPN、不写系统代理，并核对测试前后代理设置一致。

`.gitignore` 排除了真实配置、环境文件、凭据/私钥、日志、临时状态、模型缓存、下载的 EXE 和 `dist/`；`third_party/zju-connect-v1.3.1-source.zip` 是固定哈希的例外，必须作为源码资产保留。**忽略规则不保护已跟踪文件，也不控制插件打包器。** 发布前必须检查 Git 暂存区，并只从经过审查的 Git 文件构建干净目录；不要对含 `config.json` 的工作目录直接运行 PluginPack。

PI-Desktop 的 `PluginCheck` 验证干净目录后，用 `PluginPack` 生成 `.piplug`，并再次检查包内无 `config.json`、日志、私钥和真实凭据。不能用普通 ZIP 工具替代 PluginPack（插件格式要求 store-only ZIP）。

## 许可与来源

本项目原创代码使用 [AGPL-3.0](LICENSE)。改编/参考项目中的 MIT 部分仍保留原 MIT 通知，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)：

- [dsh-zhixiaohang-guard](https://github.com/2277533612/dsh-zhixiaohang-guard)：净化、限流、空流识别（MIT）。
- [dsh-cooldown-retry](https://github.com/dboycht/dsh-cooldown-retry)：冷却提示解析与重试（MIT）。
- [opencode2pi-desktop](https://github.com/JasonYu0822/opencode2pi-desktop)：插件结构参考（MIT）。
- [zju-connect](https://github.com/Mythologyli/zju-connect/tree/v1.3.1)：独立 VPN 引擎（AGPL-3.0）。full 包内置未修改 EXE 与 v1.3.1 对应源码包；slim 包不含 EXE，由安装脚本从官方源下载并校验哈希。
