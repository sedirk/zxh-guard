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
const MAX_PROBE_BATCH_CHARS = 60_000;
const MAX_EXACT_WINDOW_CHARS = 2048;
const DEFAULT_MAX_ROUNDS = 6;
const DEFAULT_MAX_PROBES = 96;
const DEFAULT_TIMEOUT_MS = 12_000;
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
const WAF_TITLE_FORBIDDEN_RE = /<title[^>]*>\s*(?:访问(?:被)?禁止|403\s+forbidden)\s*<\/title>/i;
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

  // 经隧道返回不含校园认证提醒词的 HTTP 403 HTML：标为疑似 WAF，需经 0-Token 基线探针甄别
  if (routeKind === 'tunnel' && status === 403 && sanitize.isHtmlContentType(ct)) {
    return {
      kind: 'waf-403',
      confidence: 'suspected',
      eventId,
      server,
      reason: 'tunnel-http403-html',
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
  // 优先提取带语法特征的片段（如 <!ENTITY, <!DOCTYPE, <?php, ${jndi:ldap:, $_POST, subprocess.Popen, eval(）
  const regexes = [
    /<[!%?][A-Za-z0-9_:-]{2,30}/g,
    /<\/?[A-Za-z][A-Za-z0-9_-]{1,24}/g,
    /\$\{[A-Za-z0-9_.:-]{2,40}/g,
    /\$\([A-Za-z0-9_./ -]{2,32}/g,
    /\$_[A-Za-z]{2,20}/g,
    /[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\s*\(?/g,
    /[A-Za-z_][A-Za-z0-9_]{2,32}\s*\(/g,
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

function groupCharLength(grp) {
  let len = 0;
  for (let i = 0; i < grp.length; i += 1) len += grp[i].length + 1;
  return len;
}

/**
 * 尾部优先 + 倒序分批 + 批内右侧优先二分定位被 WAF 拦截的分组：
 * - 返回 >= 0：命中分组下标
 * - 返回 -1：所有未确认分组均已探测通过（无触发）
 * - 返回 -2：探针预算耗尽或请求被取消
 */
async function locateBlockedGroup(groups, cleanGroups, runProbe) {
  const dirty = [];
  for (let i = 0; i < groups.length; i += 1) {
    if (!cleanGroups[i]) dirty.push(i);
  }
  if (dirty.length === 0) return -1;

  // 1) 尾部优先快速路径：长上下文中最新触发点通常位于最后一个未验证分组，1 次探针直接命中
  const tailIdx = dirty[dirty.length - 1];
  const tailRes = await runProbe(groups[tailIdx].join('\n'));
  if (!tailRes) return -2;
  if (tailRes.blocked) return tailIdx;
  cleanGroups[tailIdx] = true;
  dirty.pop();
  if (dirty.length === 0) return -1;

  // 2) 剩余分组按 MAX_PROBE_BATCH_CHARS 打包，倒序扫描 + 批内右侧优先二分
  const batches = [];
  let curBatch = [];
  let curChars = 0;
  for (let i = dirty.length - 1; i >= 0; i -= 1) {
    const idx = dirty[i];
    const gLen = groupCharLength(groups[idx]);
    if (curBatch.length > 0 && curChars + gLen > MAX_PROBE_BATCH_CHARS) {
      batches.push(curBatch.reverse());
      curBatch = [];
      curChars = 0;
    }
    curBatch.push(idx);
    curChars += gLen;
  }
  if (curBatch.length > 0) batches.push(curBatch.reverse());

  for (const batch of batches) {
    if (batch.length === 1) {
      const idx = batch[0];
      const res = await runProbe(groups[idx].join('\n'));
      if (!res) return -2;
      if (res.blocked) return idx;
      cleanGroups[idx] = true;
      continue;
    }
    const merged = batch.map((idx) => groups[idx].join('\n')).join('\n');
    const batchRes = await runProbe(merged);
    if (!batchRes) return -2;
    if (!batchRes.blocked) {
      for (const idx of batch) cleanGroups[idx] = true;
      continue;
    }
    // 批内右侧优先二分定位
    let lo = 0;
    let hi = batch.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const rightIndices = batch.slice(mid + 1, hi + 1);
      const rRes = await runProbe(rightIndices.map((idx) => groups[idx].join('\n')).join('\n'));
      if (!rRes) return -2;
      if (rRes.blocked) {
        lo = mid + 1;
      } else {
        for (const idx of rightIndices) cleanGroups[idx] = true;
        hi = mid;
      }
    }
    return batch[lo];
  }

  return -1;
}

/**
 * 轻量二分自学习：
 * @param {object} params
 * @param {Buffer|string} params.bodyBuffer 当前被 WAF 拦截的请求体
 * @param {(sampleText: string) => Promise<{ blocked: boolean, kind?: string, status?: number }>} params.probeFn 无害探针函数
 * @param {string[]} [params.existingPatterns] 已有脱敏词表
 * @param {number} [params.maxRounds=6] 最多识别几条不同触发点
 * @param {number} [params.maxProbes=96] 最大探针次数硬上限
 * @param {number} [params.timeoutMs=12000] 总耗时硬上限
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{
 *   ok: boolean,
 *   reason: string,
 *   learnedPatterns: string[],
 *   ephemeralPatterns: string[],
 *   exactReplacements: Array<{ find: string, replace: string }>,
 *   probes: number,
 *   elapsedMs: number,
 *   lastKind: string,
 * }>}
 */
async function learnWafTriggers({
  bodyBuffer,
  probeFn,
  existingPatterns = [],
  maxRounds = DEFAULT_MAX_ROUNDS,
  maxProbes = DEFAULT_MAX_PROBES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = null,
} = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const probeLimit = Math.max(6, Number(maxProbes) || DEFAULT_MAX_PROBES);
  const roundLimit = Math.max(1, Math.min(10, Number(maxRounds) || DEFAULT_MAX_ROUNDS));

  let probes = 0;
  let lastKind = '';
  const learnedPatterns = [];
  const ephemeralPatterns = [];
  const exactReplacements = [];
  const exactFindSet = new Set();
  const existingSet = new Set((existingPatterns || []).map((p) => String(p).toLowerCase()));

  const remainingProbes = () => probeLimit - probes;
  const canProbe = () => probes < probeLimit && Date.now() < deadline && !(signal && signal.aborted);
  // 为 Step 5 验证与窗口兜底预留至少 2 次探针，防止在长段二分中提前把预算耗光
  const canSearchProbe = () => remainingProbes() > 2 && Date.now() < deadline && !(signal && signal.aborted);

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
      exactReplacements,
      probes,
      elapsedMs: Date.now() - startedAt,
      lastKind,
    };
  }

  const segments = collectScannableSegments(bodyBuffer);
  if (segments.length === 0) {
    return {
      ok: false,
      reason: 'no_scannable_segments',
      learnedPatterns,
      ephemeralPatterns,
      exactReplacements,
      probes,
      elapsedMs: Date.now() - startedAt,
      lastKind,
    };
  }

  const groups = groupSegments(segments);
  const cleanGroups = new Array(groups.length).fill(false);

  const applyPatternToDirtyGroups = (pattern) => {
    const matcher = sanitize.compileOutboundMatcher([pattern]);
    if (!matcher) return 0;
    let mutated = 0;
    for (let gi = 0; gi < groups.length; gi += 1) {
      if (cleanGroups[gi]) continue;
      const grp = groups[gi];
      for (let si = 0; si < grp.length; si += 1) {
        const res = sanitize.rewriteSafeString(grp[si], matcher);
        if (res.count > 0 && res.text !== grp[si]) {
          grp[si] = res.text;
          mutated += res.count;
        }
      }
    }
    return mutated;
  };

  const applyExactToDirtyGroups = (exactItem) => {
    let mutated = 0;
    for (let gi = 0; gi < groups.length; gi += 1) {
      if (cleanGroups[gi]) continue;
      const grp = groups[gi];
      for (let si = 0; si < grp.length; si += 1) {
        if (grp[si].includes(exactItem.find)) {
          const parts = grp[si].split(exactItem.find);
          mutated += parts.length - 1;
          grp[si] = parts.join(exactItem.replace);
        }
      }
    }
    return mutated;
  };

  for (let round = 0; round < roundLimit && canProbe(); round += 1) {
    // Step 1: 尾部优先 + 倒序批量二分找出被拦截的分组（跳过已确认安全的分组）
    const hitGroupIdx = await locateBlockedGroup(groups, cleanGroups, runProbe);

    if (hitGroupIdx === -2) {
      break;
    }

    if (hitGroupIdx === -1) {
      // 如果第 1 轮都没找到触发段，说明请求正文在探针条件下未被拦（可能是偶发上游 502 或其他非正文因素）
      if (round === 0) {
        return {
          ok: false,
          reason: 'no_trigger_reproduced',
          learnedPatterns,
          ephemeralPatterns,
          exactReplacements,
          probes,
          elapsedMs: Date.now() - startedAt,
          lastKind,
        };
      }
      // 已经学出至少 1 条规则/替换且所有分组全部通过！
      return {
        ok: true,
        reason: 'learned_and_verified',
        learnedPatterns,
        ephemeralPatterns,
        exactReplacements,
        probes,
        elapsedMs: Date.now() - startedAt,
        lastKind,
      };
    }

    const hitGroup = groups[hitGroupIdx];

    // Step 2: 在命中分组内右侧优先二分出具体的单条字符串
    let segLo = 0;
    let segHi = hitGroup.length - 1;
    while (segLo < segHi && canProbe()) {
      const mid = Math.floor((segLo + segHi) / 2);
      const res = await runProbe(hitGroup.slice(mid + 1, segHi + 1).join('\n'));
      if (!res) break;
      if (res.blocked) segLo = mid + 1;
      else segHi = mid;
    }
    if (segLo !== segHi) break;
    const targetSeg = hitGroup[segLo];
    if (!targetSeg || targetSeg.length < MIN_PATTERN_LEN) break;

    // Step 3: 在 targetSeg 内二分缩小右边界（精确收敛：slice(0, end) 必触发）
    let endLo = MIN_PATTERN_LEN;
    let endHi = targetSeg.length;
    while (endLo < endHi && canSearchProbe()) {
      let mid = safeMidIndex(targetSeg, Math.floor((endLo + endHi) / 2));
      if (mid >= endHi) mid = Math.floor((endLo + endHi) / 2);
      if (mid < endLo || mid >= endHi) break;
      const res = await runProbe(targetSeg.slice(0, mid));
      if (!res) break;
      if (res.blocked) endHi = mid;
      else endLo = mid + 1;
    }
    const end = endHi;

    // Step 4: 从右边界向前缩小左边界（先查 128 窗口，再查 512 窗口，最后退回 0）
    let startLo = Math.max(0, end - 128);
    let startHi = Math.max(startLo, end - MIN_PATTERN_LEN);
    if (startLo > 0 && canSearchProbe()) {
      const winRes = await runProbe(targetSeg.slice(startLo, end));
      if (winRes && !winRes.blocked) {
        const midWinStart = Math.max(0, end - 512);
        if (midWinStart > 0 && midWinStart < startLo && canSearchProbe()) {
          const winRes2 = await runProbe(targetSeg.slice(midWinStart, end));
          startLo = (winRes2 && winRes2.blocked) ? midWinStart : 0;
        } else {
          startLo = 0;
        }
      }
    }
    while (startLo < startHi && canSearchProbe()) {
      let mid = safeMidIndex(targetSeg, Math.ceil((startLo + startHi) / 2));
      if (mid <= startLo || mid > startHi) mid = Math.ceil((startLo + startHi) / 2);
      if (mid <= startLo || mid > startHi) break;
      const res = await runProbe(targetSeg.slice(mid, end));
      if (!res) break;
      if (res.blocked) startLo = mid;
      else startHi = mid - 1;
    }

    const verifyBase = targetSeg.slice(0, end);
    const rawTrigger = targetSeg.slice(startLo, end);
    if (!rawTrigger || rawTrigger.length < MIN_PATTERN_LEN) break;

    // Step 5: 在 verifyBase（首触发前缀）上验证打散效果，避免同段后半部第二个触发词干扰验证
    let resolvedPattern = '';
    let shouldPersist = false;
    let resolvedExact = null;

    // 5a: 若 rawTrigger 通过安全校验，直接验证通用模式持久化
    const candidateNormalized = normalizeLearnedPattern(rawTrigger);
    if (candidateNormalized && canProbe()) {
      const splitVal = sanitize.splitMatchedKeyword(candidateNormalized);
      if (splitVal !== candidateNormalized) {
        const patched = replacePatternCaseInsensitive(verifyBase, candidateNormalized, splitVal);
        const verify = await runProbe(patched);
        if (verify && !verify.blocked) {
          resolvedPattern = candidateNormalized;
          shouldPersist = true;
        }
      }
    }

    // 5b: 若触发串较长或直接打散未通过，尝试提取紧凑语法特征子片段（最多 6 个，预留至少 1 次给窗口兜底）
    if (!resolvedPattern && rawTrigger.length > MIN_PATTERN_LEN && remainingProbes() > 1) {
      const compacts = extractCompactCandidates(rawTrigger).slice(0, 6);
      for (const comp of compacts) {
        if (remainingProbes() <= 1 || !canProbe()) break;
        const splitVal = sanitize.splitMatchedKeyword(comp);
        if (splitVal === comp) continue;
        const patched = replacePatternCaseInsensitive(verifyBase, comp, splitVal);
        const verify = await runProbe(patched);
        if (verify && !verify.blocked) {
          resolvedPattern = comp;
          shouldPersist = true;
          break;
        }
      }
    }

    // 5c: 窗口级精确替换兜底（不污染全局持久化词表，仅对本次请求命中的局部片段零宽中和）
    if (!resolvedPattern && rawTrigger.length <= MAX_EXACT_WINDOW_CHARS && canProbe()) {
      const neutralized = sanitize.neutralizeTextWithMarker(rawTrigger);
      if (neutralized !== rawTrigger) {
        const patched = verifyBase.split(rawTrigger).join(neutralized);
        const verify = await runProbe(patched);
        if (verify && !verify.blocked) {
          resolvedExact = { find: rawTrigger, replace: neutralized };
        }
      }
    }

    // 5d: 终极局部窗口兜底（若预算提前截断或跨度偏大，尝试对末尾 512 字符窗口做零宽中和）
    if (!resolvedPattern && !resolvedExact && canProbe()) {
      const fallbackWin = verifyBase.slice(Math.max(0, verifyBase.length - 512));
      if (fallbackWin.length >= MIN_PATTERN_LEN && fallbackWin !== rawTrigger) {
        const neutralized = sanitize.neutralizeTextWithMarker(fallbackWin);
        if (neutralized !== fallbackWin) {
          const patched = verifyBase.split(fallbackWin).join(neutralized);
          const verify = await runProbe(patched);
          if (verify && !verify.blocked) {
            resolvedExact = { find: fallbackWin, replace: neutralized };
          }
        }
      }
    }

    if (!resolvedPattern && !resolvedExact) {
      break;
    }

    let mutated = 0;
    if (resolvedPattern) {
      const lower = resolvedPattern.toLowerCase();
      if (shouldPersist && !existingSet.has(lower)) {
        learnedPatterns.push(resolvedPattern);
        existingSet.add(lower);
      } else if (!shouldPersist) {
        ephemeralPatterns.push(resolvedPattern);
      }
      mutated = applyPatternToDirtyGroups(resolvedPattern);
    } else if (resolvedExact) {
      if (!exactFindSet.has(resolvedExact.find)) {
        exactFindSet.add(resolvedExact.find);
        exactReplacements.push(resolvedExact);
      }
      mutated = applyExactToDirtyGroups(resolvedExact);
    }

    // 防原地空转：若本轮规则未对剩余脏组产生实际改写，立刻终止
    if (mutated === 0) {
      break;
    }
  }

  const totalFound = learnedPatterns.length + ephemeralPatterns.length + exactReplacements.length;
  return {
    ok: totalFound > 0,
    reason: totalFound > 0 ? 'learned_partial_or_complete' : 'unable_to_bypass',
    learnedPatterns,
    ephemeralPatterns,
    exactReplacements,
    probes,
    elapsedMs: Date.now() - startedAt,
    lastKind,
  };
}

module.exports = {
  DEFAULT_MAX_RULES,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_MAX_PROBES,
  DEFAULT_TIMEOUT_MS,
  MIN_PATTERN_LEN,
  MAX_PATTERN_LEN,
  extractWafEventId,
  detectWafBlock,
  normalizeLearnedPattern,
  createWafRuleStore,
  collectScannableSegments,
  learnWafTriggers,
};
