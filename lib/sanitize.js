'use strict';

/**
 * 模块 5：校外 HTML / 乱码入路屏蔽。
 * 清理规则移植自 dsh-zhixiaohang-guard（MIT）的 clean_zxh 纯 JS 版：
 * 上游返回校园统一认证整页 HTML（含巨型 base64）时，一个字节都不透传给模型上下文，
 * 只换成一两句短提示。
 */

const RE = {
  base64: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{24,}={0,2}(?![A-Za-z0-9+/=])/g,
  dataUri: /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=\s]*/gi,
  script: /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
  comment: /<!--[\s\S]*?-->/g,
  tag: /<[^<>]{0,20000}?>/g,
  inlineTag: /<\/?(?:a|abbr|b|bdi|bdo|big|cite|code|del|em|font|i|ins|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|time|tt|u|var|wbr)\b[^<>]{0,2000}?>/gi,
  danglingTag: /<[/!?A-Za-z][^<>\n]*$/,
  trailingJunk: /["'/>=`\\]+$/,
  cjk: /[\u3400-\u9fff\uf900-\ufaff]/,
  pureSymbols: /^[\W_]+$/,
  tokenOnly: /^[A-Za-z0-9+/=]{24,}$/,
  htmlTag: /<[a-zA-Z][^>]*>|<\/?[a-zA-Z][^<>]*/,
  pngMagic: 'iVBORw0KGgo',
};

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×', divide: '÷', frac12: '½',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  larr: '←', rarr: '→', ne: '≠', le: '≤', ge: '≥', infin: '∞', minus: '−', middot: '·', bull: '•',
  sect: '§', para: '¶', euro: '€', pound: '£', yen: '¥', cent: '¢', shy: '', zwj: '', zwnj: '',
};

function decodeEntities(text) {
  if (typeof text !== 'string' || text.indexOf('&') < 0) return text;
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try { return String.fromCodePoint(code); } catch { return match; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : match;
  });
}

/** base64 块能还原成 HTML 或含中文的文字时返回它，否则 null。 */
function tryBase64Text(blob) {
  try {
    if (typeof blob !== 'string' || blob.length === 0) return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(blob)) return null;
    if (blob.length % 4 === 1) return null;
    const buf = Buffer.from(blob, 'base64');
    if (buf.length === 0) return null;
    for (const encoding of ['utf-8', 'gb18030']) {
      let text;
      try { text = new TextDecoder(encoding, { fatal: true }).decode(buf); } catch { continue; }
      if (!text) continue;
      if (text.includes('<') && text.includes('>')) return text;
      if (RE.cjk.test(text)) return text;
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** 整段是 JSON 时把里面的字符串抽出来（有些网关把 HTML 塞进 {"msg": ...}）。 */
function maybeJsonText(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return text;
  let data;
  try { data = JSON.parse(trimmed); } catch { return text; }
  const parts = [];
  const walk = (node) => {
    if (typeof node === 'string') parts.push(node);
    else if (Array.isArray(node)) for (const item of node) walk(item);
    else if (node && typeof node === 'object') for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  return parts.length > 0 ? parts.join('\n') : text;
}

function looksLikeGarbage(line) {
  if (RE.cjk.test(line)) return false;
  const core = line.replace(/\s+/g, '');
  if (core.length >= 200) return true;
  if (core.length >= 24 && RE.tokenOnly.test(core)) return true;
  return RE.pureSymbols.test(core);
}

function stripOnce(text, keepTokens) {
  let value = text;
  let base64 = 0;
  let tags = 0;
  value = value.replace(RE.dataUri, () => { base64 += 1; return ' '; });
  value = value.replace(RE.comment, ' ');
  value = value.replace(RE.script, ' ');
  if (!keepTokens) {
    value = value.replace(RE.base64, (match) => {
      base64 += 1;
      const decoded = tryBase64Text(match);
      return decoded ? ` ${decoded} ` : ' ';
    });
  }
  value = value.replace(RE.inlineTag, () => { tags += 1; return ''; });
  value = value.replace(RE.tag, () => { tags += 1; return '\n'; });
  return { text: value, base64, tags };
}

function cleanGarbled(text, options = {}) {
  const keepTokens = options.keepTokens === true;
  let value = typeof text === 'string' ? text : '';
  value = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  value = maybeJsonText(value);

  let base64 = 0;
  let tags = 0;
  for (let round = 0; round < 3; round += 1) {
    const next = stripOnce(value, keepTokens);
    base64 += next.base64;
    tags += next.tags;
    const changed = next.text !== value;
    value = next.text;
    if (!changed) break;
  }

  value = decodeEntities(value);
  value = value.replace(/\xa0/g, ' ').replace(/\u200b/g, '').replace(/\ufeff/g, '').replace(/\u3000/g, ' ');

  const lines = [];
  for (const rawLine of value.split('\n')) {
    let line = rawLine.replace(/[ \t]+/g, ' ').trim();
    if (!line) continue;
    if (RE.danglingTag.test(line)) {
      tags += 1;
      line = line.replace(RE.danglingTag, '').trim().replace(RE.trailingJunk, '').trim();
    }
    if (!line) continue;
    if (!keepTokens && looksLikeGarbage(line)) continue;
    lines.push(line);
  }
  return { text: lines.join('\n'), base64, tags };
}

function pickReminder(cleaned, sanitizeConfig) {
  const keys = [...(sanitizeConfig.reminderKeys || []), ...(sanitizeConfig.weakReminderKeys || [])];
  if (typeof cleaned !== 'string' || cleaned.length === 0 || keys.length === 0) return '';
  return cleaned.split('\n').filter((line) => keys.some((key) => line.includes(key))).join('\n');
}

/** 页面特征：data URI / PNG 魔数 / HTML 标签 / base64 块组合。 */
function hasPageShape(text) {
  if (typeof text !== 'string' || text.length < 8) return false;
  if (/data:image\/[\w.+-]+\/[\w.+-]+;base64,/i.test(text)) return true;
  if (text.includes(RE.pngMagic)) return true;
  const html = RE.htmlTag.test(text);
  RE.base64.lastIndex = 0;
  const b64 = RE.base64.test(text);
  RE.base64.lastIndex = 0;
  return html && b64;
}

/** 判定这段文本是不是“校外乱码/登录拦截页”。 */
function looksOffCampus(text, sanitizeConfig) {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (/data:image\/[\w.+-]+\/[\w.+-]+;base64,/i.test(text)) return true;
  if (text.includes(RE.pngMagic)) return true;
  if ((sanitizeConfig.reminderKeys || []).some((key) => text.includes(key))) return true;
  const weak = (sanitizeConfig.weakReminderKeys || []).some((key) => text.includes(key));
  if (weak && sanitizeConfig.weakKeysRequireCorroboration === false) return true;
  const page = hasPageShape(text);
  if (weak && page) return true;
  return page;
}

/** 组装对外短提示：默认文案 + 能提取到的“仅限校内访问”整句，并截到上限。 */
function composeNotice(rawText, sanitizeConfig) {
  const cleaned = cleanGarbled(rawText, { keepTokens: false }).text;
  const sentence = pickReminder(cleaned, sanitizeConfig);
  let notice = sanitizeConfig.notice;
  if (sentence && !notice.includes(sentence)) notice = `${notice}\n${sentence}`;
  const limit = Number(sanitizeConfig.maxNoticeChars) || 200;
  if (notice.length > limit) notice = notice.slice(0, limit);
  return notice;
}

/** 提取上游 HTML 响应的脱敏诊断摘要（Server 头、<title> 与提示句/正文片段），用于网关日志排障。 */
function summarizeHtmlResponse(rawText, { headers = null, sanitizeConfig = null } = {}) {
  const raw = typeof rawText === 'string' ? rawText : '';
  const serverRaw = headers && (headers.server || headers.Server);
  const server = typeof serverRaw === 'string'
    ? serverRaw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 32)
    : '';
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = titleMatch
    ? decodeEntities(titleMatch[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
    : '';
  const cleaned = cleanGarbled(rawText, { keepTokens: false }).text;
  const reminder = sanitizeConfig ? pickReminder(cleaned, sanitizeConfig) : '';
  const snippet = reminder.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  return { server, title, snippet };
}
const HTML_HEAD = /^\s*(?:<!doctype\s+html|<html|<head|<body|<script|<\?xml|<meta)/i;

function looksLikeHtml(text) {
  if (typeof text !== 'string') return false;
  const head = text.slice(0, 512);
  if (HTML_HEAD.test(head)) return true;
  return /<\/html>\s*$/i.test(text.slice(-512)) && /<[a-z][^>]*>/i.test(head);
}

function isHtmlContentType(contentType) {
  return typeof contentType === 'string' && /text\/html|application\/xhtml/i.test(contentType);
}

/** 空白流签名（网关 200 + HTML 时，客户端只会报“流被截断”）。 */
function looksEmptyStream(message) {
  if (typeof message !== 'string' || message.length === 0) return false;
  return /stream ended (?:before|without)\b/i.test(message)
    || /ended pending/i.test(message)
    || /^pi-ai stream error$/i.test(message);
}

// ---- 出站防拦截脱敏与回包无损还原 ----
// 校园网串联设备会对明文请求体中的特定 Web 管理工具名（如 phpmyadmin / adminer）做大小写不敏感子串丢包，
// 导致前端网关等待 60s 后返回 HTTP 504/502 且会话历史永久卡死。
// 在发往上游前于词中插入零宽词连接符 U+2060 打断字节特征（跳过 data:...;base64,...），回包时若模型原样复述则自动剥离还原。
const OUTBOUND_MARKER = '\u2060';
let cachedMatcherKey = '';
let cachedMatcher = null;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileOutboundMatcher(keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return null;
  const normalized = [];
  const seen = new Set();
  for (const item of keywords) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length < 2) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalized.push(trimmed);
  }
  if (normalized.length === 0) return null;
  normalized.sort((a, b) => b.length - a.length);
  const cacheKey = normalized.map((k) => k.toLowerCase()).join('\0');
  if (cachedMatcher && cachedMatcherKey === cacheKey) return cachedMatcher;
  const pattern = normalized.map(escapeRegex).join('|');
  cachedMatcherKey = cacheKey;
  cachedMatcher = {
    quickRe: new RegExp(pattern, 'i'),
    replaceRe: new RegExp(pattern, 'gi'),
  };
  return cachedMatcher;
}

function neutralizeTextWithMarker(text) {
  if (typeof text !== 'string' || text.length < 2) return text;
  let out = text.replace(/[A-Za-z0-9_]{2,}/g, (seg) => {
    const pos = seg.length >= 6 ? 3 : Math.max(1, Math.floor(seg.length / 2));
    return `${seg.slice(0, pos)}${OUTBOUND_MARKER}${seg.slice(pos)}`;
  });
  // 同时打散常见 WAF 符号组合（如 <?, <%, <! , </, ${, $(, $_, .., /*, */, --, ||, &&, func(）
  out = out
    .replace(/<(?=[!?%/a-zA-Z])/g, `<${OUTBOUND_MARKER}`)
    .replace(/\$(?=[{_(])/g, `$${OUTBOUND_MARKER}`)
    .replace(/\.(?=\.)/g, `.${OUTBOUND_MARKER}`)
    .replace(/\/(?=\*)/g, `/${OUTBOUND_MARKER}`)
    .replace(/\*(?=\/)/g, `*${OUTBOUND_MARKER}`)
    .replace(/-(?=-)/g, `-${OUTBOUND_MARKER}`)
    .replace(/\|(?=\|)/g, `|${OUTBOUND_MARKER}`)
    .replace(/&(?=&)/g, `&${OUTBOUND_MARKER}`)
    .replace(/([A-Za-z0-9_])(?=\()/g, `$1${OUTBOUND_MARKER}`);
  if (out === text) {
    const pos = Math.max(1, Math.floor(text.length / 2));
    return `${text.slice(0, pos)}${OUTBOUND_MARKER}${text.slice(pos)}`;
  }
  return out;
}

function splitMatchedKeyword(word) {
  return neutralizeTextWithMarker(word);
}

function rewritePlainSegment(segment, matcher) {
  if (!segment || !matcher.quickRe.test(segment)) return { text: segment, count: 0 };
  let count = 0;
  matcher.replaceRe.lastIndex = 0;
  const text = segment.replace(matcher.replaceRe, (match) => {
    count += 1;
    return splitMatchedKeyword(match);
  });
  return { text, count };
}

const INLINE_DATA_URI_RE = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2}/gi;

function rewriteSafeString(value, matcher) {
  if (typeof value !== 'string' || value.length < 2) return { text: value, count: 0 };
  if (/^\s*data:[\w.+-]+\/[\w.+-]+;base64,/i.test(value)) return { text: value, count: 0 };
  if (!matcher.quickRe.test(value)) return { text: value, count: 0 };

  // 若字符串内嵌了 data:...;base64,... 片段，仅保护连续 base64 载荷（不吞空白与后续正文）
  INLINE_DATA_URI_RE.lastIndex = 0;
  if (!INLINE_DATA_URI_RE.test(value)) {
    INLINE_DATA_URI_RE.lastIndex = 0;
    return rewritePlainSegment(value, matcher);
  }
  INLINE_DATA_URI_RE.lastIndex = 0;
  let total = 0;
  let cursor = 0;
  let out = '';
  let match;
  while ((match = INLINE_DATA_URI_RE.exec(value)) !== null) {
    if (match.index > cursor) {
      const part = rewritePlainSegment(value.slice(cursor, match.index), matcher);
      out += part.text;
      total += part.count;
    }
    out += match[0];
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) {
    const tail = rewritePlainSegment(value.slice(cursor), matcher);
    out += tail.text;
    total += tail.count;
  }
  return { text: out, count: total };
}

const PROTECTED_VALUE_KEYS = new Set([
  'model', 'role', 'type', 'status', 'tool_choice', 'service_tier', 'truncation',
  'prompt_cache_key', 'object', 'id', 'call_id', 'item_id', 'encrypted_content',
]);

function applyExactReplacementsPlain(segment, exactReplacements) {
  let text = segment;
  let count = 0;
  for (const item of exactReplacements) {
    if (!item || typeof item.find !== 'string' || item.find.length < 2 || typeof item.replace !== 'string') continue;
    if (item.find === item.replace) continue;
    if (text.includes(item.find)) {
      const parts = text.split(item.find);
      count += parts.length - 1;
      text = parts.join(item.replace);
    }
  }
  return { text, count };
}

function applyExactReplacementsToString(value, exactReplacements) {
  if (typeof value !== 'string' || value.length < 2 || !Array.isArray(exactReplacements) || exactReplacements.length === 0) {
    return { text: value, count: 0 };
  }
  if (/^\s*data:[\w.+-]+\/[\w.+-]+;base64,/i.test(value)) {
    return { text: value, count: 0 };
  }
  INLINE_DATA_URI_RE.lastIndex = 0;
  if (!INLINE_DATA_URI_RE.test(value)) {
    INLINE_DATA_URI_RE.lastIndex = 0;
    return applyExactReplacementsPlain(value, exactReplacements);
  }
  INLINE_DATA_URI_RE.lastIndex = 0;
  let total = 0;
  let cursor = 0;
  let out = '';
  let match;
  while ((match = INLINE_DATA_URI_RE.exec(value)) !== null) {
    if (match.index > cursor) {
      const part = applyExactReplacementsPlain(value.slice(cursor, match.index), exactReplacements);
      out += part.text;
      total += part.count;
    }
    out += match[0];
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) {
    const tail = applyExactReplacementsPlain(value.slice(cursor), exactReplacements);
    out += tail.text;
    total += tail.count;
  }
  return { text: out, count: total };
}

function rewriteJsonNode(node, matcher, exactReplacements, counter, keyName = '') {
  if (typeof node === 'string') {
    let text = node;
    if (matcher) {
      const res = rewriteSafeString(text, matcher);
      counter.count += res.count;
      text = res.text;
    }
    if (exactReplacements && exactReplacements.length > 0 && !PROTECTED_VALUE_KEYS.has(keyName)) {
      const rep = applyExactReplacementsToString(text, exactReplacements);
      counter.count += rep.count;
      text = rep.text;
    }
    return text;
  }
  if (Array.isArray(node)) {
    let mutated = false;
    const next = new Array(node.length);
    for (let i = 0; i < node.length; i += 1) {
      const updated = rewriteJsonNode(node[i], matcher, exactReplacements, counter, '');
      if (updated !== node[i]) mutated = true;
      next[i] = updated;
    }
    return mutated ? next : node;
  }
  if (node !== null && typeof node === 'object') {
    let mutated = false;
    const next = {};
    for (const [key, val] of Object.entries(node)) {
      let nextKey = key;
      if (matcher && !PROTECTED_VALUE_KEYS.has(key) && matcher.quickRe.test(key)) {
        const keyRes = rewritePlainSegment(key, matcher);
        if (keyRes.count > 0) {
          nextKey = keyRes.text;
          counter.count += keyRes.count;
          mutated = true;
        }
      }
      const nextVal = rewriteJsonNode(val, matcher, exactReplacements, counter, key);
      if (nextVal !== val) mutated = true;
      next[nextKey] = nextVal;
    }
    return mutated ? next : node;
  }
  return node;
}

function rewriteOutboundPayload(bodyBuffer, sanitizeConfig, { extraKeywords = null, exactReplacements = null } = {}) {
  if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
    return { body: bodyBuffer, count: 0, restoreMarker: false };
  }
  if (!sanitizeConfig || sanitizeConfig.outboundEnabled === false) {
    return { body: bodyBuffer, count: 0, restoreMarker: false };
  }
  const baseKeywords = Array.isArray(sanitizeConfig.outboundKeywords) ? sanitizeConfig.outboundKeywords : [];
  const combined = Array.isArray(extraKeywords) && extraKeywords.length > 0
    ? baseKeywords.concat(extraKeywords)
    : baseKeywords;
  const matcher = compileOutboundMatcher(combined);
  const validExact = Array.isArray(exactReplacements)
    ? exactReplacements.filter((r) => r && typeof r.find === 'string' && r.find.length >= 2 && typeof r.replace === 'string' && r.find !== r.replace)
    : [];
  if (!matcher && validExact.length === 0) return { body: bodyBuffer, count: 0, restoreMarker: false };

  const rawText = bodyBuffer.toString('utf8');
  // 若存在精确替换或含 JSON 需转义字符（引号/反斜杠/换行）的词，跳过 rawText 快速拒绝直接解析 JSON
  const hasJsonEscapableKeyword = combined.some((k) => typeof k === 'string' && /["\\\n\r\t]/.test(k));
  if (validExact.length === 0 && !hasJsonEscapableKeyword && matcher
    && !matcher.quickRe.test(rawText) && !/\\u00[467][0-9a-f]/i.test(rawText)) {
    return { body: bodyBuffer, count: 0, restoreMarker: false };
  }
  const hadExistingMarker = rawText.includes(OUTBOUND_MARKER) || /\\u2060/i.test(rawText);
  try {
    const parsed = JSON.parse(rawText);
    const counter = { count: 0 };
    const rewritten = rewriteJsonNode(parsed, matcher, validExact, counter, '');
    if (counter.count === 0) return { body: bodyBuffer, count: 0, restoreMarker: false };
    return {
      body: Buffer.from(JSON.stringify(rewritten), 'utf8'),
      count: counter.count,
      restoreMarker: !hadExistingMarker,
    };
  } catch {
    let text = rawText;
    let total = 0;
    if (matcher) {
      const fallback = rewriteSafeString(text, matcher);
      text = fallback.text;
      total += fallback.count;
    }
    if (validExact.length > 0) {
      const rep = applyExactReplacementsToString(text, validExact);
      text = rep.text;
      total += rep.count;
    }
    if (total === 0) return { body: bodyBuffer, count: 0, restoreMarker: false };
    return {
      body: Buffer.from(text, 'utf8'),
      count: total,
      restoreMarker: !hadExistingMarker,
    };
  }
}

function stripOutboundMarker(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text;
  if (out.indexOf(OUTBOUND_MARKER) >= 0) {
    out = out.split(OUTBOUND_MARKER).join('');
  }
  if (/\\u2060/i.test(out)) {
    out = out.replace(/(\\+)u2060/gi, (match, slashes) => (
      slashes.length % 2 === 1 ? slashes.slice(0, -1) : match
    ));
  }
  return out;
}

function createOutboundMarkerStreamCleaner() {
  let carry = '';
  const tailEscapeRe = /\\+(?:u(?:2(?:0(?:6)?)?)?)?$/i;
  return {
    push(chunkText) {
      const combined = carry + (chunkText || '');
      carry = '';
      if (!combined) return '';
      const tailMatch = tailEscapeRe.exec(combined);
      if (tailMatch) {
        carry = tailMatch[0];
        const head = combined.slice(0, tailMatch.index);
        return stripOutboundMarker(head);
      }
      return stripOutboundMarker(combined);
    },
    flush() {
      if (!carry) return '';
      const rest = carry;
      carry = '';
      return stripOutboundMarker(rest);
    },
  };
}

// ---- 本地保守超长输入下界估算（防止明显超限请求发往上游触发全局熔断） ----
function countTextCharsOutsideDataUri(value, acc) {
  if (typeof value !== 'string' || value.length === 0) return;
  if (/^\s*data:[\w.+-]+\/[\w.+-]+;base64,/i.test(value)) return;
  const scanSegment = (seg) => {
    for (let i = 0; i < seg.length; i += 1) {
      const code = seg.charCodeAt(i);
      if ((code >= 0x3400 && code <= 0x9fff)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0x3000 && code <= 0x303f)
        || (code >= 0xff00 && code <= 0xffef)) {
        acc.cjkChars += 1;
      } else {
        acc.otherChars += 1;
      }
    }
  };
  INLINE_DATA_URI_RE.lastIndex = 0;
  if (!INLINE_DATA_URI_RE.test(value)) {
    INLINE_DATA_URI_RE.lastIndex = 0;
    scanSegment(value);
    return;
  }
  INLINE_DATA_URI_RE.lastIndex = 0;
  let cursor = 0;
  let match;
  while ((match = INLINE_DATA_URI_RE.exec(value)) !== null) {
    if (match.index > cursor) scanSegment(value.slice(cursor, match.index));
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) scanSegment(value.slice(cursor));
}

function collectJsonTextStats(node, acc) {
  if (typeof node === 'string') {
    countTextCharsOutsideDataUri(node, acc);
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) collectJsonTextStats(node[i], acc);
    return;
  }
  if (node !== null && typeof node === 'object') {
    for (const val of Object.values(node)) collectJsonTextStats(val, acc);
  }
}

/**
 * 极保守下界估算输入 token（跳过 base64 附件），仅用于拦截铁定超限的巨型请求（如 2M+ 会话）。
 * - 快路径：body 字节数 < limit * 2 直接跳过零开销放行；
 * - 系数：CJK 0.45 token/字（~2.22 字/token），其它字符 0.18 token/字（~5.55 字/token），保证 1M 内正常请求零误杀。
 */
function estimateInputTokensLowerBound(bodyBuffer, maxInputTokens) {
  const limit = Number(maxInputTokens) || 0;
  if (limit <= 0 || !Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
    return { exceeded: false, estimatedTokens: 0, limit, skipped: true };
  }
  if (bodyBuffer.length < limit * 2) {
    return { exceeded: false, estimatedTokens: 0, limit, skipped: true };
  }
  const rawText = bodyBuffer.toString('utf8');
  const acc = { cjkChars: 0, otherChars: 0 };
  try {
    const parsed = JSON.parse(rawText);
    collectJsonTextStats(parsed, acc);
  } catch {
    countTextCharsOutsideDataUri(rawText, acc);
  }
  const estimatedTokens = Math.floor(acc.cjkChars * 0.45 + acc.otherChars * 0.18);
  return {
    exceeded: estimatedTokens > limit,
    estimatedTokens,
    limit,
    cjkChars: acc.cjkChars,
    otherChars: acc.otherChars,
    skipped: false,
  };
}

module.exports = {
  RE,
  OUTBOUND_MARKER,
  decodeEntities,
  tryBase64Text,
  maybeJsonText,
  looksLikeGarbage,
  cleanGarbled,
  pickReminder,
  hasPageShape,
  looksOffCampus,
  composeNotice,
  summarizeHtmlResponse,
  looksLikeHtml,
  isHtmlContentType,
  looksEmptyStream,
  splitMatchedKeyword,
  neutralizeTextWithMarker,
  rewriteSafeString,
  compileOutboundMatcher,
  rewriteOutboundPayload,
  stripOutboundMarker,
  createOutboundMarkerStreamCleaner,
  estimateInputTokensLowerBound,
};
