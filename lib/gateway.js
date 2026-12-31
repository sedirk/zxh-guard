'use strict';

/**
 * 本地守护网关：把 PI-Desktop 的 OpenAI 兼容请求转发到南航智小航，
 * 中间串起 6 个模块（去代理直连 / 私有隧道 / 网卡绑定 / 28RPM 限流 / 乱码净化 / 429 重试）。
 */

const http = require('node:http');
const { StringDecoder } = require('node:string_decoder');
const { createPacer } = require('./rate-limit');
const sanitize = require('./sanitize');
const retryLib = require('./retry');
const transport = require('./transport');
const { detectSangforInterface, detectTunInterfaces, invalidateInterfaceCache } = require('./net-isolate');
const { getActiveApiKeys, getMultiEndpointSlots, normalizeEndpointMode, resolveEndpointSwitches, maskApiKey } = require('./config');
const responsesCompat = require('./responses-compat');
const { createQuotaManager } = require('./quota');
const wafLearn = require('./waf-learn');
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const STREAM_FLUSH_THRESHOLD = 96 * 1024;
const RECENT_REQUEST_LIMIT = 20;
const MODEL_COMPAT_FALLBACK_TTL_MS = 30 * 60 * 1000;
const EMPTY_STREAM_SILENCE_NO_RETRY_MS = 15_000;
const EMPTY_STREAM_MAX_ELAPSED_MS = 20_000;
const STREAM_DIAG_TAIL_CHARS = 160;

function isRecoverableTunnelError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === 'EABORTED' || code === 'ETIMEDOUT') return false;
  if (['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ETUNNELSTATUS', 'ETUNNELTIMEOUT', 'ETUNNELSTALL', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code)) {
    return true;
  }
  const msg = String(error.message || '');
  return /socket hang up|proxy CONNECT|TLS handshake|reset|ECONN|tunnel/i.test(msg);
}

function shouldForceTunnelRestart(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (['ETUNNELTIMEOUT', 'ETUNNELSTALL', 'ETUNNELSTATUS', 'ECONNREFUSED'].includes(code)) return true;
  const msg = String(error.message || '');
  return /proxy CONNECT|TLS handshake|tunnel stalled/i.test(msg);
}
function jsonError(code, message, extra = {}) {
  return JSON.stringify({
    error: {
      message,
      type: 'zhixiaohang_guard',
      code,
      ...extra,
    },
  });
}

function sendJson(res, status, body, extraHeaders = null) {
  if (res.writableEnded) return false;
  const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...(extraHeaders || {}),
  });
  res.end(payload);
  return true;
}

function readRequestBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        try { req.pause(); } catch { /* ignore */ }
        reject(Object.assign(new Error('请求体过大，超过大小限制'), { code: 'EBODYTOOLARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

const NON_EMPTY_JSON_STRING_START = '"(?:[^"\\\\]|\\\\.)';
const RE_CONTENT_FIELD = new RegExp(`"(?:content|reasoning_content|reasoning|thinking|partial_json)"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}`);
const RE_DELTA_STRING = new RegExp(`"delta"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}`);
const RE_ANTHROPIC_TEXT_DELTA = new RegExp(`"type"\\s*:\\s*"text_delta"[^\\n}]*"text"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}|"text"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}[^\\n}]*"type"\\s*:\\s*"text_delta"`);
const RE_TOOL_PAYLOAD = /"tool_calls"\s*:\s*\[\s*\{|"function_call"\s*:\s*\{|"type"\s*:\s*"tool_use"/;
const RE_RESPONSES_STREAM_EVENT = /(?:"type"\s*:\s*"|event:\s*)response\.(?:output_text|refusal|function_call_arguments|reasoning|reasoning_text|reasoning_summary_text|content_part|output_item)\.delta\b/;
const RE_RESPONSES_DONE_EVENT = /"type"\s*:\s*"response\.(?:completed|output_item\.done)"/;
const RE_STREAM_REASONING = new RegExp(`"(?:reasoning_content|reasoning|thinking)"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}|(?:"type"\\s*:\\s*"|event:\\s*)response\\.(?:reasoning|reasoning_text|reasoning_summary_text)\\.delta\\b|"type"\\s*:\\s*"thinking_delta"`);
const RE_STREAM_CONTENT = new RegExp(`"content"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}|(?:"type"\\s*:\\s*"|event:\\s*)response\\.output_text\\.delta\\b|"type"\\s*:\\s*"text_delta"[^\\n}]*"text"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}|"text"\\s*:\\s*${NON_EMPTY_JSON_STRING_START}[^\\n}]*"type"\\s*:\\s*"text_delta"`);
const RE_STREAM_TOOL = /"tool_calls"\s*:\s*\[\s*\{|"function_call"\s*:\s*\{|(?:"type"\s*:\s*"|event:\s*)response\.function_call_arguments\.delta\b|"type"\s*:\s*"tool_use"/;
const RE_STREAM_MODEL = /"model"\s*:\s*"([^"\\]{1,120})"/;

/** SSE 里是否已经出现“真正的正文 / 思考 / 工具调用”（用于空流检测；支持 \n、\" 等 JSON 转义起始字符，且避免误匹配错误元数据）。 */
function hasContentPayload(text) {
  if (typeof text !== 'string' || !text) return false;
  if (RE_CONTENT_FIELD.test(text)) return true;
  if (RE_DELTA_STRING.test(text)) return true;
  if (RE_ANTHROPIC_TEXT_DELTA.test(text)) return true;
  if (RE_TOOL_PAYLOAD.test(text)) return true;
  if (RE_RESPONSES_STREAM_EVENT.test(text)) return true;
  if (RE_RESPONSES_DONE_EVENT.test(text)) return true;
  return false;
}

/** 轻量通用流诊断跟踪器（O(1) 滑动尾窗，不绑定特定模型）。 */
function createStreamDiagTracker(startedAt = Date.now()) {
  let bytes = 0;
  let chunks = 0;
  let firstByteMs = null;
  let firstContentMs = null;
  let sawReasoning = false;
  let sawContent = false;
  let sawToolCall = false;
  let returnedModel = '';
  let tail = '';

  const inspectText = (piece) => {
    if (!piece) return;
    if (sawReasoning && sawContent && sawToolCall && returnedModel) {
      tail = '';
      return;
    }
    const windowText = tail + piece;
    if (!sawReasoning && RE_STREAM_REASONING.test(windowText)) sawReasoning = true;
    if (!sawContent && RE_STREAM_CONTENT.test(windowText)) sawContent = true;
    if (!sawToolCall && RE_STREAM_TOOL.test(windowText)) sawToolCall = true;
    if (!returnedModel) {
      const m = RE_STREAM_MODEL.exec(windowText);
      if (m && m[1]) returnedModel = m[1];
    }
    tail = (sawReasoning && sawContent && sawToolCall && returnedModel)
      ? ''
      : windowText.slice(-STREAM_DIAG_TAIL_CHARS);
  };

  return {
    onRawChunk(buf) {
      if (firstByteMs === null) firstByteMs = Math.max(0, Date.now() - startedAt);
      chunks += 1;
      bytes += buf ? buf.length : 0;
    },
    onDecodedText(piece) {
      inspectText(piece);
    },
    markFirstContent() {
      if (firstContentMs === null) firstContentMs = Math.max(0, Date.now() - startedAt);
    },
    snapshot(extra = {}) {
      return {
        bytes,
        chunks,
        firstByteMs,
        firstContentMs,
        durationMs: Math.max(0, Date.now() - startedAt),
        sawReasoning,
        sawContent,
        sawToolCall,
        returnedModel,
        ...extra,
      };
    },
  };
}

function isEventStream(headers) {
  return /text\/event-stream/i.test(String(headers['content-type'] || ''));
}

function createGateway(options) {
  const getConfig = options.getConfig || options.config;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const tunnel = options.tunnel;
  const dataPath = typeof options.dataPath === 'string' ? options.dataPath : '';
  const onProtocolBridge = typeof options.onProtocolBridge === 'function' ? options.onProtocolBridge : null;
  const modelCompatTtlMs = Number(options.modelCompatTtlMs) > 0 ? Number(options.modelCompatTtlMs) : MODEL_COMPAT_FALLBACK_TTL_MS;
  const emptyStreamSilenceNoRetryMs = Number(options.emptyStreamSilenceNoRetryMs) > 0
    ? Number(options.emptyStreamSilenceNoRetryMs)
    : EMPTY_STREAM_SILENCE_NO_RETRY_MS;
  const emptyStreamMaxElapsedMs = Number(options.emptyStreamMaxElapsedMs) > 0
    ? Number(options.emptyStreamMaxElapsedMs)
    : EMPTY_STREAM_MAX_ELAPSED_MS;

  const stats = {
    started: false,
    port: null,
    requests: 0,
    paced: 0,
    sanitized: 0,
    outboundRewrites: 0,
    wafBlocked: 0,
    wafAutoRecovered: 0,
    retries429: 0,
    circuitWaits: 0,
    circuitRetries: 0,
    inputTooLongBlocked: 0,
    emptyStreamRetries: 0,
    emptyStreamStopLosses: 0,
    emptyStream429: 0,
    tunnelRecoveries: 0,
    responsesBridged: 0,
    responsesFallbacks: 0,
    apiKeyFailovers: 0,
    apiPoolExhausted: 0,
    rpmOverflows: 0,
    routes: { direct: 0, nic: 0, tunnel: 0 },
    lastProbe: null,
    lastRoute: null,
    lastError: '',
  };
  const initSanitizeCfg = (typeof getConfig === 'function' ? getConfig().sanitize : null) || {};
  const wafRuleStore = wafLearn.createWafRuleStore({
    dataPath,
    maxRules: initSanitizeCfg.wafMaxLearnedRules || wafLearn.DEFAULT_MAX_RULES,
    log,
  });
  let wafLearnInflight = null;
  let lastApiKeyUsed = null;
  // 上游熔断器全局共享冷却闸门（400/502/429/503 返回 circuit_open / blocked_until 时协同冷却，避免小请求继续撞墙续期）
  let circuitState = { blockedUntilMs: 0, code: '', type: '', lastMessage: '', updatedAt: 0 };
  // 上游 429/503/熔断共享容量冷却窗口（参考原版 zxh-guard/DSH 语义：冷却期内若上游返回 200 空流，向客户端转为 HTTP 429 + Retry-After + retry_after_seconds）
  let capacityCooldown = { untilMs: 0, reason: '', updatedAt: 0 };
  function markCapacityCooldown(waitMs, reason = 'upstream_429') {
    const ms = Math.max(0, Number(waitMs) || 0);
    if (ms <= 0) return 0;
    const until = Date.now() + ms;
    if (until > capacityCooldown.untilMs) {
      capacityCooldown = {
        untilMs: until,
        reason: String(reason || 'upstream_429'),
        updatedAt: Date.now(),
      };
    }
    return Math.max(0, capacityCooldown.untilMs - Date.now());
  }
  function capacityCooldownRemainingMs(extraRemainMs = 0) {
    const now = Date.now();
    return Math.max(
      0,
      capacityCooldown.untilMs - now,
      circuitState.blockedUntilMs - now,
      Number(extraRemainMs) || 0,
    );
  }
  function updateCircuitBreaker(waitMs, { code = '', type = '', message = '', paddingMs = 250, maxDelayMs = 300_000 } = {}) {
    const clamped = retryLib.clampDelay(waitMs, { minDelayMs: 500, maxDelayMs });
    const until = Date.now() + clamped + Math.max(0, Number(paddingMs) || 0);
    if (until > circuitState.blockedUntilMs) {
      circuitState = {
        blockedUntilMs: until,
        code: code || circuitState.code,
        type: type || circuitState.type,
        lastMessage: message ? String(message).slice(0, 240) : circuitState.lastMessage,
        updatedAt: Date.now(),
      };
    }
    markCapacityCooldown(Math.max(0, until - Date.now()), code || type || 'circuit_open');
    return Math.max(0, circuitState.blockedUntilMs - Date.now());
  }
  async function waitForCircuitCooldown(abortSignal, ctx) {
    const remaining = circuitState.blockedUntilMs - Date.now();
    if (remaining <= 0) return true;
    stats.circuitWaits += 1;
    ctx.circuitWaitedMs = (ctx.circuitWaitedMs || 0) + remaining;
    log(`circuit cooldown active (${circuitState.code || circuitState.type || 'circuit_open'}): waiting ${remaining}ms before sending upstream`);
    return retryLib.cancellableDelay(remaining, abortSignal);
  }

  // 最近请求的可观测信息（/health 与面板都能看到），并落一行到 requests.jsonl。
  let lastRequest = null;
  const recentRequests = [];
  function recordRequest(record) {
    lastRequest = record;
    recentRequests.push(record);
    if (recentRequests.length > RECENT_REQUEST_LIMIT) recentRequests.shift();
    if (!dataPath) return;
    try {
      const fs = require('node:fs');
      const path = require('node:path');
      fs.mkdirSync(dataPath, { recursive: true });
      const file = path.join(dataPath, 'requests.jsonl');
      try {
        if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
      } catch { /* 还没有文件 */ }
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    } catch { /* 记不了不影响转发 */ }
  }

  let server = null;
  let singleListenPort = null;
  let singleBindError = '';
  // 并发端点模式：按槽位端口存储 { server, slotIndex, slotNumber, port, id, label }
  const multiServers = new Map();
  let multiEndpointReport = [];
  let activeListenMode = 'single';

  const pacers = new Map();
  let lifecycleAbort = new AbortController();
  let routeCache = { at: 0, route: null };
  let routeResolveInflight = null;
  let tunnelRecoverInflight = null;
  const agentCache = new Map();
  const modelCompatMap = new Map();
  const bridgedModels = new Map();
  let lastBridge = null;

  function normalizeModelKey(model) {
    return typeof model === 'string' ? model.trim().toLowerCase() : '';
  }

  function updateModelCapabilitiesFromModelsPayload(text) {
    const list = responsesCompat.parseModelsInbound(text);
    if (!list.length) return 0;
    const now = Date.now();
    for (const item of list) {
      const key = normalizeModelKey(item.id);
      if (!key) continue;
      modelCompatMap.set(key, {
        id: item.id,
        responses: Boolean(item.responses),
        chat: Boolean(item.chat),
        messages: Boolean(item.messages),
        source: 'models',
        updatedAt: now,
      });
    }
    return list.length;
  }

  function markModelNoResponsesRoute(model) {
    const clean = typeof model === 'string' ? model.trim() : '';
    const key = normalizeModelKey(clean);
    if (!key) return;
    modelCompatMap.set(key, {
      id: clean,
      responses: false,
      chat: true,
      messages: false,
      source: 'fallback_404',
      updatedAt: Date.now(),
    });
  }

  function lookupResponsesBridgeDecision(model) {
    const key = normalizeModelKey(model);
    if (!key) return null;
    const entry = modelCompatMap.get(key);
    if (!entry) return null;
    if (entry.source === 'fallback_404' && (Date.now() - entry.updatedAt) > modelCompatTtlMs) {
      modelCompatMap.delete(key);
      return null;
    }
    if (entry.responses === false && entry.chat !== false) {
      return {
        reason: entry.source === 'models' ? 'models_inbound' : 'cached_no_route',
        entry,
      };
    }
    return null;
  }

  function recordProtocolBridge({ model, reason, upstreamStatus = 0 }) {
    stats.responsesBridged += 1;
    if (reason === 'fallback_404') stats.responsesFallbacks += 1;
    const nowIso = new Date().toISOString();
    const cleanModel = (typeof model === 'string' && model.trim()) ? model.trim() : 'unknown';
    const key = normalizeModelKey(cleanModel) || 'unknown';
    const prev = bridgedModels.get(key);
    const modelCount = (prev ? prev.count : 0) + 1;
    bridgedModels.set(key, { id: cleanModel, reason, count: modelCount, lastAt: nowIso });
    lastBridge = {
      at: nowIso,
      model: cleanModel,
      from: 'responses',
      to: 'chat',
      reason,
      ...(upstreamStatus ? { upstreamStatus } : {}),
      count: stats.responsesBridged,
    };
    if (onProtocolBridge) {
      try { onProtocolBridge({ ...lastBridge, modelCount }); } catch { /* 提示回调异常不影响转发 */ }
    }
  }

  const config = () => getConfig();

  function pacerForKey(keyId) {
    const cfg = config().rateLimit;
    const id = keyId || '__default__';
    let p = pacers.get(id);
    if (!p || p.rpm() !== cfg.rpm || p.windowMs() !== cfg.windowMs) {
      p = createPacer({ rpm: cfg.rpm, windowMs: cfg.windowMs, maxWaiters: cfg.maxWaiters || 512 });
      pacers.set(id, p);
    }
    return p;
  }

  function rateLimit(keyId) {
    const active = getActiveApiKeys(config());
    const fallbackId = active[0] ? active[0].id : '__default__';
    return pacerForKey(keyId || fallbackId);
  }

  function pacerStateForKey(keyId) {
    const cfg = config().rateLimit;
    const p = pacers.get(keyId);
    if (!p || p.rpm() !== cfg.rpm || p.windowMs() !== cfg.windowMs) {
      return {
        rpm: cfg.rpm,
        windowMs: cfg.windowMs,
        admitted: 0,
        waiting: 0,
        remaining: cfg.rpm,
        saturated: false,
        nextSlotInMs: 0,
      };
    }
    return p.snapshot();
  }

  function aggregateRateLimit(activeKeys) {
    const cfg = config().rateLimit;
    const list = Array.isArray(activeKeys) && activeKeys.length > 0 ? activeKeys : [{ id: '__default__' }];
    let totalAdmitted = 0;
    let totalWaiting = 0;
    const perKey = {};
    for (const entry of list) {
      const st = pacerStateForKey(entry.id);
      totalAdmitted += st.admitted;
      totalWaiting += st.waiting;
      if (entry.id !== '__default__') perKey[entry.id] = st;
    }
    return {
      rpm: cfg.rpm,
      windowMs: cfg.windowMs,
      admitted: totalAdmitted,
      waiting: totalWaiting,
      totalCapacityRpm: cfg.rpm * list.length,
      perKey,
    };
  }

  const quotaManager = createQuotaManager({
    getConfig: config,
    resolveRoute: (opts) => resolveRoute(opts),
    log,
    now: options.now,
    fetchQuota: options.fetchQuota,
    getSignal: () => lifecycleAbort.signal,
  });

  function quotaSnapshot() {
    return quotaManager.snapshot({
      getPacerState: pacerStateForKey,
      lastApiKeyUsed,
    });
  }
  /** 直连 Agent：官方 EasyConnect 虚拟网卡存在时绑定它的 IP（模块 3）。 */
  function directAgent(localAddress) {
    const key = `direct:${localAddress || '-'}`;
    if (!agentCache.has(key)) agentCache.set(key, transport.createDirectAgent({ localAddress }));
    return agentCache.get(key);
  }

  function tunnelAgent() {
    const cfg = config().tunnel;
    const dynamicBind = tunnel && typeof tunnel.bindings === 'function' ? tunnel.bindings() : null;
    const bind = (dynamicBind && dynamicBind.http && dynamicBind.http.port)
      ? dynamicBind.http
      : transport.parseBind(cfg.httpBind, '127.0.0.1');
    const key = `tunnel:${bind.host}:${bind.port}`;
    if (!agentCache.has(key)) {
      agentCache.set(key, transport.createTunnelAgent({
        proxy: { host: bind.host, port: bind.port },
        connectTimeoutMs: cfg.connectTimeoutMs || 8_000,
        freeSocketTimeoutMs: cfg.freeSocketTimeoutMs ?? 12_000,
      }));
    }
    return agentCache.get(key);
  }

  function evictTunnelAgent() {
    for (const [key, cached] of agentCache.entries()) {
      if (key.startsWith('tunnel:')) {
        try { if (cached && typeof cached.destroy === 'function') cached.destroy(); } catch { /* ignore */ }
        agentCache.delete(key);
      }
    }
  }

  function resetAgents() {
    for (const cached of agentCache.values()) {
      try { if (cached && typeof cached.destroy === 'function') cached.destroy(); } catch { /* ignore */ }
    }
    agentCache.clear();
    routeCache = { at: 0, route: null };
    invalidateInterfaceCache();
  }

  function currentNic() {
    return detectSangforInterface(config().vpnInterface);
  }

  function directRoute(nic) {
    return {
      kind: nic ? 'nic' : 'direct',
      agent: directAgent(nic ? nic.address : null),
      localAddress: nic ? nic.address : null,
      nicName: nic ? nic.name : null,
    };
  }

  function tunnelRoute() {
    return { kind: 'tunnel', agent: tunnelAgent(), localAddress: null };
  }

  function primaryProbeApiKey(cfg) {
    const active = getActiveApiKeys(cfg);
    return active[0] ? active[0].apiKey : (cfg.apiKey || '');
  }

  /**
   * 选路规则：
   *  - directFirst=true（默认）：先直连测试；校园网直连可用即直连（有官方虚拟网卡就绑它），
   *    直连不可用再自动走专属 VPN 隧道通道；结论缓存 probe.cacheMs，避免每个请求都探测一次。
   *  - directFirst=false：跳过直连测试，直接走专属 VPN 隧道通道（仅隧道启动失败时兜底直连）。
   */
  function recentlyConfirmedOffCampus(cfg) {
    if (!stats.lastProbe || !stats.lastProbe.offCampus || !stats.lastProbe.at) return false;
    const probedAt = Date.parse(stats.lastProbe.at);
    if (!Number.isFinite(probedAt)) return false;
    const windowMs = Math.max(10_000, Number(cfg && cfg.probe && cfg.probe.cacheMs) || 30_000);
    return (Date.now() - probedAt) < windowMs;
  }

  async function recoverTunnelRoute(reason = 'recover', { forceRestart = false } = {}) {
    if (tunnelRecoverInflight) return tunnelRecoverInflight;
    tunnelRecoverInflight = (async () => {
      const cfg = config();
      evictTunnelAgent();
      routeCache = { at: 0, route: null };
      if (tunnel && typeof tunnel.invalidate === 'function') {
        tunnel.invalidate(reason);
      }
      if (cfg.tunnel.directFirst !== false && !recentlyConfirmedOffCampus(cfg)) {
        const nic = currentNic();
        const quickProbe = await transport.probeEndpoint({
          baseUrl: cfg.baseUrl,
          apiKey: primaryProbeApiKey(cfg),
          timeoutMs: Math.min(1_500, cfg.probe.timeoutMs),
          agent: directAgent(nic ? nic.address : null),
        });
        const quickOffCampus = sanitize.looksOffCampus(quickProbe.sample || '', cfg.sanitize);
        if ((quickProbe.ok || quickProbe.serverError) && !quickOffCampus) {
          const fallback = directRoute(nic);
          routeCache = { at: Date.now(), route: fallback };
          stats.routes[fallback.kind] += 1;
          stats.lastRoute = `${fallback.kind}(recovered)`;
          log(`tunnel recover (${reason}) — direct route reachable (${quickProbe.status}), falling back to ${fallback.kind}`);
          return fallback;
        }
      }
      const bind = transport.parseBind(cfg.tunnel.httpBind, '127.0.0.1');
      const portAlive = bind.port > 0
        ? await transport.waitForPort(bind.host, bind.port, { timeoutMs: 500, intervalMs: 120 })
        : false;
      const tunnelUnhealthy = Boolean(tunnel && typeof tunnel.isHealthy === 'function' && !tunnel.isHealthy());
      const isExternal = Boolean(tunnel && tunnel.external);
      const isRustManaged = Boolean(tunnel && tunnel.mode === 'rust');
      const needRestart = (!portAlive || forceRestart || tunnelUnhealthy) && (!isExternal || isRustManaged);
      if (needRestart && tunnel && typeof tunnel.ensureReady === 'function') {
        if (typeof tunnel.stop === 'function' && !isRustManaged) {
          const stopReason = !portAlive ? `${reason}-dead-port` : (tunnelUnhealthy ? `${reason}-unhealthy` : `${reason}-stalled`);
          try { await tunnel.stop(stopReason); } catch { /* ignore */ }
        }
        const restarted = isRustManaged
          ? await tunnel.ensureReady(`${reason}-reconnect`, { forceRestart: Boolean(forceRestart || !portAlive || tunnelUnhealthy) })
          : await tunnel.ensureReady(`${reason}-reconnect`);
        if (restarted) {
          const route = tunnelRoute();
          routeCache = { at: Date.now(), route };
          stats.tunnelRecoveries += 1;
          stats.routes.tunnel += 1;
          stats.lastRoute = 'tunnel(recovered)';
          log(`tunnel recover (${reason}) — restarted private tunnel${portAlive ? ' (port was alive but session stalled/degraded)' : ''}`);
          return route;
        }
      } else if (portAlive && tunnel && typeof tunnel.ensureReady === 'function') {
        const verified = await tunnel.ensureReady(`${reason}-verify`);
        if (verified) {
          const route = tunnelRoute();
          routeCache = { at: Date.now(), route };
          stats.tunnelRecoveries += 1;
          stats.routes.tunnel += 1;
          stats.lastRoute = 'tunnel(recovered)';
          return route;
        }
      }
      return null;
    })().finally(() => { tunnelRecoverInflight = null; });
    return tunnelRecoverInflight;
  }

  async function resolveRoute({ forceTunnel = false, recoverTunnel = false } = {}) {
    const cfg = config();
    const nic = currentNic();
    const directFirst = cfg.tunnel.directFirst !== false;

    if (recoverTunnel && cfg.tunnel.enabled) {
      const recovered = await recoverTunnelRoute('route-recover');
      if (recovered) return recovered;
    }

    if (forceTunnel) {
      const ok = await tunnel.ensureReady('forced by request');
      if (ok) {
        const route = tunnelRoute();
        routeCache = { at: Date.now(), route };
        stats.routes.tunnel += 1;
        stats.lastRoute = 'tunnel(forced)';
        return route;
      }
      log(`forced tunnel unavailable: ${tunnel.status().lastError}`);
    }

    if (!directFirst && cfg.tunnel.enabled) {
      const ok = await tunnel.ensureReady('rule:tunnel-only');
      if (ok) {
        const route = tunnelRoute();
        routeCache = { at: Date.now(), route };
        stats.routes.tunnel += 1;
        stats.lastRoute = 'tunnel';
        return route;
      }
      log(`tunnel-only rule: tunnel unavailable (${tunnel.status().lastError}), falling back to direct`);
    }

    const fresh = routeCache.route && cfg.probe.cacheMs > 0 && (Date.now() - routeCache.at) < cfg.probe.cacheMs;
    if (fresh) {
      const cached = routeCache.route;
      if (cached.kind !== 'tunnel') {
        stats.routes[cached.kind] += 1;
        stats.lastRoute = cached.kind;
        return cached.kind === 'nic' ? directRoute(nic) : cached;
      }
      if (tunnel.ready()) {
        const healthy = (!tunnel.external || typeof tunnel.ensureReady !== 'function')
          ? (tunnel.touch(), true)
          : await tunnel.ensureReady('cached-tunnel-check');
        if (healthy) {
          stats.routes.tunnel += 1;
          stats.lastRoute = 'tunnel';
          return cached;
        }
      }
    }

    if (routeResolveInflight) return routeResolveInflight;
    routeResolveInflight = (async () => {
      const curCfg = config();
      const curNic = currentNic();
      const probe = await transport.probeEndpoint({
        baseUrl: curCfg.baseUrl,
        apiKey: primaryProbeApiKey(curCfg),
        timeoutMs: curCfg.probe.timeoutMs,
        agent: directAgent(curNic ? curNic.address : null),
      });
      const probeOffCampus = sanitize.looksOffCampus(probe.sample || '', curCfg.sanitize);
      const directUsable = Boolean(probe.ok && !probeOffCampus);
      stats.lastProbe = {
        ...probe,
        directUsable,
        offCampus: probeOffCampus,
        at: new Date().toISOString(),
        localAddress: curNic ? curNic.address : null,
      };

      if (directUsable) {
        const route = directRoute(curNic);
        routeCache = { at: Date.now(), route };
        stats.routes[route.kind] += 1;
        stats.lastRoute = route.kind;
        log(`probe: direct usable via ${route.kind}${route.localAddress ? ` (${route.localAddress})` : ''} — status ${probe.status}`);
        return route;
      }

      // 上游返回非校园认证页的 HTTP 5xx（如 Nginx 502/504）：说明校内网关已直连可达，
      // 切勿误判为“不在校园网”去拉起 zju-connect，否则会导致隧道与直连反复横跳。
      if (probe.serverError && !probeOffCampus) {
        const route = directRoute(curNic);
        const shortShift = Math.max(0, (curCfg.probe.cacheMs || 0) - 5_000);
        routeCache = { at: Date.now() - shortShift, route };
        stats.routes[route.kind] += 1;
        stats.lastRoute = `${route.kind}(upstream-${probe.status})`;
        log(`probe: upstream HTTP ${probe.status} via ${route.kind} — server reachable, skipping tunnel start`);
        return route;
      }

      log(`probe: direct unavailable (${probeOffCampus ? 'off-campus' : probe.kind}${probe.error ? `/${probe.error}` : ''}, status ${probe.status}) — switching to VPN tunnel`);
      if (curCfg.tunnel.enabled) {
        const ok = await tunnel.ensureReady(`probe:${probeOffCampus ? 'off-campus' : probe.kind}`);
        if (ok) {
          const route = tunnelRoute();
          routeCache = { at: Date.now(), route };
          stats.routes.tunnel += 1;
          stats.lastRoute = 'tunnel';
          return route;
        }
      }

      // 隧道也起不来：仍然直连（会被净化模块换成一句明确提示）
      const route = directRoute(curNic);
      routeCache = { at: Date.now(), route };
      stats.lastRoute = `${route.kind}(off-campus)`;
      return route;
    })().finally(() => { routeResolveInflight = null; });
    return routeResolveInflight;
  }

  function buildUpstreamHeaders(req, apiKeyOverride) {
    const cfg = config();
    const headers = transport.sanitizeRequestHeaders(req.headers);
    const hadXApiKey = Object.prototype.hasOwnProperty.call(headers, 'x-api-key');
    // 剥离客户端（Codex / Antigravity / CC Switch / DSH）自带的占位鉴权头，防止泄露或覆盖号池凭证
    for (const sensitive of ['authorization', 'x-api-key', 'api-key', 'openai-organization', 'openai-project', 'cookie']) {
      delete headers[sensitive];
    }
    headers['accept-encoding'] = 'identity';
    const resolvedKey = typeof apiKeyOverride === 'string' && apiKeyOverride ? apiKeyOverride : primaryProbeApiKey(cfg);
    headers.authorization = `Bearer ${resolvedKey}`;
    const reqPath = String((req && req.url) || '');
    if (hadXApiKey || reqPath.startsWith('/v1/messages')) {
      headers['x-api-key'] = resolvedKey;
    }
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    headers['user-agent'] = 'zxh-nuaa-connect/2.0 (+standalone-core)';
    return headers;
  }

  function sanitizedResponse(res, { rawText = '', reason = 'off-campus', upstreamStatus = 0, route = 'unknown', headers = null } = {}) {
    const cfg = config();
    const serverFailure = upstreamStatus >= 500 && upstreamStatus < 600;
    const notice = serverFailure
      ? `⚠️ 智小航：上游服务返回 HTTP ${upstreamStatus}，不是正常 API 响应。此错误不代表凭据无效；请稍后重试，持续失败请联系校方服务管理员。`
      : (cfg.sanitize.enabled ? sanitize.composeNotice(rawText, cfg.sanitize) : cfg.sanitize.notice);
    const diag = sanitize.summarizeHtmlResponse(rawText, { headers, sanitizeConfig: cfg.sanitize });
    const diagParts = [];
    if (diag.server) diagParts.push(`server=${diag.server}`);
    if (diag.title) diagParts.push(`title=${JSON.stringify(diag.title)}`);
    if (diag.snippet) diagParts.push(`snippet=${JSON.stringify(diag.snippet)}`);
    const diagSuffix = diagParts.length > 0 ? `, ${diagParts.join(', ')}` : '';
    stats.sanitized += 1;
    stats.lastError = `upstream HTTP ${upstreamStatus} via ${route}: ${serverFailure ? 'server error page' : reason}`;
    log(`sanitized upstream response (${reason}, HTTP ${upstreamStatus}, route=${route}${diagSuffix}) → notice (${notice.length} chars)`);
    return sendJson(res, serverFailure ? upstreamStatus : 502, jsonError(
      serverFailure ? 'ZHIXIAOHANG_UPSTREAM_ERROR' : 'ZHIXIAOHANG_OFF_CAMPUS',
      notice,
      { reason: serverFailure ? 'upstream-http-error' : reason, upstreamStatus, route },
    ));
  }

  function wafBlockedResponse(res, { waf = null, upstreamStatus = 0, route = 'unknown' } = {}) {
    const eventId = (waf && waf.eventId) || '';
    const reason = (waf && waf.reason) || 'waf-html';
    const eventText = eventId ? `（事件编号：${eventId}）` : '';
    const notice = `⚠️ 智小航：校园网隧道正常，但本次请求正文命中校内 WAF 安全拦截规则${eventText}，并非隧道故障或认证过期。请移出上下文中的敏感/代码安全特征片段，或开启 WAF 自学习/补充出站脱敏词表。`;
    stats.sanitized += 1;
    stats.wafBlocked += 1;
    stats.lastError = `upstream WAF blocked (HTTP ${upstreamStatus} via ${route}: ${reason})`;
    log(`waf blocked upstream response (${reason}, HTTP ${upstreamStatus}, route=${route}) → HTTP 403`);
    return sendJson(res, 403, jsonError(
      'ZHIXIAOHANG_WAF_BLOCKED',
      notice,
      { reason, eventId, upstreamStatus, route },
    ));
  }

  async function tryWafAutoRecover({ route, activeTargetUrl, activeBody, cfg, abort, ctx, waf, method, attempt = 1 }) {
    if (method !== 'POST' || !Buffer.isBuffer(activeBody) || activeBody.length === 0) {
      return { recovered: false, reason: 'not_applicable' };
    }
    if (!cfg || !cfg.sanitize || cfg.sanitize.outboundEnabled === false || cfg.sanitize.wafAutoLearn === false) {
      return { recovered: false, reason: 'disabled' };
    }
    if (abort && abort.signal && abort.signal.aborted) {
      return { recovered: false, reason: 'aborted' };
    }

    // 并发单飞：若另一请求正在执行自学习，先等待其结果，直接复用已学规则避免并发探针风暴
    if (wafLearnInflight) {
      try { await wafLearnInflight; } catch { /* ignore */ }
      const reused = sanitize.rewriteOutboundPayload(activeBody, cfg.sanitize, {
        extraKeywords: wafRuleStore.getPatterns(),
      });
      if (reused.count > 0) {
        if (!ctx.wafRecovered) stats.wafAutoRecovered += 1;
        stats.outboundRewrites += 1;
        ctx.outboundRewrites = (ctx.outboundRewrites || 0) + reused.count;
        ctx.wafRecovered = true;
        ctx.wafRecoverRounds = (ctx.wafRecoverRounds || 0) + 1;
        log(`waf-learn: reused newly learned rule(s) (${reused.count} match(es), attempt=${attempt}) for ${ctx.path}`);
        return {
          recovered: true,
          body: reused.body,
          restoreMarker: reused.restoreMarker,
          learned: [],
          ephemeral: [],
          exactReplacements: [],
          reused: true,
        };
      }
    }

    const probeFn = async (sampleText) => {
      const probePayload = buildZeroTokenProbeBody(activeTargetUrl, ctx.model, sampleText);
      const probeUpstream = await transport.sendUpstream({
        url: activeTargetUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept-encoding': 'identity',
          authorization: 'Bearer zxh-guard-waf-probe',
          'user-agent': 'zhixiaohang-guard/1.0 (+PI-Desktop)',
        },
        body: probePayload,
        agent: route.agent,
        timeoutMs: 4_500,
        signal: abort ? abort.signal : undefined,
      });
      const pRes = probeUpstream.res;
      const pStatus = pRes.statusCode || 0;
      const pCt = String(pRes.headers['content-type'] || '');
      const { buffer: pBuf } = await transport.readBody(pRes, 32 * 1024);
      const pText = pBuf.toString('utf8');
      let hit = wafLearn.detectWafBlock({
        status: pStatus,
        contentType: pCt,
        headers: pRes.headers,
        bodyText: pText,
        routeKind: route.kind,
        sanitizeConfig: cfg.sanitize,
      });
      if (!hit && waf && waf.treatHtmlAsBlock) {
        const pIsHtml = sanitize.isHtmlContentType(pCt) || sanitize.looksLikeHtml(pText);
        const statusMatched = waf.matchStatus
          ? pStatus === waf.matchStatus
          : (pStatus === 403 || pStatus === 483 || pStatus === 200);
        if (pIsHtml && statusMatched) {
          hit = { kind: waf.kind || `waf-${pStatus}-html`, confidence: 'high', status: pStatus };
        }
      }
      return { blocked: Boolean(hit), kind: hit ? hit.kind : '', status: pStatus };
    };

    const existingPatterns = [
      ...(Array.isArray(cfg.sanitize.outboundKeywords) ? cfg.sanitize.outboundKeywords : []),
      ...wafRuleStore.getPatterns(),
    ];

    const runTask = (async () => {
      const result = await wafLearn.learnWafTriggers({
        bodyBuffer: activeBody,
        probeFn,
        existingPatterns,
        maxRounds: wafLearn.DEFAULT_MAX_ROUNDS || 6,
        maxProbes: wafLearn.DEFAULT_MAX_PROBES || 96,
        timeoutMs: wafLearn.DEFAULT_TIMEOUT_MS || 12_000,
        signal: abort ? abort.signal : null,
      });
      if (result.learnedPatterns.length > 0) {
        for (const pattern of result.learnedPatterns) {
          wafRuleStore.addRule(pattern, { kind: result.lastKind || (waf && waf.kind) || 'waf-html' });
        }
      }
      return result;
    })();

    wafLearnInflight = runTask;
    let result;
    try {
      result = await runTask;
    } finally {
      if (wafLearnInflight === runTask) wafLearnInflight = null;
    }

    if (!result || !result.ok) {
      log(`waf-learn: no bypass learned (${result ? result.reason : 'error'}, attempt=${attempt}, probes=${result ? result.probes : 0}, ${result ? result.elapsedMs : 0}ms)`);
      return { recovered: false, reason: result ? result.reason : 'error', result };
    }

    const extraKeywords = [
      ...wafRuleStore.getPatterns(),
      ...(result.ephemeralPatterns || []),
    ];
    const exactReplacements = Array.isArray(result.exactReplacements) ? result.exactReplacements : [];
    const rewritten = sanitize.rewriteOutboundPayload(activeBody, cfg.sanitize, {
      extraKeywords,
      exactReplacements,
    });
    if (rewritten.count <= 0) {
      log(`waf-learn: rewrite matched 0 occurrence(s) (attempt=${attempt}, learned=${result.learnedPatterns.length}, exact=${exactReplacements.length})`);
      return { recovered: false, reason: 'rewrite_no_match', result };
    }
    if (!ctx.wafRecovered) stats.wafAutoRecovered += 1;
    stats.outboundRewrites += 1;
    ctx.outboundRewrites = (ctx.outboundRewrites || 0) + rewritten.count;
    ctx.wafRecovered = true;
    ctx.wafRecoverRounds = (ctx.wafRecoverRounds || 0) + 1;
    if (result.learnedPatterns.length > 0) {
      ctx.wafLearned = Array.from(new Set([...(ctx.wafLearned || []), ...result.learnedPatterns]));
    }
    log(`waf-learn: attempt=${attempt} learned ${result.learnedPatterns.length} rule(s) + ${result.ephemeralPatterns.length} ephemeral + ${exactReplacements.length} exact (probes=${result.probes}, ${result.elapsedMs}ms) — retrying ${ctx.path} transparently`);
    return {
      recovered: true,
      body: rewritten.body,
      restoreMarker: rewritten.restoreMarker,
      learned: result.learnedPatterns,
      ephemeral: result.ephemeralPatterns,
      exactReplacements,
      result,
    };
  }
  function buildZeroTokenProbeBody(targetUrl, model, sampleText) {
    if (/\/chat\/completions(?:[/?#]|$)/i.test(String(targetUrl || ''))) {
      return Buffer.from(JSON.stringify({
        model: model || 'deepseek-flash',
        messages: [{ role: 'user', content: sampleText }],
      }), 'utf8');
    }
    return Buffer.from(JSON.stringify({
      model: model || 'deepseek-v4.1-flash',
      input: sampleText,
    }), 'utf8');
  }

  /**
   * 0-Token 极短基线探针：当经隧道收到 HTTP 403/483 HTML 时，发 1 次无效鉴权头的 "ok"（或 GET）
   * 区分「隧道健康但当前请求正文触发 WAF（基线返回 401）」与「隧道会话/出口软失效（基线同样被拦）」。
   */
  async function probeTunnelBaseline({ route, activeTargetUrl, method, ctx, cfg, abort }) {
    if (abort && abort.signal && abort.signal.aborted) {
      return { verdict: 'aborted', status: 0, reason: 'aborted' };
    }
    const isPost = method === 'POST';
    const probeBody = isPost ? buildZeroTokenProbeBody(activeTargetUrl, ctx && ctx.model, 'ok') : null;
    try {
      const probeUpstream = await transport.sendUpstream({
        url: activeTargetUrl,
        method: isPost ? 'POST' : (method || 'GET'),
        headers: {
          ...(isPost ? { 'content-type': 'application/json' } : {}),
          'accept-encoding': 'identity',
          authorization: 'Bearer zxh-guard-waf-probe',
          'user-agent': 'zhixiaohang-guard/1.0 (+PI-Desktop)',
        },
        body: probeBody,
        agent: route.agent,
        timeoutMs: 4_500,
        signal: abort ? abort.signal : undefined,
      });
      const pRes = probeUpstream.res;
      const pStatus = pRes.statusCode || 0;
      const pCt = String(pRes.headers['content-type'] || '');
      const { buffer: pBuf } = await transport.readBody(pRes, 32 * 1024);
      const pText = pBuf.toString('utf8');
      const pServerFailure = pStatus >= 500 && pStatus < 600;
      const pIsHtml = sanitize.isHtmlContentType(pCt) || sanitize.looksLikeHtml(pText);
      const pOffCampus = sanitize.looksOffCampus(pText, cfg.sanitize);
      if (!pServerFailure && !pIsHtml && !pOffCampus && (pStatus === 401 || pStatus === 400 || pStatus === 200)) {
        return { verdict: 'waf_body', status: pStatus, reason: `baseline-http${pStatus}` };
      }
      if (!pServerFailure && (pStatus === 403 || pStatus === 483 || pIsHtml || pOffCampus)) {
        return {
          verdict: 'tunnel_bad',
          status: pStatus,
          reason: pIsHtml ? `baseline-http${pStatus}-html` : `baseline-http${pStatus}`,
        };
      }
      return { verdict: 'inconclusive', status: pStatus, reason: `baseline-http${pStatus}` };
    } catch (err) {
      if (abort && abort.signal && abort.signal.aborted) {
        return { verdict: 'aborted', status: 0, reason: 'aborted' };
      }
      const code = (err && (err.code || err.message)) || 'probe_error';
      if (isRecoverableTunnelError(err)) {
        return { verdict: 'tunnel_bad', status: 0, reason: code };
      }
      return { verdict: 'inconclusive', status: 0, reason: code };
    }
  }

  function forwardBuffered(res, status, headers, buffer, extraHeaders = null) {
    if (res.writableEnded) return false;
    const outHeaders = {
      'content-type': (headers && headers['content-type']) || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(buffer.length),
      ...(headers && headers['retry-after'] !== undefined ? { 'retry-after': String(headers['retry-after']) } : {}),
      ...(extraHeaders || {}),
    };
    res.writeHead(status, outHeaders);
    res.end(buffer);
    return true;
  }

  /**
   * SSE 转发：在收到第一段“真正的正文 / 思考 / 工具调用”之前先缓冲，这样空流 / HTML 才能安全重试；
   * 一旦开始给客户端写字节就释放缓冲并限制内存增长，不再重试；客户端中止时立即短路。
   */
  function pumpStream(upstreamRes, res, abort, { stripMarker = false, extraHeaders = null, startedAt = Date.now(), onMidStreamError = null } = {}) {
    return new Promise((resolve) => {
      const decoder = new StringDecoder('utf8');
      const cleaner = stripMarker ? sanitize.createOutboundMarkerStreamCleaner() : null;
      const diag = createStreamDiagTracker(startedAt);
      let buffered = [];
      let bufferedBytes = 0;
      let text = '';
      let sample = '';
      let sent = false;
      let finished = false;

      const finish = (result) => {
        if (finished) return;
        finished = true;
        upstreamRes.removeListener('data', onData);
        upstreamRes.removeListener('end', onEnd);
        upstreamRes.removeListener('error', onError);
        upstreamRes.removeListener('aborted', onUpstreamAborted);
        if (abort && abort.signal) abort.signal.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const flush = () => {
        if (sent || res.writableEnded) return;
        sent = true;
        diag.markFirstContent();
        if (!sample && text) sample = text.slice(0, 400);
        text = '';
        res.writeHead(upstreamRes.statusCode || 200, {
          'content-type': upstreamRes.headers['content-type'] || 'text/event-stream; charset=utf-8',
          'access-control-allow-origin': '*',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          ...(extraHeaders || {}),
        });
        for (const chunk of buffered) res.write(chunk);
        buffered = [];
        bufferedBytes = 0;
      };

      const emitOutChunk = (outBuf) => {
        if (!outBuf || outBuf.length === 0) return;
        if (!sent) {
          buffered.push(outBuf);
          bufferedBytes += outBuf.length;
          if (hasContentPayload(text) || bufferedBytes >= STREAM_FLUSH_THRESHOLD) flush();
          return;
        }
        if (!res.writableEnded) res.write(outBuf);
      };

      function onAbort() {
        try { upstreamRes.destroy(); } catch { /* ignore */ }
        finish(diag.snapshot({
          sent,
          empty: false,
          aborted: true,
          sample: (sample || text).slice(0, 400),
          streamError: '',
        }));
      }

      function onData(chunk) {
        if (finished) return;
        if (abort && abort.signal && abort.signal.aborted) { onAbort(); return; }
        diag.onRawChunk(chunk);
        const decoded = decoder.write(chunk);
        if (!cleaner) {
          if (decoded) {
            diag.onDecodedText(decoded);
            if (!sent) text += decoded;
          }
          emitOutChunk(chunk);
          return;
        }
        const cleaned = cleaner.push(decoded);
        if (cleaned) {
          diag.onDecodedText(cleaned);
          if (!sent) text += cleaned;
          emitOutChunk(Buffer.from(cleaned, 'utf8'));
        }
      }

      function onEnd() {
        if (finished) return;
        if (abort && abort.signal && abort.signal.aborted) { onAbort(); return; }
        const tailDecoded = decoder.end();
        if (!cleaner) {
          if (tailDecoded) {
            diag.onDecodedText(tailDecoded);
            if (!sent) text += tailDecoded;
          }
        } else {
          const cleanedTail = cleaner.push(tailDecoded) + cleaner.flush();
          if (cleanedTail) {
            diag.onDecodedText(cleanedTail);
            if (!sent) {
              text += cleanedTail;
              const tailBuf = Buffer.from(cleanedTail, 'utf8');
              buffered.push(tailBuf);
              bufferedBytes += tailBuf.length;
            } else if (!res.writableEnded) {
              res.write(Buffer.from(cleanedTail, 'utf8'));
            }
          }
        }
        if (!sent) {
          if (hasContentPayload(text)) {
            flush();
            if (!res.writableEnded) res.end();
            finish(diag.snapshot({ sent: true, empty: false, aborted: false, sample: (sample || text).slice(0, 400), streamError: '' }));
            return;
          }
          finish(diag.snapshot({ sent: false, empty: true, aborted: false, sample: text.slice(0, 400), streamError: '' }));
          return;
        }
        if (!res.writableEnded) res.end();
        finish(diag.snapshot({ sent: true, empty: false, aborted: false, sample: sample.slice(0, 400), streamError: '' }));
      }

      function onError(error) {
        if (finished) return;
        if ((abort && abort.signal && abort.signal.aborted) || (error && error.code === 'EABORTED')) {
          onAbort();
          return;
        }
        const errLabel = (error && (error.code || error.message)) ? String(error.code || error.message) : 'stream_error';
        if (!sent) {
          finish(diag.snapshot({
            sent: false,
            empty: true,
            aborted: false,
            sample: `${text.slice(0, 200)} [${error && error.message}]`,
            streamError: errLabel,
          }));
          return;
        }
        if (typeof onMidStreamError === 'function') {
          try { onMidStreamError(errLabel); } catch { /* ignore */ }
        }
        if (!res.writableEnded) res.destroy(error);
        finish(diag.snapshot({ sent: true, empty: false, aborted: false, sample: sample.slice(0, 400), streamError: errLabel }));
      }

      function onUpstreamAborted() {
        if (finished) return;
        if (abort && abort.signal && abort.signal.aborted) { onAbort(); return; }
        onError(Object.assign(new Error('upstream stream aborted'), { code: 'EUPSTREAMABORT' }));
      }

      upstreamRes.on('data', onData);
      upstreamRes.on('end', onEnd);
      upstreamRes.on('error', onError);
      upstreamRes.on('aborted', onUpstreamAborted);
      if (abort && abort.signal) {
        if (abort.signal.aborted) onAbort();
        else abort.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * 桥接 SSE 转发：上游返回 Chat Completions SSE，实时转换为标准 OpenAI Responses SSE。
   * 与 pumpStream 一样，在收到第一段有效正文/思考/工具调用之前先缓冲，确保 HTML / 空流仍可安全重试；
   * 客户端中止时立即短路，并记录轻量通用流诊断。
   */
  function pumpBridgedStream(upstreamRes, res, abort, { stripMarker = false, model = '', bridgeReason = '', startedAt = Date.now(), onMidStreamError = null } = {}) {
    return new Promise((resolve) => {
      const cleaner = stripMarker ? sanitize.createOutboundMarkerStreamCleaner() : null;
      const adapter = responsesCompat.createChatToResponsesStreamAdapter({ model, cleaner });
      const diag = createStreamDiagTracker(startedAt);
      let buffered = [];
      let bufferedBytes = 0;
      let sent = false;
      let finished = false;

      const finish = (result) => {
        if (finished) return;
        finished = true;
        upstreamRes.removeListener('data', onData);
        upstreamRes.removeListener('end', onEnd);
        upstreamRes.removeListener('error', onError);
        upstreamRes.removeListener('aborted', onUpstreamAborted);
        if (abort && abort.signal) abort.signal.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const flush = () => {
        if (sent || res.writableEnded) return;
        sent = true;
        diag.markFirstContent();
        res.writeHead(upstreamRes.statusCode || 200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'access-control-allow-origin': '*',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-zxh-protocol-bridge': 'responses->chat',
          'x-zxh-bridge-reason': bridgeReason || 'compat',
        });
        for (const chunk of buffered) res.write(chunk);
        buffered = [];
        bufferedBytes = 0;
      };

      const emitEvents = (eventsText, hasContent) => {
        if (!eventsText) return;
        diag.onDecodedText(eventsText);
        const outBuf = Buffer.from(eventsText, 'utf8');
        if (!sent) {
          buffered.push(outBuf);
          bufferedBytes += outBuf.length;
          if (hasContent || bufferedBytes >= STREAM_FLUSH_THRESHOLD) flush();
          return;
        }
        if (!res.writableEnded) res.write(outBuf);
      };

      function onAbort() {
        try { upstreamRes.destroy(); } catch { /* ignore */ }
        const sample = adapter.sample ? adapter.sample() : '';
        finish(diag.snapshot({
          sent,
          empty: false,
          aborted: true,
          sample: sample.slice(0, 400),
          streamError: '',
        }));
      }

      function onData(chunk) {
        if (finished) return;
        if (abort && abort.signal && abort.signal.aborted) { onAbort(); return; }
        diag.onRawChunk(chunk);
        const step = adapter.push(chunk);
        emitEvents(step.eventsText, step.hasContent);
      }

      function onEnd() {
        if (finished) return;
        if (abort && abort.signal && abort.signal.aborted) { onAbort(); return; }
        const tail = adapter.end();
        emitEvents(tail.eventsText, tail.hasContent);
        if (!sent) {
          if (tail.hasContent) {
            flush();
            if (!res.writableEnded) res.end();
            finish(diag.snapshot({ sent: true, empty: false, aborted: false, sample: tail.sample.slice(0, 400), streamError: '' }));
            return;
          }
          finish(diag.snapshot({ sent: false, empty: true, aborted: false, sample: tail.sample.slice(0, 400), streamError: '' }));
          return;
        }
        if (!res.writableEnded) res.end();
        finish(diag.snapshot({ sent: true, empty: false, aborted: false, sample: tail.sample.slice(0, 400), streamError: '' }));
      }

      function onError(error) {
        if (finished) return;
        if ((abort && abort.signal && abort.signal.aborted) || (error && error.code === 'EABORTED')) {
          onAbort();
          return;
        }
        const errLabel = (error && (error.code || error.message)) ? String(error.code || error.message) : 'stream_error';
        if (!sent) {
          const sample = adapter.sample ? adapter.sample() : '';
          finish(diag.snapshot({
            sent: false,
            empty: true,
            aborted: false,
            sample: `${sample.slice(0, 200)} [${error && error.message}]`,
            streamError: errLabel,
          }));
          return;
        }
        if (typeof onMidStreamError === 'function') {
          try { onMidStreamError(errLabel); } catch { /* ignore */ }
        }
        if (!res.writableEnded) res.destroy(error);
        finish(diag.snapshot({ sent: true, empty: false, aborted: false, sample: '', streamError: errLabel }));
      }

      function onUpstreamAborted() {
        if (finished) return;
        if (abort && abort.signal && abort.signal.aborted) { onAbort(); return; }
        onError(Object.assign(new Error('upstream stream aborted'), { code: 'EUPSTREAMABORT' }));
      }

      upstreamRes.on('data', onData);
      upstreamRes.on('end', onEnd);
      upstreamRes.on('error', onError);
      upstreamRes.on('aborted', onUpstreamAborted);
      if (abort && abort.signal) {
        if (abort.signal.aborted) onAbort();
        else abort.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
  async function handleExchange(req, res, ctx = {}, endpointCtx = null) {
    const cfg = config();
    const url = req.url || '/';
    const parsed = new URL(url, 'http://127.0.0.1');
    const pathname = parsed.pathname;
    const isMultiEndpoint = Boolean(endpointCtx && endpointCtx.mode === 'multi');
    if (isMultiEndpoint) {
      ctx.endpointMode = 'multi';
      ctx.endpointPort = endpointCtx.port;
      ctx.slotNumber = endpointCtx.slotNumber;
      ctx.accountLocked = true;
    } else {
      ctx.endpointMode = 'single';
      ctx.endpointPort = singleListenPort || stats.port || cfg.gatewayPort || 41900;
    }
    const buildExtraResponseHeaders = () => {
      if (!isMultiEndpoint) return null;
      return {
        'x-zxh-endpoint-mode': 'multi',
        'x-zxh-account-slot': String(endpointCtx.slotNumber),
      };
    };
    if (req.method === 'OPTIONS') {
      if (res.writableEnded) return true;
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, Authorization, X-API-Key, x-api-key, anthropic-version, anthropic-beta, openai-beta, X-Requested-With, X-ZXH-Core-Token, baggage, sentry-trace',
        'access-control-expose-headers': 'Retry-After, x-zxh-protocol-bridge, x-zxh-bridge-reason, x-zxh-endpoint-mode, x-zxh-account-slot',
        'access-control-max-age': '86400',
      });
      res.end();
      return true;
    }


    if (pathname === '/' || pathname === '/healthz' || pathname === '/health' || pathname === '/status') {
      return sendJson(res, 200, { ...statusSnapshot(), lastRequest });
    }

    if (pathname === '/quota' || pathname === '/v1/quota') {
      const wantRefresh = parsed.searchParams.get('refresh') === '1'
        || parsed.searchParams.get('refresh') === 'true'
        || parsed.searchParams.get('force') === '1';
      const includeDisabled = parsed.searchParams.get('all') !== '0';
      if (wantRefresh) {
        await quotaManager.refreshAll({ force: true, includeDisabled });
      } else {
        const snapBefore = quotaSnapshot();
        if (snapBefore.summary.activeKeys > 0 && snapBefore.summary.knownKeys === 0 && (!cfg.quota || cfg.quota.enabled !== false)) {
          await quotaManager.refreshAll({ force: false, includeDisabled });
        }
      }
      return sendJson(res, 200, { ok: true, ...quotaSnapshot() });
    }
    // PAC：只把校内域名指到浏览客户端，其余 DIRECT（不污染其它流量）
    // 校内 VPN 浏览客户端：由插件持有进程，双击入口只是调这几个端点。
    // 注意：与 API 隧道(11080/11081)完全独立——这里起的是 11090/11091 的另一个 zju-connect。
    if (pathname === '/proxy.pac') {
      const vpn = options.vpn;
      const body = vpn && typeof vpn.pac === 'function'
        ? await vpn.pac()
        : 'function FindProxyForURL(url, host) { return "DIRECT"; }';
      if (res.writableEnded) return false;
      res.writeHead(200, {
        'content-type': 'application/x-ns-proxy-autoconfig; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        'cache-control': 'no-store',
      });
      res.end(body);
      return true;
    }

    if (pathname === '/vpn/api-tunnel-stop') {
      const vpn = options.vpn;
      if (!vpn || typeof vpn.stopApiTunnel !== 'function') {
        return sendJson(res, 501, jsonError('vpn_unavailable', '当前插件版本不支持该操作'));
      }
      const result = await vpn.stopApiTunnel();
      return sendJson(res, 200, result);
    }

    if (pathname === '/vpn/status' || pathname === '/vpn/start' || pathname === '/vpn/stop') {
      const vpn = options.vpn;
      if (!vpn) return sendJson(res, 501, jsonError('vpn_unavailable', '当前插件版本不支持校内 VPN 客户端'));
      if (pathname === '/vpn/status') {
        const snapshot = await vpn.status();
        return sendJson(res, 200, { ok: true, ...snapshot });
      }
      if (pathname === '/vpn/start') {
        const started = await vpn.start();
        return sendJson(res, started.ok ? 200 : 502, started);
      }
      const stopped = await vpn.stop();
      return sendJson(res, 200, stopped);
    }
    if (typeof options.onExtraRoute === 'function') {
      const handled = await options.onExtraRoute(req, res, parsed);
      if (handled) return true;
    }
    if (!pathname.startsWith('/v1/')) {
      return sendJson(res, 404, jsonError('not_found', `智小航网关不处理 ${pathname}`));
    }

    const activeKeys = getActiveApiKeys(cfg);
    let lockedSlotEntry = null;
    if (isMultiEndpoint) {
      const slots = getMultiEndpointSlots(cfg);
      const matchedSlot = slots.find((s) => s.slotIndex === endpointCtx.slotIndex)
        || (endpointCtx.lockedAccount && endpointCtx.lockedAccount.apiKey ? endpointCtx.lockedAccount : null);
      if (!matchedSlot || !matchedSlot.enabled || !matchedSlot.apiKey) {
        ctx.upstreamStatus = 503;
        ctx.localBlocked = 'endpoint_slot_disabled';
        return sendJson(res, 503, jsonError(
          'endpoint_slot_disabled',
          `⚠️ 智小航多端点槽位 #${endpointCtx.slotNumber}（端口 ${endpointCtx.port}）已禁用或缺少 API Key，请在配置面板启用该账号。`,
        ), buildExtraResponseHeaders());
      }
      lockedSlotEntry = {
        id: matchedSlot.id,
        label: matchedSlot.label || '',
        apiKey: matchedSlot.apiKey,
        priority: matchedSlot.slotNumber,
        slotIndex: matchedSlot.slotIndex,
        slotNumber: matchedSlot.slotNumber,
        port: matchedSlot.port,
      };
    } else if (activeKeys.length === 0) {
      const hasDisabled = Array.isArray(cfg.apiKeys) && cfg.apiKeys.length > 0;
      return sendJson(res, 401, jsonError('missing_api_key', hasDisabled
        ? '⚠️ 智小航：后端 API 列表中的所有 Key 均已禁用，请在配置面板至少启用一个后端 API Key'
        : '⚠️ 智小航：尚未配置后端 API Key，请在配置面板添加至少一个智小航 API Key 后保存（插件会自动重载）'), buildExtraResponseHeaders());
    }
    let body;
    try {
      body = await readRequestBody(req);
    } catch (error) {
      return sendJson(res, 413, jsonError('payload_too_large', `请求体过大：${error && error.message}`), buildExtraResponseHeaders());
    }

    // 本地保守超长输入保护（仅在极保守下界估算明显超限时拦截，避免触发上游全局熔断连累其他请求）
    if (req.method === 'POST' && body.length > 0 && cfg.sanitize.maxInputTokens > 0) {
      const lengthCheck = sanitize.estimateInputTokensLowerBound(body, cfg.sanitize.maxInputTokens);
      if (lengthCheck.exceeded) {
        stats.inputTooLongBlocked += 1;
        ctx.upstreamStatus = 400;
        ctx.localBlocked = 'context_length_exceeded';
        stats.lastError = `local input length guard: estimated >= ${lengthCheck.estimatedTokens} tokens (limit ${lengthCheck.limit})`;
        log(stats.lastError);
        return sendJson(res, 400, {
          error: {
            message: `⚠️ 智小航网关本地拦截：当前请求上下文估算至少约 ${lengthCheck.estimatedTokens} tokens，已明显超过上限 ${lengthCheck.limit} tokens。已提前拦截以防触发上游全局熔断连累其他请求，请先执行 /compact 压缩或 /new 新建会话（可在配置面板调整上限，填 0 关闭）。`,
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
            estimated_tokens_lower_bound: lengthCheck.estimatedTokens,
            limit: lengthCheck.limit,
          },
        });
      }
    }

    let restoreOutboundMarker = false;
    if (body.length > 0) {
      const learnedKeywords = wafRuleStore.getPatterns();
      const rewritten = sanitize.rewriteOutboundPayload(body, cfg.sanitize, { extraKeywords: learnedKeywords });
      if (rewritten.count > 0) {
        body = rewritten.body;
        restoreOutboundMarker = rewritten.restoreMarker;
        stats.outboundRewrites += 1;
        ctx.outboundRewrites = rewritten.count;
        log(`outbound keyword guard: normalized ${rewritten.count} match(es) in ${pathname}`);
      }
    }

    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded && !res.writableFinished && !ctx.streamError) abort.abort();
    });

    // 若上游正处于熔断冷却期，先在限流之外等待，避免白占 RPM 配额或提前撞墙续期
    if (cfg.retry.circuitBreakerEnabled !== false) {
      const ready = await waitForCircuitCooldown(abort.signal, ctx);
      if (!ready) return undefined;
    }

    const suffix = pathname.slice(3); // '/v1' 之后的部分，例如 '/chat/completions'
    const targetUrl = `${cfg.baseUrl}${suffix}${parsed.search}`;
    const quotaEnabled = cfg.quota ? cfg.quota.enabled !== false : true;
    let selection;
    let candidates;
    if (isMultiEndpoint && lockedSlotEntry) {
      // 多端点并发模式严格锁定当前槽位对应账号，绝不跨账号切号，也不受 autoPriorityByReset / overflowOnRpm 影响。
      candidates = [lockedSlotEntry];
      selection = {
        candidates,
        skippedExhausted: [],
        strategy: 'locked',
        autoPriorityByReset: false,
        overflowOnRpm: false,
        allExhausted: false,
      };
    } else {
      selection = quotaEnabled
        ? quotaManager.selectCandidates(activeKeys, { getPacerState: pacerStateForKey })
        : { candidates: activeKeys.slice(), skippedExhausted: [], strategy: 'priority', autoPriorityByReset: false, overflowOnRpm: false, allExhausted: false };
      candidates = selection.candidates.length > 0 ? selection.candidates : activeKeys;
      if (quotaEnabled && selection.overflowOnRpm && candidates.length > 1) {
        const baseOrder = quotaManager.selectCandidates(activeKeys, { overflowOnRpm: false });
        if (baseOrder.candidates[0] && candidates[0] && baseOrder.candidates[0].id !== candidates[0].id) {
          stats.rpmOverflows += 1;
          ctx.rpmOverflowed = true;
        }
      }
    }
    let apiKeyIndex = 0;
    let pacedKeyId = null;
    const currentApiEntry = () => candidates[apiKeyIndex];
    const apiEntryDisplay = (entry) => (entry.label ? `#${entry.priority}(${entry.label})` : `#${entry.priority}`);
    const headers = buildUpstreamHeaders(req, currentApiEntry().apiKey);
    ctx.apiKeyPriority = currentApiEntry().priority;
    ctx.apiKeyLabel = currentApiEntry().label || `#${currentApiEntry().priority}`;
    const isResponsesPost = req.method === 'POST' && (pathname === '/v1/responses' || pathname === '/v1/responses/');
    let parsedResponsesReq = null;
    let requestedModel = '';
    if (isResponsesPost && body.length > 0) {
      try {
        const parsedJson = JSON.parse(body.toString('utf8'));
        if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
          parsedResponsesReq = parsedJson;
          if (typeof parsedJson.model === 'string') requestedModel = parsedJson.model.trim();
        }
      } catch { /* 保持原样透传给上游报错 */ }
    }

    let activeTargetUrl = targetUrl;
    let activeBody = body;
    let bridgedToChat = false;
    let bridgeReason = '';
    let bridgeFallbackAttempted = false;

    const activateResponsesBridge = (reason, upstreamStatus = 0) => {
      if (!parsedResponsesReq) return false;
      let chatReq;
      try {
        chatReq = responsesCompat.convertResponsesRequestToChat(parsedResponsesReq);
      } catch (err) {
        log(`responses->chat convert failed for model=${requestedModel || 'unknown'}: ${err && err.message}`);
        return false;
      }
      if (!chatReq) return false;
      bridgedToChat = true;
      bridgeReason = reason;
      activeTargetUrl = `${cfg.baseUrl}/chat/completions${parsed.search}`;
      activeBody = Buffer.from(JSON.stringify(chatReq), 'utf8');
      if (requestedModel) ctx.model = requestedModel;
      ctx.protocolBridge = { from: 'responses', to: 'chat', model: requestedModel || 'unknown', reason };
      recordProtocolBridge({ model: requestedModel, reason, upstreamStatus });
      log(`responses->chat bridge active: model=${requestedModel || 'unknown'} reason=${reason}`);
      return true;
    };

    if (isResponsesPost && parsedResponsesReq) {
      const decision = lookupResponsesBridgeDecision(requestedModel);
      if (decision) {
        activateResponsesBridge(decision.reason);
      }
    }

    const reqStartedAt = ctx.startedAt || Date.now();
    let attempt429 = 0;
    let attemptCircuit = 0;
    let emptyRetries = 0;
    let tunnelForced = false;
    let networkRetried = false;
    let tunnelSocketRetried = false;
    let tunnelRestarted = false;
    const MAX_WAF_RECOVER_ATTEMPTS = 3;
    let wafRecoverAttempts = 0;
    let tunnelHtmlTriaged = false;
    let tunnelConfirmedWafStatus = 0;

    const triageTunnelBlockedHtml = async ({ route, status, upstreamHeaders, rawText, baselineAlreadyBlocked = false }) => {
      if (route.kind !== 'tunnel' || (status !== 403 && status !== 483)) return 'fallback';
      const buildForcedWaf = (reason) => ({
        kind: `waf-${status}-html`,
        confidence: 'high',
        eventId: wafLearn.extractWafEventId(rawText),
        server: String((upstreamHeaders && (upstreamHeaders.server || upstreamHeaders.Server)) || '').trim().toLowerCase(),
        reason,
        treatHtmlAsBlock: true,
        matchStatus: status,
      });
      const handleConfirmedWaf = async (forcedWaf) => {
        if (wafRecoverAttempts < MAX_WAF_RECOVER_ATTEMPTS && req.method === 'POST' && activeBody.length > 0
          && cfg.sanitize.outboundEnabled !== false && cfg.sanitize.wafAutoLearn !== false) {
          wafRecoverAttempts += 1;
          const rec = await tryWafAutoRecover({
            route,
            activeTargetUrl,
            activeBody,
            cfg,
            abort,
            ctx,
            waf: forcedWaf,
            method: req.method,
            attempt: wafRecoverAttempts,
          });
          if (rec.recovered) {
            activeBody = rec.body;
            restoreOutboundMarker = restoreOutboundMarker || rec.restoreMarker;
            return 'continue';
          }
          wafRecoverAttempts = MAX_WAF_RECOVER_ATTEMPTS;
        }
        ctx.wafBlocked = forcedWaf.reason;
        wafBlockedResponse(res, { waf: forcedWaf, upstreamStatus: status, route: route.kind });
        return 'responded';
      };

      if (tunnelConfirmedWafStatus === status) {
        return handleConfirmedWaf(buildForcedWaf(`tunnel-http${status}-baseline-ok`));
      }
      if (tunnelHtmlTriaged) return 'fallback';
      tunnelHtmlTriaged = true;

      const baseline = baselineAlreadyBlocked
        ? { verdict: 'tunnel_bad', status, reason: 'waf-learn-baseline-blocked' }
        : await probeTunnelBaseline({ route, activeTargetUrl, method: req.method, ctx, cfg, abort });
      if (baseline.verdict === 'aborted') return 'aborted';
      if (baseline.verdict === 'waf_body') {
        tunnelConfirmedWafStatus = status;
        log(`tunnel http ${status} html triage: baseline probe passed (${baseline.reason}) — classifying as WAF block`);
        return handleConfirmedWaf(buildForcedWaf(`tunnel-http${status}-baseline-ok`));
      }
      if (baseline.verdict === 'tunnel_bad') {
        if (!tunnelRestarted && cfg.tunnel.enabled) {
          tunnelRestarted = true;
          if (tunnel && typeof tunnel.markDegraded === 'function') {
            tunnel.markDegraded(`http-${status}-html`);
          }
          log(`tunnel http ${status} html triage: baseline probe also blocked (${baseline.reason}) — restarting private tunnel and retrying ${ctx.path}`);
          const recovered = await recoverTunnelRoute(`tunnel-html-${status}`, { forceRestart: true });
          if (abort.signal.aborted) return 'aborted';
          if (recovered) {
            ctx.tunnelHtmlRecovered = true;
            wafRecoverAttempts = 0;
            tunnelForced = recovered.kind === 'tunnel';
            return 'continue';
          }
          log(`tunnel http ${status} html triage: tunnel restart failed — returning sanitized response`);
        }
        return 'fallback';
      }
      log(`tunnel http ${status} html triage: inconclusive (${baseline.reason}) — returning sanitized response`);
      return 'fallback';
    };
    const rateLimitedKeyIds = new Set();

    for (;;) {
      if (abort.signal.aborted) return undefined;
      if (cfg.retry.circuitBreakerEnabled !== false) {
        const ready = await waitForCircuitCooldown(abort.signal, ctx);
        if (!ready) return undefined;
      }
      const activeEntry = currentApiEntry();
      if (pacedKeyId !== activeEntry.id) {
        const limiter = pacerForKey(activeEntry.id);
        const waitStartedAt = Date.now();
        const admitted = await limiter.acquire(abort.signal);
        if (!admitted) return undefined;
        if (Date.now() - waitStartedAt > 50) stats.paced += 1;
        pacedKeyId = activeEntry.id;
      }
      headers.authorization = `Bearer ${activeEntry.apiKey}`;
      if (Object.prototype.hasOwnProperty.call(headers, 'x-api-key')) {
        headers['x-api-key'] = activeEntry.apiKey;
      }
      ctx.apiKeyPriority = activeEntry.priority;
      ctx.apiKeyLabel = activeEntry.label || `#${activeEntry.priority}`;

      const route = await resolveRoute({ forceTunnel: tunnelForced });
      ctx.route = route.kind;
      if (route.kind === 'tunnel') tunnel.touch();

      const dynamicTunnelBind = tunnel && typeof tunnel.bindings === 'function' ? tunnel.bindings() : null;
      const tunnelBind = route.kind === 'tunnel'
        ? ((dynamicTunnelBind && dynamicTunnelBind.http && dynamicTunnelBind.http.port)
          ? dynamicTunnelBind.http
          : transport.parseBind(cfg.tunnel.httpBind, '127.0.0.1'))
        : null;
      const stallCheck = route.kind === 'tunnel' && cfg.tunnel.stallCheckMs > 0
        ? {
            intervalMs: cfg.tunnel.stallCheckMs,
            check: async () => {
              if (tunnel && typeof tunnel.isHealthy === 'function' && !tunnel.isHealthy()) return false;
              if (tunnelBind && tunnelBind.port > 0) {
                return transport.waitForPort(tunnelBind.host, tunnelBind.port, { timeoutMs: 800, intervalMs: 200 });
              }
              return true;
            },
          }
        : null;

      const attemptStartedAt = Date.now();
      let upstream;
      try {
        upstream = await transport.sendUpstream({
          url: activeTargetUrl,
          method: req.method,
          headers,
          body: activeBody.length > 0 ? activeBody : null,
          agent: route.agent,
          timeoutMs: cfg.upstreamTimeoutMs,
          signal: abort.signal,
          stallCheck,
        });
      } catch (error) {
        const code = (error && (error.code || error.message)) || 'unknown';
        const detail = (error && error.message) || '';
        const attemptElapsedMs = Date.now() - attemptStartedAt;
        stats.lastError = `upstream error via ${route.kind}: ${code}${detail && detail !== code ? ` — ${detail}` : ''}`;
        log(stats.lastError);
        if (abort.signal.aborted || code === 'EABORTED') {
          ctx.aborted = true;
          return undefined;
        }
        const isUpstreamHeaderTimeout = code === 'ETIMEDOUT' && /upstream timeout/i.test(detail);
        const isLongSilenceDisconnect = attemptElapsedMs >= emptyStreamSilenceNoRetryMs
          && (code === 'ETIMEDOUT' || code === 'ECONNRESET' || /socket hang up/i.test(detail));
        if (!networkRetried && route.kind !== 'tunnel' && cfg.tunnel.enabled && !isUpstreamHeaderTimeout && !isLongSilenceDisconnect) {
          routeCache = { at: 0, route: null };
          networkRetried = true;
          tunnelForced = true;
          continue;
        }
        let tunnelLiveVerified = true;
        if (route.kind === 'tunnel' && isLongSilenceDisconnect && tunnel && typeof tunnel.probeLive === 'function') {
          try {
            const probeRes = await tunnel.probeLive();
            tunnelLiveVerified = Boolean(probeRes && probeRes.ok);
          } catch {
            tunnelLiveVerified = false;
          }
        }
        if (isUpstreamHeaderTimeout || (isLongSilenceDisconnect && (route.kind !== 'tunnel' || tunnelLiveVerified))) {
          const totalElapsedMs = Date.now() - reqStartedAt;
          ctx.emptyStreamStopLoss = isUpstreamHeaderTimeout
            ? 'upstream_timeout'
            : (route.kind === 'tunnel' ? 'long_silence_tunnel' : 'long_silence_disconnect');
          stats.emptyStreamStopLosses += 1;
          return sendJson(res, 502, jsonError(
            isUpstreamHeaderTimeout ? 'upstream_timeout' : 'upstream_unreachable',
            `⚠️ 智小航：上游经 ${route.kind} 等待 ${Math.round(attemptElapsedMs / 1000)}s 后${isUpstreamHeaderTimeout ? '响应超时' : '静默断开'}（${code}），已止损避免叠加超时或误切隧道，请稍后重试`,
            {
              stop_loss: ctx.emptyStreamStopLoss,
              route: route.kind,
              attempt_ms: attemptElapsedMs,
              elapsed_ms: totalElapsedMs,
              upstream_code: code,
            },
          ), buildExtraResponseHeaders());
        }
        if (route.kind === 'tunnel' && isRecoverableTunnelError(error) && (!tunnelSocketRetried || !tunnelRestarted)) {
          const tunnelUnhealthy = Boolean(tunnel && typeof tunnel.isHealthy === 'function' && !tunnel.isHealthy());
          const needRestart = shouldForceTunnelRestart(error) || tunnelUnhealthy || tunnelSocketRetried;
          if (!needRestart && !tunnelSocketRetried) {
            // Level 1: 端口存活且隧道健康时，优先驱逐陈旧连接池并用新连接快速重试（无需杀进程）
            evictTunnelAgent();
            routeCache = { at: 0, route: null };
            if (cfg.tunnel.directFirst !== false && !recentlyConfirmedOffCampus(cfg)) {
              const nic = currentNic();
              const quickProbe = await transport.probeEndpoint({
                baseUrl: cfg.baseUrl,
                apiKey: primaryProbeApiKey(cfg),
                timeoutMs: Math.min(1_500, cfg.probe.timeoutMs),
                agent: directAgent(nic ? nic.address : null),
              });
              const quickOffCampus = sanitize.looksOffCampus(quickProbe.sample || '', cfg.sanitize);
              if ((quickProbe.ok || quickProbe.serverError) && !quickOffCampus) {
                const fallback = directRoute(nic);
                routeCache = { at: Date.now(), route: fallback };
                tunnelSocketRetried = true;
                stats.tunnelRecoveries += 1;
                tunnelForced = false;
                log(`tunnel error (${code}) — direct route reachable (${quickProbe.status}), falling back to ${fallback.kind}`);
                continue;
              }
            }
            const portAlive = tunnelBind && tunnelBind.port > 0
              ? await transport.waitForPort(tunnelBind.host, tunnelBind.port, { timeoutMs: 600, intervalMs: 150 })
              : false;
            if (portAlive) {
              tunnelSocketRetried = true;
              stats.tunnelRecoveries += 1;
              log(`tunnel connection reset (${code}) — evicted stale socket pool and retrying with fresh socket`);
              tunnelForced = true;
              continue;
            }
          }
          if (!tunnelRestarted) {
            // Level 2: 端口失效、握手/首字节卡死、隧道已降级（如 SHUTDOWN 多端互踢）或新连接仍失败 -> 单飞锁保护下强杀重建隧道
            tunnelSocketRetried = true;
            tunnelRestarted = true;
            if (tunnel && typeof tunnel.markDegraded === 'function' && !tunnelUnhealthy && shouldForceTunnelRestart(error)) {
              tunnel.markDegraded('stalled');
            }
            const recovered = await recoverTunnelRoute(`self-heal-${code}`, { forceRestart: true });
            if (recovered) {
              tunnelForced = recovered.kind === 'tunnel';
              continue;
            }
          }
        }
        const tunnelStatus = tunnel && typeof tunnel.status === 'function' ? tunnel.status() : null;
        const tunnelHint = tunnelStatus && tunnelStatus.hint ? ` ${tunnelStatus.hint}` : '';
        const tuns = detectTunInterfaces();
        const tunHint = tuns.length > 0
          ? `（检测到 TUN 虚拟网卡 ${tuns.map((t) => t.name).join(', ')}，环境变量清理无法绕过驱动层 TUN，建议将 *.nuaa.edu.cn 加入直连规则）`
          : '';
        return sendJson(res, 502, jsonError('upstream_unreachable',
          `⚠️ 智小航：无法连接上游（${code}）。${tunnelHint || '若在校外请检查配置面板的学号/密码，让私有隧道能登录 EasyConnect。'}${tunHint}`));
      }

      const upstreamRes = upstream.res;
      const status = upstreamRes.statusCode || 0;
      ctx.upstreamStatus = status;
      const contentType = String(upstreamRes.headers['content-type'] || '');
      const serverFailure = status >= 500 && status < 600;

      // ---- 额度用尽无状态轮询 / 上游熔断器 / 429 容量冷却（模块 6） ----
      if ((status === 400 || status === 402 || status === 403 || status === 429 || status === 502 || status === 503) && !sanitize.isHtmlContentType(contentType)) {
        const { buffer } = await transport.readBody(upstreamRes, 256 * 1024);
        if (abort.signal.aborted) { ctx.aborted = true; return undefined; }
        const bodyText = buffer.toString('utf8');
        const isGarbage = sanitize.looksOffCampus(bodyText, cfg.sanitize)
          || sanitize.looksLikeHtml(bodyText)
          || (serverFailure && sanitize.looksLikeHtml(sanitize.maybeJsonText(bodyText)));
        if (isGarbage) {
          if (!serverFailure && route.kind === 'tunnel' && (status === 403 || status === 483)) {
            const triaged = await triageTunnelBlockedHtml({ route, status, upstreamHeaders: upstreamRes.headers, rawText: bodyText });
            if (triaged === 'aborted') return undefined;
            if (triaged === 'continue') continue;
            if (triaged === 'responded') return undefined;
          }
          stats.lastError = 'upstream returned garbage/login page';
          if (!serverFailure && route.kind !== 'tunnel' && cfg.tunnel.enabled && !tunnelForced) {
            routeCache = { at: 0, route: null };
            tunnelForced = true;
            networkRetried = true;
            continue;
          }
          return sanitizedResponse(res, { rawText: bodyText, reason: 'garbage', upstreamStatus: status, route: route.kind, headers: upstreamRes.headers });
        }
        // 严格仅当上游明确返回「账号额度/余额用尽」时按优先级切换下一把后端 API Key；
        // 其余任何错误（401 鉴权失败、普通 429 限流、400 参数错、403 无权限、5xx 等）均不切 Key。
        if (retryLib.isQuotaExhausted({ status, bodyText })) {
          const prevEntry = currentApiEntry();
          if (quotaEnabled) {
            quotaManager.markExhausted(prevEntry, { status, reason: 'upstream_quota_exhausted' });
          }
          if (apiKeyIndex + 1 < candidates.length) {
            apiKeyIndex += 1;
            const nextEntry = currentApiEntry();
            attempt429 = 0;
            attemptCircuit = 0;
            emptyRetries = 0;
            stats.apiKeyFailovers += 1;
            ctx.apiKeyFailovers = (ctx.apiKeyFailovers || 0) + 1;
            ctx.apiKeyPriority = nextEntry.priority;
            ctx.apiKeyLabel = nextEntry.label || `#${nextEntry.priority}`;
            log(`api pool: ${apiEntryDisplay(prevEntry)} quota exhausted (HTTP ${status}) -> switching to ${apiEntryDisplay(nextEntry)} (${apiKeyIndex + 1}/${candidates.length})`);
            continue;
          }
          stats.apiPoolExhausted += 1;
          ctx.apiPoolExhausted = true;
          stats.lastError = `api pool exhausted: all ${candidates.length} API key(s) returned quota exhausted (HTTP ${status})`;
          log(stats.lastError);
          return forwardBuffered(res, status, upstreamRes.headers, buffer, buildExtraResponseHeaders());
        }
        if ((status === 400 || status === 429 || status === 502 || status === 503) && cfg.retry.circuitBreakerEnabled !== false) {
          const circuit = retryLib.parseCircuitSignal({ status, headers: upstreamRes.headers, bodyText });
          if (circuit && circuit.isCircuit) {
            const fallbackMs = Math.max(5_000, cfg.retry.hintlessBaseDelayMs || 5_000);
            const waitMs = circuit.waitMs !== undefined ? circuit.waitMs : fallbackMs;
            const actualWaitMs = updateCircuitBreaker(waitMs, {
              code: circuit.code,
              type: circuit.type,
              message: circuit.message,
              paddingMs: cfg.retry.circuitPaddingMs,
              maxDelayMs: cfg.retry.maxDelayMs,
            });
            stats.lastError = `upstream circuit open (HTTP ${status}, ${circuit.code || circuit.type}): cooldown ${Math.ceil(actualWaitMs / 1000)}s`;
            const maxCircuitRetries = Number.isFinite(cfg.retry.circuitMaxRetries) ? cfg.retry.circuitMaxRetries : 1;
            if (attemptCircuit < maxCircuitRetries) {
              attemptCircuit += 1;
              stats.circuitRetries += 1;
              log(`circuit breaker open (HTTP ${status}, ${circuit.code || circuit.type}): shared cooldown ${actualWaitMs}ms — retry ${attemptCircuit}/${maxCircuitRetries}`);
              continue;
            }
            log(`circuit breaker open (HTTP ${status}, ${circuit.code || circuit.type}): retry budget exhausted (${attemptCircuit}/${maxCircuitRetries}) — forwarding upstream error`);
            return forwardBuffered(res, status, upstreamRes.headers, buffer, buildExtraResponseHeaders());
          }
        }
        if (status === 429 || status === 503) {
          const capacity = retryLib.isCapacityFailure({ status, bodyText });
          if (capacity) {
            const hintMs = retryLib.parseRetryAfterMs({ headers: upstreamRes.headers, bodyText });
            const capacityCooldownMs = hintMs !== undefined
              ? Math.max(1_000, Math.min(60_000, hintMs))
              : Math.max(2_000, Math.min(30_000, cfg.retry.hintlessBaseDelayMs || 10_000));
            markCapacityCooldown(capacityCooldownMs, status === 429 ? 'upstream_429' : 'upstream_503_capacity');
            if (status === 429) {
              const activeEntry = currentApiEntry();
              const activePacer = pacerForKey(activeEntry.id);
              if (activePacer && typeof activePacer.markCooldown === 'function') {
                activePacer.markCooldown(capacityCooldownMs, 'upstream_429');
              }
              rateLimitedKeyIds.add(activeEntry.id);
              // 429 非额度限流反馈闭环：开启 overflowOnRpm 时，仅在同一额度层级内切换至未冷却的空闲 Key 立即重试，
              // 严守不跨层级提前动用临时额度；同层无空闲 Key 时回落至原倒计时重试逻辑。
              if (quotaEnabled && selection.overflowOnRpm && candidates.length > 1) {
                const curTier = quotaManager.tierOfKey(activeEntry, { strategy: selection.strategy });
                let nextIdx = -1;
                for (let i = 0; i < candidates.length; i += 1) {
                  if (i === apiKeyIndex) continue;
                  const cand = candidates[i];
                  if (rateLimitedKeyIds.has(cand.id)) continue;
                  if (quotaManager.tierOfKey(cand, { strategy: selection.strategy }) !== curTier) continue;
                  const st = pacerStateForKey(cand.id);
                  if (!st || !st.saturated) {
                    nextIdx = i;
                    break;
                  }
                }
                if (nextIdx >= 0) {
                  const prevEntry = activeEntry;
                  apiKeyIndex = nextIdx;
                  const nextEntry = currentApiEntry();
                  attempt429 = 0;
                  stats.rpmOverflows += 1;
                  ctx.rpmOverflowed = true;
                  ctx.rpmOverflowFrom429 = true;
                  ctx.apiKeyPriority = nextEntry.priority;
                  ctx.apiKeyLabel = nextEntry.label || `#${nextEntry.priority}`;
                  log(`api pool: ${apiEntryDisplay(prevEntry)} upstream 429 cooldown (${capacityCooldownMs}ms) -> same-tier overflow to ${apiEntryDisplay(nextEntry)}`);
                  continue;
                }
              }
            }
            if (hintMs !== undefined || cfg.retry.hintlessBackoff) {
              if (attempt429 < cfg.retry.maxRetries) {
                attempt429 += 1;
                const plan = retryLib.planDelay(attempt429, hintMs, cfg.retry);
                stats.retries429 += 1;
                log(`429 cooldown (${plan.source}): waiting ${plan.delayMs}ms — attempt ${attempt429}/${cfg.retry.maxRetries}`);
                const slept = await retryLib.cancellableDelay(plan.delayMs, abort.signal);
                if (!slept) return undefined;
                continue;
              }
              log(`429 cooldown: retry budget exhausted (${attempt429}/${cfg.retry.maxRetries}) — returning upstream error`);
            }
          }
        }
        if (retryLib.parseInputLengthExceeded({ status, bodyText })) {
          stats.lastError = 'upstream HTTP 400: input length exceeded (not retried)';
          log(stats.lastError);
        }
        return forwardBuffered(res, status, upstreamRes.headers, buffer, buildExtraResponseHeaders());
      }
      // ---- 校外 HTML / WAF 拦截 / 乱码屏蔽（模块 5） ----
      if (sanitize.isHtmlContentType(contentType)) {
        const { buffer } = await transport.readBody(upstreamRes, 512 * 1024);
        if (abort.signal.aborted) { ctx.aborted = true; return undefined; }
        const htmlText = buffer.toString('utf8');
        const waf = wafLearn.detectWafBlock({
          status,
          contentType,
          headers: upstreamRes.headers,
          bodyText: htmlText,
          routeKind: route.kind,
          sanitizeConfig: cfg.sanitize,
        });
        let wafBaselineBlocked = false;
        if (waf) {
          if (wafRecoverAttempts < MAX_WAF_RECOVER_ATTEMPTS && req.method === 'POST' && activeBody.length > 0
            && cfg.sanitize.outboundEnabled !== false && cfg.sanitize.wafAutoLearn !== false) {
            wafRecoverAttempts += 1;
            const rec = await tryWafAutoRecover({
              route,
              activeTargetUrl,
              activeBody,
              cfg,
              abort,
              ctx,
              waf,
              method: req.method,
              attempt: wafRecoverAttempts,
            });
            if (rec.recovered) {
              activeBody = rec.body;
              restoreOutboundMarker = restoreOutboundMarker || rec.restoreMarker;
              continue;
            }
            if (rec && rec.result && rec.result.reason === 'baseline_blocked') {
              wafBaselineBlocked = true;
            }
            wafRecoverAttempts = MAX_WAF_RECOVER_ATTEMPTS;
          }
          if (waf.confidence === 'high') {
            ctx.wafBlocked = waf.reason;
            return wafBlockedResponse(res, { waf, upstreamStatus: status, route: route.kind });
          }
        }
        if (!serverFailure && route.kind === 'tunnel' && (status === 403 || status === 483)) {
          const triaged = await triageTunnelBlockedHtml({
            route,
            status,
            upstreamHeaders: upstreamRes.headers,
            rawText: htmlText,
            baselineAlreadyBlocked: wafBaselineBlocked,
          });
          if (triaged === 'aborted') return undefined;
          if (triaged === 'continue') continue;
          if (triaged === 'responded') return undefined;
        }
        stats.lastError = 'upstream returned text/html';
        if (!serverFailure && route.kind !== 'tunnel' && cfg.tunnel.enabled && !tunnelForced) {
          routeCache = { at: 0, route: null };
          tunnelForced = true;
          networkRetried = true;
          continue;
        }
        return sanitizedResponse(res, { rawText: htmlText, reason: 'html', upstreamStatus: status, route: route.kind, headers: upstreamRes.headers });
      }

      // ---- SSE 流 ----
      if (isEventStream(upstreamRes.headers)) {
        const streamExtraHeaders = buildExtraResponseHeaders();
        const onMidStreamError = (errLabel) => {
          ctx.streamError = errLabel || 'stream_error';
        };
        const pump = bridgedToChat
          ? await pumpBridgedStream(upstreamRes, res, abort, {
              stripMarker: restoreOutboundMarker,
              model: requestedModel,
              bridgeReason,
              startedAt: attemptStartedAt,
              onMidStreamError,
            })
          : await pumpStream(upstreamRes, res, abort, {
              stripMarker: restoreOutboundMarker,
              extraHeaders: streamExtraHeaders,
              startedAt: attemptStartedAt,
              onMidStreamError,
            });
        const toStreamDiag = (p, extra = {}) => ({
          ttfbMs: p.firstByteMs,
          ttftMs: p.firstContentMs,
          streamMs: p.durationMs,
          bytes: p.bytes,
          chunks: p.chunks,
          sawReasoning: Boolean(p.sawReasoning),
          sawContent: Boolean(p.sawContent),
          sawToolCall: Boolean(p.sawToolCall),
          ...(p.returnedModel ? { returnedModel: p.returnedModel } : {}),
          ...(p.streamError ? { error: p.streamError } : {}),
          ...extra,
        });
        if (abort.signal.aborted || pump.aborted) {
          ctx.aborted = true;
          ctx.streamDiag = toStreamDiag(pump, { aborted: true });
          return undefined;
        }
        if (!pump.sent) {
          const looksHtml = sanitize.looksLikeHtml(pump.sample) || sanitize.looksOffCampus(pump.sample, cfg.sanitize);
          if (looksHtml) {
            const waf = wafLearn.detectWafBlock({
              status,
              contentType,
              headers: upstreamRes.headers,
              bodyText: pump.sample,
              routeKind: route.kind,
              sanitizeConfig: cfg.sanitize,
            });
            if (waf && waf.confidence === 'high') {
              if (wafRecoverAttempts < MAX_WAF_RECOVER_ATTEMPTS && req.method === 'POST' && activeBody.length > 0
                && cfg.sanitize.outboundEnabled !== false && cfg.sanitize.wafAutoLearn !== false) {
                wafRecoverAttempts += 1;
                const rec = await tryWafAutoRecover({
                  route,
                  activeTargetUrl,
                  activeBody,
                  cfg,
                  abort,
                  ctx,
                  waf,
                  method: req.method,
                  attempt: wafRecoverAttempts,
                });
                if (abort.signal.aborted) { ctx.aborted = true; return undefined; }
                if (rec.recovered) {
                  activeBody = rec.body;
                  restoreOutboundMarker = restoreOutboundMarker || rec.restoreMarker;
                  continue;
                }
                wafRecoverAttempts = MAX_WAF_RECOVER_ATTEMPTS;
              }
              ctx.wafBlocked = waf.reason;
              return wafBlockedResponse(res, { waf, upstreamStatus: status, route: route.kind });
            }
            if (!serverFailure && route.kind === 'tunnel' && (status === 403 || status === 483)) {
              const triaged = await triageTunnelBlockedHtml({ route, status, upstreamHeaders: upstreamRes.headers, rawText: pump.sample });
              if (triaged === 'aborted') return undefined;
              if (triaged === 'continue') continue;
              if (triaged === 'responded') return undefined;
            }
            if (!serverFailure && route.kind !== 'tunnel' && cfg.tunnel.enabled && !tunnelForced) {
              tunnelForced = true;
              networkRetried = true;
              continue;
            }
            return sanitizedResponse(res, { rawText: pump.sample, reason: 'html-stream', upstreamStatus: status, route: route.kind, headers: upstreamRes.headers });
          }
          if (pump.empty) {
            const attemptElapsedMs = Date.now() - attemptStartedAt;
            const totalElapsedMs = Date.now() - reqStartedAt;
            const longSilence = attemptElapsedMs >= emptyStreamSilenceNoRetryMs;
            const budgetExhausted = totalElapsedMs >= emptyStreamMaxElapsedMs;
            if (!longSilence && !budgetExhausted && emptyRetries < cfg.retry.emptyStreamRetries) {
              emptyRetries += 1;
              ctx.emptyRetries = emptyRetries;
              stats.emptyStreamRetries += 1;
              log(`empty stream detected on ${route.kind} (${attemptElapsedMs}ms, ${pump.bytes}B) — retrying (${emptyRetries}/${cfg.retry.emptyStreamRetries})`);
              const slept = await retryLib.cancellableDelay(Math.min(3000, cfg.retry.minDelayMs), abort.signal);
              if (!slept || abort.signal.aborted) {
                ctx.aborted = true;
                return undefined;
              }
              continue;
            }
            const stopReason = longSilence
              ? 'long_silence'
              : (budgetExhausted ? 'elapsed_budget' : 'retries_exhausted');
            if (longSilence || budgetExhausted) {
              ctx.emptyStreamStopLoss = stopReason;
              stats.emptyStreamStopLosses += 1;
            }
            ctx.streamDiag = toStreamDiag(pump, {
              empty: true,
              ...(longSilence || budgetExhausted ? { stopLoss: stopReason } : {}),
            });
            stats.lastError = `empty stream on ${route.kind} (${stopReason}, attempt=${attemptElapsedMs}ms, total=${totalElapsedMs}ms, bytes=${pump.bytes})`;
            log(stats.lastError);
            const errMsg = longSilence
              ? `⚠️ 智小航：上游流静默等待 ${Math.round(attemptElapsedMs / 1000)}s 后返回空响应（${pump.bytes}B），已止损避免叠加超时或误切隧道，请稍后重试`
              : (budgetExhausted
                ? `⚠️ 智小航：上游连续返回空响应流且累计已耗时 ${Math.round(totalElapsedMs / 1000)}s，已止损返回错误，请稍后重试`
                : '⚠️ 智小航：上游返回了空响应流（可能处于冷却或上游异常），已重试仍为空，请稍后再试');
            const activeEntryForCooldown = currentApiEntry();
            const activePacerSnap = activeEntryForCooldown ? pacerStateForKey(activeEntryForCooldown.id) : null;
            const cooldownRemainMs = capacityCooldownRemainingMs(activePacerSnap && activePacerSnap.cooldownRemainingMs);
            if (!pump.sent && cooldownRemainMs > 0) {
              const retryAfterSeconds = Math.max(1, Math.ceil(cooldownRemainMs / 1000));
              stats.emptyStream429 += 1;
              const cooldownMsg = `⚠️ 智小航：上游正处于容量冷却期（剩余约 ${retryAfterSeconds}s）并返回空响应流，已按 429 限流语义返回 Retry-After，请 ${retryAfterSeconds}s 后重试`;
              return sendJson(res, 429, jsonError('upstream_capacity_cooldown', cooldownMsg, {
                reason: 'empty_stream_during_cooldown',
                retry_after_seconds: retryAfterSeconds,
                cooldown_remaining_ms: cooldownRemainMs,
                retry_after_source: capacityCooldown.reason || (circuitState.code || 'upstream_429'),
                stop_loss: stopReason,
                route: route.kind,
                attempt_ms: attemptElapsedMs,
                elapsed_ms: totalElapsedMs,
                bytes: pump.bytes,
                retries: emptyRetries,
              }), {
                'retry-after': String(retryAfterSeconds),
                ...(streamExtraHeaders || {}),
              });
            }
            return sendJson(res, 502, jsonError('empty_stream', errMsg, {
              stop_loss: stopReason,
              route: route.kind,
              attempt_ms: attemptElapsedMs,
              elapsed_ms: totalElapsedMs,
              bytes: pump.bytes,
              retries: emptyRetries,
            }), streamExtraHeaders);
          }
        }
        ctx.streamDiag = toStreamDiag(pump);
        if (pump.streamError) ctx.streamError = pump.streamError;
        if (pump.returnedModel && !ctx.model) ctx.model = pump.returnedModel;
        lastApiKeyUsed = {
          id: activeEntry.id,
          label: activeEntry.label || '',
          priority: activeEntry.priority,
          totalKeys: activeKeys.length,
          failovers: ctx.apiKeyFailovers || 0,
          at: new Date().toISOString(),
        };
        if (stats.started && quotaEnabled && activeKeys.length > 1 && req.method === 'POST' && (!cfg.quota || cfg.quota.autoRefresh !== false)) {
          quotaManager.triggerBackgroundRefresh(activeKeys);
        }
        return undefined;
      }

      // ---- 普通 JSON / 文本：先读完再判断是否乱码 ----
      const { buffer } = await transport.readBody(upstreamRes);
      if (abort.signal.aborted) { ctx.aborted = true; return undefined; }
      let outBuffer = buffer;
      let text = buffer.toString('utf8');
      if (restoreOutboundMarker && !serverFailure) {
        const restored = sanitize.stripOutboundMarker(text);
        if (restored !== text) {
          text = restored;
          outBuffer = Buffer.from(restored, 'utf8');
        }
      }
      const garbage = sanitize.looksOffCampus(text, cfg.sanitize) || sanitize.looksLikeHtml(text)
        || (serverFailure && sanitize.looksLikeHtml(sanitize.maybeJsonText(text)));
      if (garbage) {
        const waf = wafLearn.detectWafBlock({
          status,
          contentType,
          headers: upstreamRes.headers,
          bodyText: text,
          routeKind: route.kind,
          sanitizeConfig: cfg.sanitize,
        });
        if (waf && waf.confidence === 'high') {
          if (wafRecoverAttempts < MAX_WAF_RECOVER_ATTEMPTS && req.method === 'POST' && activeBody.length > 0
            && cfg.sanitize.outboundEnabled !== false && cfg.sanitize.wafAutoLearn !== false) {
            wafRecoverAttempts += 1;
            const rec = await tryWafAutoRecover({
              route,
              activeTargetUrl,
              activeBody,
              cfg,
              abort,
              ctx,
              waf,
              method: req.method,
              attempt: wafRecoverAttempts,
            });
            if (rec.recovered) {
              activeBody = rec.body;
              restoreOutboundMarker = restoreOutboundMarker || rec.restoreMarker;
              continue;
            }
            wafRecoverAttempts = MAX_WAF_RECOVER_ATTEMPTS;
          }
          ctx.wafBlocked = waf.reason;
          return wafBlockedResponse(res, { waf, upstreamStatus: status, route: route.kind });
        }
        if (!serverFailure && route.kind === 'tunnel' && (status === 403 || status === 483)) {
          const triaged = await triageTunnelBlockedHtml({ route, status, upstreamHeaders: upstreamRes.headers, rawText: text });
          if (triaged === 'aborted') return undefined;
          if (triaged === 'continue') continue;
          if (triaged === 'responded') return undefined;
        }
        stats.lastError = 'upstream returned garbage/login page';
        if (!serverFailure && route.kind !== 'tunnel' && cfg.tunnel.enabled && !tunnelForced) {
          routeCache = { at: 0, route: null };
          tunnelForced = true;
          networkRetried = true;
          continue;
        }
        return sanitizedResponse(res, { rawText: text, reason: 'garbage', upstreamStatus: status, route: route.kind, headers: upstreamRes.headers });
      }
      if (isResponsesPost && !bridgedToChat && !bridgeFallbackAttempted && parsedResponsesReq
        && responsesCompat.isNoRouteResponse(status, text)) {
        bridgeFallbackAttempted = true;
        markModelNoResponsesRoute(requestedModel);
        if (activateResponsesBridge('fallback_404', status)) {
          log(`upstream HTTP ${status} no_route on /v1/responses for model=${requestedModel || 'unknown'} — auto-falling back to /v1/chat/completions`);
          continue;
        }
      }
      const isModelsPath = req.method === 'GET'
        && (pathname === '/v1/models' || pathname === '/v1/models/');
      if (status === 200 && isModelsPath) {
        updateModelCapabilitiesFromModelsPayload(text);
        const enriched = enrichModelsListPayload(text);
        if (enriched !== text) {
          outBuffer = Buffer.from(enriched, 'utf8');
        }
      }
      if (status >= 200 && status < 300) {
        lastApiKeyUsed = {
          id: activeEntry.id,
          label: activeEntry.label || '',
          priority: activeEntry.priority,
          totalKeys: activeKeys.length,
          failovers: ctx.apiKeyFailovers || 0,
          at: new Date().toISOString(),
        };
        if (stats.started && quotaEnabled && activeKeys.length > 1 && req.method === 'POST' && (!cfg.quota || cfg.quota.autoRefresh !== false)) {
          quotaManager.triggerBackgroundRefresh(activeKeys);
        }
      }
      const responseExtraHeaders = buildExtraResponseHeaders();
      if (bridgedToChat) {
        const bridgeHeaders = {
          ...(responseExtraHeaders || {}),
          'x-zxh-protocol-bridge': 'responses->chat',
          'x-zxh-bridge-reason': bridgeReason || 'compat',
        };
        if (status >= 200 && status < 300) {
          const converted = responsesCompat.convertChatResponseToResponses(text, requestedModel);
          if (converted) {
            outBuffer = Buffer.from(typeof converted === 'string' ? converted : JSON.stringify(converted), 'utf8');
            return forwardBuffered(res, status, { 'content-type': 'application/json; charset=utf-8' }, outBuffer, bridgeHeaders);
          }
        }
        return forwardBuffered(res, status, upstreamRes.headers, outBuffer, bridgeHeaders);
      }
      return forwardBuffered(res, status, upstreamRes.headers, outBuffer, responseExtraHeaders);
    }
  }

  function buildEndpointsSnapshot(cfg = config()) {
    const switches = resolveEndpointSwitches(cfg);
    const list = [];
    if (switches.sequentialEndpointEnabled) {
      const singlePort = singleListenPort || cfg.gatewayPort || 41900;
      const singleListening = Boolean(server && stats.started);
      list.push({
        mode: 'single',
        kind: 'sequential',
        slotIndex: 0,
        slotNumber: 0,
        port: singlePort,
        portValid: true,
        listening: singleListening,
        state: singleListening ? 'listening' : (singleBindError ? 'bind_error' : 'stopped'),
        error: singleListening ? '' : (singleBindError || ''),
        id: '__pool__',
        label: '顺序端点（多号轮询池）',
        maskedKey: '',
        enabled: true,
        baseUrl: `http://127.0.0.1:${singlePort}/v1`,
      });
    }
    if (switches.concurrentEndpointEnabled) {
      const slots = getMultiEndpointSlots(cfg);
      const reportBySlot = new Map(multiEndpointReport.map((item) => [item.slotIndex, item]));
      for (const slot of slots) {
        const live = multiServers.get(slot.port);
        const liveMatch = Boolean(live && live.slotIndex === slot.slotIndex);
        const rep = reportBySlot.get(slot.slotIndex);
        let state = 'stopped';
        let error = '';
        if (liveMatch) {
          state = 'listening';
        } else if (!slot.enabled) {
          state = 'disabled';
        } else if (!slot.apiKey) {
          state = 'no_key';
        } else if (!slot.portValid) {
          state = 'port_invalid';
          error = '映射端口超出 65535';
        } else if (rep && rep.error) {
          state = 'bind_error';
          error = rep.error;
        }
        list.push({
          mode: 'multi',
          kind: 'concurrent',
          slotIndex: slot.slotIndex,
          slotNumber: slot.slotNumber,
          port: slot.port,
          portValid: slot.portValid,
          listening: liveMatch,
          state,
          error,
          id: slot.id,
          label: slot.label || `账号 #${slot.slotNumber}`,
          maskedKey: maskApiKey(slot.apiKey),
          enabled: slot.enabled,
          baseUrl: `http://127.0.0.1:${slot.port}/v1`,
          rateLimit: pacerStateForKey(slot.id),
        });
      }
    }
    return list;
  }

  function statusSnapshot() {
    const cfg = config();
    const nic = currentNic();
    const activeKeys = getActiveApiKeys(cfg);
    const switches = resolveEndpointSwitches(cfg);
    const endpointMode = switches.endpointMode;
    const endpoints = buildEndpointsSnapshot(cfg);
    const listeningPorts = endpoints.filter((ep) => ep.listening).map((ep) => ep.port);
    const primaryPort = (server && stats.started && singleListenPort) ? singleListenPort : null;
    const primaryOrFirstPort = primaryPort || listeningPorts[0] || null;
    return {
      plugin: 'local.zhixiaohang-guard',
      listening: stats.started && (listeningPorts.length > 0 || (switches.concurrentEndpointEnabled && !switches.sequentialEndpointEnabled && activeListenMode === 'multi')),
      port: primaryOrFirstPort,
      primaryPort,
      ports: listeningPorts,
      configuredPort: cfg.gatewayPort,
      sequentialEndpointEnabled: switches.sequentialEndpointEnabled,
      concurrentEndpointEnabled: switches.concurrentEndpointEnabled,
      endpointMode,
      activeListenMode,
      endpoints,
      baseUrl: cfg.baseUrl,
      apiKeyPresent: activeKeys.length > 0,
      credentialsPresent: Boolean(cfg.studentId && cfg.password),
      directFirst: cfg.tunnel.directFirst !== false,
      apiPool: {
        total: Array.isArray(cfg.apiKeys) ? cfg.apiKeys.length : (activeKeys.length),
        active: activeKeys.length,
        strategy: cfg.quota && cfg.quota.strategy === 'priority' ? 'priority' : 'daily_first',
        autoPriorityByReset: Boolean(cfg.quota && cfg.quota.autoPriorityByReset),
        autoPriorityByResetEffective: switches.sequentialEndpointEnabled && Boolean(cfg.quota && cfg.quota.autoPriorityByReset),
        overflowOnRpm: Boolean(cfg.quota && cfg.quota.overflowOnRpm),
        overflowOnRpmEffective: switches.sequentialEndpointEnabled && Boolean(cfg.quota && cfg.quota.overflowOnRpm),
        failovers: stats.apiKeyFailovers,
        exhausted: stats.apiPoolExhausted,
        rpmOverflows: stats.rpmOverflows,
        lastUsed: lastApiKeyUsed,
      },
      rateLimit: aggregateRateLimit(activeKeys),
      quota: quotaSnapshot(),
      sanitize: {
        enabled: cfg.sanitize.enabled,
        notice: cfg.sanitize.notice,
        outboundEnabled: cfg.sanitize.outboundEnabled !== false,
        outboundKeywords: cfg.sanitize.outboundKeywords || [],
        wafAutoLearn: cfg.sanitize.wafAutoLearn !== false,
        wafLearnedCount: wafRuleStore.size(),
        wafLearnedRules: wafRuleStore.list().slice(0, 20),
        maxInputTokens: cfg.sanitize.maxInputTokens || 0,
      },
      retry: cfg.retry,
      circuitBreaker: {
        enabled: cfg.retry.circuitBreakerEnabled !== false,
        open: circuitState.blockedUntilMs > Date.now(),
        remainingMs: Math.max(0, circuitState.blockedUntilMs - Date.now()),
        blockedUntil: circuitState.blockedUntilMs > Date.now() ? new Date(circuitState.blockedUntilMs).toISOString() : null,
        code: circuitState.code || null,
        type: circuitState.type || null,
      },
      counters: {
        requests: stats.requests,
        paced: stats.paced,
        sanitized: stats.sanitized,
        outboundRewrites: stats.outboundRewrites,
        wafBlocked: stats.wafBlocked,
        wafAutoRecovered: stats.wafAutoRecovered,
        retries429: stats.retries429,
        circuitWaits: stats.circuitWaits,
        circuitRetries: stats.circuitRetries,
        inputTooLongBlocked: stats.inputTooLongBlocked,
        emptyStreamRetries: stats.emptyStreamRetries,
        emptyStreamStopLosses: stats.emptyStreamStopLosses,
        emptyStream429: stats.emptyStream429,
        capacityCooldownMs: capacityCooldownRemainingMs(),
        tunnelRecoveries: stats.tunnelRecoveries,
        responsesBridged: stats.responsesBridged,
        responsesFallbacks: stats.responsesFallbacks,
        apiKeyFailovers: stats.apiKeyFailovers,
        apiPoolExhausted: stats.apiPoolExhausted,
        rpmOverflows: stats.rpmOverflows,
        routes: stats.routes,
      },
      protocolBridge: {
        discoveredModels: modelCompatMap.size,
        chatOnlyModels: Array.from(modelCompatMap.values())
          .filter((m) => m.responses === false && m.chat !== false)
          .map((m) => m.id),
        fallbackModels: Array.from(modelCompatMap.values())
          .filter((m) => m.source === 'fallback_404' && (Date.now() - m.updatedAt) <= modelCompatTtlMs)
          .map((m) => m.id),
        bridgedModels: Array.from(bridgedModels.values()),
        lastBridge,
      },
      vpnInterface: nic ? { name: nic.name, address: nic.address, reason: nic.reason } : null,
      tunInterfaces: detectTunInterfaces(),
      tunnel: tunnel ? tunnel.status() : null,
      lastProbe: stats.lastProbe,
      lastRoute: stats.lastRoute,
      lastRequest,
      recentRequests: recentRequests.slice(),
      lastError: stats.lastError,
      configWarnings: cfg.warnings || [],
    };
  }

  function isControlRequestPath(rawPath) {
    const p = String(rawPath || '').split('?')[0];
    return p === '/'
      || p === '/health'
      || p === '/healthz'
      || p === '/status'
      || p.startsWith('/health/')
      || p === '/quota'
      || p === '/v1/quota'
      || p === '/proxy.pac'
      || p === '/vpn'
      || p.startsWith('/vpn/')
      || p === '/api/v2'
      || p.startsWith('/api/v2/');
  }

  function handle(req, res, endpointCtx = null) {
    const rawPath = String(req.url || '');
    const skipRecord = String(req.method || '').toUpperCase() === 'OPTIONS' || isControlRequestPath(rawPath);
    if (!skipRecord) stats.requests += 1;
    const ctx = { at: new Date().toISOString(), path: rawPath, startedAt: Date.now(), route: '', upstreamStatus: 0, aborted: false };
    let responseFinished = false;
    res.on('finish', () => {
      responseFinished = true;
      ctx.aborted = false;
    });
    res.on('close', () => {
      if (!responseFinished && !res.writableEnded && !res.writableFinished && !ctx.streamError) {
        ctx.aborted = true;
      }
    });
    void Promise.resolve()
      .then(() => handleExchange(req, res, ctx, endpointCtx))
      .catch((error) => {
        if (ctx.aborted || (error && error.code === 'EABORTED')) {
          ctx.aborted = true;
          return;
        }
        stats.lastError = (error && error.message) || 'unknown error';
        log(`gateway handler failed: ${stats.lastError}`);
        if (error && error.code === 'EBODYTOOLARGE') {
          try { sendJson(res, 413, jsonError('payload_too_large', error.message)); } catch { /* ignore */ }
          return;
        }
        try { sendJson(res, 500, jsonError('gateway_error', `智小航网关内部错误：${stats.lastError}`)); } catch { /* ignore */ }
      })
      .finally(() => {
        if (skipRecord) return;
        ctx.ms = Date.now() - ctx.startedAt;
        delete ctx.startedAt;
        recordRequest(ctx);
      });
  }

  function closeHttpServer(srv) {
    return new Promise((resolve) => {
      if (!srv) { resolve(); return; }
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const timer = setTimeout(done, 1500);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        srv.close(() => { clearTimeout(timer); done(); });
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      } catch {
        clearTimeout(timer);
        done();
      }
    });
  }

  function bindServerOnPort(port, handler) {
    return new Promise((resolve, reject) => {
      const local = http.createServer(handler);
      local.once('error', (error) => {
        reject(error);
      });
      local.listen(port, '127.0.0.1', () => {
        local.removeAllListeners('error');
        local.on('error', (error) => log(`gateway server error (:${port}): ${error && error.message}`));
        resolve(local);
      });
    });
  }

  async function closeSingleServer() {
    if (!server) {
      singleListenPort = null;
      singleBindError = '';
      return;
    }
    const prev = server;
    server = null;
    singleListenPort = null;
    singleBindError = '';
    await closeHttpServer(prev);
  }

  async function closeMultiServers() {
    if (multiServers.size === 0) return;
    const entries = Array.from(multiServers.values());
    multiServers.clear();
    await Promise.all(entries.map((entry) => closeHttpServer(entry.server)));
  }

  function bindSingleCandidates(ports) {
    return new Promise((resolve, reject) => {
      const candidates = Array.isArray(ports) ? ports : [ports];
      const attempt = (index) => {
        if (index >= candidates.length) { reject(new Error('no candidate port could be bound')); return; }
        const local = http.createServer((req, res) => handle(req, res, { mode: 'single' }));
        local.once('error', (error) => {
          if (error && error.code === 'EADDRINUSE') { attempt(index + 1); return; }
          reject(error);
        });
        local.listen(candidates[index], '127.0.0.1', () => {
          local.removeAllListeners('error');
          local.on('error', (error) => log(`gateway server error: ${error && error.message}`));
          server = local;
          singleListenPort = local.address().port;
          singleBindError = '';
          resolve(singleListenPort);
        });
      };
      attempt(0);
    });
  }

  function listen(ports) {
    return bindSingleCandidates(ports).then((boundPort) => {
      activeListenMode = 'single';
      stats.started = true;
      stats.port = boundPort;
      log(`gateway listening on 127.0.0.1:${boundPort}`);
      return boundPort;
    });
  }

  /**
   * 按当前配置（顺序端点 / 并发端点独立开关，可单开或同时开启）启动或热协调监听端口：
   * - 顺序端点开启：监听主端口 gatewayPort（默认 41900；顺延兜底会自动避开并发槽位端口）；
   * - 并发端点开启：按账号槽位固定监听 gatewayPort+1 / +2 / ...（禁用槽位停监听且不串号）；
   * - 同时开启（both）：主端口与各活跃槽位端口并存，热切换不中断隧道与另一侧监听。
   */
  async function reconcileListeners({ fallbackRange = 4 } = {}) {
    const cfg = config();
    const switches = resolveEndpointSwitches(cfg);
    const { sequentialEndpointEnabled, concurrentEndpointEnabled, endpointMode: mode } = switches;
    const base = cfg.gatewayPort || 41900;
    const slots = concurrentEndpointEnabled ? getMultiEndpointSlots(cfg) : [];
    const reservedSlotPorts = new Set(slots.filter((slot) => slot.portValid).map((slot) => slot.port));

    // 1. 先清理不再需要的多端点监听（避免旧槽位占端口）
    if (!concurrentEndpointEnabled) {
      await closeMultiServers();
      multiEndpointReport = [];
    } else {
      const desiredByPort = new Map();
      for (const slot of slots) {
        if (slot.active) desiredByPort.set(slot.port, slot);
      }
      const toClose = [];
      for (const [port, entry] of multiServers.entries()) {
        const desired = desiredByPort.get(port);
        if (!desired || desired.slotIndex !== entry.slotIndex || desired.id !== entry.id) {
          multiServers.delete(port);
          toClose.push(closeHttpServer(entry.server));
        }
      }
      if (toClose.length > 0) await Promise.all(toClose);
    }

    // 2. 协调顺序端点（主端口）
    if (!sequentialEndpointEnabled) {
      await closeSingleServer();
    } else {
      const keepExistingSingle = Boolean(server && singleListenPort === base && !reservedSlotPorts.has(singleListenPort));
      if (!keepExistingSingle) {
        await closeSingleServer();
        const candidates = [];
        if (!reservedSlotPorts.has(base) && base <= 65535) candidates.push(base);
        for (let p = base + 1; p <= 65535 && candidates.length < fallbackRange + 1; p += 1) {
          if (!reservedSlotPorts.has(p)) candidates.push(p);
        }
        try {
          const boundPort = await bindSingleCandidates(candidates.length > 0 ? candidates : [base]);
          log(`gateway sequential endpoint listening on 127.0.0.1:${boundPort}`);
        } catch (error) {
          singleBindError = String((error && error.message) || error || '监听失败');
          if (!concurrentEndpointEnabled) throw error;
          log(`gateway sequential endpoint bind failed (base=${base}): ${singleBindError}`);
        }
      }
    }

    // 3. 协调并发端点（账号槽位端口）
    const multiListeningPorts = [];
    if (concurrentEndpointEnabled) {
      const report = [];
      for (const slot of slots) {
        if (!slot.enabled) {
          report.push({ slotIndex: slot.slotIndex, port: slot.port, state: 'disabled', error: '' });
          continue;
        }
        if (!slot.apiKey) {
          report.push({ slotIndex: slot.slotIndex, port: slot.port, state: 'no_key', error: '' });
          continue;
        }
        if (!slot.portValid) {
          report.push({ slotIndex: slot.slotIndex, port: slot.port, state: 'port_invalid', error: '映射端口超出 65535' });
          continue;
        }
        const existing = multiServers.get(slot.port);
        if (existing && existing.slotIndex === slot.slotIndex && existing.id === slot.id) {
          existing.label = slot.label;
          existing.lockedAccount = slot;
          multiListeningPorts.push(slot.port);
          report.push({ slotIndex: slot.slotIndex, port: slot.port, state: 'listening', error: '' });
          continue;
        }
        try {
          const endpointCtx = {
            mode: 'multi',
            slotIndex: slot.slotIndex,
            slotNumber: slot.slotNumber,
            port: slot.port,
            lockedAccount: slot,
          };
          const srv = await bindServerOnPort(slot.port, (req, res) => handle(req, res, endpointCtx));
          multiServers.set(slot.port, {
            server: srv,
            slotIndex: slot.slotIndex,
            slotNumber: slot.slotNumber,
            port: slot.port,
            id: slot.id,
            label: slot.label,
            lockedAccount: slot,
          });
          multiListeningPorts.push(slot.port);
          report.push({ slotIndex: slot.slotIndex, port: slot.port, state: 'listening', error: '' });
          log(`gateway concurrent endpoint listening on 127.0.0.1:${slot.port} (slot #${slot.slotNumber} ${slot.label || slot.id})`);
        } catch (error) {
          const errMsg = error && error.code === 'EADDRINUSE'
            ? `端口 ${slot.port} 已被占用`
            : String((error && error.message) || error || '监听失败');
          log(`gateway concurrent endpoint bind failed on 127.0.0.1:${slot.port} (slot #${slot.slotNumber}): ${errMsg}`);
          report.push({ slotIndex: slot.slotIndex, port: slot.port, state: 'bind_error', error: errMsg });
        }
      }
      multiEndpointReport = report;
    }

    activeListenMode = mode;
    stats.started = true;
    const endpoints = buildEndpointsSnapshot(cfg);
    const allListeningPorts = endpoints.filter((ep) => ep.listening).map((ep) => ep.port);
    stats.port = (server && singleListenPort) ? singleListenPort : (allListeningPorts[0] || null);

    if (mode === 'both') {
      log(`gateway dual endpoints active: sequential=${singleListenPort || 'failed'} · concurrent=[${multiListeningPorts.join(', ')}]`);
    } else if (mode === 'multi') {
      if (multiListeningPorts.length > 0) {
        log(`gateway concurrent-only active: ports=[${multiListeningPorts.join(', ')}] (primary port ${cfg.gatewayPort} closed)`);
      } else {
        log(`gateway concurrent-only active with 0 listening ports (primary port ${cfg.gatewayPort} closed)`);
      }
    }
    return {
      mode,
      sequentialEndpointEnabled,
      concurrentEndpointEnabled,
      port: stats.port,
      primaryPort: singleListenPort,
      ports: allListeningPorts,
      endpoints,
    };
  }

  function close() {
    try { lifecycleAbort.abort(); } catch { /* ignore */ }
    lifecycleAbort = new AbortController();
    quotaManager.clear();
    if (server) {
      try {
        server.close();
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch { /* ignore */ }
      server = null;
    }
    singleListenPort = null;
    singleBindError = '';
    for (const entry of multiServers.values()) {
      try {
        entry.server.close();
        if (typeof entry.server.closeAllConnections === 'function') entry.server.closeAllConnections();
      } catch { /* ignore */ }
    }
    multiServers.clear();
    multiEndpointReport = [];
    stats.started = false;
    stats.port = null;
    resetAgents();
  }

  return {
    listen,
    listenConfigured: reconcileListeners,
    reconcileListeners,
    close,
    statusSnapshot,
    quotaSnapshot,
    refreshQuota: (opts) => quotaManager.refreshAll(opts),
    quota: quotaManager,
    handle,
    stats,
    resolveRoute,
    resetAgents,
    pacer: (keyId) => rateLimit(keyId),
    setRouteCache: (value) => { routeCache = value; },
    clearModelCompatCache: () => { modelCompatMap.clear(); bridgedModels.clear(); lastBridge = null; },
    wafRules: wafRuleStore,
    clearWafLearnedRules: () => wafRuleStore.clear(),
  };
}

/**
 * PI-Desktop 0.24.0+ OpenAI /v1/models 发现会直接读取顶层 display_name / context_window / max_output_tokens；
 * 0.25.2（PR #3063）的本地 OpenAI-compatible 引擎动态探测还会读取顶层 max_model_len 与 meta.n_ctx。
 * 智小航上游把元数据嵌套在 model_info 内，且多个模型的 model_info.max_tokens 等于整个上下文窗口；
 * 因此仅安全提升 display_name、上下文窗口（context_window / max_model_len）与显式 max_output_tokens，
 * 保留原 model_info 不变，绝不把 max_tokens 误提升为 max_output_tokens。
 */
function positiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function readContextWindow(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const meta = source.meta && typeof source.meta === 'object' && !Array.isArray(source.meta) ? source.meta : null;
  return positiveFiniteNumber(source.context_window)
    || positiveFiniteNumber(source.context_length)
    || positiveFiniteNumber(source.inputTokenLimit)
    || positiveFiniteNumber(source.contextWindow)
    || positiveFiniteNumber(source.max_model_len)
    || (meta ? positiveFiniteNumber(meta.n_ctx) : null);
}

function enrichModelsListPayload(text) {
  if (typeof text !== 'string' || !text.trim()) return text;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) return text;
  let changed = false;
  const data = parsed.data.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const info = entry.model_info;
    const infoObject = info && typeof info === 'object' && !Array.isArray(info) ? info : null;
    let next = null;
    const ensureClone = () => {
      if (!next) {
        next = { ...entry };
        changed = true;
      }
      return next;
    };

    if (infoObject) {
      const hasTopDisplay = typeof entry.display_name === 'string' && entry.display_name.trim().length > 0;
      if (!hasTopDisplay && typeof infoObject.display_name === 'string' && infoObject.display_name.trim().length > 0) {
        ensureClone().display_name = infoObject.display_name.trim();
      }
    }

    // 顶层与 model_info 内的窗口信息（含 0.25.2 动态探测的 max_model_len / meta.n_ctx）统一解析；
    // 已有有效窗口时补齐顶层 context_window 与 max_model_len，但不覆盖上游已提供的有效值。
    const effectiveWindow = readContextWindow(entry) || readContextWindow(infoObject);
    if (effectiveWindow) {
      if (!positiveFiniteNumber(entry.context_window)) ensureClone().context_window = effectiveWindow;
      if (!positiveFiniteNumber(entry.max_model_len)) ensureClone().max_model_len = effectiveWindow;
    }

    if (infoObject) {
      const hasTopMaxOut = positiveFiniteNumber(entry.max_output_tokens)
        || positiveFiniteNumber(entry.outputTokenLimit);
      if (!hasTopMaxOut) {
        const infoMaxOut = positiveFiniteNumber(infoObject.max_output_tokens)
          || positiveFiniteNumber(infoObject.outputTokenLimit);
        if (infoMaxOut) ensureClone().max_output_tokens = infoMaxOut;
      }
    }

    return next || entry;
  });
  if (!changed) return text;
  return JSON.stringify({ ...parsed, data });
}

module.exports = { createGateway, jsonError, hasContentPayload, isEventStream, enrichModelsListPayload, readContextWindow };