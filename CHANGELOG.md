# 变更记录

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
