'use strict';

/**
 * PI-Desktop 插件入口：南航智小航专属本地守护网关。
 *
 * 启动顺序：
 *   1. 清掉进程内所有 *_proxy 环境变量（模块 1）
 *   2. 读 config.json，建隧道管理器（默认不启动进程，模块 2）
 *   3. 起 127.0.0.1 本地网关，把 6 个模块串成一条链路
 *   4. 不声明插件 provider；由用户用命令显示可编辑兼容服务配置
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { loadConfig, getActiveApiKeys, normalizeEndpointMode, resolveEndpointSwitches, getMultiEndpointSlots } = require('./lib/config');
const { scrubProxyEnv, detectSangforInterface, detectTunInterfaces } = require('./lib/net-isolate');
const { TunnelManager } = require('./lib/tunnel');
const { createGateway, readContextWindow } = require('./lib/gateway');
const transport = require('./lib/transport');
const sanitize = require('./lib/sanitize');
const configAdmin = require('./lib/config-admin');
const { parseModelPricing, summarizeModelsPricing } = require('./lib/quota');
const {
  seedPersistedEngine,
  createEngineManager,
  updateTrackedPid,
  reapTrackedOrphans,
  writeClipboardText,
  readWindowsSystemProxy,
} = require('./lib/engine');
const SERVICE_ID = 'zhixiaohang-gateway';
const COMMANDS = {
  status: 'zhixiaohang.status',
  probe: 'zhixiaohang.probe',
  providerConfig: 'zhixiaohang.provider-config',
  config: 'zhixiaohang.config',
  tunnelStop: 'zhixiaohang.tunnel-stop',
  vpnStart: 'zhixiaohang.campus-vpn-start',
  vpnStop: 'zhixiaohang.campus-vpn-stop',
};

let pi = null;
let packageRoot = __dirname;
let dataPath = '';
let config = null;
let tunnel = null;
let browseTunnel = null;
let gateway = null;
let log = () => {};
let proxyEnvRemoved = [];


const engineManager = createEngineManager({
  getDataPath: () => dataPath,
  getPackageRoot: () => packageRoot,
  getConfig: () => config,
  stopTunnels: async (reason) => {
    if (browseTunnel) { try { await browseTunnel.stop(reason); } catch { /* ignore */ } }
    if (tunnel) { try { await tunnel.stop(reason); } catch { /* ignore */ } }
  },
  log: (message) => log(message),
});

function fetchGatewayJson(port, reqPath, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: reqPath,
      headers: { Accept: 'application/json' },
    }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total <= 4 * 1024 * 1024) chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status: res.statusCode || 0, json, text: raw });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求本地网关超时（${Math.round(timeoutMs / 1000)}s）`));
    });
    req.on('error', reject);
  });
}
function writeLogLine(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try { console.log(`[zhixiaohang-guard] ${message}`); } catch { /* console 可能不可用 */ }
  if (!dataPath) return;
  try {
    fs.mkdirSync(dataPath, { recursive: true });
    fs.appendFileSync(path.join(dataPath, 'gateway.log'), `${line}\n`, 'utf8');
  } catch { /* 日志失败不影响主流程 */ }
}

function writeStatusFile() {
  if (!dataPath) return;
  try {
    fs.mkdirSync(dataPath, { recursive: true });
    const snapshot = gateway ? gateway.statusSnapshot() : { phase: 'not-started' };
    fs.writeFileSync(
      path.join(dataPath, 'status.json'),
      JSON.stringify({
        mountedAt: new Date().toISOString(),
        pid: process.pid,
        module: __filename,
        proxyEnvRemoved,
        configSource: config ? config.source : null,
        warnings: config ? config.warnings : [],
        snapshot,
      }, null, 2),
      'utf8',
    );
  } catch { /* ignore */ }
}
function reloadConfig() {
  try { configAdmin.migrateLegacy({ packageRoot, dataPath }); } catch { /* 迁移失败不阻塞启动 */ }
  config = loadConfig({ packageRoot, dataPath, logger: log });
  for (const warning of config.warnings) log(`config: ${warning}`);
  return config;
}

async function toast(message, kind = 'info') {
  try {
    if (pi && pi.ui && typeof pi.ui.showToast === 'function') {
      await pi.ui.showToast(message, kind);
      return;
    }
  } catch { /* fall through */ }
  log(message);
}

const BRIDGE_TOAST_COOLDOWN_MS = 10 * 60 * 1000;
const bridgeToastLastAt = new Map();

function formatBridgeToastMessage(event) {
  const model = (event && typeof event.model === 'string' && event.model.trim()) ? event.model.trim() : '当前模型';
  if (event && event.reason === 'fallback_404') {
    const code = event.upstreamStatus ? `HTTP ${event.upstreamStatus}` : 'no_route';
    return `智小航网关：${model} 不支持 /v1/responses（上游 ${code}），已自动回退并桥接至 /v1/chat/completions`;
  }
  return `智小航网关：${model} 仅支持 Chat 协议，已自动启用 Responses → Chat 兼容桥接`;
}

function notifyProtocolBridge(event, { now = Date.now(), cooldownMs = BRIDGE_TOAST_COOLDOWN_MS } = {}) {
  if (!event || typeof event !== 'object') return false;
  const model = (typeof event.model === 'string' && event.model.trim()) ? event.model.trim() : 'unknown';
  const key = model.toLowerCase();
  const isFallback = event.reason === 'fallback_404';
  if (isFallback) {
    const fallbackKey = `${key}:fallback`;
    const lastFallbackAt = bridgeToastLastAt.get(fallbackKey) || 0;
    if (lastFallbackAt > 0 && (now - lastFallbackAt) < cooldownMs) return false;
    bridgeToastLastAt.set(fallbackKey, now);
    bridgeToastLastAt.set(key, now);
  } else {
    const lastAt = bridgeToastLastAt.get(key) || 0;
    if (lastAt > 0 && (now - lastAt) < cooldownMs) return false;
    bridgeToastLastAt.set(key, now);
  }
  const message = formatBridgeToastMessage(event);
  log(`protocol bridge notice: ${message}`);
  void toast(message, isFallback ? 'warning' : 'info');
  return true;
}


// --------------------------------------------------------------------------
// 服务生命周期
// --------------------------------------------------------------------------

/**
 * 浏览客户端使用独立端口，绝不能占用 campusClient.httpBind：
 * 那是独立托盘/校园客户端自己的隧道端口，冲突会导致两者互相判为 external。
 */
function browseSettings() {
  const cc = (config && config.campusClient) || {};
  const domains = Array.isArray(cc.domains) && cc.domains.length > 0 ? cc.domains : ['nuaa.edu.cn'];
  return {
    httpBind: '127.0.0.1:11091',
    socksBind: '127.0.0.1:11090',
    domains,
    probeHost: cc.probeHost || `www.${domains[0]}`,
    // 浏览模式保持 8 小时长闲置，不受校园客户端 20 分钟闲置设置影响。
    idleTimeoutMs: 8 * 3600 * 1000,
    startTimeoutMs: 30_000,
  };
}

function getBrowseTunnel() {
  if (browseTunnel) return browseTunnel;
  const b = browseSettings();
  browseTunnel = new TunnelManager({
    packageRoot,
    dataPath,
    getConfig: () => config,
    log,
    probeHost: b.probeHost,
    onPidChange: (pid) => updateTrackedPid(dataPath, 'browse', pid),
    overrides: {
      enabled: !(config && config.campusClient && config.campusClient.enabled === false),
      skipDomainResource: false,   // 浏览模式：让 nuaa.edu.cn 全站走 RVPN
      domains: b.domains,
      httpBind: b.httpBind,
      socksBind: b.socksBind,
      idleTimeoutMs: b.idleTimeoutMs,
      startTimeoutMs: b.startTimeoutMs,
    },
  });
  return browseTunnel;
}

async function startCampusVpn() {
  const b = browseSettings();
  const manager = getBrowseTunnel();
  const ok = await manager.ensureReady('campus browse');
  const status = manager.status();
  if (ok) log(`campus vpn ready: http=${b.httpBind} socks=${b.socksBind} domains=${b.domains.join(',')}`);
  return {
    ok,
    http: b.httpBind,
    socks: b.socksBind,
    domains: b.domains,
    pid: status.pid,
    state: status.state,
    lastError: status.lastError,
  };
}

async function stopCampusVpn() {
  if (!browseTunnel) return { ok: true, state: 'stopped' };
  await browseTunnel.stop('user');
  return { ok: true, state: browseTunnel.status().state };
}

/**
 * PAC：校内域名走校园隧道。代理列表同时包含
 *   1) 独立托盘/校园客户端端口（campusClient.httpBind，默认 11081）
 *   2) 插件浏览客户端端口（11091）
 * 这样无论哪条隧道在跑，PAC 都能命中；此前只写 11091，浏览器会连到未监听的端口。
 */
function campusVpnPac() {
  const b = browseSettings();
  const cc = (config && config.campusClient) || {};
  const campusHttp = cc.httpBind || '127.0.0.1:11081';
  const campusSocks = cc.socksBind || '127.0.0.1:11080';
  const proxy = [
    `PROXY ${campusHttp}`,
    `PROXY ${b.httpBind}`,
    `SOCKS5 ${campusSocks}`,
    `SOCKS5 ${b.socksBind}`,
    `SOCKS ${campusSocks}`,
    `SOCKS ${b.socksBind}`,
  ].join('; ');
  const rules = b.domains
    .map((d) => `  if (host === "${d}" || dnsDomainIs(host, ".${d}")) return PROXY;`)
    .join('\n');
  return [
    '// generated by local.zhixiaohang-guard (campus VPN)',
    `var PROXY = "${proxy}";`,
    'function FindProxyForURL(url, host) {',
    '  if (isPlainHostName(host) || host === "127.0.0.1" || host === "localhost") return "DIRECT";',
    rules,
    // 校园网 IPv6 只能在隧道内访问；IPv6 字面量不能落 DIRECT，否则浏览器会直连 AAAA。
    '  if (host.indexOf(":") !== -1) return PROXY;',
    '  return "DIRECT";',
    '}',
    '',
  ].join('\n');
}

/** 只停插件自己那条「仅代理 API」的隧道，让校园客户端接管单一会话。 */
async function stopApiTunnel() {
  const before = tunnel ? tunnel.status().state : 'stopped';
  if (tunnel) await tunnel.stop('campus client takeover');
  log(`api tunnel stopped for takeover (was ${before})`);
  return { ok: true, state: tunnel ? tunnel.status().state : 'stopped' };
}

async function campusVpnStatus() {
  const b = browseSettings();
  const status = browseTunnel ? browseTunnel.status() : null;
  if (status) browseTunnel.touch();
  return {
    state: status ? status.state : 'stopped',
    pid: status ? status.pid : null,
    http: b.httpBind,
    socks: b.socksBind,
    domains: b.domains,
    idleTimeoutMs: b.idleTimeoutMs,
    lastError: status ? status.lastError : '',
  };
}

async function startService({ log: providedLog } = {}) {
  if (typeof providedLog === 'function') log = (message) => { providedLog(message); writeLogLine(message); };
  reloadConfig();

  tunnel = tunnel || new TunnelManager({
    packageRoot,
    dataPath,
    getConfig: () => config,
    log,
    onPidChange: (pid) => updateTrackedPid(dataPath, 'api', pid),
  });

  gateway = createGateway({
    getConfig: () => config,
    log,
    tunnel,
    vpn: { start: startCampusVpn, stop: stopCampusVpn, status: campusVpnStatus, pac: campusVpnPac, stopApiTunnel },
    dataPath,
    onProtocolBridge: (event) => notifyProtocolBridge(event),
  });

  const started = await gateway.listenConfigured({ fallbackRange: 4 });
  writeStatusFile();

  return {
    port: started.port,
    primaryPort: started.primaryPort || null,
    ports: started.ports || (started.port ? [started.port] : []),
    mode: started.mode || normalizeEndpointMode(config.endpointMode),
    sequentialEndpointEnabled: Boolean(started.sequentialEndpointEnabled ?? config.sequentialEndpointEnabled),
    concurrentEndpointEnabled: Boolean(started.concurrentEndpointEnabled ?? config.concurrentEndpointEnabled),
    endpoints: started.endpoints || [],
  };
}

function stopService() {
  if (browseTunnel) void browseTunnel.stop('plugin unload');
  if (tunnel) void tunnel.stop('plugin unload');
  if (gateway) gateway.close();
  gateway = null;
  tunnel = null;
  browseTunnel = null;
  bridgeToastLastAt.clear();
  writeStatusFile();
}
async function restartService() {
  const activeTunnel = tunnel;
  const activeBrowse = browseTunnel;
  if (gateway) { gateway.close(); gateway = null; }
  tunnel = null;
  browseTunnel = null;
  bridgeToastLastAt.clear();
  if (activeBrowse) { try { await activeBrowse.stop('config reload'); } catch { /* ignore */ } }
  if (activeTunnel) { try { await activeTunnel.stop('config reload'); } catch { /* ignore */ } }
  return startService();
}

function stableJson(value) {
  try { return JSON.stringify(value ?? null); } catch { return ''; }
}

/** 判断面板保存后哪些层需要重启；仅改策略/自动优先级/API池/限流/脱敏/DS1214 时热生效，切换单多端点或槽位仅协调监听，绝不打断已连通的隧道与额度缓存。 */
function classifyConfigChanges(prevCfg, nextCfg) {
  if (!prevCfg || !nextCfg) {
    return {
      needGatewayRestart: true,
      needListenerReconcile: false,
      needTunnelRestart: true,
      needBrowseRestart: true,
    };
  }
  const needGatewayRestart = prevCfg.gatewayPort !== nextCfg.gatewayPort
    || prevCfg.baseUrl !== nextCfg.baseUrl;
  const prevSwitches = resolveEndpointSwitches(prevCfg);
  const nextSwitches = resolveEndpointSwitches(nextCfg);
  const slotSignature = (cfg) => getMultiEndpointSlots(cfg).map((s) => ({
    slotIndex: s.slotIndex,
    port: s.port,
    id: s.id,
    enabled: s.enabled,
    hasKey: Boolean(s.apiKey),
    active: s.active,
  }));
  const needListenerReconcile = !needGatewayRestart && (
    prevSwitches.sequentialEndpointEnabled !== nextSwitches.sequentialEndpointEnabled
    || prevSwitches.concurrentEndpointEnabled !== nextSwitches.concurrentEndpointEnabled
    || (nextSwitches.concurrentEndpointEnabled && stableJson(slotSignature(prevCfg)) !== stableJson(slotSignature(nextCfg)))
  );
  const pt = prevCfg.tunnel || {};
  const nt = nextCfg.tunnel || {};
  const needTunnelRestart = needGatewayRestart
    || (prevCfg.studentId || '') !== (nextCfg.studentId || '')
    || (prevCfg.password || '') !== (nextCfg.password || '')
    || Boolean(pt.enabled) !== Boolean(nt.enabled)
    || (pt.directFirst !== false) !== (nt.directFirst !== false)
    || (pt.protocol || '') !== (nt.protocol || '')
    || (pt.server || '') !== (nt.server || '')
    || Number(pt.port || 0) !== Number(nt.port || 0)
    || (pt.httpBind || '') !== (nt.httpBind || '')
    || (pt.socksBind || '') !== (nt.socksBind || '')
    || (pt.exePath || '') !== (nt.exePath || '')
    || (pt.bindInterface || '') !== (nt.bindInterface || '')
    || Boolean(pt.skipDomainResource) !== Boolean(nt.skipDomainResource)
    || stableJson(pt.proxyDomains || []) !== stableJson(nt.proxyDomains || [])
    || stableJson(pt.extraArgs || []) !== stableJson(nt.extraArgs || []);
  const needBrowseRestart = needTunnelRestart
    || stableJson(prevCfg.campusClient || null) !== stableJson(nextCfg.campusClient || null);
  return { needGatewayRestart, needListenerReconcile, needTunnelRestart, needBrowseRestart };
}


// --------------------------------------------------------------------------
// 命令
// --------------------------------------------------------------------------

function describeRoute() {
  if (!gateway) return '网关未启动';
  const snapshot = gateway.statusSnapshot();
  const route = snapshot.lastRoute || '未判定';
  const nic = snapshot.vpnInterface ? `官方网卡 ${snapshot.vpnInterface.name}/${snapshot.vpnInterface.address}` : '未检测到官方 EasyConnect 网卡';
  const probe = snapshot.lastProbe
    ? `探测 ${snapshot.lastProbe.ok ? '直连可达' : snapshot.lastProbe.kind}${snapshot.lastProbe.status ? ` (${snapshot.lastProbe.status})` : ''}`
    : '尚未探测';
  return `${route} · ${probe} · ${nic}`;
}
function resolveActiveGatewayPort(port) {
  let livePort = 0;
  try {
    if (gateway && typeof gateway.statusSnapshot === 'function') {
      livePort = Number(gateway.statusSnapshot().port) || 0;
    }
  } catch { /* 网关未启动时使用配置端口 */ }
  const explicit = Number(port) > 0 ? Number(port) : 0;
  const configured = config && Number(config.gatewayPort) > 0 ? Number(config.gatewayPort) : 41900;
  return explicit || livePort || configured;
}

function formatEndpointSummary(info = {}) {
  const switches = resolveEndpointSwitches(info);
  const ports = Array.isArray(info.ports) ? info.ports : (info.port ? [info.port] : []);
  const primaryPort = info.primaryPort || (switches.sequentialEndpointEnabled ? (info.port || info.configuredPort) : null);
  const concurrentPorts = primaryPort ? ports.filter((p) => p !== primaryPort) : ports;
  if (switches.endpointMode === 'both') {
    return `顺序 :${primaryPort || '待绑定'} + 并发 [${concurrentPorts.join(', ') || '无活跃端口'}]`;
  }
  if (switches.endpointMode === 'multi') {
    return `并发 [${ports.join(', ') || '无活跃端口'}]`;
  }
  return `顺序 :${primaryPort || info.port || info.configuredPort || 41900}`;
}

function providerConfigText(port) {
  const snap = gateway && typeof gateway.statusSnapshot === 'function' ? gateway.statusSnapshot() : null;
  const switches = resolveEndpointSwitches(snap || config || {});
  const mode = switches.endpointMode;
  const ds1214Only = Boolean((snap && snap.ds1214Only) || (config && config.ds1214Only));
  const explicitPort = Number(port) > 0 ? Number(port) : 0;
  const configuredPort = (config && Number(config.gatewayPort) > 0) ? Number(config.gatewayPort) : 41900;

  if (switches.concurrentEndpointEnabled && !explicitPort) {
    const allEndpoints = (snap && Array.isArray(snap.endpoints) && snap.endpoints.length > 0)
      ? snap.endpoints
      : [];
    const seqEndpoint = allEndpoints.find((ep) => ep.mode === 'single') || null;
    const slots = allEndpoints.filter((ep) => ep.mode === 'multi').length > 0
      ? allEndpoints.filter((ep) => ep.mode === 'multi')
      : (config ? getMultiEndpointSlots(config) : []);
    const primaryPort = (seqEndpoint && seqEndpoint.port) || (snap && snap.primaryPort) || configuredPort;
    const seqLines = switches.sequentialEndpointEnabled
      ? [
        `  - [顺序 · 多号轮询池${seqEndpoint && seqEndpoint.listening === false ? ' · 未监听' : ' · 监听中'}]: http://127.0.0.1:${primaryPort}/v1`,
      ]
      : [];
    const activeLines = slots.length > 0
      ? slots.map((s) => {
        const num = s.slotNumber || (Number(s.slotIndex || 0) + 1);
        const statusTag = s.listening === true
          ? '监听中'
          : (s.enabled === false ? '已禁用' : (s.active === false ? '未启用' : '映射端口'));
        return `  - [并发 · 账号 #${num} ${s.label || s.id || `slot-${num}`}] (${statusTag}): http://127.0.0.1:${s.port}/v1`;
      })
      : [`  - （暂无并发账号槽位，请在配置面板添加后端 API Key，将自动映射到 :${configuredPort + 1}, :${configuredPort + 2} ...）`];
    const title = mode === 'both'
      ? 'PI-Desktop 可编辑兼容服务（顺序 + 并发双端点）'
      : 'PI-Desktop 可编辑兼容服务（并发端点模式）';
    const desc = mode === 'both'
      ? `说明: 顺序主端口 :${primaryPort} 走多号额度池自动轮询/切号；并发端口 :${configuredPort + 1}+ 严格锁定对应账号（禁止切号/分流，独立限流），两者可同时使用。`
      : `说明: 顺序主端口 :${configuredPort} 已关闭；以下并发端口严格锁定对应账号（禁止切号/分流），各账号独立限流，适合按账号并发派发子 Agent。`;
    return [
      title,
      desc,
      ...seqLines,
      ...activeLines,
      ds1214Only
        ? '当前模式: 1214+峰谷计费模式 (实验性) 已开启 · 双通道锁定：OpenAI Responses 用 deepseek-v4.1-flash（1214 + 峰谷半价），Chat Completions 用 deepseek-flash（禁用自动桥接与交叉组合）'
        : 'API 风格: 建议优先选择 Chat Completions（上游支持与缓存更完善；网关仍兼容 OpenAI Responses 自动桥接）',
      '认证: 无 API Key（留空/免密钥）',
      ds1214Only
        ? '模型示例: deepseek-v4.1-flash（OpenAI Responses · 1214 + 峰谷半价）, deepseek-flash（Chat Completions · 1214 固定价）'
        : '模型示例: minimax-m4, glm-5.4, step-5, deepseek-v4.1-flash（分时峰谷）',
      '设置 → 模型 → 添加服务 → 自定义端点；按需填入顺序或并发 Base URL，认证留空，点击获取列表并保存。',
    ].join('\n');
  }

  const chosen = resolveActiveGatewayPort(port);
  const matchedSlot = switches.concurrentEndpointEnabled && explicitPort && config
    ? getMultiEndpointSlots(config).find((s) => s.port === explicitPort)
    : null;
  const nameLine = matchedSlot
    ? `名称: 智小航 并发 #${matchedSlot.slotNumber} ${matchedSlot.label || ''}${ds1214Only ? ' · 1214+峰谷计费 (实验性)' : ''}`.trim()
    : (ds1214Only ? '名称: 智小航 顺序（1214+峰谷计费模式 · 实验性）' : '名称: 智小航（顺序端点）');
  return [
    'PI-Desktop 可编辑兼容服务',
    nameLine,
    `Base URL: http://127.0.0.1:${chosen}/v1`,
    ...(matchedSlot
      ? [`账号锁定: 并发端口 :${chosen} 严格锁定账号 #${matchedSlot.slotNumber} (${matchedSlot.label || matchedSlot.id})，不切号、不分流、独立限流`]
      : ['端点类型: 顺序端点（主端口多号池自动轮询/切号/按额度调度）']),
    ds1214Only
      ? 'API 风格: OpenAI Responses（填 deepseek-v4.1-flash，1214 + 峰谷半价）或 Chat Completions（填 deepseek-flash）；1214+峰谷计费模式 (实验性) 已禁用自动桥接并拦截交叉组合'
      : 'API 风格: 建议优先选择 Chat Completions（上游支持与缓存更完善；网关仍兼容 OpenAI Responses 自动桥接）',
    '认证: 无 API Key（留空/免密钥）',
    ds1214Only
      ? '模型示例: deepseek-v4.1-flash（Responses 通道）, deepseek-flash（Chat 通道）— 其余模型/路径或交叉组合将被拦截'
      : '模型示例: minimax-m4, glm-5.4, step-5, deepseek-v4.1-flash（分时峰谷）',
    '设置 → 模型 → 添加服务 → 自定义端点；粘贴 Base URL，认证留空，点击获取列表并保存。',
    '模型高级里可改上下文窗口、最大输出、推理档位和“发送 reasoning_effort”。',
    '插件不再提供只读模型；若仍看到旧的“南航智小航”，请停用它。',
  ].join('\n');
}

function registerCommands() {
  pi.commands.register({
    id: COMMANDS.status,
    title: '智小航: 显示网关状态',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', '状态', 'status'],
    run: async () => {
      if (!gateway) { await toast('智小航: 网关未启动', 'warning'); return; }
      const snapshot = gateway.statusSnapshot();
      const t = snapshot.tunnel || {};
      const cb = snapshot.circuitBreaker || {};
      const cbText = cb.open ? ` · 熔断冷却剩余 ${Math.ceil((cb.remainingMs || 0) / 1000)}s` : '';
      const pool = snapshot.apiPool || { active: snapshot.apiKeyPresent ? 1 : 0, failovers: 0 };
      const routeRuleText = snapshot.directFirst === false ? '专属 VPN 优先' : '直连优先（不可用切 VPN）';
      const switches = resolveEndpointSwitches(snapshot);
      const endpointMode = switches.endpointMode;
      const ports = Array.isArray(snapshot.ports) ? snapshot.ports : (snapshot.port ? [snapshot.port] : []);
      const primaryPort = snapshot.primaryPort || (switches.sequentialEndpointEnabled ? snapshot.port : null);
      const multiPorts = primaryPort ? ports.filter((p) => p !== primaryPort) : ports;
      const endpointHeader = endpointMode === 'both'
        ? `智小航网关 [顺序+并发双开] 顺序 127.0.0.1:${primaryPort || '待绑定'} · 并发 ${multiPorts.length ? multiPorts.map((p) => `:${p}`).join(', ') : '(无活跃端口)'}`
        : (endpointMode === 'multi'
          ? `智小航网关 [仅并发 · 顺序口 :${snapshot.configuredPort} 已关闭] ${ports.length ? ports.map((p) => `127.0.0.1:${p}`).join(', ') : '(无活跃监听端口)'}`
          : `智小航网关 [顺序端点] 127.0.0.1:${snapshot.port}`);
      const ds = snapshot.ds1214 || {};
      const dsText = snapshot.ds1214Only
        ? `\n1214+峰谷计费模式 (实验性): 已开启（deepseek-v4.1-flash × /v1/responses 峰谷半价 + deepseek-flash × /v1/chat/completions · 放行 ${ds.forwarded || 0} / 拦截 ${ds.blocked || 0}）`
        : '';
      const poolSummary = endpointMode === 'both'
        ? `${pool.active} 个账号（顺序口自动切换 ${pool.failovers || 0} 次；并发口按槽位严格锁定）`
        : (endpointMode === 'multi'
          ? `${pool.active} 个账号独立映射（严格锁定对应账号，不切号）`
          : `${pool.active} 个启用（额度切换 ${pool.failovers || 0} 次）`);
      await toast(
        `${endpointHeader} · 限流 ${snapshot.rateLimit.rpm}RPM（排队 ${snapshot.rateLimit.waiting}）${cbText}${dsText}\n`
        + `后端 API 池: ${poolSummary} · 选路规则: ${routeRuleText}\n`
        + `隧道 ${t.state}${t.pid ? ` (pid ${t.pid})` : ''}${t.external ? ' [复用外部实例]' : ''} · 闲置 ${Math.round((t.idleTimeoutMs || 0) / 60000)} 分钟自动关闭\n`
        + `${describeRoute()}\n`
        + `请求 ${snapshot.counters.requests} · 协议桥接 ${snapshot.counters.responsesBridged || 0}${snapshot.counters.responsesFallbacks ? `（回退 ${snapshot.counters.responsesFallbacks}）` : ''} · 脱敏 ${snapshot.counters.outboundRewrites || 0}${snapshot.counters.wafAutoRecovered ? `（WAF自愈 ${snapshot.counters.wafAutoRecovered}）` : ''} · 熔断等待 ${snapshot.counters.circuitWaits || 0} · 超限拦截 ${snapshot.counters.inputTooLongBlocked || 0} · 净化 ${snapshot.counters.sanitized} · 429 重试 ${snapshot.counters.retries429}\n`
        + `代理环境变量已清除 ${proxyEnvRemoved.length} 个${snapshot.apiKeyPresent ? '' : ' · apiKey 未填写'}`
        + `${snapshot.lastError ? `\n最近错误: ${String(snapshot.lastError).slice(0, 160)}` : ''}`,
        snapshot.apiKeyPresent ? 'info' : 'warning',
      );
    },
  });

  pi.commands.register({
    id: COMMANDS.probe,
    title: '智小航: 网络探测诊断',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', '探测', 'probe', '诊断'],
    run: async () => {
      if (!gateway) { await toast('智小航: 网关未启动', 'warning'); return; }
      gateway.resetAgents();
      const nic = detectSangforInterface(config.vpnInterface);
      const activeKeys = getActiveApiKeys(config);
      const probeKey = activeKeys[0] ? activeKeys[0].apiKey : config.apiKey;
      const directFirst = config.tunnel.directFirst !== false;
      const direct = await transport.probeEndpoint({
        baseUrl: config.baseUrl,
        apiKey: probeKey,
        timeoutMs: config.probe.timeoutMs,
        agent: transport.createDirectAgent({ localAddress: nic ? nic.address : null }),
      });
      const directOffCampus = sanitize.looksOffCampus(direct.sample || '', config.sanitize);
      const directUsable = Boolean(direct.ok && !directOffCampus);
      const serverReachable5xx = Boolean(direct.serverError && !directOffCampus);
      let tunnelLine = '未启用';
      let selectedLine = '直连';
      if (directFirst && (directUsable || serverReachable5xx)) {
        tunnelLine = '待机（直连可用，未启动）';
        selectedLine = nic ? `直连（绑定 ${nic.name}）` : '校园网直连';
      } else if (config.tunnel.enabled) {
        const ok = await tunnel.ensureReady('diagnostic command');
        tunnelLine = ok ? '已就绪' : `启动失败（${tunnel.status().lastError.slice(0, 120)}）`;
        selectedLine = ok ? '专属 VPN 隧道' : '不可用';
      } else {
        selectedLine = '不可用（已关闭专属 VPN）';
      }
      await toast(
        `智小航诊断\n`
        + `选路规则: ${directFirst ? '直连优先，不可用走专属 VPN' : '强制专属 VPN'} → 当前结论: ${selectedLine}\n`
        + `代理环境变量: 已清除 ${proxyEnvRemoved.length} 个${proxyEnvRemoved.length ? `（${proxyEnvRemoved.join(', ')}）` : ''}\n`
        + `直连探测: ${directUsable ? 'JSON 可达' : (directOffCampus ? '校外拦截' : direct.kind)}${direct.error ? ` (${direct.error})` : ''} · ${direct.elapsedMs}ms\n`
        + `官方网卡: ${nic ? `${nic.name} → ${nic.address}` : '未检测到'}\n`
        + `私有隧道: ${tunnelLine}${config.tunnel.enabled ? '' : '（tunnel.enabled=false）'}`,
        (directUsable || selectedLine === '专属 VPN 隧道') ? 'info' : 'warning',
      );
    },
  });

  pi.commands.register({
    id: COMMANDS.providerConfig,
    title: '智小航: 显示可编辑兼容服务配置',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', 'provider', '服务', '模型', '上下文', '推理'],
    run: async () => {
      const snap = gateway && typeof gateway.statusSnapshot === 'function' ? gateway.statusSnapshot() : null;
      const switches = resolveEndpointSwitches(snap || config || {});
      const text = switches.concurrentEndpointEnabled ? providerConfigText() : providerConfigText(resolveActiveGatewayPort());
      const copied = await writeClipboardText(text, { pi });
      if (copied.ok) {
        const summary = switches.concurrentEndpointEnabled
          ? `${formatEndpointSummary(snap || config || {})}`
          : `http://127.0.0.1:${resolveActiveGatewayPort()}/v1`;
        await toast(
          `智小航: 已复制兼容服务配置（${summary}）。请在 设置 → 模型 → 添加服务 → 自定义端点 中粘贴，认证留空。`,
          'info',
        );
        return;
      }
      log(`显示兼容服务配置：剪贴板不可用（${copied.error || 'unknown'}）`);
      await toast('智小航: 剪贴板不可用，配置如下。', 'warning');
      await toast(text.replace(/\n/g, ' | '), 'info');
    },
  });

  pi.commands.register({
    id: COMMANDS.vpnStart,
    title: '智小航: 启动校内 VPN（浏览客户端）',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', 'vpn', '校内', '浏览', '代理'],
    run: async () => {
      const started = await startCampusVpn();
      if (!started.ok) {
        await toast(`智小航: 校内 VPN 启动失败（${String(started.lastError || '').slice(0, 120)}）`, 'warning');
        return;
      }
      await toast(
        `智小航: 校内 VPN 已就绪（独立进程 pid ${started.pid}）\n`
        + `HTTP 代理 ${started.http} · SOCKS5 ${started.socks}\n`
        + `覆盖 ${started.domains.join(', ')} 及其子域；API 隧道仍只代理 token.nuaa.edu.cn`,
        'info',
      );
    },
  });

  pi.commands.register({
    id: COMMANDS.vpnStop,
    title: '智小航: 关闭校内 VPN（浏览客户端）',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', 'vpn', '关闭', '代理'],
    run: async () => {
      await stopCampusVpn();
      await toast('智小航: 校内 VPN 浏览客户端已关闭（API 隧道不受影响）', 'info');
    },
  });

  pi.commands.register({
    id: COMMANDS.tunnelStop,
    title: '智小航: 立即关闭私有隧道',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', '隧道', 'tunnel'],
    run: async () => {
      if (!tunnel) { await toast('智小航: 隧道未初始化', 'warning'); return; }
      await tunnel.stop('manual command');
      await toast('智小航: 私有隧道已关闭（下一次校外请求会自动重新拉起）', 'info');
    },
  });

  pi.commands.register({
    id: COMMANDS.config,
    title: '智小航: 打开配置面板',
    category: 'AI',
    keywords: ['zhixiaohang', '智小航', '配置', 'config', '设置', '密码', 'api key'],
    run: async () => {
      if (!pi.ui || typeof pi.ui.openPanel !== 'function') {
        await toast('智小航: 当前宿主不支持面板', 'warning');
        return;
      }
      await pi.ui.openPanel({ title: '智小航 · 配置' });
    },
  });
}

function unregisterCommands() {
  for (const id of Object.values(COMMANDS)) {
    try { pi.commands.unregister(id); } catch { /* 宿主可能已经清理 */ }
  }
}

// --------------------------------------------------------------------------
// 生命周期
// --------------------------------------------------------------------------

async function onPanelInvoke(channel, payload) {
  if (channel === 'config:read') {
    const view = configAdmin.readPanel({ packageRoot, dataPath, load: () => config });
    const snap = gateway ? gateway.statusSnapshot() : null;
    return {
      ...view,
      livePort: snap ? (Number(snap.port) || 0) : 0,
      primaryPort: snap ? (Number(snap.primaryPort) || 0) : 0,
      livePorts: snap && Array.isArray(snap.ports) ? snap.ports : [],
      activeListenMode: snap ? snap.activeListenMode : null,
      endpoints: snap && Array.isArray(snap.endpoints) ? snap.endpoints : [],
    };
  }
  if (channel === 'config:write') {
    const prevConfig = config;
    const result = configAdmin.savePanel({ packageRoot, dataPath }, payload || {});
    if (!result.ok) return result;
    reloadConfig();
    if (!gateway) return { ...result, restarted: false };
    const changes = classifyConfigChanges(prevConfig, config);
    if (!changes.needGatewayRestart && !changes.needTunnelRestart) {
      if (changes.needBrowseRestart && browseTunnel) {
        try { await browseTunnel.stop('config reload'); } catch { /* ignore */ }
        browseTunnel = null;
      }
      if (changes.needListenerReconcile && typeof gateway.reconcileListeners === 'function') {
        try {
          const reconciled = await gateway.reconcileListeners({ fallbackRange: 4 });
          writeStatusFile();
          const portLabel = formatEndpointSummary({ ...reconciled, configuredPort: config.gatewayPort });
          log(`配置面板已保存并热协调监听：${result.changed.join(', ') || '(无变化)'} · ${portLabel} · 保持隧道与额度缓存`);
          return {
            ...result,
            restarted: false,
            hotReloaded: true,
            listenersReconciled: true,
            mode: reconciled.mode,
            sequentialEndpointEnabled: reconciled.sequentialEndpointEnabled,
            concurrentEndpointEnabled: reconciled.concurrentEndpointEnabled,
            port: reconciled.port,
            primaryPort: reconciled.primaryPort || null,
            ports: reconciled.ports,
            endpoints: reconciled.endpoints,
          };
        } catch (error) {
          const message = String((error && error.message) || error).slice(0, 200);
          log(`配置已保存，但热协调监听失败：${message}`);
          return { ...result, restarted: false, hotReloaded: false, listenersReconciled: false, restartError: message };
        }
      }
      const snap = gateway.statusSnapshot();
      const livePort = Number(snap.port) || config.gatewayPort;
      writeStatusFile();
      log(`配置面板已保存并热生效：${result.changed.join(', ') || '(无变化)'} · 保持监听 ${formatEndpointSummary(snap)} 与隧道连接`);
      return {
        ...result,
        restarted: false,
        hotReloaded: true,
        listenersReconciled: false,
        mode: snap.endpointMode,
        sequentialEndpointEnabled: snap.sequentialEndpointEnabled,
        concurrentEndpointEnabled: snap.concurrentEndpointEnabled,
        port: livePort,
        primaryPort: snap.primaryPort || null,
        ports: snap.ports || [],
        endpoints: snap.endpoints || [],
      };
    }
    try {
      const started = await restartService();
      const portDesc = formatEndpointSummary({ ...started, configuredPort: config.gatewayPort });
      log(`配置面板已保存：${result.changed.join(', ') || '(无变化)'} · 网关重启于 ${portDesc}`);
      return {
        ...result,
        restarted: true,
        hotReloaded: false,
        mode: started.mode,
        sequentialEndpointEnabled: started.sequentialEndpointEnabled,
        concurrentEndpointEnabled: started.concurrentEndpointEnabled,
        port: started.port,
        primaryPort: started.primaryPort || null,
        ports: started.ports || [],
        endpoints: started.endpoints || [],
      };
    } catch (error) {
      const message = String((error && error.message) || error).slice(0, 200);
      log(`配置已保存，但网关重启失败：${message}`);
      return { ...result, restarted: false, hotReloaded: false, restartError: message };
    }
  }
  if (channel === 'gateway:status') {
    if (!gateway) {
      const cfgSwitches = resolveEndpointSwitches(config || {});
      return {
        running: false,
        configuredPort: config ? config.gatewayPort : 41900,
        sequentialEndpointEnabled: cfgSwitches.sequentialEndpointEnabled,
        concurrentEndpointEnabled: cfgSwitches.concurrentEndpointEnabled,
        endpointMode: cfgSwitches.endpointMode,
        ds1214Only: Boolean(config && config.ds1214Only),
        ds1214: { enabled: Boolean(config && config.ds1214Only), experimental: true, forwarded: 0, blocked: 0 },
        ports: [],
        endpoints: [],
        tunInterfaces: detectTunInterfaces(),
        proxyEnvRemoved,
      };
    }
    const snap = gateway.statusSnapshot();
    const t = snap.tunnel || {};
    return {
      running: true,
      port: snap.port,
      primaryPort: snap.primaryPort || null,
      ports: snap.ports || [],
      configuredPort: snap.configuredPort,
      sequentialEndpointEnabled: snap.sequentialEndpointEnabled,
      concurrentEndpointEnabled: snap.concurrentEndpointEnabled,
      endpointMode: snap.endpointMode,
      activeListenMode: snap.activeListenMode,
      ds1214Only: snap.ds1214Only,
      ds1214: snap.ds1214,
      endpoints: snap.endpoints || [],
      rpm: snap.rateLimit.rpm,
      waiting: snap.rateLimit.waiting,
      rateLimit: snap.rateLimit,
      quota: snap.quota,
      lastRoute: snap.lastRoute,
      lastError: snap.lastError,
      lastProbe: snap.lastProbe,
      apiKeyPresent: snap.apiKeyPresent,
      credentialsPresent: snap.credentialsPresent,
      directFirst: snap.directFirst,
      apiPool: snap.apiPool,
      vpnInterface: snap.vpnInterface,
      tunInterfaces: snap.tunInterfaces || [],
      proxyEnvRemoved,
      counters: snap.counters,
      recentRequests: snap.recentRequests || [],
      tunnel: {
        state: t.state || 'unknown',
        pid: t.pid || null,
        external: Boolean(t.external),
        lastError: t.lastError || '',
        hint: t.hint || '',
        idleTimeoutMs: t.idleTimeoutMs || 0,
      },
      browseVpn: browseTunnel ? browseTunnel.status() : { state: 'stopped', pid: null },
    };
  }
  if (channel === 'quota:status') {
    if (!gateway) {
      return { ok: false, running: false, error: '守护网关未启动', summary: null, keys: [] };
    }
    try {
      const force = Boolean(payload && payload.force);
      const wantRefresh = Boolean(payload && payload.refresh);
      const includeDisabled = payload && payload.includeDisabled !== undefined ? Boolean(payload.includeDisabled) : true;
      const cur = gateway.quotaSnapshot();
      const needFetch = force || wantRefresh || (cur && cur.enabled && cur.summary && cur.summary.knownKeys === 0 && cur.summary.activeKeys > 0);
      const data = needFetch
        ? await gateway.refreshQuota({ force, includeDisabled })
        : cur;
      return { ok: true, running: true, ...data };
    } catch (error) {
      return { ok: false, running: true, error: String((error && error.message) || error).slice(0, 180) };
    }
  }
  if (channel === 'quota:refresh') {
    if (!gateway) {
      return { ok: false, running: false, error: '守护网关未启动', summary: null, keys: [] };
    }
    try {
      const includeDisabled = payload && payload.includeDisabled !== undefined ? Boolean(payload.includeDisabled) : true;
      const data = await gateway.refreshQuota({ force: true, includeDisabled });
      return { ok: true, running: true, ...data };
    } catch (error) {
      return { ok: false, running: true, error: String((error && error.message) || error).slice(0, 180) };
    }
  }
  if (channel === 'engine:status') {
    return {
      ...engineManager.status(tunnel ? tunnel.status() : null),
      systemProxy: readWindowsSystemProxy(),
    };
  }
  if (channel === 'engine:install') {
    return engineManager.startInstall();
  }
  if (channel === 'engine:cleanup') {
    return engineManager.cleanupPersisted();
  }
  if (channel === 'waf:clear') {
    if (!gateway || typeof gateway.clearWafLearnedRules !== 'function') {
      return { ok: false, error: '守护网关未启动' };
    }
    const cleared = gateway.clearWafLearnedRules();
    log(`waf-learn: cleared ${cleared} learned rule(s) via panel`);
    return { ok: true, cleared, count: 0 };
  }
  if (channel === 'tunnel:control') {
    const action = (payload && payload.action) || 'status';
    if (!tunnel && config) {
      tunnel = new TunnelManager({
        packageRoot,
        dataPath,
        getConfig: () => config,
        log,
        onPidChange: (pid) => updateTrackedPid(dataPath, 'api', pid),
      });
    }
    if (!tunnel) return { ok: false, error: '隧道管理器尚未初始化' };
    if (action === 'stop') {
      await tunnel.stop('panel manual stop');
      if (gateway) gateway.resetAgents();
      return { ok: true, tunnel: tunnel.status() };
    }
    if (action === 'restart' || action === 'start') {
      if (action === 'restart') await tunnel.stop('panel manual restart');
      if (gateway) gateway.resetAgents();
      const ok = await tunnel.ensureReady('panel manual start');
      const st = tunnel.status();
      return { ok, tunnel: st, error: ok ? '' : (st.hint || st.lastError || '隧道启动失败') };
    }
    return { ok: true, tunnel: tunnel.status() };
  }
  if (channel === 'gateway:probe') {
    if (!config) reloadConfig();
    if (gateway) gateway.resetAgents();
    const nic = detectSangforInterface(config.vpnInterface);
    const tunList = detectTunInterfaces();
    const activeKeys = getActiveApiKeys(config);
    const probeKey = activeKeys[0] ? activeKeys[0].apiKey : config.apiKey;
    const directFirst = config.tunnel.directFirst !== false;
    const direct = await transport.probeEndpoint({
      baseUrl: config.baseUrl,
      apiKey: probeKey,
      timeoutMs: config.probe.timeoutMs,
      agent: transport.createDirectAgent({ localAddress: nic ? nic.address : null }),
    });
    const directOffCampus = sanitize.looksOffCampus(direct.sample || '', config.sanitize);
    const directUsable = Boolean(direct.ok && !directOffCampus);
    const serverReachable5xx = Boolean(direct.serverError && !directOffCampus);
    let tunnelResult = { attempted: false, ok: false, state: tunnel ? tunnel.status().state : 'stopped', hint: '', lastError: '' };
    const shouldTryTunnel = config.tunnel.enabled && (!directFirst || (!directUsable && !serverReachable5xx));
    if (shouldTryTunnel) {
      if (!tunnel) {
        tunnel = new TunnelManager({
          packageRoot,
          dataPath,
          getConfig: () => config,
          log,
          onPidChange: (pid) => updateTrackedPid(dataPath, 'api', pid),
        });
      }
      if (config.studentId && config.password) {
        const ok = await tunnel.ensureReady('panel probe');
        const st = tunnel.status();
        tunnelResult = { attempted: true, ok, state: st.state, pid: st.pid, external: st.external, hint: st.hint || '', lastError: st.lastError || '' };
      } else {
        tunnelResult = {
          attempted: false,
          ok: false,
          state: tunnel.status().state,
          hint: directFirst
            ? '直连不可用（当前不在校园网内），需填写学号与密码以自动走专属 VPN 通道。'
            : '已关闭直连优先，需填写学号与密码以走专属 VPN 通道。',
          lastError: '缺少学号或密码',
        };
      }
    }
    let selectedRoute = 'unavailable';
    if (directFirst && (directUsable || serverReachable5xx)) {
      selectedRoute = nic ? 'nic' : 'direct';
    } else if (tunnelResult.ok) {
      selectedRoute = 'tunnel';
    } else if (directUsable || serverReachable5xx) {
      selectedRoute = nic ? 'nic' : 'direct';
    }
    return {
      ok: Boolean(directUsable || tunnelResult.ok),
      direct: { ...direct, directUsable, offCampus: directOffCampus },
      directUsable,
      directFirst,
      selectedRoute,
      serverReachable5xx,
      vpnInterface: nic ? { name: nic.name, address: nic.address } : null,
      tunInterfaces: tunList,
      tunnel: tunnelResult,
      apiKeyPresent: activeKeys.length > 0,
      activeApiKeyCount: activeKeys.length,
      credentialsPresent: Boolean(config.studentId && config.password),
    };
  }
  if (channel === 'gateway:models') {
    if (!gateway) return { ok: false, error: '本地守护网关尚未启动' };
    const snap = gateway.statusSnapshot();
    const requestedPort = payload && Number(payload.port) > 0 ? Number(payload.port) : 0;
    const port = requestedPort || Number(snap.port) || 0;
    if (!port) {
      return {
        ok: false,
        error: snap.concurrentEndpointEnabled && !snap.sequentialEndpointEnabled
          ? '仅并发端点模式下暂无监听端口，请先启用至少一个已填写 API Key 的账号'
          : '本地守护网关尚未监听端口',
      };
    }
    try {
      const res = await fetchGatewayJson(port, '/v1/models', 30_000);
      if (res.status !== 200 || !res.json || !Array.isArray(res.json.data)) {
        const errMsg = (res.json && res.json.error && res.json.error.message) || res.text.slice(0, 240) || `HTTP ${res.status}`;
        return { ok: false, status: res.status, error: errMsg };
      }
      const nowMs = Date.now();
      const models = res.json.data
        .filter((item) => item && typeof item.id === 'string')
        .map((item) => {
          const info = (item && item.model_info) || {};
          return {
            id: item.id,
            displayName: info.display_name || item.display_name || item.id,
            vendor: info.vendor || item.owned_by || '',
            contextWindow: readContextWindow(item) || readContextWindow(info) || Number(info.context_window) || 0,
            pricing: parseModelPricing(item, nowMs),
          };
        });
      const pricingSummary = summarizeModelsPricing(res.json.data, nowMs);
      return { ok: true, status: 200, count: models.length, models, pricingSummary };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error).slice(0, 240) };
    }
  }
  if (channel === 'clipboard:copy') {
    const text = payload && typeof payload.text === 'string' ? payload.text : '';
    return writeClipboardText(text, { pi });
  }
  if (channel === 'clipboard:provider-config') {
    const port = payload && payload.port ? payload.port : undefined;
    const text = providerConfigText(port);
    const res = await writeClipboardText(text, { pi });
    return { ...res, text };
  }
  throw Object.assign(new Error(`未知的面板通道: ${channel}`), { code: 'UNSUPPORTED' });
}

// ---------------------------------------------------------------- 0.24.0 原生会话上下文卡片

const CONTEXT_CARD_ID = 'zhixiaohang-guard-status';

function isZhLocale(locale) {
  return !locale || /^zh\b/i.test(String(locale));
}

function clampCardText(value, maxBytes) {
  const clean = String(value || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  let out = clean;
  while (out.length > 1 && Buffer.byteLength(`${out}…`, 'utf8') > maxBytes) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function onContextCardItems(input) {
  if (!input || input.id !== CONTEXT_CARD_ID) return [];
  const zh = isZhLocale(input.locale);
  const rows = [];
  const snap = gateway ? gateway.statusSnapshot() : null;

  if (!snap || !snap.listening) {
    rows.push({
      id: 'gateway',
      title: zh ? '智小航网关未启动' : 'ZXH gateway stopped',
      detail: zh ? '点击打开配置面板检查凭据与服务状态' : 'Open config panel to check credentials and service status',
      status: 'idle',
      onSelect: 'open_config',
    });
  } else if (!snap.apiKeyPresent) {
    const switches = resolveEndpointSwitches(snap);
    const portLabel = switches.endpointMode === 'multi'
      ? `:${snap.configuredPort + 1}+`
      : (switches.endpointMode === 'both'
        ? `:${snap.primaryPort || snap.configuredPort} + :${snap.configuredPort + 1}+`
        : `:${snap.port || snap.configuredPort}`);
    rows.push({
      id: 'gateway',
      title: zh ? `网关待配置 ${portLabel}` : `Gateway needs API key ${portLabel}`,
      detail: zh ? '缺少智小航 API Key · 点击打开配置面板填写' : 'Missing API key · Open config panel to configure',
      status: 'failed',
      onSelect: 'open_config',
    });
  } else {
    const rl = snap.rateLimit || {};
    const pool = snap.apiPool || {};
    const switches = resolveEndpointSwitches(snap);
    const seqOn = switches.sequentialEndpointEnabled;
    const conOn = switches.concurrentEndpointEnabled;
    const isMultiOnly = conOn && !seqOn;
    const isBoth = seqOn && conOn;
    const ports = Array.isArray(snap.ports) ? snap.ports : (snap.port ? [snap.port] : []);
    const primaryPort = snap.primaryPort || (seqOn ? snap.port : null);
    const multiPorts = primaryPort ? ports.filter((p) => p !== primaryPort) : ports;
    const routeLabel = snap.lastRoute
      ? (snap.lastRoute.startsWith('tunnel') ? (zh ? '专属 VPN' : 'VPN tunnel') : (zh ? '校园直连' : 'Direct'))
      : (snap.directFirst === false ? (zh ? '专属 VPN' : 'VPN tunnel') : (zh ? '直连优先' : 'Direct-first'));
    const rpmCap = (pool.active || 0) > 1 && rl.totalCapacityRpm ? rl.totalCapacityRpm : (rl.rpm || 28);
    const poolTagsZh = [];
    if (seqOn && pool.failovers) poolTagsZh.push(`切 ${pool.failovers}`);
    if (seqOn && pool.rpmOverflows) poolTagsZh.push(`分流 ${pool.rpmOverflows}`);
    const poolTagsEn = [];
    if (seqOn && pool.failovers) poolTagsEn.push(`${pool.failovers} switched`);
    if (seqOn && pool.rpmOverflows) poolTagsEn.push(`${pool.rpmOverflows} overflow`);
    const poolTextZh = isBoth
      ? ` · 顺序池${poolTagsZh.length ? `（${poolTagsZh.join(' / ')}）` : ''} + ${multiPorts.length}/${pool.active || 0} 并发口`
      : (isMultiOnly
        ? ` · ${multiPorts.length}/${pool.active || 0} 并发口锁定账号`
        : ((pool.active || 0) > 1
          ? ` · ${pool.active} 个 API${poolTagsZh.length ? `（${poolTagsZh.join(' / ')}）` : ''}`
          : ''));
    const poolTextEn = isBoth
      ? ` · seq pool${poolTagsEn.length ? ` (${poolTagsEn.join(' / ')})` : ''} + ${multiPorts.length}/${pool.active || 0} concurrent`
      : (isMultiOnly
        ? ` · ${multiPorts.length}/${pool.active || 0} locked ports`
        : ((pool.active || 0) > 1
          ? ` · ${pool.active} API keys${poolTagsEn.length ? ` (${poolTagsEn.join(' / ')})` : ''}`
          : ''));
    const formatPortsList = (list) => (list.length === 0
      ? (zh ? '（无活跃端口）' : '(no active port)')
      : (list.length <= 3
        ? list.map((p) => `:${p}`).join(', ')
        : `:${list[0]}~:${list[list.length - 1]} (${list.length})`));
    const gatewayTitle = isBoth
      ? (zh ? `顺序+并发 :${primaryPort || snap.configuredPort} · ${formatPortsList(multiPorts)}` : `Seq+Conc :${primaryPort || snap.configuredPort} · ${formatPortsList(multiPorts)}`)
      : (isMultiOnly
        ? (zh ? `并发端点运行中 ${formatPortsList(multiPorts)}` : `Concurrent ${formatPortsList(multiPorts)}`)
        : (zh ? `顺序端点运行中 :${snap.port}` : `Sequential :${snap.port}`));
    const dsSuffixZh = snap.ds1214Only ? ' · 1214+峰谷计费 (实验性)' : '';
    const dsSuffixEn = snap.ds1214Only ? ' · 1214+Peak/Off-Peak (Exp)' : '';
    rows.push({
      id: 'gateway',
      title: gatewayTitle,
      detail: zh
        ? `${routeLabel}${poolTextZh}${dsSuffixZh} · 限流 ${rl.admitted || 0}/${rpmCap} RPM${rl.waiting ? `（排队 ${rl.waiting}）` : ''} · 累计 ${snap.counters?.requests || 0} 请求`
        : `${routeLabel}${poolTextEn}${dsSuffixEn} · ${rl.admitted || 0}/${rpmCap} RPM${rl.waiting ? ` (${rl.waiting} queued)` : ''} · ${snap.counters?.requests || 0} req(s)`,
      status: (ports.length === 0) ? 'failed' : (rl.waiting > 0 ? 'running' : 'completed'),
      onSelect: 'open_config',
    });

    if (snap.ds1214Only) {
      const ds = snap.ds1214 || {};
      rows.push({
        id: 'ds1214-mode',
        title: zh ? '1214+峰谷计费模式 (实验性) · 已开启' : '1214 + Peak/Off-Peak Mode (Experimental) · ON',
        detail: zh
          ? `双通道锁定 deepseek-v4.1-flash×Responses + deepseek-flash×Chat · 放行 ${ds.forwarded || 0} · 拦截 ${ds.blocked || 0}`
          : `Locked to deepseek-v4.1-flash×Responses + deepseek-flash×Chat · ${ds.forwarded || 0} forwarded · ${ds.blocked || 0} blocked`,
        status: (ds.blocked || 0) > 0 ? 'running' : 'completed',
        onSelect: 'open_config',
      });
    }

    const q = snap.quota;
    const qs = q && q.summary ? q.summary : null;
    const epByKeyId = new Map((Array.isArray(snap.endpoints) ? snap.endpoints : []).filter((ep) => ep.mode === 'multi').map((ep) => [ep.id, ep]));
    if (q && q.enabled && qs && (qs.knownKeys > 0 || qs.exhaustedKeys > 0)) {
      const fmtPts = (n) => {
        const v = Number(n) || 0;
        return Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1);
      };
      const allExhausted = qs.activeKeys > 0 && ((qs.knownKeys > 0 && qs.totalRemainingPoints <= 0) || qs.exhaustedKeys >= qs.activeKeys);
      const lowCritical = !allExhausted && qs.dailyRemainingPct <= 10 && (qs.walletBalancePoints || 0) <= 0;
      const lowWarn = !allExhausted && !lowCritical && qs.dailyRemainingPct <= 25;
      const qStatus = (allExhausted || lowCritical) ? 'failed' : (lowWarn ? 'running' : 'completed');
      const resetPartZh = qs.earliestResetCountdown ? ` · 重置 ${qs.earliestResetCountdown}` : '';
      const resetPartEn = qs.earliestResetCountdown ? ` · reset ${qs.earliestResetCountdown}` : '';
      const autoSuffixZh = (seqOn && q.autoPriorityByReset) ? '·按重置自动' : '';
      const autoSuffixEn = (seqOn && q.autoPriorityByReset) ? ' · auto-reset' : '';
      const seqStratZh = (q.strategy === 'priority' ? '按优先级' : '周期优先') + autoSuffixZh;
      const seqStratEn = (q.strategy === 'priority' ? 'priority' : 'daily-first') + autoSuffixEn;
      const stratZh = isBoth
        ? `顺序:${seqStratZh} · 并发:锁定`
        : (isMultiOnly ? '仅并发（锁定账号）' : seqStratZh);
      const stratEn = isBoth
        ? `seq:${seqStratEn} · conc:locked`
        : (isMultiOnly ? 'concurrent locked' : seqStratEn);
      rows.push({
        id: 'quota',
        title: allExhausted
          ? (zh ? '算力额度已耗尽' : 'Compute quota exhausted')
          : (zh
            ? `算力余额 ${fmtPts(qs.totalRemainingPoints)}（周期 ${qs.dailyRemainingPct}%）`
            : `Compute ${fmtPts(qs.totalRemainingPoints)} (${qs.dailyRemainingPct}% daily)`),
        detail: zh
          ? `周期 ${fmtPts(qs.dailyRemainingPoints)}/${fmtPts(qs.dailyMaxPoints)} · 临时 ${fmtPts(qs.walletBalancePoints)}${resetPartZh} · ${stratZh}`
          : `Daily ${fmtPts(qs.dailyRemainingPoints)}/${fmtPts(qs.dailyMaxPoints)} · Wallet ${fmtPts(qs.walletBalancePoints)}${resetPartEn} · ${stratEn}`,
        status: qStatus,
        onSelect: 'open_config',
      });
      const enabledKeys = Array.isArray(q.keys) ? q.keys.filter((k) => k && k.enabled) : [];
      if (seqOn && q.autoPriorityByReset) {
        enabledKeys.sort((a, b) => {
          const ea = Number.isFinite(Number(a.effectivePriority)) ? Number(a.effectivePriority) : Infinity;
          const eb = Number.isFinite(Number(b.effectivePriority)) ? Number(b.effectivePriority) : Infinity;
          if (ea !== eb) return ea - eb;
          return (Number(a.priority) || 0) - (Number(b.priority) || 0);
        });
      }
      if (enabledKeys.length >= 2 || (conOn && enabledKeys.length >= 1)) {
        for (const k of enabledKeys) {
          const suffix = k.maskedKey ? String(k.maskedKey).slice(-4) : '';
          const ep = conOn ? epByKeyId.get(k.id) : null;
          const portTag = ep && ep.port ? `[:${ep.port}] ` : '';
          const effRank = Number.isFinite(Number(k.effectivePriority)) ? Number(k.effectivePriority) : null;
          const effPrefix = (seqOn && q.autoPriorityByReset && effRank !== null)
            ? (zh
              ? `自动#${effRank}${effRank !== k.priority ? `(原#${k.priority})` : ''} `
              : `Auto #${effRank}${effRank !== k.priority ? ` (was #${k.priority})` : ''} `)
            : '';
          const baseName = k.label
            ? `${k.label}${suffix ? ` (…${suffix})` : ''}`
            : (suffix ? `#${k.priority} …${suffix}` : `#${k.priority}`);
          const keyName = `${portTag}${effPrefix}${baseName}`;
          const kq = k.quota;
          const activeMark = k.active ? (zh ? ' · 当前' : ' · active') : '';
          const krl = k.rateLimit;
          const rpmText = krl
            ? `${krl.admitted || 0}/${krl.rpm || 28} RPM${krl.cooldownRemainingMs > 0 ? (zh ? `（冷却 ${Math.ceil(krl.cooldownRemainingMs / 1000)}s）` : ` (cooldown ${Math.ceil(krl.cooldownRemainingMs / 1000)}s)`) : (krl.waiting > 0 ? (zh ? `（排队 ${krl.waiting}）` : ` (${krl.waiting} queued)`) : '')}`
            : '';

          let kStatus = 'completed';
          let kTitle = '';
          let kDetail = '';

          if (k.state === 'exhausted') {
            kStatus = 'failed';
            kTitle = zh ? `Key ${keyName}${activeMark} · 额度耗尽` : `Key ${keyName}${activeMark} · exhausted`;
            if (kq) {
              const cd = kq.countdown ? (zh ? ` · 重置 ${kq.countdown}` : ` · reset ${kq.countdown}`) : '';
              kDetail = zh
                ? `周期 0/${fmtPts(kq.dailyMaxPoints)} · 临时 ${fmtPts(kq.walletBalancePoints)}${cd}${rpmText ? ` · ${rpmText}` : ''}`
                : `Daily 0/${fmtPts(kq.dailyMaxPoints)} · Wallet ${fmtPts(kq.walletBalancePoints)}${cd}${rpmText ? ` · ${rpmText}` : ''}`;
            } else {
              kDetail = zh
                ? `已触顶（等待刷新或重置）${rpmText ? ` · ${rpmText}` : ''}`
                : `Exhausted (awaiting refresh/reset)${rpmText ? ` · ${rpmText}` : ''}`;
            }
          } else if (kq) {
            const pct = Number(kq.dailyRemainingPct) || 0;
            const hasWallet = (Number(kq.walletBalancePoints) || 0) > 0;
            if (k.state === 'wallet_only') {
              kStatus = 'running';
              kTitle = zh
                ? `Key ${keyName}${activeMark} · 仅临时 ${fmtPts(kq.walletBalancePoints)}`
                : `Key ${keyName}${activeMark} · wallet ${fmtPts(kq.walletBalancePoints)}`;
            } else {
              if (pct <= 10 && !hasWallet) kStatus = 'failed';
              else if (pct <= 25 || (krl && (krl.cooldownRemainingMs > 0 || krl.waiting > 0))) kStatus = 'running';
              else kStatus = 'completed';
              kTitle = zh
                ? `Key ${keyName}${activeMark} · 周期 ${pct}%`
                : `Key ${keyName}${activeMark} · ${pct}% daily`;
            }
            const cd = kq.countdown ? (zh ? ` · 重置 ${kq.countdown}` : ` · reset ${kq.countdown}`) : '';
            kDetail = zh
              ? `周期 ${fmtPts(kq.dailyRemainingPoints)}/${fmtPts(kq.dailyMaxPoints)} · 临时 ${fmtPts(kq.walletBalancePoints)}${cd}${rpmText ? ` · ${rpmText}` : ''}`
              : `Daily ${fmtPts(kq.dailyRemainingPoints)}/${fmtPts(kq.dailyMaxPoints)} · Wallet ${fmtPts(kq.walletBalancePoints)}${cd}${rpmText ? ` · ${rpmText}` : ''}`;
          } else {
            kStatus = k.error ? 'failed' : 'idle';
            kTitle = zh
              ? `Key ${keyName}${activeMark} · ${k.error ? '额度查询失败' : '额度待刷新'}`
              : `Key ${keyName}${activeMark} · ${k.error ? 'quota error' : 'pending'}`;
            kDetail = k.error
              ? `${String(k.error).slice(0, 120)}${rpmText ? ` · ${rpmText}` : ''}`
              : (rpmText || (zh ? '点击面板刷新额度' : 'Open panel to refresh quota'));
          }

          rows.push({
            id: `quota-key-${k.id || k.priority}`,
            title: kTitle,
            detail: kDetail,
            status: kStatus,
            onSelect: 'open_config',
          });
        }
      }
    } else if (q && q.enabled && qs && qs.activeKeys > 0 && qs.knownKeys === 0 && gateway && gateway.quota) {
      gateway.quota.triggerBackgroundRefresh();
    }
  }
  if (snap) {
    const cb = snap.circuitBreaker || {};
    const counters = snap.counters || {};
    if (cb.open) {
      const sec = Math.max(1, Math.ceil((cb.remainingMs || 0) / 1000));
      rows.push({
        id: 'circuit',
        title: zh ? `上游熔断冷却中 · ${sec}s` : `Upstream circuit cooldown · ${sec}s`,
        detail: zh
          ? `${cb.code || cb.type || 'circuit_open'} · 共享等待 ${counters.circuitWaits || 0} 次 · 超限拦截 ${counters.inputTooLongBlocked || 0} 次`
          : `${cb.code || cb.type || 'circuit_open'} · ${counters.circuitWaits || 0} wait(s) · ${counters.inputTooLongBlocked || 0} length block(s)`,
        status: 'running',
        onSelect: 'open_config',
      });
    } else if ((counters.outboundRewrites || 0) > 0 || (counters.circuitWaits || 0) > 0 || (counters.inputTooLongBlocked || 0) > 0 || (counters.retries429 || 0) > 0) {
      rows.push({
        id: 'guard',
        title: zh ? '守护拦截与冷却统计' : 'Guard & cooldown counters',
        detail: zh
          ? `脱敏 ${counters.outboundRewrites || 0} · 熔断等待 ${counters.circuitWaits || 0} · 超限拦截 ${counters.inputTooLongBlocked || 0} · 429 重试 ${counters.retries429 || 0}`
          : `Rewrite ${counters.outboundRewrites || 0} · Circuit wait ${counters.circuitWaits || 0} · Length block ${counters.inputTooLongBlocked || 0} · 429 retry ${counters.retries429 || 0}`,
        status: 'completed',
        onSelect: 'open_config',
      });
    }

    if ((counters.responsesBridged || 0) > 0) {
      const pb = snap.protocolBridge || {};
      const bridgedList = Array.isArray(pb.bridgedModels) ? pb.bridgedModels.map((m) => m && m.id).filter(Boolean) : [];
      const modelLabel = bridgedList.length > 0
        ? (bridgedList.length <= 2 ? bridgedList.join(', ') : `${bridgedList.slice(0, 2).join(', ')} +${bridgedList.length - 2}`)
        : (pb.lastBridge && pb.lastBridge.model ? pb.lastBridge.model : '');
      const fallbackZh = (counters.responsesFallbacks || 0) > 0 ? `（含 ${counters.responsesFallbacks} 次 404 回退）` : '';
      const fallbackEn = (counters.responsesFallbacks || 0) > 0 ? ` (${counters.responsesFallbacks} 404 fallback)` : '';
      rows.push({
        id: 'protocol-bridge',
        title: zh ? '协议自动桥接 · Responses → Chat' : 'Protocol bridge · Responses → Chat',
        detail: zh
          ? `${modelLabel ? `${modelLabel} · ` : ''}已自动桥接 ${counters.responsesBridged} 次${fallbackZh}`
          : `${modelLabel ? `${modelLabel} · ` : ''}${counters.responsesBridged} bridged req(s)${fallbackEn}`,
        status: 'completed',
        onSelect: 'open_config',
      });
    }

    const t = snap.tunnel;
    if (t && (t.state === 'ready' || t.state === 'starting' || t.state === 'error')) {
      const stateMapZh = { ready: '隧道就绪', starting: '隧道启动中', error: '隧道异常' };
      const stateMapEn = { ready: 'Tunnel ready', starting: 'Tunnel starting', error: 'Tunnel error' };
      const statusVal = t.state === 'ready' ? 'completed' : t.state === 'starting' ? 'running' : 'failed';
      rows.push({
        id: 'tunnel',
        title: zh ? (stateMapZh[t.state] || `隧道: ${t.state}`) : (stateMapEn[t.state] || `Tunnel: ${t.state}`),
        detail: t.hint || t.lastError || (t.external
          ? (zh ? '复用外部 zju-connect 实例' : 'Reusing external zju-connect')
          : (zh ? '校外专属 VPN 隧道已激活' : 'Off-campus VPN tunnel active')),
        status: statusVal,
        onSelect: 'open_config',
      });
    }

    if (snap.lastRequest) {
      const lr = snap.lastRequest;
      const ok = !lr.upstreamStatus || (lr.upstreamStatus >= 200 && lr.upstreamStatus < 400);
      const bridgeTag = lr.protocolBridge
        ? (lr.protocolBridge.reason === 'fallback_404'
          ? (zh ? ' · 自动回退→Chat' : ' · fallback→chat')
          : (zh ? ' · 桥接→Chat' : ' · bridge→chat'))
        : '';
      rows.push({
        id: 'last-request',
        title: zh ? `最近请求 · HTTP ${lr.upstreamStatus || '-'}` : `Latest request · HTTP ${lr.upstreamStatus || '-'}`,
        detail: `${lr.path || '/v1'} · ${lr.route || 'auto'}${Number.isFinite(lr.ms) ? ` · ${lr.ms}ms` : ''}${bridgeTag}`,
        status: ok ? 'completed' : 'failed',
        onSelect: 'open_config',
      });
    }
  }

  return rows.map((row) => ({
    id: row.id,
    title: clampCardText(row.title, 256),
    ...(row.detail ? { detail: clampCardText(row.detail, 1024) } : {}),
    ...(row.status ? { status: row.status } : {}),
    ...(row.onSelect ? { onSelect: row.onSelect } : {}),
  }));
}

async function onContextCardAction(input) {
  if (!input || input.id !== CONTEXT_CARD_ID) return;
  if (input.action === 'open_config') {
    if (pi && pi.ui && typeof pi.ui.openPanel === 'function') {
      await pi.ui.openPanel({ title: '智小航 · 配置' });
    }
  }
}

module.exports = {
  onPanelInvoke,
  onContextCardItems,
  onContextCardAction,
  async onLoad() {
    pi = globalThis.pi;
    if (!pi) throw new Error('宿主 plugin API 不可用：onLoad 之前应当存在全局 pi');
    packageRoot = __dirname;
    log = writeLogLine;

    // 模块 1：进程内彻底清除代理环境变量
    proxyEnvRemoved = scrubProxyEnv();
    log(proxyEnvRemoved.length
      ? `已清除代理环境变量：${proxyEnvRemoved.join(', ')}（本插件流量不再经过系统代理）`
      : '进程环境里没有代理变量；出站请求仍固定自建 Agent，绝不读系统代理');

    try {
      if (pi.plugin && typeof pi.plugin.getDataPath === 'function') {
        dataPath = await pi.plugin.getDataPath();
        if (dataPath) fs.mkdirSync(dataPath, { recursive: true });
      }
    } catch { dataPath = ''; }
    if (dataPath) {
      try { reapTrackedOrphans({ dataPath, activePids: [], log }); } catch { /* ignore */ }
      try { seedPersistedEngine({ packageRoot, dataPath, log }); } catch { /* ignore */ }
    }

    reloadConfig();
    pi.services.register({
      id: SERVICE_ID,
      start: (context) => startService(context),
      stop: () => stopService(),
    });

    registerCommands();
    writeStatusFile();
    log(`loaded · config=${config.source} · gatewayPort=${config.gatewayPort} · endpoints=seq:${config.sequentialEndpointEnabled ? 'on' : 'off'},con:${config.concurrentEndpointEnabled ? 'on' : 'off'}(${config.endpointMode}) · ds1214Only=${config.ds1214Only ? 'on(experimental)' : 'off'} · rpm=${config.rateLimit.rpm} · tunnel=${config.tunnel.enabled ? 'on-demand' : 'off'}`);

    log('provider 声明已移除；用命令“显示可编辑兼容服务配置”在 PI-Desktop 中手动添加普通兼容服务');
  },

  async onUnload() {
    try { unregisterCommands(); } catch { /* ignore */ }
    stopService();
  },

  /** 测试钩子（不属于宿主契约）。 */
  _internals: {
    get config() { return config; },
    get gateway() { return gateway; },
    get tunnel() { return tunnel; },
    get proxyEnvRemoved() { return proxyEnvRemoved; },
    get engineManager() { return engineManager; },
    setGateway: (value) => { gateway = value; },
    setTunnel: (value) => { tunnel = value; },
    setConfig: (value) => { config = value; },
    setDataPath: (value) => { dataPath = value; },
    reloadConfig,
    classifyConfigChanges,
    providerConfigText,
    startService,
    stopService,
    registerCommands,
    unregisterCommands,
    formatBridgeToastMessage,
    notifyProtocolBridge,
    resetBridgeToastCooldown: () => bridgeToastLastAt.clear(),
  },
};