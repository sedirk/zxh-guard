'use strict';

/**
 * 轻量级校内 WAF 识别与自学习模块（零外部依赖）：
 * 1. 精准识别校内 WAF 拦截页（HTTP 200 HTML "访问禁止/检测到可疑访问"、隧道 200 HTML、Server: none 502），
 *    避免将内容拦截误报成 ZHIXIAOHANG_OFF_CAMPUS（校园网隧道未就绪/认证失败）；
 * 2. 仅在真实请求触发 WAF 时，使用无效鉴权头（0 token / 0 额度消耗）经同一路由做分组 + 二分定位，
 *    快速锁定最小触发子串并验证 U+2060 零宽打散绕过；
 * 3. 将通过安全校验的精确模式持久化到数据目录 waf-learned.json，支持 LRU 上限与一键清空。
 */

const fs = require('node:fs');
const path = require('node:path');
const sanitize = require('./sanitize');

const DEFAULT_MAX_RULES = 100;
const MIN_PATTERN_LEN = 3;
const MAX_PATTERN_LEN = 64;
const DEFAULT_GROUP_MAX_CHARS = 20_000;

const SAFE_COMMON_TOKENS = new Set([
  'model', 'input', 'stream', 'messages', 'message', 'content', 'role', 'user',
  'assistant', 'system', 'developer', 'tool', 'tools', 'type', 'text', 'true',
  'false', 'null', 'undefined', 'function', 'return', 'const', 'let', 'var',
  'class', 'import', 'export', 'default', 'async', 'await', 'string', 'number',
  'boolean', 'object', 'array', 'error', 'status', 'data', 'json', 'http',
  'https', 'deepseek', 'openai', 'responses', 'completions', 'chat', 'prompt',
  'output', 'reasoning', 'summary', 'call_id', 'arguments', 'name', 'value',
  'index', 'items', 'item', 'title', 'description', 'properties', 'required',
  'parameters', 'schema', 'additionalProperties', 'the', 'and', 'for', 'with',
  'that', 'this', 'from', 'have', 'not', 'are', 'but', 'you', 'all', 'can',
]);

const SKIP_JSON_KEYS = new Set([
  'model', 'role', 'type', 'status', 'tool_choice', 'service_tier', 'truncation',
  'prompt_cache_key', 'object', 'id', 'call_id', 'item_id', 'encrypted_content',
]);

const WAF_HTML_STRONG_PATTERNS = [
  /检测到可疑访问/,
  /事件编号\s*[:：]\s*[0-9A-Za-z_-]{4,}/,
  /web\s+application\s+firewall/i,
  /安全防护(?:系统)?拦截/,
];

const WAF_EVENT_ID_RE = /事件编号\s*[:：]\s*([0-9A-Za-z_-]{4,40})/;
const WAF_TITLE_FORBIDDEN_RE = /<title[^>]*>\s*访问禁止\s*<\/title>/i;
const WAF_502_TITLE_RE = /<title[^>]*>\s*502\s+bad\s+gateway\s*<\/title>/i;
const INLINE_DATA_URI_RE = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2}/gi;

function extractWafEventId(text) {
  if (typeof text !== 'string' || !text) return '';
  const m = WAF_EVENT_ID_RE.exec(text);
  return m ? m[1] : '';
}

function hasCampusAuthReminder(bodyText, sanitizeConfig) {
  if (typeof bodyText !== 'string' || !bodyText) return false;
  const keys = (sanitizeConfig && Array.isArray(sanitizeConfig.reminderKeys))
    ? sanitizeConfig.reminderKeys
    : [];
  return keys.some((key) => typeof key === 'string' && key.length > 0 && bodyText.includes(key));
}

/**
 * 识别上游响应是否为校内 WAF 拦截：
 * - 返回 null：不是 WAF（继续走原有校外认证 / 5xx / 正常流程）
 * - 返回 { kind: 'waf-html' | 'waf-502', confidence: 'high' | 'suspected', eventId, server, reason }
 */
function detectWafBlock({ status = 0, contentType = '', headers = null, bodyText = '', routeKind = '', sanitizeConfig = null } = {}) {
  const ct = String(contentType || (headers && headers['content-type']) || '');
  const text = typeof bodyText === 'string' ? bodyText : '';
  const server = String((headers && (headers.server || headers.Server)) || '').trim().toLowerCase();
  const isHtml = sanitize.isHtmlContentType(ct) || sanitize.looksLikeHtml(text);
  if (!isHtml) return null;

  // 若包含明确校园统一认证 / 校外提醒词，优先视为校外/认证问题，绝不误判为 WAF
  if (hasCampusAuthReminder(text, sanitizeConfig)) return null;

  const eventId = extractWafEventId(text);
  const strongMatch = WAF_HTML_STRONG_PATTERNS.some((re) => re.test(text));
  const forbiddenTitle = WAF_TITLE_FORBIDDEN_RE.test(text);

  if (strongMatch || (forbiddenTitle && (server === 'none' || status === 200 || status === 403))) {
    return {
      kind: 'waf-html',
      confidence: 'high',
      eventId,
      server,
      reason: eventId ? `waf-html(event:${eventId})` : 'waf-html',
    };
  }

  // 经健康隧道访问 API 时，上游绝不会返回不含认证提醒词的 HTTP 200 text/html 页面
  if (routeKind === 'tunnel' && status === 200 && sanitize.isHtmlContentType(ct)) {
    return {
      kind: 'waf-html',
      confidence: 'high',
      eventId,
      server,
      reason: 'tunnel-http200-html',
    };
  }

  // 校内部分 WAF 规则（如 <?php / base64_decode / subprocess.Popen）会直接返回 HTTP 502 + Server: none HTML；
  // 标记为 suspected，必须经探针基线校验（"ok" 返回 401 而当前正文返回 502）才确认是 WAF。
  if (status === 502 && server === 'none' && WAF_502_TITLE_RE.test(text)) {
    return {
      kind: 'waf-502',
      confidence: 'suspected',
      eventId: '',
      server,
      reason: 'waf-502-none',
    };
  }

  return null;
}

function normalizeLearnedPattern(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length < MIN_PATTERN_LEN || trimmed.length > MAX_PATTERN_LEN) return '';
  if (/^\s+$/.test(trimmed)) return '';
  if (trimmed.includes(sanitize.OUTBOUND_MARKER)) return '';
  const lower = trimmed.toLowerCase();
  if (SAFE_COMMON_TOKENS.has(lower)) return '';
  // 短于 4 字符时必须包含特殊符号（如 "<?", "<%", "$_", "${"），防止误伤普通 3 字母英文词
  if (trimmed.length < 4 && /^[a-z0-9_]+$/i.test(trimmed)) return '';
  // 纯小写普通英文短词（4-5 字符，不含符号/下划线/大写）不持久化，防止误伤普通英文文本
  if (trimmed.length <= 5 && /^[a-z]+$/.test(trimmed)) return '';
  return trimmed;
}

function createWafRuleStore({ dataPath = '', maxRules = DEFAULT_MAX_RULES, log = () => {} } = {}) {
  const limit = Math.max(10, Math.min(500, Number(maxRules) || DEFAULT_MAX_RULES));
  const filePath = dataPath ? path.join(dataPath, 'waf-learned.json') : '';
  const rules = new Map(); // lower -> { pattern, hits, kind, learnedAt, lastHitAt }

  function load() {
    if (!filePath) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const list = Array.isArray(raw && raw.rules) ? raw.rules : [];
      for (const item of list) {
        const pattern = normalizeLearnedPattern(item && item.pattern);
        if (!pattern) continue;
        const key = pattern.toLowerCase();
        rules.set(key, {
          pattern,
          hits: Math.max(1, Number(item.hits) || 1),
          kind: typeof item.kind === 'string' ? item.kind : 'waf-html',
          learnedAt: typeof item.learnedAt === 'string' ? item.learnedAt : new Date().toISOString(),
          lastHitAt: typeof item.lastHitAt === 'string' ? item.lastHitAt : new Date().toISOString(),
        });
      }
      trimToLimit();
    } catch (error) {
      log(`waf-learn: failed to load ${filePath}: ${error && error.message}`);
    }
  }

  function trimToLimit() {
    if (rules.size <= limit) return;
    const sorted = Array.from(rules.entries()).sort((a, b) => {
      const ta = Date.parse(a[1].lastHitAt || a[1].learnedAt || '') || 0;
      const tb = Date.parse(b[1].lastHitAt || b[1].learnedAt || '') || 0;
      return ta - tb;
    });
    while (rules.size > limit && sorted.length > 0) {
      const [key] = sorted.shift();
      rules.delete(key);
    }
  }

  function save() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        rules: list(),
      };
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (error) {
      log(`waf-learn: failed to save ${filePath}: ${error && error.message}`);
    }
  }

  function list() {
    return Array.from(rules.values()).sort((a, b) => {
      const tb = Date.parse(b.lastHitAt || b.learnedAt || '') || 0;
      const ta = Date.parse(a.lastHitAt || a.learnedAt || '') || 0;
      return tb - ta;
    });
  }

  function getPatterns() {
    return Array.from(rules.values()).map((r) => r.pattern);
  }

  function addRule(pattern, { kind = 'waf-html' } = {}) {
    const normalized = normalizeLearnedPattern(pattern);
    if (!normalized) return { added: false, reason: 'rejected_pattern' };
    const key = normalized.toLowerCase();
    const now = new Date().toISOString();
    const existing = rules.get(key);
    if (existing) {
      existing.hits += 1;
      existing.lastHitAt = now;
      save();
      return { added: false, updated: true, rule: { ...existing } };
    }
    const entry = {
      pattern: normalized,
      hits: 1,
      kind,
      learnedAt: now,
      lastHitAt: now,
    };
    rules.set(key, entry);
    trimToLimit();
    save();
    return { added: true, rule: { ...entry } };
  }

  function recordHit(pattern) {
    if (typeof pattern !== 'string') return;
    const entry = rules.get(pattern.toLowerCase());
    if (!entry) return;
    entry.hits += 1;
    entry.lastHitAt = new Date().toISOString();
    save();
  }

  function removeRule(pattern) {
    if (typeof pattern !== 'string') return false;
    const removed = rules.delete(pattern.trim().toLowerCase());
    if (removed) save();
    return removed;
  }

  function clear() {
    const count = rules.size;
    rules.clear();
    save();
    return count;
  }

  load();

  return {
    filePath,
    size: () => rules.size,
    list,
    getPatterns,
    addRule,
    recordHit,
    removeRule,
    clear,
  };
}

function stripDataUris(text) {
  if (typeof text !== 'string' || !text) return '';
  if (/^\s*data:[\w.+-]+\/[\w.+-]+;base64,/i.test(text)) return '';
  INLINE_DATA_URI_RE.lastIndex = 0;
  if (!INLINE_DATA_URI_RE.test(text)) {
    INLINE_DATA_URI_RE.lastIndex = 0;
    return text;
  }
  INLINE_DATA_URI_RE.lastIndex = 0;
  return text.replace(INLINE_DATA_URI_RE, ' ');
}

function collectScannableSegments(bodyBuffer) {
  const rawText = Buffer.isBuffer(bodyBuffer) ? bodyBuffer.toString('utf8') : String(bodyBuffer || '');
  if (!rawText) return [];
  const segments = [];
  try {
    const parsed = JSON.parse(rawText);
    const walk = (node, keyName = '') => {
      if (typeof node === 'string') {
        if (SKIP_JSON_KEYS.has(keyName)) return;
        const clean = stripDataUris(node);
        if (clean.length >= MIN_PATTERN_LEN) segments.push(clean);
        return;
      }
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) walk(node[i], '');
        return;
      }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) walk(v, k);
      }
    };
    walk(parsed);
  } catch {
    const clean = stripDataUris(rawText);
    if (clean.length >= MIN_PATTERN_LEN) segments.push(clean);
  }
  return segments;
}

function safeMidIndex(text, index) {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return index + 1 < text.length ? index + 1 : index - 1;
  }
  return index;
}

function groupSegments(segments, maxChars = DEFAULT_GROUP_MAX_CHARS) {
  const groups = [];
  let cur = [];
  let curLen = 0;
  for (const seg of segments) {
    if (seg.length > maxChars) {
      if (cur.length > 0) {
        groups.push(cur);
        cur = [];
        curLen = 0;
      }
      // 超长单段按窗口切块（带 128 字符重叠以防触发词正好跨块边界）
      const stride = Math.max(1024, maxChars - 128);
      for (let off = 0; off < seg.length; off += stride) {
        const end = Math.min(seg.length, off + maxChars);
        groups.push([seg.slice(off, end)]);
        if (end >= seg.length) break;
      }
      continue;
    }
    if (curLen + seg.length + 2 > maxChars && cur.length > 0) {
      groups.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(seg);
    curLen += seg.length + 2;
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

function extractCompactCandidates(longTrigger) {
  const candidates = [];
  const seen = new Set();
  const push = (s) => {
    const n = normalizeLearnedPattern(s);
    if (!n) return;
    const k = n.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    candidates.push(n);
  };
  // 优先提取带语法特征的片段（如 <!ENTITY, <!DOCTYPE, <?php, ${jndi:ldap:, $_POST, subprocess.Popen）
  const regexes = [
    /<[!%?][A-Za-z0-9_:-]{2,30}/g,
    /\$\{[A-Za-z0-9_.:-]{2,40}/g,
    /\$_[A-Za-z]{2,20}/g,
    /[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*/g,
    /[A-Za-z_][A-Za-z0-9_]{4,32}/g,
  ];
  for (const re of regexes) {
    let m;
    while ((m = re.exec(longTrigger)) !== null) {
      push(m[0]);
      if (candidates.length >= 12) return candidates;
    }
  }
  return candidates;
}

function replacePatternCaseInsensitive(text, pattern, replacement) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, 'gi'), replacement);
}

/**
 * 轻量二分自学习：
 * @param {object} params
 * @param {Buffer|string} params.bodyBuffer 当前被 WAF 拦截的请求体
 * @param {(sampleText: string) => Promise<{ blocked: boolean, kind?: string, status?: number }>} params.probeFn 无害探针函数
 * @param {string[]} [params.existingPatterns] 已有脱敏词表
 * @param {number} [params.maxRounds=3] 最多识别几条不同触发词
 * @param {number} [params.maxProbes=48] 最大探针次数硬上限
 * @param {number} [params.timeoutMs=8000] 总耗时硬上限
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{
 *   ok: boolean,
 *   reason: string,
 *   learnedPatterns: string[],
 *   ephemeralPatterns: string[],
 *   probes: number,
 *   elapsedMs: number,
 *   lastKind: string,
 * }>}
 */
async function learnWafTriggers({
  bodyBuffer,
  probeFn,
  existingPatterns = [],
  maxRounds = 3,
  maxProbes = 48,
  timeoutMs = 8_000,
  signal = null,
} = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1000, Number(timeoutMs) || 8_000);
  const probeLimit = Math.max(6, Number(maxProbes) || 48);
  const roundLimit = Math.max(1, Math.min(5, Number(maxRounds) || 3));

  let probes = 0;
  let lastKind = '';
  const learnedPatterns = [];
  const ephemeralPatterns = [];
  const existingSet = new Set((existingPatterns || []).map((p) => String(p).toLowerCase()));

  const canProbe = () => probes < probeLimit && Date.now() < deadline && !(signal && signal.aborted);

  const runProbe = async (sampleText) => {
    if (!canProbe()) return null;
    probes += 1;
    try {
      const res = await probeFn(sampleText);
      if (res && res.blocked && res.kind) lastKind = res.kind;
      return res || { blocked: false };
    } catch {
      return { blocked: false, error: true };
    }
  };

  // Step 0: 基线健康检查（"ok" 必须不被拦，防止上游真实故障时误学）
  const baseline = await runProbe('ok');
  if (!baseline || baseline.error || baseline.blocked) {
    return {
      ok: false,
      reason: baseline && baseline.blocked ? 'baseline_blocked' : 'baseline_probe_failed',
      learnedPatterns,
      ephemeralPatterns,
      probes,
      elapsedMs: Date.now() - startedAt,
      lastKind,
    };
  }

  let segments = collectScannableSegments(bodyBuffer);
  if (segments.length === 0) {
    return {
      ok: false,
      reason: 'no_scannable_segments',
      learnedPatterns,
      ephemeralPatterns,
      probes,
      elapsedMs: Date.now() - startedAt,
      lastKind,
    };
  }

  const applyPatternsToSegments = (segs, patterns) => {
    if (!patterns || patterns.length === 0) return segs;
    const matcher = sanitize.compileOutboundMatcher(patterns);
    if (!matcher) return segs;
    return segs.map((s) => sanitize.rewriteSafeString(s, matcher).text);
  };

  for (let round = 0; round < roundLimit && canProbe(); round += 1) {
    const groups = groupSegments(segments);
    let hitGroup = null;

    // Step 1: 找出被拦截的分组
    for (const grp of groups) {
      const res = await runProbe(grp.join('\n'));
      if (!res) break;
      if (res.blocked) {
        hitGroup = grp;
        break;
      }
    }

    if (!hitGroup) {
      // 如果第 1 轮都没找到触发段，说明请求正文在探针条件下未被拦（可能是偶发上游 502 或其他非正文因素）
      if (round === 0) {
        return {
          ok: false,
          reason: 'no_trigger_reproduced',
          learnedPatterns,
          ephemeralPatterns,
          probes,
          elapsedMs: Date.now() - startedAt,
          lastKind,
        };
      }
      // 已经学出至少 1 条规则且剩余分组全部通过！
      return {
        ok: true,
        reason: 'learned_and_verified',
        learnedPatterns,
        ephemeralPatterns,
        probes,
        elapsedMs: Date.now() - startedAt,
        lastKind,
      };
    }

    // Step 2: 在命中分组内二分出具体的单条字符串
    let segLo = 0;
    let segHi = hitGroup.length - 1;
    while (segLo < segHi && canProbe()) {
      const mid = Math.floor((segLo + segHi) / 2);
      const res = await runProbe(hitGroup.slice(segLo, mid + 1).join('\n'));
      if (!res) break;
      if (res.blocked) segHi = mid;
      else segLo = mid + 1;
    }
    const targetSeg = hitGroup[segLo];
    if (!targetSeg || targetSeg.length < MIN_PATTERN_LEN) break;

    // Step 3: 在 targetSeg 内二分缩小右边界
    let endLo = MIN_PATTERN_LEN;
    let endHi = targetSeg.length;
    while (endLo < endHi && canProbe()) {
      const mid = safeMidIndex(targetSeg, Math.floor((endLo + endHi) / 2));
      if (mid <= endLo) break;
      const res = await runProbe(targetSeg.slice(0, mid));
      if (!res) break;
      if (res.blocked) endHi = mid;
      else endLo = mid + 1;
    }
    const end = endLo;

    // Step 4: 从右边界向前缩小左边界（先查 128 字符窗口，必要时退回到 0）
    let startLo = Math.max(0, end - 128);
    let startHi = Math.max(startLo, end - MIN_PATTERN_LEN);
    if (startLo > 0 && canProbe()) {
      const winRes = await runProbe(targetSeg.slice(startLo, end));
      if (winRes && !winRes.blocked) startLo = 0;
    }
    while (startLo < startHi && canProbe()) {
      const mid = safeMidIndex(targetSeg, Math.ceil((startLo + startHi) / 2));
      if (mid >= startHi && startHi - startLo > 1) break;
      const res = await runProbe(targetSeg.slice(mid, end));
      if (!res) break;
      if (res.blocked) startLo = mid;
      else startHi = mid - 1;
    }

    const rawTrigger = targetSeg.slice(startLo, end);
    if (!rawTrigger || rawTrigger.length < MIN_PATTERN_LEN) break;

    // Step 5: 验证打散效果，决定持久化还是仅本次原地生效
    let resolvedPattern = '';
    let shouldPersist = false;

    const candidateNormalized = normalizeLearnedPattern(rawTrigger);
    if (candidateNormalized) {
      const splitVal = sanitize.splitMatchedKeyword(candidateNormalized);
      const patched = replacePatternCaseInsensitive(targetSeg, candidateNormalized, splitVal);
      const verify = await runProbe(patched);
      if (verify && !verify.blocked) {
        resolvedPattern = candidateNormalized;
        shouldPersist = true;
      }
    }

    // 若触发串较长（>64）或直接打散未通过，尝试提取紧凑特征子片段并逐一验证
    if (!resolvedPattern && rawTrigger.length > MIN_PATTERN_LEN) {
      const compacts = extractCompactCandidates(rawTrigger);
      for (const comp of compacts) {
        if (!canProbe()) break;
        const splitVal = sanitize.splitMatchedKeyword(comp);
        const patched = replacePatternCaseInsensitive(targetSeg, comp, splitVal);
        const verify = await runProbe(patched);
        if (verify && !verify.blocked) {
          resolvedPattern = comp;
          shouldPersist = true;
          break;
        }
      }
    }

    // 兜底：若精确短语（即使 >64 或普通词）原地打散能绕过本次拦截，仅作为本次一次性规则生效，不污染全局词表
    if (!resolvedPattern && rawTrigger.length <= 256) {
      const splitVal = sanitize.splitMatchedKeyword(rawTrigger);
      const patched = replacePatternCaseInsensitive(targetSeg, rawTrigger, splitVal);
      const verify = await runProbe(patched);
      if (verify && !verify.blocked) {
        resolvedPattern = rawTrigger;
        shouldPersist = false;
      }
    }

    if (!resolvedPattern) {
      break;
    }

    const lower = resolvedPattern.toLowerCase();
    if (shouldPersist && !existingSet.has(lower)) {
      learnedPatterns.push(resolvedPattern);
      existingSet.add(lower);
    } else if (!shouldPersist) {
      ephemeralPatterns.push(resolvedPattern);
    }

    // 把已学规则应用到所有段，检查是否还有第二个触发词
    segments = applyPatternsToSegments(segments, [resolvedPattern]);
  }

  const totalFound = learnedPatterns.length + ephemeralPatterns.length;
  return {
    ok: totalFound > 0,
    reason: totalFound > 0 ? 'learned_partial_or_complete' : 'unable_to_bypass',
    learnedPatterns,
    ephemeralPatterns,
    probes,
    elapsedMs: Date.now() - startedAt,
    lastKind,
  };
}

module.exports = {
  DEFAULT_MAX_RULES,
  MIN_PATTERN_LEN,
  MAX_PATTERN_LEN,
  extractWafEventId,
  detectWafBlock,
  normalizeLearnedPattern,
  createWafRuleStore,
  collectScannableSegments,
  learnWafTriggers,
};
