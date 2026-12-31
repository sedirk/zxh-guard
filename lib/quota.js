'use strict';

/**
 * 智小航算力额度管理与智能选 Key 调度器（v1.8.0）：
 *  - 通过 GET ${baseUrl}/me 实时获取每个后端 API Key 的周期额度与临时额度余额（1 CNY = 100 算力值）。
 *  - 内置 TTL 缓存（默认 60s）与按 keyId+指纹 的 singleflight 并发去重，不刷爆上游。
 *  - 自动识别 PostgreSQL 格式的 budget_reset_at，越过重置时刻自动失效缓存并恢复调度。
 *  - 支持两种选 Key 策略：
 *      1. daily_first（默认）：优先消耗各账号每日周期额度，周期全部耗尽后再动用临时额度。
 *      2. priority：严格按列表优先级从上到下消耗，仅跳过已确认耗尽的 Key。
 *  - 支持可选的多号 RPM 拥塞分流（overflowOnRpm，默认关闭）：仅在同层级 Key 满 28 RPM 时溢出至空闲 Key。
 *  - 与网关被动 isQuotaExhausted() 兜底联动：运行期撞到余额不足时立即标记冷却，避免后续请求重复撞墙。
 */

const crypto = require('node:crypto');
const transport = require('./transport');
const sanitize = require('./sanitize');
const { getActiveApiKeys, maskApiKey } = require('./config');

const COMPUTE_PER_CNY = 100;
const BALANCE_EPSILON = 1e-6;
const DEFAULT_CACHE_MS = 60_000;
const DEFAULT_ERROR_CACHE_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 6_000;
const VALID_STRATEGIES = new Set(['daily_first', 'priority']);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) || 0) * 10_000) / 10_000;
}

function round6(n) {
  return Math.round((Number(n) || 0) * 1_000_000) / 1_000_000;
}

function parseOptionalPrice(...candidates) {
  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue;
    const n = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(n) && n >= 0) return round4(n);
  }
  return null;
}

function nonNeg(value) {
  const n = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

function keyFingerprint(secret) {
  const s = typeof secret === 'string' ? secret.trim() : '';
  if (!s) return '';
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

function normalizeStrategy(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return VALID_STRATEGIES.has(s) ? s : 'daily_first';
}

/**
 * 解析上游返回的 budget_reset_at（支持 PostgreSQL "2026-12-15 15:56:41.984+00" 与标准 ISO-8601）。
 */
function parseResetAt(raw) {
  if (raw === null || raw === undefined) return { resetAtIso: null, resetAtMs: null, resetAtRaw: null };
  const orig = String(raw).trim();
  if (!orig) return { resetAtIso: null, resetAtMs: null, resetAtRaw: null };
  let s = orig;
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    s = s.replace(/\s+/, 'T');
  }
  if (/[+-]\d{2}$/.test(s)) {
    s = `${s}:00`;
  } else if (/[+-]\d{4}$/.test(s)) {
    s = `${s.slice(0, -2)}:${s.slice(-2)}`;
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return { resetAtIso: null, resetAtMs: null, resetAtRaw: orig };
  return { resetAtIso: new Date(ms).toISOString(), resetAtMs: ms, resetAtRaw: orig };
}

/**
 * 将 /v1/me 原始 JSON 归一化为统一的 CNY + 算力值结构。
 */
function parseMePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasAnyField = (
    raw.budget_max !== undefined
    || raw.budget_spent !== undefined
    || raw.wallet_balance !== undefined
    || raw.total_remaining !== undefined
  );
  if (!hasAnyField) return null;

  const budgetMax = round6(nonNeg(raw.budget_max));
  const budgetSpent = round6(nonNeg(raw.budget_spent));
  const dailyRemaining = round6(Math.max(0, budgetMax - budgetSpent));
  const walletGranted = round6(nonNeg(raw.wallet_granted));
  const walletSpent = round6(nonNeg(raw.wallet_spent));
  const walletBalance = round6(nonNeg(raw.wallet_balance));
  const totalRemaining = raw.total_remaining !== undefined && raw.total_remaining !== null
    ? round6(nonNeg(raw.total_remaining))
    : round6(dailyRemaining + walletBalance);

  const dailyMaxPoints = round2(budgetMax * COMPUTE_PER_CNY);
  const dailySpentPoints = round2(budgetSpent * COMPUTE_PER_CNY);
  const dailyRemainingPoints = round2(dailyRemaining * COMPUTE_PER_CNY);
  const walletGrantedPoints = round2(walletGranted * COMPUTE_PER_CNY);
  const walletSpentPoints = round2(walletSpent * COMPUTE_PER_CNY);
  const walletBalancePoints = round2(walletBalance * COMPUTE_PER_CNY);
  const totalRemainingPoints = round2(totalRemaining * COMPUTE_PER_CNY);

  const dailyRemainingPct = budgetMax > BALANCE_EPSILON
    ? clamp(Math.round((dailyRemaining / budgetMax) * 10000) / 100, 0, 100)
    : 0;

  const hasTotal = totalRemaining > BALANCE_EPSILON;
  const hasDaily = dailyRemaining > BALANCE_EPSILON && hasTotal;
  const hasWallet = walletBalance > BALANCE_EPSILON && hasTotal;
  const exhausted = !hasTotal;

  const { resetAtIso, resetAtMs, resetAtRaw } = parseResetAt(raw.budget_reset_at);

  return {
    currency: typeof raw.billing_currency === 'string' && raw.billing_currency.trim()
      ? raw.billing_currency.trim()
      : 'CNY',
    computePerUnit: COMPUTE_PER_CNY,
    budgetPeriod: typeof raw.budget_period === 'string' && raw.budget_period.trim()
      ? raw.budget_period.trim()
      : 'daily',
    resetAt: resetAtIso,
    resetAtMs,
    resetAtRaw,
    // 原始货币数值（CNY）
    budgetMax,
    budgetSpent,
    dailyRemaining,
    walletGranted,
    walletSpent,
    walletBalance,
    totalRemaining,
    // 换算后的算力值（1 CNY = 100 算力值）
    dailyMaxPoints,
    dailySpentPoints,
    dailyRemainingPoints,
    walletGrantedPoints,
    walletSpentPoints,
    walletBalancePoints,
    totalRemainingPoints,
    dailyRemainingPct,
    hasDaily,
    hasWallet,
    exhausted,
  };
}

/**
 * 计算剩余重置倒计时文本（中文/英文简洁版）。
 */
function formatCountdown(resetAtMs, nowMs = Date.now()) {
  if (!Number.isFinite(resetAtMs)) return '';
  const diffMs = resetAtMs - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMin = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days}天${remH}小时` : `${days}天`;
  }
  if (hours > 0) return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`;
  return `${Math.max(1, mins)}分钟`;
}

function createQuotaManager(options = {}) {
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({});
  const resolveRoute = typeof options.resolveRoute === 'function' ? options.resolveRoute : null;
  const transportMod = options.transport || transport;
  const sanitizeMod = options.sanitize || sanitize;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const customFetchQuota = typeof options.fetchQuota === 'function' ? options.fetchQuota : null;
  const getSignal = typeof options.getSignal === 'function' ? options.getSignal : null;
  const cache = new Map();
  /** @type {Map<string, Promise<object>>} `${keyId}:${fp}` -> inflight promise */
  const inflight = new Map();

  function quotaCfg() {
    const cfg = getConfig() || {};
    const q = (cfg.quota && typeof cfg.quota === 'object') ? cfg.quota : {};
    const rl = (cfg.rateLimit && typeof cfg.rateLimit === 'object') ? cfg.rateLimit : {};
    return {
      enabled: q.enabled !== false,
      strategy: normalizeStrategy(q.strategy),
      autoPriorityByReset: Boolean(q.autoPriorityByReset),
      cacheMs: Number.isFinite(Number(q.cacheMs)) ? Math.max(5_000, Math.round(Number(q.cacheMs))) : DEFAULT_CACHE_MS,
      timeoutMs: Number.isFinite(Number(q.timeoutMs)) ? Math.max(1_000, Math.round(Number(q.timeoutMs))) : DEFAULT_TIMEOUT_MS,
      overflowOnRpm: typeof q.overflowOnRpm === 'boolean'
        ? q.overflowOnRpm
        : Boolean(rl.overflowOnRpm),
    };
  }

  function hasResetPassed(record, nowMs) {
    if (!record || !record.quota || !Number.isFinite(record.quota.resetAtMs)) return false;
    return nowMs >= record.quota.resetAtMs && record.fetchedAt < record.quota.resetAtMs;
  }

  function isRecordFresh(record, fp, nowMs, cacheMs) {
    if (!record || record.keyFingerprint !== fp) return false;
    if (hasResetPassed(record, nowMs)) return false;
    const ttl = record.ok ? cacheMs : Math.min(cacheMs, DEFAULT_ERROR_CACHE_MS);
    return (nowMs - record.fetchedAt) < ttl;
  }

  function isPassivelyExhausted(record, nowMs) {
    if (!record || !record.passiveExhaustedUntil) return false;
    if (hasResetPassed(record, nowMs)) return false;
    return nowMs < record.passiveExhaustedUntil;
  }

  async function defaultFetchQuota(entry, cfg, qcfg) {
    const baseUrl = String(cfg.baseUrl || 'https://token.nuaa.edu.cn/v1').replace(/\/+$/, '');
    const url = `${baseUrl}/me`;
    const headers = {
      authorization: `Bearer ${entry.apiKey}`,
      accept: 'application/json',
      'user-agent': 'zhixiaohang-guard/1.8',
    };
    let lastRouteKind = 'direct';
    const sendOnce = async (forceTunnel, recoverTunnel = false) => {
      let agent = null;
      let routeKind = 'direct';
      if (resolveRoute) {
        const route = await resolveRoute({ forceTunnel, recoverTunnel });
        agent = route ? route.agent : null;
        routeKind = route ? route.kind : 'direct';
      }
      lastRouteKind = routeKind;
      const upstream = await transportMod.sendUpstream({
        url,
        method: 'GET',
        headers,
        body: null,
        agent,
        timeoutMs: qcfg.timeoutMs,
        signal: getSignal ? getSignal() : undefined,
      });
      const status = upstream.res.statusCode || 0;
      const { buffer } = await transportMod.readBody(upstream.res, 128 * 1024);
      const text = buffer.toString('utf8');
      return { status, text, headers: upstream.res.headers || {}, routeKind };
    };

    let res;
    try {
      res = await sendOnce(false, false);
    } catch (err) {
      if (resolveRoute && cfg.tunnel && cfg.tunnel.enabled) {
        res = await sendOnce(true, lastRouteKind === 'tunnel');
      } else {
        throw err;
      }
    }

    const contentType = String(res.headers['content-type'] || '');
    const isGarbage = sanitizeMod.isHtmlContentType(contentType)
      || sanitizeMod.looksLikeHtml(res.text)
      || sanitizeMod.looksOffCampus(res.text, cfg.sanitize);
    if (isGarbage && res.routeKind !== 'tunnel' && resolveRoute && cfg.tunnel && cfg.tunnel.enabled) {
      res = await sendOnce(true, false);
    }

    if (res.status < 200 || res.status >= 300) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(res.text);
        const detail = errJson && (errJson.error && errJson.error.message ? errJson.error.message : errJson.message);
        if (detail) msg = `HTTP ${res.status}: ${String(detail).slice(0, 120)}`;
      } catch { /* ignore */ }
      return { ok: false, status: res.status, error: msg, quota: null };
    }

    let parsedJson;
    try {
      parsedJson = JSON.parse(res.text);
    } catch {
      return { ok: false, status: res.status, error: '上游 /v1/me 返回非 JSON 响应', quota: null };
    }
    const quota = parseMePayload(parsedJson);
    if (!quota) {
      return { ok: false, status: res.status, error: '上游 /v1/me 缺少额度字段', quota: null };
    }
    return { ok: true, status: res.status, error: '', quota };
  }

  /**
   * 查询单个 Key 的额度（支持缓存与 singleflight 去重）。
   */
  async function fetchKey(entry, { force = false } = {}) {
    if (!entry || !entry.id || !entry.apiKey) return null;
    const cfg = getConfig() || {};
    const qcfg = quotaCfg();
    const fp = keyFingerprint(entry.apiKey);
    const nowMs = now();
    const existing = cache.get(entry.id);

    if (!force && isRecordFresh(existing, fp, nowMs, qcfg.cacheMs)) {
      return existing;
    }

    const flightKey = `${entry.id}:${fp}`;
    if (inflight.has(flightKey)) {
      return inflight.get(flightKey);
    }

    const promise = (async () => {
      try {
        const result = customFetchQuota
          ? await customFetchQuota(entry, cfg, qcfg)
          : await defaultFetchQuota(entry, cfg, qcfg);
        const fetchedAt = now();
        const prev = cache.get(entry.id);
        const prevSameKey = prev && prev.keyFingerprint === fp ? prev : null;

        // 判断是否应保留/解除被动耗尽标记：
        // - 显式手动强制刷新（force）总是解除被动耗尽标记，以最新 /v1/me 为准；
        // - 若最新查询显示重置时间已过，或总余额比被动标记时明显回升（充值/重置），也解除；
        // - 否则若仍在被动冷却窗口且余额极低，保留被动冷却，防止极小残余余额反复撞 pre-charge 报错。
        let passiveExhaustedUntil = 0;
        let passiveReason = '';
        if (!force && prevSameKey && prevSameKey.passiveExhaustedUntil > fetchedAt) {
          const resetAdvanced = prevSameKey.quota && prevSameKey.quota.resetAtMs && fetchedAt >= prevSameKey.quota.resetAtMs;
          const prevTotal = prevSameKey.passiveSnapshotTotal;
          const curTotal = result.ok && result.quota ? result.quota.totalRemaining : null;
          const balanceIncreased = Number.isFinite(prevTotal) && Number.isFinite(curTotal) && curTotal > prevTotal + 0.01;
          if (!resetAdvanced && !balanceIncreased) {
            passiveExhaustedUntil = prevSameKey.passiveExhaustedUntil;
            passiveReason = prevSameKey.passiveReason || '';
          }
        }

        const record = {
          keyId: entry.id,
          keyFingerprint: fp,
          ok: Boolean(result && result.ok),
          status: (result && result.status) || 0,
          error: (result && result.error) || '',
          fetchedAt,
          quota: (result && result.ok && result.quota)
            ? result.quota
            : (prevSameKey && prevSameKey.quota && !hasResetPassed(prevSameKey, fetchedAt) ? prevSameKey.quota : null),
          stale: Boolean(!(result && result.ok) && prevSameKey && prevSameKey.quota),
          passiveExhaustedUntil,
          passiveReason,
          passiveSnapshotTotal: prevSameKey ? prevSameKey.passiveSnapshotTotal : null,
        };
        cache.set(entry.id, record);
        return record;
      } catch (err) {
        const fetchedAt = now();
        const prev = cache.get(entry.id);
        const prevSameKey = prev && prev.keyFingerprint === fp ? prev : null;
        const msg = String((err && (err.message || err.code)) || err || 'fetch_failed').slice(0, 160);
        const record = {
          keyId: entry.id,
          keyFingerprint: fp,
          ok: false,
          status: 0,
          error: msg,
          fetchedAt,
          quota: prevSameKey && prevSameKey.quota && !hasResetPassed(prevSameKey, fetchedAt) ? prevSameKey.quota : null,
          stale: Boolean(prevSameKey && prevSameKey.quota),
          passiveExhaustedUntil: (!force && prevSameKey && prevSameKey.passiveExhaustedUntil > fetchedAt) ? prevSameKey.passiveExhaustedUntil : 0,
          passiveReason: prevSameKey ? (prevSameKey.passiveReason || '') : '',
          passiveSnapshotTotal: prevSameKey ? prevSameKey.passiveSnapshotTotal : null,
        };
        cache.set(entry.id, record);
        log(`quota fetch failed for ${entry.label || entry.id}: ${msg}`);
        return record;
      } finally {
        inflight.delete(flightKey);
      }
    })();

    inflight.set(flightKey, promise);
    return promise;
  }

  /**
   * 并发刷新所有启用的 Key（可指定 includeDisabled 刷新面板中所有带密钥的条目）。
   */
  async function refreshAll({ force = false, includeDisabled = false } = {}) {
    const cfg = getConfig() || {};
    const qcfg = quotaCfg();
    const list = includeDisabled
      ? (Array.isArray(cfg.apiKeys) ? cfg.apiKeys.filter((k) => k && k.apiKey) : getActiveApiKeys(cfg))
      : getActiveApiKeys(cfg);
    if (!qcfg.enabled && !force) return snapshot();
    if (list.length === 0) return snapshot();
    await Promise.allSettled(list.map((entry) => fetchKey(entry, { force })));
    return snapshot();
  }

  /**
   * 非阻塞触发后台刷新（仅当有 Key 缺少新鲜缓存时发起，绝不阻塞转发热路径）。
   */
  function triggerBackgroundRefresh(entries) {
    const qcfg = quotaCfg();
    if (!qcfg.enabled) return;
    const list = Array.isArray(entries) ? entries : getActiveApiKeys(getConfig() || {});
    const nowMs = now();
    for (const entry of list) {
      if (!entry || !entry.id || !entry.apiKey) continue;
      const fp = keyFingerprint(entry.apiKey);
      const rec = cache.get(entry.id);
      if (!isRecordFresh(rec, fp, nowMs, qcfg.cacheMs)) {
        void fetchKey(entry, { force: false });
      }
    }
  }

  /**
   * 网关被动兜底联动：当上游对某把 Key 返回明确额度用尽（402/429 quota_exceeded）时调用。
   * 立即标记该 Key 为被动耗尽（防止后续请求反复撞墙），并在后台静默拉取最新 /v1/me 同步 UI。
   */
  function markExhausted(entry, { status = 0, reason = 'upstream_quota_exhausted', refresh = false } = {}) {
    if (!entry || !entry.id || !entry.apiKey) return;
    const qcfg = quotaCfg();
    const fp = keyFingerprint(entry.apiKey);
    const nowMs = now();
    const prev = cache.get(entry.id);
    const prevSame = prev && prev.keyFingerprint === fp ? prev : null;
    const resetAtMs = prevSame && prevSame.quota ? prevSame.quota.resetAtMs : null;
    const defaultUntil = nowMs + Math.max(qcfg.cacheMs, DEFAULT_CACHE_MS);
    const passiveExhaustedUntil = (Number.isFinite(resetAtMs) && resetAtMs > nowMs)
      ? Math.min(resetAtMs, defaultUntil)
      : defaultUntil;
    const prevTotal = prevSame && prevSame.quota ? prevSame.quota.totalRemaining : null;
    const nextQuota = prevSame && prevSame.quota
      ? {
          ...prevSame.quota,
          dailyRemaining: 0,
          dailyRemainingPoints: 0,
          dailyRemainingPct: 0,
          walletBalance: 0,
          walletBalancePoints: 0,
          totalRemaining: 0,
          totalRemainingPoints: 0,
          hasDaily: false,
          hasWallet: false,
          exhausted: true,
        }
      : null;

    cache.set(entry.id, {
      keyId: entry.id,
      keyFingerprint: fp,
      ok: prevSame ? prevSame.ok : false,
      status: status || (prevSame ? prevSame.status : 0),
      error: prevSame ? prevSame.error : '',
      fetchedAt: prevSame ? prevSame.fetchedAt : nowMs,
      quota: nextQuota,
      stale: false,
      passiveExhaustedUntil,
      passiveReason: String(reason || 'upstream_quota_exhausted'),
      passiveSnapshotTotal: prevTotal,
    });

    if (refresh && qcfg.enabled) {
      void fetchKey(entry, { force: false });
    }
  }

  /**
   * 分类单把 Key 的调度状态：
   *  - 'daily': 有每日周期余量（daily_first 第一梯队）
   *  - 'unknown': 尚未拉取或已越过重置时间（乐观视为可能有周期余量）
   *  - 'wallet_only': 每日周期已耗尽，但还有临时额度（daily_first 最后动用）
   *  - 'exhausted': 已确认无可用额度（主动跳过）
   */
  function classifyKey(entry, nowMs = now()) {
    if (!entry || !entry.id || !entry.apiKey) return { state: 'unknown', record: null };
    const fp = keyFingerprint(entry.apiKey);
    const rec = cache.get(entry.id);
    if (!rec || rec.keyFingerprint !== fp) return { state: 'unknown', record: null };
    if (isPassivelyExhausted(rec, nowMs)) return { state: 'exhausted', record: rec, reason: 'passive_exhausted' };
    if (hasResetPassed(rec, nowMs)) return { state: 'unknown', record: rec, reason: 'reset_passed' };
    if (!rec.quota) return { state: 'unknown', record: rec };
    if (rec.quota.exhausted) return { state: 'exhausted', record: rec, reason: 'quota_zero' };
    if (rec.quota.hasDaily) return { state: 'daily', record: rec };
    if (rec.quota.hasWallet) return { state: 'wallet_only', record: rec };
    return { state: 'unknown', record: rec };
  }

  /**
   * 计算按周期重置剩余时间自动编排时的排序键（越小越优先）。
   * 仅对当前具备周期余量（state === 'daily'）且具备未来重置时间戳的账号返回有限值；
   * 未查询、已过重置点、无重置时间或仅剩临时额度的账号返回 Infinity，回落到冻结的手动顺序。
   */
  function computeResetSortKey(cls, nowMs) {
    if (!cls || cls.state !== 'daily' || !cls.record || !cls.record.quota) return Infinity;
    const ms = cls.record.quota.resetAtMs;
    return (Number.isFinite(ms) && ms > nowMs) ? ms : Infinity;
  }

  function tierForState(state, strategy) {
    if (state === 'exhausted') return 99;
    if (strategy === 'daily_first') {
      if (state === 'daily') return 0;
      if (state === 'unknown') return 1;
      if (state === 'wallet_only') return 2;
    }
    // priority: 严格按优先级顺序，只过滤确认耗尽的 Key
    return 0;
  }

  /**
   * 根据策略、可选的按重置时间自动编排与 RPM 拥塞分流，对启用的 API Key 排序并返回候选列表。
   * 返回：{ candidates, skippedExhausted, strategy, autoPriorityByReset, overflowOnRpm, allExhausted }
   */
  function selectCandidates(activeKeys, opts = {}) {
    const list = Array.isArray(activeKeys) ? activeKeys : [];
    const qcfg = quotaCfg();
    const strategy = normalizeStrategy(opts.strategy || qcfg.strategy);
    const autoPriorityByReset = typeof opts.autoPriorityByReset === 'boolean'
      ? opts.autoPriorityByReset
      : qcfg.autoPriorityByReset;
    const overflowOnRpm = typeof opts.overflowOnRpm === 'boolean' ? opts.overflowOnRpm : qcfg.overflowOnRpm;
    const getPacerState = typeof opts.getPacerState === 'function' ? opts.getPacerState : null;
    const nowMs = now();

    if (list.length === 0) {
      return { candidates: [], skippedExhausted: [], strategy, autoPriorityByReset, overflowOnRpm, allExhausted: false };
    }

    const enriched = list.map((entry, idx) => {
      const cls = classifyKey(entry, nowMs);
      const pacer = getPacerState ? getPacerState(entry.id) : null;
      const cooldownRemainingMs = pacer ? (Number(pacer.cooldownRemainingMs) || 0) : 0;
      const saturated = Boolean(
        pacer && (
          pacer.saturated
          || cooldownRemainingMs > 0
          || (pacer.rpm > 0 && pacer.admitted >= pacer.rpm)
          || pacer.waiting > 0
        )
      );
      const waiting = pacer ? (Number(pacer.waiting) || 0) : 0;
      const tier = tierForState(cls.state, strategy);
      const resetSortKey = computeResetSortKey(cls, nowMs);
      return { entry, idx, cls, tier, resetSortKey, saturated, waiting, cooldownRemainingMs };
    });

    const available = enriched.filter((item) => item.cls.state !== 'exhausted');
    const skipped = enriched.filter((item) => item.cls.state === 'exhausted');

    if (available.length === 0) {
      // 全部 Key 在缓存中都显示耗尽时，保留原始优先级作为兜底尝试，确保上游返回真实错误或充值后可恢复
      return {
        candidates: list.slice(),
        skippedExhausted: skipped.map((s) => s.entry),
        strategy,
        autoPriorityByReset,
        overflowOnRpm,
        allExhausted: true,
      };
    }

    available.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (overflowOnRpm) {
        if (a.saturated !== b.saturated) return a.saturated ? 1 : -1;
        if (a.saturated && a.cooldownRemainingMs !== b.cooldownRemainingMs) {
          return a.cooldownRemainingMs - b.cooldownRemainingMs;
        }
        if (a.saturated && a.waiting !== b.waiting) return a.waiting - b.waiting;
      }
      if (autoPriorityByReset && a.resetSortKey !== b.resetSortKey) {
        return a.resetSortKey - b.resetSortKey;
      }
      return a.idx - b.idx;
    });

    return {
      candidates: available.map((item) => item.entry),
      skippedExhausted: skipped.map((item) => item.entry),
      strategy,
      autoPriorityByReset,
      overflowOnRpm,
      allExhausted: false,
    };
  }

  function tierOfKey(entry, { strategy: strategyOverride, nowMs = now() } = {}) {
    const qcfg = quotaCfg();
    const strategy = strategyOverride ? normalizeStrategy(strategyOverride) : qcfg.strategy;
    const cls = classifyKey(entry, nowMs);
    if (cls.state === 'exhausted') return 99;
    if (strategy === 'daily_first') {
      if (cls.state === 'daily') return 0;
      if (cls.state === 'unknown') return 1;
      if (cls.state === 'wallet_only') return 2;
    }
    return 0;
  }

  /**
   * 面向 /quota、/health、IPC 与面板的脱敏状态快照（永不含明文 API Key）。
   */
  function snapshot({ getPacerState = null, lastApiKeyUsed = null } = {}) {
    const cfg = getConfig() || {};
    const qcfg = quotaCfg();
    const nowMs = now();
    const allKeys = Array.isArray(cfg.apiKeys) && cfg.apiKeys.length > 0
      ? cfg.apiKeys.map((item, idx) => ({
          id: item.id,
          label: item.label || '',
          apiKey: item.apiKey || '',
          enabled: item.enabled !== false,
          priority: idx + 1,
        }))
      : getActiveApiKeys(cfg);

    let totalDailyMaxPoints = 0;
    let totalDailyRemainingPoints = 0;
    let totalWalletBalancePoints = 0;
    let totalRemainingPoints = 0;
    let knownCount = 0;
    let availableDailyCount = 0;
    let availableWalletCount = 0;
    let exhaustedCount = 0;
    let earliestResetMs = null;
    let lastUpdatedMs = 0;

    const rankCandidates = [];
    const keys = allKeys.map((entry, idx) => {
      const fp = keyFingerprint(entry.apiKey);
      const rec = cache.get(entry.id);
      const matched = rec && rec.keyFingerprint === fp ? rec : null;
      const cls = entry.enabled ? classifyKey(entry, nowMs) : { state: 'disabled', record: matched };
      const pacer = getPacerState ? getPacerState(entry.id) : null;
      const q = matched && matched.quota ? matched.quota : null;
      const resetPassed = matched ? hasResetPassed(matched, nowMs) : false;

      if (matched && matched.fetchedAt > lastUpdatedMs) {
        lastUpdatedMs = matched.fetchedAt;
      }

      if (entry.enabled && q && !resetPassed) {
        knownCount += 1;
        totalDailyMaxPoints += q.dailyMaxPoints;
        totalDailyRemainingPoints += q.dailyRemainingPoints;
        totalWalletBalancePoints += q.walletBalancePoints;
        totalRemainingPoints += q.totalRemainingPoints;
        if (cls.state === 'daily') availableDailyCount += 1;
        else if (cls.state === 'wallet_only') availableWalletCount += 1;
        else if (cls.state === 'exhausted') exhaustedCount += 1;
        if (Number.isFinite(q.resetAtMs) && q.resetAtMs > nowMs) {
          if (earliestResetMs === null || q.resetAtMs < earliestResetMs) {
            earliestResetMs = q.resetAtMs;
          }
        }
      } else if (entry.enabled && cls.state === 'exhausted') {
        exhaustedCount += 1;
      }

      const item = {
        id: entry.id,
        label: entry.label || '',
        priority: entry.priority,
        effectivePriority: null,
        enabled: entry.enabled,
        maskedKey: maskApiKey(entry.apiKey),
        state: cls.state,
        ok: Boolean(matched && matched.ok),
        stale: Boolean(matched && (matched.stale || resetPassed)),
        error: matched && !matched.ok ? (matched.error || '') : '',
        fetchedAt: matched && matched.fetchedAt ? new Date(matched.fetchedAt).toISOString() : null,
        passiveExhausted: matched ? isPassivelyExhausted(matched, nowMs) : false,
        active: Boolean(lastApiKeyUsed && lastApiKeyUsed.id === entry.id),
        quota: q ? {
          ...q,
          countdown: formatCountdown(q.resetAtMs, nowMs),
        } : null,
        rateLimit: pacer || null,
      };
      if (entry.enabled) {
        rankCandidates.push({
          item,
          idx,
          tier: tierForState(cls.state, qcfg.strategy),
          resetSortKey: computeResetSortKey(cls, nowMs),
        });
      }
      return item;
    });

    if (qcfg.autoPriorityByReset) {
      rankCandidates.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        if (a.resetSortKey !== b.resetSortKey) return a.resetSortKey - b.resetSortKey;
        return a.idx - b.idx;
      });
    }
    rankCandidates.forEach((rc, i) => {
      rc.item.effectivePriority = i + 1;
    });

    const activeCount = allKeys.filter((k) => k.enabled && k.apiKey).length;
    const summaryDailyPct = totalDailyMaxPoints > 0
      ? clamp(Math.round((totalDailyRemainingPoints / totalDailyMaxPoints) * 1000) / 10, 0, 100)
      : 0;

    return {
      enabled: qcfg.enabled,
      strategy: qcfg.strategy,
      autoPriorityByReset: qcfg.autoPriorityByReset,
      overflowOnRpm: qcfg.overflowOnRpm,
      cacheMs: qcfg.cacheMs,
      computePerUnit: COMPUTE_PER_CNY,
      updatedAt: lastUpdatedMs > 0 ? new Date(lastUpdatedMs).toISOString() : null,
      summary: {
        totalKeys: allKeys.length,
        activeKeys: activeCount,
        knownKeys: knownCount,
        availableDailyKeys: availableDailyCount,
        availableWalletKeys: availableWalletCount,
        exhaustedKeys: exhaustedCount,
        dailyMaxPoints: round2(totalDailyMaxPoints),
        dailyRemainingPoints: round2(totalDailyRemainingPoints),
        dailyRemainingPct: summaryDailyPct,
        walletBalancePoints: round2(totalWalletBalancePoints),
        totalRemainingPoints: round2(totalRemainingPoints),
        earliestResetAt: earliestResetMs !== null ? new Date(earliestResetMs).toISOString() : null,
        earliestResetCountdown: earliestResetMs !== null ? formatCountdown(earliestResetMs, nowMs) : '',
      },
      keys,
    };
  }

  function clear() {
    cache.clear();
  }

  return {
    fetchKey,
    refreshAll,
    triggerBackgroundRefresh,
    markExhausted,
    classifyKey,
    tierOfKey,
    selectCandidates,
    snapshot,
    clear,
    quotaCfg,
  };
}

// --------------------------------------------------------------------------
// 上游 /v1/models 峰谷计价与渠道倍率解析（Asia/Shanghai UTC+8）
// --------------------------------------------------------------------------

const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const DAY_NAMES_ZH = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };

function parseHmToMinutes(hm) {
  const m = String(hm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 24 || mm < 0 || mm > 59) return null;
  if (hh === 24 && mm !== 0) return null;
  return hh * 60 + mm;
}

function formatFactor(factor) {
  const n = Number(factor);
  if (!Number.isFinite(n)) return '1';
  if (Math.abs(n - Math.round(n)) < 0.005) return String(Math.round(n));
  return String(Math.round(n * 100) / 100);
}

function shanghaiParts(nowMs) {
  const d = new Date((Number(nowMs) || Date.now()) + SHANGHAI_OFFSET_MS);
  const utcDay = d.getUTCDay(); // 0=Sun..6=Sat
  const isoDay = utcDay === 0 ? 7 : utcDay; // 1=Mon..7=Sun
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return { isoDay, minutes };
}

function normalizeScheduleWindows(discountDefault, pricingSchedule) {
  const rawWindows = Array.isArray(discountDefault && discountDefault.windows)
    ? discountDefault.windows
    : [];
  const normalized = [];
  for (const w of rawWindows) {
    if (!w || typeof w !== 'object') continue;
    const startMin = parseHmToMinutes(w.start);
    const endMin = parseHmToMinutes(w.end);
    const days = Array.isArray(w.days)
      ? w.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
      : [];
    const factor = Number(w.composite_factor ?? w.factor ?? w.catalog_factor);
    if (startMin === null || endMin === null || endMin <= startMin || days.length === 0 || !Number.isFinite(factor)) continue;
    normalized.push({
      start: w.start,
      end: w.end,
      startMin,
      endMin,
      days,
      factor: Math.round(factor * 100) / 100,
    });
  }
  if (normalized.length > 0) return normalized;

  const sched = Array.isArray(pricingSchedule) ? pricingSchedule : [];
  for (const s of sched) {
    if (!s || typeof s !== 'object') continue;
    const startMin = parseHmToMinutes(s.start);
    const endMin = parseHmToMinutes(s.end);
    const days = Array.isArray(s.days)
      ? s.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
      : [1, 2, 3, 4, 5, 6, 7];
    const factor = Number(s.factor ?? s.composite_factor);
    if (startMin === null || endMin === null || endMin <= startMin || !Number.isFinite(factor)) continue;
    normalized.push({
      start: s.start,
      end: s.end,
      startMin,
      endMin,
      days,
      factor: Math.round(factor * 100) / 100,
    });
  }
  return normalized;
}

function lookupFactorAt(windows, isoDay, minute, fallbackFactor = 1) {
  for (const w of windows) {
    if (w.days.includes(isoDay) && minute >= w.startMin && minute < w.endMin) {
      return { factor: w.factor, window: w };
    }
  }
  return { factor: fallbackFactor, window: null };
}

function findNextFactorChange(windows, nowIsoDay, nowMinute, currentFactor, fallbackFactor = 1) {
  if (!windows.length) return null;
  for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
    const day = ((nowIsoDay - 1 + dayOffset) % 7) + 1;
    const boundaries = new Set([0]);
    for (const w of windows) {
      if (w.days.includes(day)) {
        boundaries.add(w.startMin);
        if (w.endMin < 1440) boundaries.add(w.endMin);
      }
    }
    const sorted = Array.from(boundaries).sort((a, b) => a - b);
    for (const min of sorted) {
      if (dayOffset === 0 && min <= nowMinute) continue;
      if (dayOffset === 7 && min > nowMinute) break;
      const { factor } = lookupFactorAt(windows, day, min, fallbackFactor);
      if (Math.abs(factor - currentFactor) > 0.005) {
        const hh = String(Math.floor(min / 60)).padStart(2, '0');
        const mm = String(min % 60).padStart(2, '0');
        const timeStr = `${hh}:${mm}`;
        const dayPrefix = dayOffset === 0 ? '' : (dayOffset === 1 ? '明日 ' : `${DAY_NAMES_ZH[day]} `);
        const at = `${dayPrefix}${timeStr}`;
        const verb = factor < currentFactor ? '恢复' : '进入';
        return {
          at,
          time: timeStr,
          dayOffset,
          factor,
          label: `${at} ${verb} ${formatFactor(factor)}×`,
        };
      }
    }
  }
  return null;
}

function describePeakSchedule(windows, minFactor) {
  const peaks = windows.filter((w) => w.factor > minFactor + 0.005);
  if (peaks.length === 0) return '';
  const allWorkdays = peaks.every((w) => w.days.length === 5 && [1, 2, 3, 4, 5].every((d) => w.days.includes(d)));
  const prefix = allWorkdays ? '工作日 ' : '';
  const slots = [];
  for (const w of peaks) {
    const slot = `${w.start}-${w.end}`;
    if (!slots.includes(slot)) slots.push(slot);
  }
  const maxFactor = Math.max(...peaks.map((w) => w.factor));
  return `${prefix}${slots.join('、')} 为 ${formatFactor(maxFactor)}×，其余时段 ${formatFactor(minFactor)}×`;
}

/**
 * 解析上游 /v1/models 单条模型元数据中的价格、分时峰谷与渠道倍率。
 */
function parseModelPricing(modelObj, nowMs = Date.now()) {
  if (!modelObj || typeof modelObj !== 'object') return null;
  const info = (modelObj.model_info && typeof modelObj.model_info === 'object') ? modelObj.model_info : {};
  const discounts = (info.discounts && typeof info.discounts === 'object') ? info.discounts : {};
  const disc = (discounts.default && typeof discounts.default === 'object') ? discounts.default : null;
  const profile = (info.pricing_profile && typeof info.pricing_profile === 'object') ? info.pricing_profile : {};
  const rawTiers = Array.isArray(profile.tiers) ? profile.tiers.filter((t) => t && typeof t === 'object') : [];
  const firstTier = rawTiers[0] || {};

  const inputPrice = parseOptionalPrice(info.input_price, firstTier.input_price);
  const outputPrice = parseOptionalPrice(info.output_price, firstTier.output_price);
  const cacheReadPrice = parseOptionalPrice(info.cache_read_price, firstTier.cache_read_price);
  const cacheWritePrice = parseOptionalPrice(info.cache_write_price, firstTier.cache_write_price);
  const rawSchedule = Array.isArray(profile.schedule) ? profile.schedule : [];
  const hasSchedule = Boolean((disc && disc.kind === 'schedule') || rawSchedule.length > 0);
  const kind = hasSchedule ? 'schedule' : 'flat';

  const currentObj = (disc && disc.current && typeof disc.current === 'object') ? disc.current : {};
  const rawComposite = Number(currentObj.composite_factor);
  const fallbackFactor = Number.isFinite(rawComposite) && rawComposite > 0 ? Math.round(rawComposite * 100) / 100 : 1;

  const windows = hasSchedule ? normalizeScheduleWindows(disc, rawSchedule) : [];
  let effectiveFactor = fallbackFactor;
  let minFactor = fallbackFactor;
  let maxFactor = fallbackFactor;
  let nextChange = null;
  let scheduleSummary = '';

  if (hasSchedule && windows.length > 0) {
    const { isoDay, minutes } = shanghaiParts(nowMs);
    let uncoveredExists = false;
    for (let d = 1; d <= 7; d += 1) {
      const dayWins = windows.filter((w) => w.days.includes(d)).sort((a, b) => a.startMin - b.startMin);
      let cursor = 0;
      for (const w of dayWins) {
        if (w.startMin > cursor) { uncoveredExists = true; break; }
        if (w.endMin > cursor) cursor = w.endMin;
      }
      if (cursor < 1440) uncoveredExists = true;
      if (uncoveredExists) break;
    }
    const defaultOutsideFactor = 1;
    const matched = lookupFactorAt(windows, isoDay, minutes, defaultOutsideFactor);
    effectiveFactor = matched.factor;
    const factors = windows.map((w) => w.factor);
    if (uncoveredExists && !factors.some((f) => Math.abs(f - defaultOutsideFactor) < 0.005)) {
      factors.push(defaultOutsideFactor);
    }
    minFactor = Math.min(...factors);
    maxFactor = Math.max(...factors);
    nextChange = findNextFactorChange(windows, isoDay, minutes, effectiveFactor, uncoveredExists ? defaultOutsideFactor : minFactor);
    scheduleSummary = describePeakSchedule(windows, minFactor);
  }

  const isPeak = hasSchedule && maxFactor > minFactor + 0.005 && effectiveFactor > minFactor + 0.005;
  const isValley = hasSchedule && maxFactor > minFactor + 0.005 && !isPeak;
  const isSurcharge = !hasSchedule && effectiveFactor > 1.005;

  let badge = `${formatFactor(effectiveFactor)}×`;
  let tone = 'ok';
  if (isPeak) {
    badge = `高峰 ${formatFactor(effectiveFactor)}×`;
    tone = effectiveFactor >= 3 ? 'bad' : 'warn';
  } else if (isValley) {
    badge = `谷时 ${formatFactor(effectiveFactor)}×`;
    tone = 'ok';
  } else if (isSurcharge) {
    badge = `${formatFactor(effectiveFactor)}× 加成`;
    tone = effectiveFactor >= 3 ? 'bad' : 'warn';
  }

  const effectiveInputPrice = inputPrice !== null ? round4(inputPrice * effectiveFactor) : null;
  const effectiveOutputPrice = outputPrice !== null ? round4(outputPrice * effectiveFactor) : null;
  const effectiveCacheReadPrice = cacheReadPrice !== null ? round4(cacheReadPrice * effectiveFactor) : null;
  const effectiveCacheWritePrice = cacheWritePrice !== null ? round4(cacheWritePrice * effectiveFactor) : null;

  const inputPointsPerM = inputPrice !== null ? round2(inputPrice * COMPUTE_PER_CNY) : null;
  const outputPointsPerM = outputPrice !== null ? round2(outputPrice * COMPUTE_PER_CNY) : null;
  const cacheReadPointsPerM = cacheReadPrice !== null ? round2(cacheReadPrice * COMPUTE_PER_CNY) : null;
  const effectiveInputPoints = inputPrice !== null ? round2(inputPrice * effectiveFactor * COMPUTE_PER_CNY) : null;
  const effectiveOutputPoints = outputPrice !== null ? round2(outputPrice * effectiveFactor * COMPUTE_PER_CNY) : null;
  const effectiveCacheReadPoints = cacheReadPrice !== null ? round2(cacheReadPrice * effectiveFactor * COMPUTE_PER_CNY) : null;
  const effectiveCacheWritePoints = cacheWritePrice !== null ? round2(cacheWritePrice * effectiveFactor * COMPUTE_PER_CNY) : null;

  const tierCount = rawTiers.length;
  const hasTiers = tierCount > 1;
  const tiers = rawTiers.map((t) => {
    const ti = parseOptionalPrice(t.input_price);
    const to = parseOptionalPrice(t.output_price);
    const tcr = parseOptionalPrice(t.cache_read_price);
    const maxPrompt = Number(t.max_prompt_tokens ?? t.up_to_tokens ?? t.max_input_tokens);
    return {
      maxPromptTokens: Number.isFinite(maxPrompt) && maxPrompt > 0 ? maxPrompt : null,
      inputPrice: ti,
      outputPrice: to,
      cacheReadPrice: tcr,
      effectiveInputPrice: ti !== null ? round4(ti * effectiveFactor) : null,
      effectiveOutputPrice: to !== null ? round4(to * effectiveFactor) : null,
      effectiveCacheReadPrice: tcr !== null ? round4(tcr * effectiveFactor) : null,
      effectiveInputPoints: ti !== null ? round2(ti * effectiveFactor * COMPUTE_PER_CNY) : null,
      effectiveOutputPoints: to !== null ? round2(to * effectiveFactor * COMPUTE_PER_CNY) : null,
      effectiveCacheReadPoints: tcr !== null ? round2(tcr * effectiveFactor * COMPUTE_PER_CNY) : null,
    };
  });
  const hasPricing = effectiveInputPrice !== null || effectiveOutputPrice !== null;
  const isFree = hasPricing && (effectiveInputPrice || 0) === 0 && (effectiveOutputPrice || 0) === 0;

  const providerFactor = disc && disc.provider_factor && Number.isFinite(Number(disc.provider_factor.effective))
    ? Math.round(Number(disc.provider_factor.effective) * 100) / 100
    : null;

  return {
    kind,
    timezone: (disc && disc.timezone) || 'Asia/Shanghai',
    hasPricing,
    isFree,
    inputPrice,
    outputPrice,
    cacheReadPrice,
    cacheWritePrice,
    inputPointsPerM,
    outputPointsPerM,
    cacheReadPointsPerM,
    effectiveFactor,
    effectiveInputPrice,
    effectiveOutputPrice,
    effectiveCacheReadPrice,
    effectiveCacheWritePrice,
    effectiveInputPoints,
    effectiveOutputPoints,
    effectiveCacheReadPoints,
    effectiveCacheWritePoints,
    tierCount,
    hasTiers,
    tiers,
    minFactor,
    maxFactor,
    providerFactor,
    isPeak,
    isValley,
    isSurcharge,
    badge,
    tone,
    nextChange,
    scheduleSummary,
  };
}

/**
 * 汇总一批上游模型的峰谷计价与渠道加成情况，供配置面板高亮提示。
 */
function summarizeModelsPricing(rawModels, nowMs = Date.now()) {
  const list = Array.isArray(rawModels) ? rawModels : [];
  const scheduledModels = [];
  const surchargeModels = [];
  let peakCount = 0;
  let valleyCount = 0;

  for (const item of list) {
    if (!item || typeof item.id !== 'string') continue;
    const pricing = parseModelPricing(item, nowMs);
    if (!pricing) continue;
    if (pricing.kind === 'schedule' && (pricing.isPeak || pricing.isValley)) {
      if (pricing.isPeak) peakCount += 1;
      if (pricing.isValley) valleyCount += 1;
      scheduledModels.push({
        id: item.id,
        effectiveFactor: pricing.effectiveFactor,
        effectiveInputPoints: pricing.effectiveInputPoints,
        effectiveOutputPoints: pricing.effectiveOutputPoints,
        effectiveCacheReadPoints: pricing.effectiveCacheReadPoints,
        isPeak: pricing.isPeak,
        isValley: pricing.isValley,
        badge: pricing.badge,
        tone: pricing.tone,
        nextChange: pricing.nextChange,
        scheduleSummary: pricing.scheduleSummary,
      });
    } else if (pricing.isSurcharge) {
      surchargeModels.push({
        id: item.id,
        effectiveFactor: pricing.effectiveFactor,
        effectiveInputPoints: pricing.effectiveInputPoints,
        effectiveOutputPoints: pricing.effectiveOutputPoints,
        effectiveCacheReadPoints: pricing.effectiveCacheReadPoints,
        badge: pricing.badge,
        tone: pricing.tone,
      });
    }
  }

  return {
    totalModels: list.length,
    peakCount,
    valleyCount,
    surchargeCount: surchargeModels.length,
    scheduledModels,
    surchargeModels,
  };
}

module.exports = {
  COMPUTE_PER_CNY,
  BALANCE_EPSILON,
  DEFAULT_CACHE_MS,
  DEFAULT_TIMEOUT_MS,
  normalizeStrategy,
  parseResetAt,
  parseMePayload,
  formatCountdown,
  createQuotaManager,
  parseModelPricing,
  summarizeModelsPricing,
};
