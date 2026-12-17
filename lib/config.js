'use strict';

/**
 * 配置装载：plugin 目录下的 config.json（用户手填），可选 plugin 数据目录覆盖。
 * 全部字段都有默认值，缺字段不会抛错，只会在 diagnostics 里记一条。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  baseUrl: 'https://token.nuaa.edu.cn/v1',
  gatewayPort: 41900,
  sequentialEndpointEnabled: true,
  concurrentEndpointEnabled: false,
  endpointMode: 'single',
  ds1214Only: false,
  upstreamTimeoutMs: 600_000,
  rateLimit: { rpm: 28, windowMs: 60_000 },
  quota: {
    enabled: true,
    strategy: 'daily_first',
    autoPriorityByReset: false,
    cacheMs: 60_000,
    timeoutMs: 6_000,
    overflowOnRpm: false,
    autoRefresh: true,
  },
  tunnel: {
    enabled: true,
    directFirst: true,
    exePath: 'bin/zju-connect.exe',
    server: 'v.nuaa.edu.cn',
    port: 443,
    protocol: 'easyconnect',
    httpBind: '127.0.0.1:11081',
    socksBind: '127.0.0.1:11080',
    bindInterface: '',
    proxyDomains: [],
    startTimeoutMs: 25_000,
    connectTimeoutMs: 8_000,
    freeSocketTimeoutMs: 12_000,
    stallCheckMs: 5_000,
    idleTimeoutMs: 20 * 60 * 1000,
    // 复用外部 zju-connect 时的端口探活间隔（没有子进程可监听 exit，只能主动探）
    externalCheckMs: 30_000,
    extraArgs: [],
  },
  vpnInterface: {
    bindEnabled: true,
    namePattern: 'sangfor|easyconnect|easy connect|ssl vpn|vnic',
    cidrs: [],
    localAddress: '',
  },
  probe: { timeoutMs: 6_000, cacheMs: 30_000 },
  retry: {
    maxRetries: 5,
    minDelayMs: 1_000,
    maxDelayMs: 300_000,
    emptyStreamRetries: 1,
    hintlessBackoff: false,
    hintlessBaseDelayMs: 5_000,
    circuitBreakerEnabled: true,
    circuitMaxRetries: 1,
    circuitPaddingMs: 250,
  },
  sanitize: {
    enabled: true,
    maxNoticeChars: 200,
    notice: '⚠️ 智小航：校园网隧道未就绪或认证失败，请检查学号密码或网络',
    reminderKeys: ['仅限校内访问', '校外访问', '校园网', '统一身份认证', '请先登录', '登录超时', '无权限访问'],
    weakReminderKeys: ['登录', '认证', 'VPN'],
    outboundEnabled: true,
    outboundKeywords: ['phpmyadmin', 'adminer'],
    wafAutoLearn: true,
    wafMaxLearnedRules: 100,
    maxInputTokens: 1_048_576,
  },
  campusClient: {
    enabled: true,
    httpBind: '127.0.0.1:11081',
    socksBind: '127.0.0.1:11080',
    domains: ['nuaa.edu.cn'],
    startTimeoutMs: 30_000,
    idleTimeoutMs: 20 * 60 * 1000,
  },
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, override) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isPlainObject(override)) return out;
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = merge(out[key], value);
    else if (value !== undefined) out[key] = value;
  }
  return out;
}

function num(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function str(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

function normalizeKeywordList(value, fallback = []) {
  const src = Array.isArray(value) ? value : fallback;
  const seen = new Set();
  const out = [];
  for (const item of src) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length < 2) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  return out;
}

/** 脱敏显示 API Key（仅留极短首尾用于面板辨认，永不返回明文）。 */
function maskApiKey(secret) {
  const s = typeof secret === 'string' ? secret.trim() : '';
  if (!s) return '';
  if (s.length <= 6) return '•'.repeat(Math.max(4, s.length));
  if (s.length <= 12) return `${s.slice(0, 2)}••••${s.slice(-2)}`;
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

/**
 * 规范化后端 API 优先级列表（索引越小优先级越高）。
 * 向后兼容：若未配置 apiKeys 或列表为空，自动回退为旧版单 apiKey 字段。
 */
function normalizeApiKeys(rawApiKeys, fallbackSingleApiKey = '') {
  const out = [];
  const usedIds = new Set();
  const uniqueId = (preferred, index) => {
    const base = (typeof preferred === 'string' && preferred.trim())
      ? preferred.trim().slice(0, 64)
      : `api_${index + 1}`;
    let id = base;
    let seq = 2;
    while (usedIds.has(id)) {
      id = `${base}_${seq}`;
      seq += 1;
    }
    usedIds.add(id);
    return id;
  };

  if (Array.isArray(rawApiKeys)) {
    rawApiKeys.forEach((entry, index) => {
      if (typeof entry === 'string') {
        const key = entry.trim();
        if (!key) return;
        out.push({ id: uniqueId('', out.length), label: '', apiKey: key, enabled: true });
        return;
      }
      if (!isPlainObject(entry)) return;
      const key = str(entry.apiKey !== undefined ? entry.apiKey : entry.key, '').trim();
      if (!key) return;
      const label = str(entry.label, '').trim().slice(0, 60);
      const enabled = bool(entry.enabled, true);
      out.push({ id: uniqueId(entry.id, index), label, apiKey: key, enabled });
    });
  }

  const single = typeof fallbackSingleApiKey === 'string' ? fallbackSingleApiKey.trim() : '';
  if (out.length === 0 && single) {
    out.push({ id: 'legacy-primary', label: '默认 API', apiKey: single, enabled: true });
  }
  return out;
}

/** 返回当前启用的后端 API 列表（按优先级去重，每次请求无状态从第 1 项开始）。 */
function getActiveApiKeys(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const sourceList = Array.isArray(cfg.apiKeys) && cfg.apiKeys.length > 0
    ? cfg.apiKeys
    : normalizeApiKeys([], cfg.apiKey);
  const seenKeys = new Set();
  const active = [];
  for (let i = 0; i < sourceList.length; i += 1) {
    const item = sourceList[i];
    if (!item || typeof item !== 'object') continue;
    if (item.enabled === false) continue;
    const key = typeof item.apiKey === 'string' ? item.apiKey.trim() : '';
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    active.push({
      id: item.id || `api_${i + 1}`,
      label: typeof item.label === 'string' ? item.label.trim() : '',
      apiKey: key,
      priority: active.length + 1,
    });
  }
  return active;
}

/** 规范化端点运行模式：single（仅顺序）、multi（仅并发）或 both（顺序 + 并发同时开启）。 */
function normalizeEndpointMode(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (v === 'multi' || v === 'both') return v;
  return 'single';
}

/** 根据顺序/并发双开关派生统一的 endpointMode（single | multi | both）。 */
function endpointModeFromSwitches(sequentialEnabled, concurrentEnabled) {
  const seq = Boolean(sequentialEnabled);
  const conc = Boolean(concurrentEnabled);
  if (seq && conc) return 'both';
  if (conc) return 'multi';
  return 'single';
}

/**
 * 解析并规范化「顺序端点」与「并发端点」双独立开关（默认开顺序、关并发，可同时开启）：
 * - 显式提供布尔开关时优先使用；缺失一方时按 endpointMode 或默认值补全；
 * - 向后兼容仅配置旧字段 endpointMode（single / multi / both）的 config.json；
 * - 若手改配置文件导致两个开关同时为 false，自动兜底恢复开启顺序端点并标记 correctedBothOff。
 */
function resolveEndpointSwitches(src = {}) {
  const obj = isPlainObject(src) ? src : {};
  const hasSeq = typeof obj.sequentialEndpointEnabled === 'boolean';
  const hasConc = typeof obj.concurrentEndpointEnabled === 'boolean';
  const legacyMode = normalizeEndpointMode(obj.endpointMode);

  let seq;
  let conc;
  if (hasSeq || hasConc) {
    seq = hasSeq ? obj.sequentialEndpointEnabled : (obj.endpointMode !== undefined ? legacyMode !== 'multi' : true);
    conc = hasConc ? obj.concurrentEndpointEnabled : (obj.endpointMode !== undefined ? legacyMode !== 'single' : false);
  } else if (obj.endpointMode !== undefined) {
    seq = legacyMode !== 'multi';
    conc = legacyMode !== 'single';
  } else {
    seq = true;
    conc = false;
  }

  let correctedBothOff = false;
  if (!seq && !conc) {
    seq = true;
    correctedBothOff = true;
  }
  return {
    sequentialEndpointEnabled: seq,
    concurrentEndpointEnabled: conc,
    endpointMode: endpointModeFromSwitches(seq, conc),
    correctedBothOff,
  };
}

/**
 * 按账号列表槽位固定计算多端点映射（第 1 项 -> gatewayPort + 1，第 2 项 -> gatewayPort + 2 ...）。
 * 禁用某项仅停止该槽位监听，绝不顺延后续槽位端口号，避免已配端口串号错位。
 */
function getMultiEndpointSlots(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const basePort = Math.round(num(cfg.gatewayPort, DEFAULTS.gatewayPort, { min: 1024, max: 65535 }));
  const sourceList = Array.isArray(cfg.apiKeys) && cfg.apiKeys.length > 0
    ? cfg.apiKeys
    : normalizeApiKeys([], cfg.apiKey);
  const slots = [];
  for (let i = 0; i < sourceList.length; i += 1) {
    const item = sourceList[i];
    if (!item || typeof item !== 'object') continue;
    const key = typeof item.apiKey === 'string' ? item.apiKey.trim() : '';
    const enabled = item.enabled !== false;
    const port = basePort + 1 + i;
    const portValid = port >= 1024 && port <= 65535;
    slots.push({
      slotIndex: i,
      slotNumber: i + 1,
      port,
      portValid,
      id: item.id || `api_${i + 1}`,
      label: typeof item.label === 'string' ? item.label.trim() : '',
      apiKey: key,
      enabled,
      active: Boolean(enabled && key && portValid),
      priority: i + 1,
    });
  }
  return slots;
}
function readJsonFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return { value: JSON.parse(raw), error: null };
  } catch (error) {
    return { value: null, error };
  }
}

/** 允许 config.json 里出现 // 与 /* *\/ 注释（用户手写更友好）。 */
function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i += 1; out += '\n'; continue; }
    if (ch === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1; i += 1; out += ' '; continue; }
    out += ch;
  }
  return out;
}

function parseConfigText(text) {
  try { return JSON.parse(text); } catch { /* fall through to the comment-tolerant pass */ }
  return JSON.parse(stripJsonComments(text));
}

/**
 * @param {{ packageRoot: string, dataPath?: string, logger?: (m: string) => void }} options
 */
function loadConfig(options) {
  const warnings = [];
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const candidates = [path.join(options.packageRoot, 'config.json')];
  if (options.dataPath && path.resolve(options.dataPath) !== path.resolve(options.packageRoot)) {
    candidates.unshift(path.join(options.dataPath, 'config.json'));
  }
  let raw = {};
  let source = '(内置默认值)';
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const text = fs.readFileSync(file, 'utf8');
      raw = parseConfigText(text);
      source = file;
      break;
    } catch (error) {
      warnings.push(`config.json 解析失败（${file}）：${error && error.message}`);
    }
  }
  if (source === '(内置默认值)') warnings.push('未找到 config.json，全部使用默认值（学号/密码/API Key 为空）');

  const merged = merge(DEFAULTS, raw);
  const cc = isPlainObject(merged.campusClient) ? merged.campusClient : DEFAULTS.campusClient;
  const singleApiKey = str(raw.apiKey, '').trim();
  const apiKeys = normalizeApiKeys(raw.apiKeys, singleApiKey);
  const activeApiKeys = getActiveApiKeys({ apiKeys, apiKey: singleApiKey });
  const primaryApiKey = activeApiKeys[0]
    ? activeApiKeys[0].apiKey
    : (apiKeys[0] ? apiKeys[0].apiKey : singleApiKey);
  const endpointSwitches = resolveEndpointSwitches(raw);
  if (endpointSwitches.correctedBothOff) {
    warnings.push('config.json 中顺序端点与并发端点同时关闭，已自动恢复开启顺序端点（主端口）');
  }

  const config = {
    source,
    studentId: str(raw.studentId, '').trim(),
    password: str(raw.password, ''),
    apiKey: primaryApiKey,
    apiKeys,
    activeApiKeys,
    baseUrl: str(merged.baseUrl, DEFAULTS.baseUrl).replace(/\/+$/, ''),
    gatewayPort: Math.round(num(merged.gatewayPort, DEFAULTS.gatewayPort, { min: 1024, max: 65535 })),
    sequentialEndpointEnabled: endpointSwitches.sequentialEndpointEnabled,
    concurrentEndpointEnabled: endpointSwitches.concurrentEndpointEnabled,
    endpointMode: endpointSwitches.endpointMode,
    ds1214Only: bool(merged.ds1214Only, false),
    rateLimit: {
      rpm: Math.round(num(merged.rateLimit.rpm, 28, { min: 1, max: 10_000 })),
      windowMs: Math.round(num(merged.rateLimit.windowMs, 60_000, { min: 1_000, max: 3_600_000 })),
      maxWaiters: Math.round(num(merged.rateLimit.maxWaiters, 512, { min: 1, max: 100_000 })),
    },
    quota: {
      enabled: bool(merged.quota && merged.quota.enabled, true),
      strategy: (merged.quota && String(merged.quota.strategy || '').trim().toLowerCase() === 'priority')
        ? 'priority'
        : 'daily_first',
      autoPriorityByReset: bool(merged.quota && merged.quota.autoPriorityByReset, false),
      cacheMs: Math.round(num(merged.quota && merged.quota.cacheMs, 60_000, { min: 5_000, max: 600_000 })),
      timeoutMs: Math.round(num(merged.quota && merged.quota.timeoutMs, 6_000, { min: 1_000, max: 60_000 })),
      overflowOnRpm: bool(
        merged.quota && merged.quota.overflowOnRpm !== undefined
          ? merged.quota.overflowOnRpm
          : (merged.rateLimit && merged.rateLimit.overflowOnRpm),
        false,
      ),
      autoRefresh: bool(merged.quota && merged.quota.autoRefresh, true),
    },
    tunnel: {
      enabled: bool(merged.tunnel.enabled, true),
      directFirst: bool(merged.tunnel.directFirst, true),
      exePath: str(merged.tunnel.exePath, DEFAULTS.tunnel.exePath),
      server: str(merged.tunnel.server, DEFAULTS.tunnel.server),
      port: Math.round(num(merged.tunnel.port, 443, { min: 1, max: 65535 })),
      protocol: str(merged.tunnel.protocol, 'easyconnect'),
      httpBind: str(merged.tunnel.httpBind, DEFAULTS.tunnel.httpBind),
      socksBind: str(merged.tunnel.socksBind, DEFAULTS.tunnel.socksBind),
      bindInterface: str(merged.tunnel.bindInterface, ''),
      proxyDomains: Array.isArray(merged.tunnel.proxyDomains)
        ? merged.tunnel.proxyDomains.filter((d) => typeof d === 'string' && d.length > 0)
        : [],
      startTimeoutMs: Math.round(num(merged.tunnel.startTimeoutMs, 25_000, { min: 3_000, max: 180_000 })),
      connectTimeoutMs: Math.round(num(merged.tunnel.connectTimeoutMs, 8_000, { min: 1_500, max: 60_000 })),
      freeSocketTimeoutMs: Math.round(num(merged.tunnel.freeSocketTimeoutMs, 12_000, { min: 0, max: 120_000 })),
      stallCheckMs: Math.round(num(merged.tunnel.stallCheckMs, 5_000, { min: 0, max: 60_000 })),
      idleTimeoutMs: Math.round(num(merged.tunnel.idleTimeoutMs, 1_200_000, { min: 60_000, max: 24 * 3_600_000 })),
      // 复用外部 zju-connect 时的端口探活间隔（没有子进程可监听 exit，只能主动探）
      externalCheckMs: Math.round(num(merged.tunnel.externalCheckMs, 30_000, { min: 3_000, max: 600_000 })),
      extraArgs: Array.isArray(merged.tunnel.extraArgs) ? merged.tunnel.extraArgs.filter((a) => typeof a === 'string') : [],
    },
    vpnInterface: {
      bindEnabled: bool(merged.vpnInterface.bindEnabled, true),
      namePattern: str(merged.vpnInterface.namePattern, DEFAULTS.vpnInterface.namePattern),
      cidrs: Array.isArray(merged.vpnInterface.cidrs) ? merged.vpnInterface.cidrs.filter((c) => typeof c === 'string') : [],
      localAddress: str(merged.vpnInterface.localAddress, '').trim(),
    },
    probe: {
      timeoutMs: Math.round(num(merged.probe.timeoutMs, 6_000, { min: 1_000, max: 60_000 })),
      cacheMs: Math.round(num(merged.probe.cacheMs, 30_000, { min: 0, max: 600_000 })),
    },
    retry: {
      maxRetries: Math.round(num(merged.retry.maxRetries, 5, { min: 0, max: 20 })),
      minDelayMs: Math.round(num(merged.retry.minDelayMs, 1_000, { min: 0, max: 60_000 })),
      maxDelayMs: Math.round(num(merged.retry.maxDelayMs, 300_000, { min: 1_000, max: 3_600_000 })),
      emptyStreamRetries: Math.round(num(merged.retry.emptyStreamRetries, 1, { min: 0, max: 5 })),
      hintlessBackoff: bool(merged.retry.hintlessBackoff, false),
      hintlessBaseDelayMs: Math.round(num(merged.retry.hintlessBaseDelayMs, 5_000, { min: 100, max: 300_000 })),
      circuitBreakerEnabled: bool(merged.retry.circuitBreakerEnabled, true),
      circuitMaxRetries: Math.round(num(merged.retry.circuitMaxRetries, 1, { min: 0, max: 5 })),
      circuitPaddingMs: Math.round(num(merged.retry.circuitPaddingMs, 250, { min: 0, max: 5_000 })),
    },
    // 托盘与浏览客户端都读 campusClient；此前这里漏掉它，导致 PAC 退回到
    // 11091/11090（浏览隧道默认端口），而校园隧道实际在 11081/11080。
    campusClient: {
      enabled: bool(cc.enabled, true),
      httpBind: str(cc.httpBind, DEFAULTS.campusClient.httpBind),
      socksBind: str(cc.socksBind, DEFAULTS.campusClient.socksBind),
      domains: Array.isArray(cc.domains) && cc.domains.length > 0
        ? cc.domains.filter((d) => typeof d === 'string' && d.length > 0)
        : DEFAULTS.campusClient.domains.slice(),
      startTimeoutMs: Math.round(num(cc.startTimeoutMs, DEFAULTS.campusClient.startTimeoutMs, { min: 3_000, max: 180_000 })),
      idleTimeoutMs: Math.round(num(cc.idleTimeoutMs, DEFAULTS.campusClient.idleTimeoutMs, { min: 60_000, max: 24 * 3_600_000 })),
    },
    sanitize: {
      enabled: bool(merged.sanitize.enabled, true),
      maxNoticeChars: Math.round(num(merged.sanitize.maxNoticeChars, 200, { min: 20, max: 2_000 })),
      notice: str(merged.sanitize.notice, DEFAULTS.sanitize.notice),
      reminderKeys: (Array.isArray(merged.sanitize.reminderKeys) ? merged.sanitize.reminderKeys : DEFAULTS.sanitize.reminderKeys).filter((k) => typeof k === 'string'),
      weakReminderKeys: (Array.isArray(merged.sanitize.weakReminderKeys) ? merged.sanitize.weakReminderKeys : DEFAULTS.sanitize.weakReminderKeys).filter((k) => typeof k === 'string'),
      weakKeysRequireCorroboration: bool(merged.sanitize.weakKeysRequireCorroboration, true),
      outboundEnabled: bool(merged.sanitize.outboundEnabled, true),
      outboundKeywords: normalizeKeywordList(
        Array.isArray(merged.sanitize.outboundKeywords) ? merged.sanitize.outboundKeywords : undefined,
        DEFAULTS.sanitize.outboundKeywords,
      ),
      wafAutoLearn: bool(merged.sanitize.wafAutoLearn, DEFAULTS.sanitize.wafAutoLearn),
      wafMaxLearnedRules: Math.round(num(merged.sanitize.wafMaxLearnedRules, DEFAULTS.sanitize.wafMaxLearnedRules, { min: 10, max: 500 })),
      maxInputTokens: Math.round(num(merged.sanitize.maxInputTokens, DEFAULTS.sanitize.maxInputTokens, { min: 0, max: 10_000_000 })),
    },
    warnings,
  };
  config.multiEndpointSlots = getMultiEndpointSlots(config);
  if (config.concurrentEndpointEnabled) {
    const overflowSlots = config.multiEndpointSlots.filter((slot) => !slot.portValid);
    if (overflowSlots.length > 0) {
      warnings.push(`并发端点模式下有 ${overflowSlots.length} 个账号槽位映射端口超过 65535，已跳过监听，请调低基准网关端口`);
    }
  }

  if (config.activeApiKeys.length === 0) {
    if (config.apiKeys.length > 0) {
      warnings.push('config.json 里所有后端 API Key 均已禁用：上游会返回 401，请至少启用一个后端 API Key');
    } else {
      warnings.push('config.json 里 apiKey 为空：上游会返回 401，请在配置面板或 config.json 填写至少一个智小航 API Key');
    }
  }
  if (config.tunnel.enabled && (!config.studentId || !config.password)) {
    warnings.push('config.json 里 studentId/password 为空：校外无法自动拉起 EasyConnect 隧道');
  }
  if (config.apiKeys.length > 0 || singleApiKey) {
    logger('config.json 含明文凭据，请勿提交到版本库');
  }
  return config;
}

module.exports = {
  loadConfig,
  DEFAULTS,
  merge,
  parseConfigText,
  normalizeKeywordList,
  normalizeApiKeys,
  getActiveApiKeys,
  normalizeEndpointMode,
  endpointModeFromSwitches,
  resolveEndpointSwitches,
  getMultiEndpointSlots,
  maskApiKey,
};
