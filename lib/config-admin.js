'use strict';

/**
 * 配置面板的后端：把 config.json 读写、校验、脱敏收在一处，
 * 保证「面板保存」和「网关/托盘读取」用的是同一份文件、同一套默认值。
 *
 * 安全约定：
 *  - 面向面板的返回值永远不含 password / apiKey 明文，只给 hasPassword / hasApiKey 与脱敏后的 apiKeys 掩码列表。
 *  - 空字符串表示「不修改」，避免用户只想改端口却把密码清空；API 列表项留空 apiKey 则按 id 保留原明文。
 *  - 写入保留原有未知字段，只覆盖表单管理的键。
 */

const fs = require('node:fs');
const path = require('node:path');
const {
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
} = require('./config');

const HOST_PORT = /^[^\s:]+:\d{1,5}$/;

/**
 * 配置只有一处：插件数据目录下的 config.json，且只由面板写入。
 * 插件根目录里的旧文件仅在首次迁移时读一次，之后不再参与。
 */
function configFile(options = {}) {
  if (options.dataPath) return path.join(options.dataPath, 'config.json');
  return path.join(options.packageRoot || '.', 'config.json');
}

function resolveTarget(options = {}) {
  const file = configFile(options);
  return { file, exists: fs.existsSync(file) };
}

/** 旧版本把 config.json 放在插件根目录：迁移一次到数据目录。 */
function migrateLegacy(options = {}) {
  const { dataPath, packageRoot } = options;
  if (!dataPath || !packageRoot) return null;
  const target = path.join(dataPath, 'config.json');
  const legacy = path.join(packageRoot, 'config.json');
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return null;
  try {
    fs.mkdirSync(dataPath, { recursive: true });
    fs.copyFileSync(legacy, target);
    return target;
  } catch { return null; }
}

function readRaw(file) {
  if (!fs.existsSync(file)) return {};
  const raw = parseConfigText(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config.json 顶层必须是 JSON 对象');
  }
  return raw;
}

function blockedHost(hostBind) {
  const host = String(hostBind || '').split(':')[0];
  return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1';
}

function toInt(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const i = Math.round(n);
  return i < min || i > max ? undefined : i;
}

/** 校验并归一化面板提交的内容；返回 { patch, errors }。 */
function normalizePatch(input, existingRaw = {}) {
  const patch = {};
  const errors = [];
  if (!input || typeof input !== 'object') return { patch, errors: ['没有收到任何配置字段'] };
  const src = input;

  if (src.studentId !== undefined) patch.studentId = String(src.studentId).trim();
  if (src.password !== undefined && String(src.password) !== '') patch.password = String(src.password);

  if (src.apiKeys !== undefined) {
    if (!Array.isArray(src.apiKeys)) {
      errors.push('后端 API 列表格式不正确，必须是数组');
    } else {
      const existingList = normalizeApiKeys(existingRaw && existingRaw.apiKeys, existingRaw && existingRaw.apiKey);
      const existingById = new Map(existingList.map((item) => [item.id, item]));
      const usedIds = new Set();
      const resolved = [];
      src.apiKeys.forEach((entry, idx) => {
        if (typeof entry === 'string') {
          const key = entry.trim();
          if (!key) {
            errors.push(`第 ${idx + 1} 项后端 API 缺少 API Key`);
            return;
          }
          let id = `api_${idx + 1}`;
          let seq = 2;
          while (usedIds.has(id)) { id = `api_${idx + 1}_${seq}`; seq += 1; }
          usedIds.add(id);
          resolved.push({ id, label: '', apiKey: key, enabled: true });
          return;
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push(`第 ${idx + 1} 项后端 API 格式无效`);
          return;
        }
        const rawId = typeof entry.id === 'string' ? entry.id.trim().slice(0, 64) : '';
        const existing = rawId ? existingById.get(rawId) : null;
        const label = typeof entry.label === 'string' ? entry.label.trim().slice(0, 60) : '';
        const enabled = entry.enabled === undefined ? true : (entry.enabled === true || entry.enabled === 'true');
        const submittedKey = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
        const finalKey = submittedKey || (existing ? existing.apiKey : '');
        if (!finalKey) {
          errors.push(`第 ${idx + 1} 项后端 API${label ? `（${label}）` : ''}缺少 API Key`);
          return;
        }
        const baseId = rawId || `api_${Date.now().toString(36)}_${idx + 1}`;
        let id = baseId;
        let seq = 2;
        while (usedIds.has(id)) { id = `${baseId}_${seq}`; seq += 1; }
        usedIds.add(id);
        resolved.push({ id, label, apiKey: finalKey, enabled });
      });
      if (errors.length === 0) {
        patch.apiKeys = resolved;
        const firstEnabled = resolved.find((item) => item.enabled !== false && item.apiKey);
        patch.apiKey = firstEnabled ? firstEnabled.apiKey : (resolved[0] ? resolved[0].apiKey : '');
      }
    }
  } else if (src.apiKey !== undefined && String(src.apiKey) !== '') {
    patch.apiKey = String(src.apiKey).trim();
  }
  if (src.baseUrl !== undefined) {
    const value = String(src.baseUrl).trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/i.test(value)) errors.push('接口地址必须是 http:// 或 https:// 开头的完整 URL');
    else patch.baseUrl = value;
  }

  if (src.gatewayPort !== undefined) {
    const port = toInt(src.gatewayPort, 1024, 65535);
    if (port === undefined) errors.push('网关端口必须是 1024–65535 的整数');
    else patch.gatewayPort = port;
  }

  const hasSeqSwitch = src.sequentialEndpointEnabled !== undefined;
  const hasConSwitch = src.concurrentEndpointEnabled !== undefined;
  const hasLegacyMode = src.endpointMode !== undefined;
  if (hasSeqSwitch || hasConSwitch || hasLegacyMode) {
    const existingSwitches = resolveEndpointSwitches(existingRaw);
    let modeError = false;
    let legacyMode = null;
    if (hasLegacyMode) {
      const rawMode = String(src.endpointMode).trim().toLowerCase();
      if (rawMode !== 'single' && rawMode !== 'multi' && rawMode !== 'both') {
        errors.push('端点模式必须是 single（仅顺序）、multi（仅并发）或 both（顺序+并发）');
        modeError = true;
      } else {
        legacyMode = rawMode;
      }
    }
    if (!modeError) {
      const nextSeq = hasSeqSwitch
        ? (src.sequentialEndpointEnabled === true || src.sequentialEndpointEnabled === 'true')
        : (legacyMode ? legacyMode !== 'multi' : existingSwitches.sequentialEndpointEnabled);
      const nextCon = hasConSwitch
        ? (src.concurrentEndpointEnabled === true || src.concurrentEndpointEnabled === 'true')
        : (legacyMode ? legacyMode !== 'single' : existingSwitches.concurrentEndpointEnabled);
      if (!nextSeq && !nextCon) {
        errors.push('至少需要开启一个端点（「顺序」与「并发」开关不能同时关闭）');
      } else {
        patch.sequentialEndpointEnabled = nextSeq;
        patch.concurrentEndpointEnabled = nextCon;
        patch.endpointMode = endpointModeFromSwitches(nextSeq, nextCon);
      }
    }
  }

  if (src.rpm !== undefined) {
    const rpm = toInt(src.rpm, 1, 10000);
    if (rpm === undefined) errors.push('限流 RPM 必须是 1–10000 的整数');
    else patch.rateLimit = { rpm };
  }

  const quotaPatch = {};
  if (src.quotaEnabled !== undefined) {
    quotaPatch.enabled = src.quotaEnabled === true || src.quotaEnabled === 'true';
  }
  if (src.quotaStrategy !== undefined) {
    const st = String(src.quotaStrategy).trim().toLowerCase();
    if (st !== 'daily_first' && st !== 'priority') {
      errors.push('多账号额度调度策略必须是 daily_first 或 priority');
    } else {
      quotaPatch.strategy = st;
    }
  }
  if (src.autoPriorityByReset !== undefined) {
    quotaPatch.autoPriorityByReset = src.autoPriorityByReset === true || src.autoPriorityByReset === 'true';
  }
  if (src.rpmOverflowEnabled !== undefined) {
    quotaPatch.overflowOnRpm = src.rpmOverflowEnabled === true || src.rpmOverflowEnabled === 'true';
  }
  if (src.quotaCacheSeconds !== undefined) {
    const secs = toInt(src.quotaCacheSeconds, 10, 600);
    if (secs === undefined) errors.push('额度缓存时间必须是 10–600 秒');
    else quotaPatch.cacheMs = secs * 1000;
  }
  if (Object.keys(quotaPatch).length > 0) patch.quota = quotaPatch;

  if (src.probeTimeoutMs !== undefined) {
    const ms = toInt(src.probeTimeoutMs, 1000, 60000);
    if (ms === undefined) errors.push('探测超时必须是 1000–60000 毫秒');
    else patch.probe = { timeoutMs: ms };
  }

  const tunnel = {};
  if (src.tunnelEnabled !== undefined) tunnel.enabled = src.tunnelEnabled === true || src.tunnelEnabled === 'true';
  if (src.directFirst !== undefined) tunnel.directFirst = src.directFirst === true || src.directFirst === 'true';
  if (src.tunnelServer !== undefined) {
    const value = String(src.tunnelServer).trim();
    if (!value || /\s/.test(value)) errors.push('校园 VPN 服务器地址不能为空且不能含空格');
    else tunnel.server = value;
  }
  if (src.tunnelPort !== undefined) {
    const port = toInt(src.tunnelPort, 1, 65535);
    if (port === undefined) errors.push('校园 VPN 服务器端口必须是 1–65535 的整数');
    else tunnel.port = port;
  }
  if (src.httpBind !== undefined) {
    const value = String(src.httpBind).trim();
    if (!HOST_PORT.test(value)) errors.push('HTTP 代理绑定必须是 host:port');
    else if (blockedHost(value)) errors.push('HTTP 代理只能绑定回环地址（127.0.0.1）');
    else tunnel.httpBind = value;
  }
  if (src.socksBind !== undefined) {
    const value = String(src.socksBind).trim();
    if (!HOST_PORT.test(value)) errors.push('SOCKS 绑定必须是 host:port');
    else if (blockedHost(value)) errors.push('SOCKS 只能绑定回环地址（127.0.0.1）');
    else tunnel.socksBind = value;
  }
  if (src.proxyDomains !== undefined) {
    const list = Array.isArray(src.proxyDomains)
      ? src.proxyDomains
      : String(src.proxyDomains).split(/[\s,;]+/);
    tunnel.proxyDomains = list.map((d) => String(d).trim()).filter(Boolean);
  }
  if (src.idleMinutes !== undefined) {
    const minutes = toInt(src.idleMinutes, 1, 1440);
    if (minutes === undefined) errors.push('闲置关闭时间必须是 1–1440 分钟');
    else tunnel.idleTimeoutMs = minutes * 60000;
  }
  if (src.startSeconds !== undefined) {
    const seconds = toInt(src.startSeconds, 3, 180);
    if (seconds === undefined) errors.push('隧道启动超时必须是 3–180 秒');
    else tunnel.startTimeoutMs = seconds * 1000;
  }
  if (Object.keys(tunnel).length > 0) patch.tunnel = tunnel;
  if (src.campusDomains !== undefined) {
    const rawList = Array.isArray(src.campusDomains)
      ? src.campusDomains
      : String(src.campusDomains).split(/[\r\n,;\s]+/);
    patch.campusClient = { domains: rawList.map((d) => String(d).trim()).filter(Boolean) };
  }

  const sanitizePatch = {};
  if (src.outboundKeywords !== undefined) {
    const rawList = Array.isArray(src.outboundKeywords)
      ? src.outboundKeywords
      : String(src.outboundKeywords).split(/[\s,;，；]+/);
    sanitizePatch.outboundKeywords = normalizeKeywordList(rawList, []);
  }
  if (src.wafAutoLearn !== undefined) sanitizePatch.wafAutoLearn = Boolean(src.wafAutoLearn);
  if (src.maxInputTokens !== undefined) {
    const rawLimit = String(src.maxInputTokens).trim();
    if (rawLimit === '' || rawLimit === '0') {
      sanitizePatch.maxInputTokens = 0;
    } else {
      const limit = toInt(rawLimit, 1000, 10_000_000);
      if (limit === undefined) errors.push('最大输入 Token 保护阈值必须是 0（关闭）或 1000–10000000 的整数');
      else sanitizePatch.maxInputTokens = limit;
    }
  }
  if (Object.keys(sanitizePatch).length > 0) patch.sanitize = sanitizePatch;


  const existingSwitches = resolveEndpointSwitches(existingRaw);
  const effectiveConcurrent = patch.concurrentEndpointEnabled !== undefined
    ? patch.concurrentEndpointEnabled
    : existingSwitches.concurrentEndpointEnabled;
  const effectiveBasePort = patch.gatewayPort !== undefined
    ? patch.gatewayPort
    : (toInt(existingRaw && existingRaw.gatewayPort, 1024, 65535) ?? DEFAULTS.gatewayPort);
  const effectiveKeys = patch.apiKeys !== undefined
    ? patch.apiKeys
    : normalizeApiKeys(existingRaw && existingRaw.apiKeys, patch.apiKey !== undefined ? patch.apiKey : (existingRaw && existingRaw.apiKey));
  if (effectiveConcurrent && effectiveKeys.length > 0 && effectiveBasePort + effectiveKeys.length > 65535) {
    errors.push(`并发端点开启时最大映射端口为 ${effectiveBasePort + effectiveKeys.length}，超出 65535 上限，请调低基准网关端口`);
  }
  return { patch, errors };
}

/** 读给面板看：不含任何明文凭据。 */
function readPanel(options = {}) {
  const { file, exists } = resolveTarget(options);
  const cfg = options.load ? options.load() : loadConfig({ packageRoot: options.packageRoot, dataPath: options.dataPath });
  const multiEndpointSlots = getMultiEndpointSlots(cfg).map((slot) => ({
    slotIndex: slot.slotIndex,
    slotNumber: slot.slotNumber,
    port: slot.port,
    portValid: slot.portValid,
    id: slot.id,
    label: slot.label,
    maskedKey: maskApiKey(slot.apiKey),
    hasKey: Boolean(slot.apiKey),
    enabled: slot.enabled,
    active: slot.active,
    priority: slot.priority,
  }));
  const apiKeys = (cfg.apiKeys || []).map((item, index) => ({
    id: item.id,
    label: item.label || '',
    maskedKey: maskApiKey(item.apiKey),
    hasKey: Boolean(item.apiKey),
    enabled: item.enabled !== false,
    priority: index + 1,
    slotIndex: index,
    slotNumber: index + 1,
    mappedPort: cfg.gatewayPort + 1 + index,
  }));
  const activeKeys = getActiveApiKeys(cfg);
  const view = {
    file,
    exists,
    source: cfg.source,
    baseUrl: cfg.baseUrl,
    gatewayPort: cfg.gatewayPort,
    sequentialEndpointEnabled: Boolean(cfg.sequentialEndpointEnabled),
    concurrentEndpointEnabled: Boolean(cfg.concurrentEndpointEnabled),
    endpointMode: cfg.endpointMode || 'single',
    multiEndpointSlots,
    studentId: cfg.studentId,
    hasPassword: Boolean(cfg.password),
    hasApiKey: Boolean(activeKeys.length > 0 || cfg.apiKey),
    activeApiKeyCount: activeKeys.length,
    apiKeys,
    rpm: cfg.rateLimit.rpm,
    quotaEnabled: cfg.quota ? cfg.quota.enabled !== false : true,
    quotaStrategy: cfg.quota && cfg.quota.strategy === 'priority' ? 'priority' : 'daily_first',
    autoPriorityByReset: Boolean(cfg.quota && cfg.quota.autoPriorityByReset),
    rpmOverflowEnabled: Boolean(cfg.quota && cfg.quota.overflowOnRpm),
    quotaCacheSeconds: Math.round(((cfg.quota && cfg.quota.cacheMs) || 60000) / 1000),
    probeTimeoutMs: cfg.probe.timeoutMs,
    tunnelEnabled: cfg.tunnel.enabled,
    directFirst: cfg.tunnel.directFirst !== false,
    httpBind: cfg.tunnel.httpBind,
    socksBind: cfg.tunnel.socksBind,
    proxyDomains: cfg.tunnel.proxyDomains.join(', '),
    tunnelServer: cfg.tunnel.server,
    tunnelPort: cfg.tunnel.port,
    campusDomains: (cfg.campusClient && Array.isArray(cfg.campusClient.domains) && cfg.campusClient.domains.length)
      ? cfg.campusClient.domains.slice()
      : ['nuaa.edu.cn'],
    idleMinutes: Math.round(cfg.tunnel.idleTimeoutMs / 60000),
    startSeconds: Math.round(cfg.tunnel.startTimeoutMs / 1000),
    outboundKeywords: (cfg.sanitize.outboundKeywords || []).join(', '),
    wafAutoLearn: cfg.sanitize.wafAutoLearn !== false,
    maxInputTokens: cfg.sanitize.maxInputTokens || 0,
    warnings: cfg.warnings || [],
  };
  return view;
}

function writeAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** 保存面板内容；返回 { file, changed, errors }。errors 非空时不落盘。 */
function savePanel(options = {}, input = {}) {
  const { file, exists } = resolveTarget(options);
  let raw;
  try {
    raw = readRaw(file);
  } catch (error) {
    return { ok: false, file, errors: [`现有 config.json 解析失败，已拒绝覆盖：${error.message}`], changed: [] };
  }

  const { patch, errors } = normalizePatch(input, raw);
  if (errors.length > 0) return { ok: false, file, errors, changed: [] };
  const hadLegacyDs1214 = Object.prototype.hasOwnProperty.call(raw, 'ds1214Only');
  if (Object.keys(patch).length === 0 && !hadLegacyDs1214) return { ok: true, file, exists, changed: [], note: '没有需要修改的字段' };

  const next = merge(raw, patch);
  if (hadLegacyDs1214) delete next.ds1214Only;
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      next[key] = { ...(raw[key] && typeof raw[key] === 'object' ? raw[key] : {}), ...value };
    } else {
      next[key] = value;
    }
  }

  // 兼容旧单字段 apiKey 写入：若未显式提交 apiKeys 但旧配置已有 apiKeys，则同步更新首项。
  if (patch.apiKeys === undefined && patch.apiKey !== undefined && Array.isArray(next.apiKeys) && next.apiKeys.length > 0) {
    const first = next.apiKeys[0];
    if (typeof first === 'string') {
      next.apiKeys = [patch.apiKey, ...next.apiKeys.slice(1)];
    } else if (first && typeof first === 'object') {
      next.apiKeys = [{ ...first, apiKey: patch.apiKey, enabled: true }, ...next.apiKeys.slice(1)];
    }
  }

  writeAtomic(file, next);
  return { ok: true, file, exists, changed: Object.keys(patch) };
}

module.exports = {
  configFile,
  migrateLegacy,
  resolveTarget,
  readRaw,
  normalizePatch,
  readPanel,
  savePanel,
  DEFAULTS,
};
