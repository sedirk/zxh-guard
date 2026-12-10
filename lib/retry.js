'use strict';

/**
 * 模块 6：429 冷却耐心重试。
 * 等待逻辑移植自 dsh-cooldown-retry（MIT）：上游的 retry_after_seconds / Retry-After
 * 永远优先于本地退避；只有“没有任何提示”的容量失败才走指数退避（默认关闭）。
 */

const MS_HINT = /retry[_\s-]*after[_\s-]*(?:ms|msecs?|milliseconds?)\b["'\s:=]*(\d+)/i;
const SECONDS_HINT = /retry[_\s-]*after[_\s-]*(?:seconds?|secs?)\b["'\s:=]*(\d+(?:\.\d+)?)/i;
const PROSE_HINT = /(?:retry|try)(?:\s+again)?\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s)\b/i;
const BARE_HINT = /retry[_\s-]*after["'\s:=]*(\d+(?:\.\d+)?)/i;

const CAPACITY_WORDS = /capacity|cooldown|cooling down|overloaded|too many requests|rate.?limit|upstream_capacity|circuit\./i;
const QUOTA_CODE_RE = /(?:insufficient[_-]?(?:quota|balance|credit|credits|funds|token)|quota[_-]?(?:exceeded|exhausted|depleted|used[_-]?up|empty|insufficient|limit)|out[_-]?of[_-]?quota|balance[_-]?(?:insufficient|exhausted|depleted|empty|zero)|credit(?:s)?[_-]?(?:exhausted|insufficient|depleted)|budget[_-]?(?:exceeded|exhausted)|billing[_-]?hard[_-]?limit|usage[_-]?limit[_-]?reached)/i;
const QUOTA_TEXT_EN_RE = /(?:exceeded\s+(?:your\s+)?(?:current\s+)?(?:quota|budget|usage\s+limit|spending\s+limit)|insufficient\s+(?:quota|balance|credit|credits|funds)|quota\s+(?:has\s+been\s+)?(?:exceeded|exhausted|depleted|reached|used\s+up|empty)|out\s+of\s+(?:quota|credits?|balance)|no\s+(?:remaining\s+)?(?:quota|credits?|balance)|balance\s+(?:is\s+)?(?:insufficient|exhausted|depleted|zero|empty|too\s+low)|billing\s+hard\s+limit|credit\s+balance\s+is\s+too\s+low)/i;
const QUOTA_TEXT_ZH_RE = /(?:(?:额度|配额|余额|积分|点数|用量|token\s*额度|可用额度|剩余额度|免费额度|今日额度|当日额度|本月额度|账户余额|账号额度).{0,16}(?:已?用完|已?用尽|已?耗尽|不足|不够|已满|已达上限|超出|超限|为\s*0|归零|清零|已空|空了)|(?:用完|用尽|耗尽|不足|归零|已空).{0,12}(?:额度|配额|余额|积分|点数)|无可用(?:额度|余额|配额))/i;
const TRANSIENT_RATE_CODE_RE = /(?:rate[_-]?limit|too[_-]?many[_-]?requests|rpm|tpm|qps|concurrency|throttl|cooldown|capacity|circuit)/i;
function toMs(amount, unit) {
  const value = Number.parseFloat(amount);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return /^m/i.test(unit) ? Math.round(value) : Math.round(value * 1000);
}

/** 从任意文本里解析服务端等待提示（毫秒）。 */
function extractDelayMsFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let match = MS_HINT.exec(text);
  if (match) {
    const ms = Number.parseInt(match[1], 10);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  match = SECONDS_HINT.exec(text);
  if (match) {
    const ms = toMs(match[1], 'seconds');
    if (ms !== undefined) return ms;
  }
  match = PROSE_HINT.exec(text);
  if (match) {
    const ms = toMs(match[1], match[2]);
    if (ms !== undefined) return ms;
  }
  match = BARE_HINT.exec(text);
  if (match) {
    const ms = toMs(match[1], 'seconds');
    if (ms !== undefined) return ms;
  }
  return undefined;
}

/** Retry-After 头：可能是秒数，也可能是 HTTP 日期。 */
function extractDelayMsFromHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.round(Number(text) * 1000);
    return ms > 0 ? ms : undefined;
  }
  const when = Date.parse(text);
  if (Number.isFinite(when)) {
    const ms = when - Date.now();
    return ms > 0 ? ms : undefined;
  }
  return undefined;
}

/** 组合：头 + 体，取两者中更长的提示。 */
function parseRetryAfterMs({ headers, bodyText } = {}) {
  const fromHeaders = extractDelayMsFromHeaders(headers);
  const fromBody = extractDelayMsFromText(bodyText);
  if (fromHeaders !== undefined && fromBody !== undefined) return Math.max(fromHeaders, fromBody);
  return fromHeaders !== undefined ? fromHeaders : fromBody;
}

function clampDelay(ms, options = {}) {
  const min = Number(options.minDelayMs) > 0 ? Number(options.minDelayMs) : 1000;
  const max = Number(options.maxDelayMs) > 0 ? Number(options.maxDelayMs) : 300000;
  return Math.min(Math.max(ms, min), max);
}

/** 单次等待时长：上游提示优先，其次（可选的）无提示指数退避。 */
function planDelay(attempt, hintMs, options = {}) {
  if (hintMs !== undefined && Number.isFinite(hintMs)) {
    return { delayMs: clampDelay(hintMs, options), source: 'hint' };
  }
  const base = Number(options.hintlessBaseDelayMs) > 0 ? Number(options.hintlessBaseDelayMs) : 5000;
  const raw = base * (2 ** Math.max(0, attempt - 1));
  return { delayMs: clampDelay(raw, options), source: 'backoff' };
}

/**
 * 严格判定是否为「账号额度/余额用尽」错误（用于多后端 API Key 优先级轮询切换）。
 * 约束：
 *  - 仅识别明确额度/余额耗尽（402/403/429 及极少数 400 显式额度码），绝不把 401 认证失败、
 *    404 模型不存在、5xx 服务端故障、上下文超长、熔断器或普通 RPM/TPM 限流误判为额度用尽。
 */
function isQuotaExhausted({ status, bodyText } = {}) {
  const codeNum = Number(status) || 0;
  if (![400, 402, 403, 429].includes(codeNum)) return false;
  const text = typeof bodyText === 'string' ? bodyText : '';
  if (/<html|<!doctype|<head|<body/i.test(text)) return false;
  if (parseInputLengthExceeded({ status: codeNum, bodyText: text })) return false;
  if (parseCircuitSignal({ status: codeNum, bodyText: text })) return false;

  let errCode = '';
  let errType = '';
  let errMsg = '';
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const err = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
        if (typeof err.code === 'string') errCode = err.code;
        else if (typeof parsed.code === 'string') errCode = parsed.code;
        if (typeof err.type === 'string') errType = err.type;
        else if (typeof parsed.type === 'string') errType = parsed.type;
        if (typeof err.message === 'string') errMsg = err.message;
        else if (typeof parsed.message === 'string') errMsg = parsed.message;
        else if (typeof parsed.detail === 'string') errMsg = parsed.detail;
      }
    } catch { /* fallback to raw body matching */ }
  }

  if (QUOTA_CODE_RE.test(errCode) || QUOTA_CODE_RE.test(errType)) return true;
  const inspectText = errMsg || text;
  if (QUOTA_TEXT_ZH_RE.test(inspectText) || QUOTA_TEXT_EN_RE.test(inspectText)) {
    // 避免普通限流码里偶发字样误判，若显式是 rate_limit/rpm 码且无额度码则需更强文本证据（上面正则已要求额度/quota+耗尽词）
    return true;
  }
  if (codeNum === 402) {
    if (!TRANSIENT_RATE_CODE_RE.test(errCode) && !TRANSIENT_RATE_CODE_RE.test(errType)) {
      if (!trimmed || /payment|billing|quota|balance|credit|budget|额度|余额|欠费/i.test(inspectText)) {
        return true;
      }
    }
  }
  return false;
}

/** 是不是“上游容量冷却”类失败（429，或消息里明说 capacity/cooldown）；账号额度用尽不走同 Key 冷却重试。 */
function isCapacityFailure({ status, bodyText } = {}) {
  if (isQuotaExhausted({ status, bodyText })) return false;
  if (status === 429) return true;
  if (status === 503 && typeof bodyText === 'string' && CAPACITY_WORDS.test(bodyText)) return true;
  if (typeof bodyText === 'string' && CAPACITY_WORDS.test(bodyText)) {
    return /"code"\s*:\s*"[^"]*(capacity|cooldown|circuit)/i.test(bodyText);
  }
  return false;
}

/** 从响应体提取上游熔断器提供的 blocked_until 绝对时间戳（毫秒）。 */
function parseBlockedUntilMs(bodyText, now = Date.now()) {
  if (typeof bodyText !== 'string' || bodyText.length === 0) return null;
  let raw = '';
  if (bodyText.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyText);
      const err = parsed && typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : parsed;
      if (err && typeof err.blocked_until === 'string') raw = err.blocked_until;
      else if (parsed && typeof parsed.blocked_until === 'string') raw = parsed.blocked_until;
    } catch { /* fall through to regex */ }
  }
  if (!raw) {
    const match = /"blocked_until"\s*:\s*"([^"]+)"/i.exec(bodyText);
    if (match) raw = match[1];
  }
  if (!raw) return null;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return null;
  const waitMs = ts - now;
  if (waitMs <= 0) return null;
  return { blockedUntilMs: ts, waitMs };
}

/**
 * 识别上游熔断器响应（如 400/502/429/503 返回的 upstream_client_error_circuit_open / circuit.*）。
 * 同时解析 retry_after_seconds、Retry-After 与 blocked_until；当本机时钟与绝对时间戳偏差过大时回退相对时长。
 */
function parseCircuitSignal({ status, headers, bodyText, now = Date.now() } = {}) {
  if (typeof bodyText !== 'string' || bodyText.length === 0) return null;
  const trimmed = bodyText.trimStart();
  if (!trimmed.startsWith('{')) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const err = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
  const type = typeof err.type === 'string' ? err.type : '';
  const code = typeof err.code === 'string' ? err.code : '';
  const message = typeof err.message === 'string' ? err.message : '';
  const isCircuit = /circuit[_-]?open/i.test(type)
    || /^circuit\./i.test(code)
    || /circuit[_-]?open/i.test(code);
  if (!isCircuit) return null;

  const fromRetryAfter = parseRetryAfterMs({ headers, bodyText });
  const fromBlockedUntil = parseBlockedUntilMs(bodyText, now);
  let waitMs;
  if (fromRetryAfter !== undefined && fromBlockedUntil) {
    // 本机时钟与服务端偏差超过 60s 时优先信任相对秒数 retry_after_seconds
    waitMs = Math.abs(fromBlockedUntil.waitMs - fromRetryAfter) > 60_000
      ? fromRetryAfter
      : Math.max(fromRetryAfter, fromBlockedUntil.waitMs);
  } else if (fromRetryAfter !== undefined) {
    waitMs = fromRetryAfter;
  } else if (fromBlockedUntil) {
    waitMs = fromBlockedUntil.waitMs;
  }
  const blockedUntilMs = waitMs !== undefined
    ? now + waitMs
    : (fromBlockedUntil ? fromBlockedUntil.blockedUntilMs : undefined);

  return {
    isCircuit: true,
    isClientError: status === 400 || /client_error/i.test(type) || /client_error/i.test(code),
    type,
    code,
    message,
    waitMs,
    blockedUntilMs,
  };
}

/** 识别上游确定性输入超限（非熔断），避免触发无意义重试。 */
function parseInputLengthExceeded({ status, bodyText } = {}) {
  if (status !== 400 || typeof bodyText !== 'string' || bodyText.length === 0) return false;
  return /range of input length should be|context_length_exceeded|maximum context length|input length.*exceed/i.test(bodyText);
}

/** 可被 AbortSignal 打断的 sleep。 */
function cancellableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(false); return; }
    let settled = false;
    const timer = setTimeout(() => finish(true), ms);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(ok);
    }
    function onAbort() { finish(false); }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

module.exports = {
  extractDelayMsFromText,
  extractDelayMsFromHeaders,
  parseRetryAfterMs,
  parseBlockedUntilMs,
  parseCircuitSignal,
  parseInputLengthExceeded,
  isQuotaExhausted,
  clampDelay,
  planDelay,
  isCapacityFailure,
  cancellableDelay,
};