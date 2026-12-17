'use strict';

/**
 * 仅 DS 1214 模式 (实验性) 专用守卫与诊断模块：
 * 当用户在配置中开启 ds1214Only 时，所有生效的本地端点（单端点 41900 或多端点 41901+）
 * 统一强制走最新实测验证的 DS 1214 双通道直透传映射（严禁跨协议桥接与错误交叉组合）：
 *  1) 通道 A（Responses · 峰谷半价主力）：
 *     - 路径：POST /v1/responses（模型严格锁定 deepseek-v4.1-flash，预期上游返回标签 deepseek/deepseek-flash）
 *     - 强制无状态规范化（store: false），拦截非空 previous_response_id（上游双子池无粘性必返 409）
 *     - O(1) 内存采集双子池（Pool A: content+encrypted / Pool B: summary）与 KV 缓存命中诊断
 *  2) 通道 B（Chat Completions · 标准 Chat）：
 *     - 路径：POST /v1/chat/completions（模型严格锁定 deepseek-flash，预期上游返回标签 deepseek-v4.1-flash-1214）
 *     - 全天 1× 平价、默认思考开启、稳定 KV 缓存直透传
 *  3) 拦截其余路径（如 /v1/messages）以及会落回 1017 权重的交叉组合（如 deepseek-flash × responses、
 *     deepseek-v4.1-flash × chat），彻底禁用 Responses -> Chat 自动桥接与 404 回退。
 *
 * 注意：上游路由与权重策略不稳定且可能随时调整，本模式明确标注为「(实验性)」。
 */

const MODE_VERSION = '1.10.0';
const MODE_EXPERIMENTAL = true;
const MODE_LABEL = '仅 DS 1214 模式 (实验性)';

const CHANNELS = Object.freeze({
  responses: Object.freeze({
    route: 'responses',
    path: '/v1/responses',
    suffix: '/responses',
    protocol: 'openai:/v1/responses',
    allowedModel: 'deepseek-v4.1-flash',
    expectedUpstreamModel: 'deepseek/deepseek-flash',
    statelessOnly: true,
    pricingHint: 'offpeak_half',
  }),
  chat: Object.freeze({
    route: 'chat',
    path: '/v1/chat/completions',
    suffix: '/chat/completions',
    protocol: 'openai:/v1/chat/completions',
    allowedModel: 'deepseek-flash',
    expectedUpstreamModel: 'deepseek-v4.1-flash-1214',
    statelessOnly: false,
    pricingHint: 'flat_1x',
  }),
});

const ALLOWED_MODEL = CHANNELS.responses.allowedModel;
const EXPECTED_UPSTREAM_MODEL = CHANNELS.responses.expectedUpstreamModel;
const ALLOWED_MODELS = Object.freeze([CHANNELS.responses.allowedModel, CHANNELS.chat.allowedModel]);

function getChannelSpec(routeKind = 'responses') {
  return routeKind === 'chat' ? CHANNELS.chat : CHANNELS.responses;
}

function openaiError(type, message, extra = null) {
  const payload = {
    error: {
      message: String(message || 'invalid request'),
      type: type || 'invalid_request_error',
    },
  };
  if (extra && typeof extra === 'object') {
    Object.assign(payload.error, extra);
  }
  return payload;
}

/**
 * 严格路由守卫：仅允许 OPTIONS、状态/健康、GET /v1/models、
 * POST /v1/responses（deepseek-v4.1-flash）与 POST /v1/chat/completions（deepseek-flash）。
 * 拒绝 /v1/messages 等所有其他路径以防止误落入非 1214 权重渠道。
 */
function classifyDs1214Route(method, pathname) {
  const upperMethod = String(method || 'GET').toUpperCase();
  const cleanPath = String(pathname || '/');
  if (upperMethod === 'OPTIONS') {
    return { action: 'cors' };
  }
  if (
    upperMethod === 'GET'
    && (cleanPath === '/' || cleanPath === '/health' || cleanPath === '/healthz' || cleanPath === '/status' || cleanPath === '/ds1214/status')
  ) {
    return { action: 'status' };
  }
  if (
    upperMethod === 'GET'
    && (cleanPath === '/v1/models' || cleanPath === '/v1/models/' || cleanPath === '/models' || cleanPath === '/models/')
  ) {
    return { action: 'models' };
  }
  if (
    upperMethod === 'POST'
    && (cleanPath === '/v1/responses' || cleanPath === '/v1/responses/' || cleanPath === '/responses' || cleanPath === '/responses/')
  ) {
    return { action: 'responses', channel: CHANNELS.responses };
  }
  if (
    upperMethod === 'POST'
    && (
      cleanPath === '/v1/chat/completions'
      || cleanPath === '/v1/chat/completions/'
      || cleanPath === '/chat/completions'
      || cleanPath === '/chat/completions/'
    )
  ) {
    return { action: 'chat', channel: CHANNELS.chat };
  }
  return {
    action: 'reject_path',
    status: 403,
    error: openaiError(
      'invalid_request_error',
      `⚠️ [${MODE_LABEL}] 仅放行 POST /v1/responses（模型 ${CHANNELS.responses.allowedModel}，峰谷半价）、POST /v1/chat/completions（模型 ${CHANNELS.chat.allowedModel}）以及 GET /v1/models、GET /status；已拦截 ${upperMethod} ${cleanPath}。如需访问其他接口请关闭「${MODE_LABEL}」。`,
      {
        code: 'ds1214_path_not_allowed',
        allowed_path: CHANNELS.responses.path,
        allowed_paths: [CHANNELS.responses.path, CHANNELS.chat.path],
        allowed_channels: [
          { path: CHANNELS.responses.path, model: CHANNELS.responses.allowedModel },
          { path: CHANNELS.chat.path, model: CHANNELS.chat.allowedModel },
        ],
        experimental: true,
      },
    ),
  };
}

function countReplayedReasoningItems(input) {
  if (!Array.isArray(input)) return 0;
  let count = 0;
  for (const item of input) {
    if (item && typeof item === 'object' && item.type === 'reasoning') count += 1;
  }
  return count;
}

/**
 * 校验并规范化 DS 1214 推理请求体（按通道锁定路径与模型一一对应）：
 * - responses 通道：严格锁定 model === 'deepseek-v4.1-flash'；拦截非空 previous_response_id；规范化 store: false；
 * - chat 通道：严格锁定 model === 'deepseek-flash'；原样透传 messages / tools / reasoning_effort 等字段。
 */
function validateAndPrepareDs1214Request(bodyBuffer, routeKind = 'responses') {
  const channel = getChannelSpec(routeKind);
  const isChat = channel.route === 'chat';
  if (!bodyBuffer || bodyBuffer.length === 0) {
    return {
      ok: false,
      status: 400,
      reason: 'invalid_body',
      route: channel.route,
      error: openaiError(
        'invalid_request_error',
        `⚠️ [${MODE_LABEL}] 请求体为空，请发送合法的 ${isChat ? 'OpenAI Chat Completions' : 'OpenAI Responses'} JSON（需包含 model: "${channel.allowedModel}"）。`,
        { code: 'ds1214_empty_body', route: channel.route, allowed_model: channel.allowedModel, experimental: true },
      ),
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyBuffer.toString('utf8'));
  } catch {
    return {
      ok: false,
      status: 400,
      reason: 'invalid_body',
      route: channel.route,
      error: openaiError(
        'invalid_request_error',
        `⚠️ [${MODE_LABEL}] 请求体不是合法的 JSON 对象。`,
        { code: 'ds1214_invalid_json', route: channel.route, experimental: true },
      ),
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      reason: 'invalid_body',
      route: channel.route,
      error: openaiError(
        'invalid_request_error',
        `⚠️ [${MODE_LABEL}] 请求体必须是 JSON 对象。`,
        { code: 'ds1214_invalid_body', route: channel.route, experimental: true },
      ),
    };
  }

  const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (model !== channel.allowedModel) {
    const other = isChat ? CHANNELS.responses : CHANNELS.chat;
    const crossHint = model === other.allowedModel
      ? `（提示：模型 ${other.allowedModel} 的 1214 通道位于 POST ${other.path}，在 ${channel.path} 上调用会落回非 1214 权重，已为您拦截）`
      : '';
    return {
      ok: false,
      status: 400,
      reason: 'rejected_model',
      route: channel.route,
      model,
      error: openaiError(
        'invalid_request_error',
        `⚠️ [${MODE_LABEL}] ${channel.path} 仅允许模型 ${channel.allowedModel}（当前收到: ${model || '(空)'}），已本地拦截${crossHint}。如需使用其他模型请关闭「${MODE_LABEL}」。`,
        {
          code: 'ds1214_model_not_allowed',
          route: channel.route,
          path: channel.path,
          allowed_model: channel.allowedModel,
          received_model: model,
          suggested_path: model === other.allowedModel ? other.path : undefined,
          experimental: true,
        },
      ),
    };
  }

  let mutated = false;
  const normalized = { ...parsed };
  if (normalized.model !== channel.allowedModel) {
    normalized.model = channel.allowedModel;
    mutated = true;
  }

  if (!isChat) {
    const rawPrevId = parsed.previous_response_id;
    if (typeof rawPrevId === 'string' && rawPrevId.trim().length > 0) {
      return {
        ok: false,
        status: 400,
        reason: 'rejected_previous_response_id',
        route: channel.route,
        model,
        error: openaiError(
          'invalid_request_error',
          `⚠️ [${MODE_LABEL}] 已拦截 previous_response_id：上游 DS 1214 Responses 为双子池无粘性路由，携带 previous_response_id 必返 HTTP 409 (responses.state_route_unavailable)。请关闭服务端状态续接并发送完整无状态 input 历史。`,
          { code: 'ds1214_previous_response_id_unsupported', param: 'previous_response_id', route: channel.route, experimental: true },
        ),
      };
    }
    if (Object.prototype.hasOwnProperty.call(normalized, 'previous_response_id')) {
      delete normalized.previous_response_id;
      mutated = true;
    }
    if (normalized.store !== false) {
      normalized.store = false;
      mutated = true;
    }
  }

  const preparedBody = mutated ? Buffer.from(JSON.stringify(normalized), 'utf8') : bodyBuffer;
  return {
    ok: true,
    route: channel.route,
    model: channel.allowedModel,
    expectedUpstreamModel: channel.expectedUpstreamModel,
    stream: normalized.stream === true,
    hasTools: Array.isArray(normalized.tools) && normalized.tools.length > 0,
    hasPromptCacheKey: typeof normalized.prompt_cache_key === 'string' && normalized.prompt_cache_key.trim().length > 0,
    replayedReasoningCount: isChat ? 0 : countReplayedReasoningItems(normalized.input),
    mutated,
    parsed: normalized,
    body: preparedBody,
  };
}

function fallbackDs1214ModelEntry(routeKind = 'responses') {
  const channel = getChannelSpec(routeKind);
  if (channel.route === 'chat') {
    return {
      id: channel.allowedModel,
      object: 'model',
      owned_by: 'zhixiaohang-ds1214',
      display_name: 'DeepSeek Flash · 仅 DS 1214 (实验性 · Chat)',
      context_window: 1024000,
      max_output_tokens: 16384,
      reasoning: true,
      model_info: {
        inbound: [{ protocol: 'openai', operation: 'chat' }],
      },
    };
  }
  return {
    id: channel.allowedModel,
    object: 'model',
    owned_by: 'zhixiaohang-ds1214',
    display_name: 'DeepSeek V4.1 Flash · 仅 DS 1214 (实验性 · Responses 峰谷半价)',
    context_window: 1024000,
    max_output_tokens: 16384,
    reasoning: true,
    model_info: {
      inbound: [{ protocol: 'openai', operation: 'responses' }],
    },
  };
}

function buildFilteredModelEntry(list, routeKind) {
  const channel = getChannelSpec(routeKind);
  const base = fallbackDs1214ModelEntry(routeKind);
  const matched = list.find((item) => item && typeof item === 'object' && item.id === channel.allowedModel);
  if (!matched) return base;
  const matchedInfo = matched.model_info && typeof matched.model_info === 'object' ? matched.model_info : {};
  const ctxWindow = Number(matched.context_window) || Number(matchedInfo.context_window) || base.context_window;
  const maxOut = Number(matched.max_output_tokens) || Number(matchedInfo.max_output_tokens) || base.max_output_tokens;
  return {
    ...base,
    ...matched,
    id: channel.allowedModel,
    display_name: (typeof matched.display_name === 'string' && matched.display_name.trim())
      ? matched.display_name.trim()
      : (typeof matchedInfo.display_name === 'string' && matchedInfo.display_name.trim() ? matchedInfo.display_name.trim() : base.display_name),
    context_window: ctxWindow,
    max_output_tokens: maxOut,
    reasoning: matched.reasoning !== undefined ? matched.reasoning : true,
    model_info: {
      ...matchedInfo,
      inbound: [{ protocol: 'openai', operation: channel.route === 'chat' ? 'chat' : 'responses' }],
    },
  };
}

function filterModelsToDs1214(rawText) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(rawText || ''));
  } catch {
    parsed = null;
  }
  const list = parsed && Array.isArray(parsed.data) ? parsed.data : [];
  const data = [
    buildFilteredModelEntry(list, 'responses'),
    buildFilteredModelEntry(list, 'chat'),
  ];
  return JSON.stringify({
    object: 'list',
    data,
    ds1214_mode: {
      experimental: MODE_EXPERIMENTAL,
      version: MODE_VERSION,
      allowed_model: ALLOWED_MODEL,
      allowed_models: [...ALLOWED_MODELS],
      expected_upstream_model: EXPECTED_UPSTREAM_MODEL,
      protocol: 'openai:/v1/responses + openai:/v1/chat/completions',
      channels: [
        {
          route: CHANNELS.responses.route,
          path: CHANNELS.responses.path,
          protocol: CHANNELS.responses.protocol,
          allowed_model: CHANNELS.responses.allowedModel,
          expected_upstream_model: CHANNELS.responses.expectedUpstreamModel,
          stateless_only: CHANNELS.responses.statelessOnly,
          pricing_hint: CHANNELS.responses.pricingHint,
        },
        {
          route: CHANNELS.chat.route,
          path: CHANNELS.chat.path,
          protocol: CHANNELS.chat.protocol,
          allowed_model: CHANNELS.chat.allowedModel,
          expected_upstream_model: CHANNELS.chat.expectedUpstreamModel,
          stateless_only: CHANNELS.chat.statelessOnly,
          pricing_hint: CHANNELS.chat.pricingHint,
        },
      ],
      chat_fallback_disabled: true,
      stateless_only: true,
    },
  });
}

function extractUpstreamMetaHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (
      lower === 'x-octafuse-request-id'
      || lower === 'x-new-api-version'
      || lower === 'x-envoy-upstream-service-time'
      || lower === 'server'
      || lower.startsWith('x-apipro-')
    ) {
      out[lower] = String(v);
    }
  }
  return out;
}

function classifyReasoningPoolFromItem(item) {
  if (!item || typeof item !== 'object' || item.type !== 'reasoning') return null;
  const hasContent = Array.isArray(item.content) && item.content.length > 0;
  const hasSummary = Array.isArray(item.summary) && item.summary.length > 0;
  const hasEncrypted = typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;
  const rFmt = [hasContent ? 'content' : '', hasSummary ? 'summary' : '', hasEncrypted ? 'encrypted' : '']
    .filter(Boolean)
    .join('+') || 'empty';
  let pool = 'other';
  if (hasContent || hasEncrypted) pool = 'pool_a';
  else if (hasSummary) pool = 'pool_b';
  return { pool, rFmt, hasContent, hasSummary, hasEncrypted };
}

function extractUsageSummary(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens) || 0;
  const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens) || 0;
  const totalTokens = Number(usage.total_tokens) || (inputTokens + outputTokens);
  const cachedTokens = Number(
    (usage.input_tokens_details && usage.input_tokens_details.cached_tokens)
    ?? (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens)
    ?? usage.prompt_cache_hit_tokens,
  ) || 0;
  const reasoningTokens = Number(
    (usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens)
    ?? (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens),
  ) || 0;
  const cacheHitRatio = inputTokens > 0 ? Number((cachedTokens / inputTokens).toFixed(4)) : 0;
  return {
    inputTokens,
    cachedTokens,
    cacheHitRatio,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

function finalizeDiagMetrics(state, startedAt, finishedAt, { route = 'responses', expectedUpstreamModel = null } = {}) {
  const channel = getChannelSpec(route);
  const expectedModel = expectedUpstreamModel || channel.expectedUpstreamModel;
  const totalMs = Math.max(1, finishedAt - startedAt);
  const ttftMs = state.firstTokenAt !== null ? Math.max(0, state.firstTokenAt - startedAt) : null;
  const outputTokens = state.usage ? state.usage.outputTokens : 0;
  const outputTokPerSec = outputTokens > 0 ? Number(((outputTokens * 1000) / totalMs).toFixed(1)) : null;
  let pool = state.pool;
  let rFmt = state.rFmt;
  if (!pool) {
    if (channel.route === 'chat') {
      if (state.sawReasoningTextDelta) {
        pool = 'chat_reasoning';
        rFmt = rFmt || 'reasoning_content';
      } else if (state.sawCompleted || state.sawMessageOutput) {
        pool = 'no_reasoning';
        rFmt = 'none';
      } else {
        pool = 'unknown';
        rFmt = 'unknown';
      }
    } else if (state.sawReasoningTextDelta) {
      pool = 'pool_a';
      rFmt = rFmt || 'content';
    } else if (state.sawReasoningSummaryDelta) {
      pool = 'pool_b';
      rFmt = rFmt || 'summary';
    } else if (state.sawCompleted || state.sawMessageOutput) {
      pool = 'no_reasoning';
      rFmt = 'none';
    } else {
      pool = 'unknown';
      rFmt = 'unknown';
    }
  }
  const modelMatch = state.returnedModel ? state.returnedModel === expectedModel : null;
  return {
    route: channel.route,
    expectedUpstreamModel: expectedModel,
    responseId: state.responseId,
    returnedModel: state.returnedModel,
    modelMatch,
    responseStatus: state.responseStatus,
    pool,
    rFmt,
    sawFunctionCall: state.sawFunctionCall,
    sawCompleted: state.sawCompleted,
    eventCount: state.eventCount,
    ttftMs,
    totalMs,
    outputTokPerSec,
    usage: state.usage,
  };
}

/**
 * O(1) 内存增量解析 OpenAI Responses SSE 流诊断信息（不缓存正文内容）。
 */
function createResponsesSseDiagnosticsTap({ startedAt = Date.now(), expectedUpstreamModel = CHANNELS.responses.expectedUpstreamModel } = {}) {
  let carry = '';
  const state = {
    responseId: null,
    returnedModel: null,
    responseStatus: null,
    pool: null,
    rFmt: null,
    sawReasoningTextDelta: false,
    sawReasoningSummaryDelta: false,
    sawMessageOutput: false,
    sawFunctionCall: false,
    sawCompleted: false,
    eventCount: 0,
    firstTokenAt: null,
    usage: null,
  };

  function markFirstToken() {
    if (state.firstTokenAt === null) state.firstTokenAt = Date.now();
  }

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('event:')) {
      state.eventCount += 1;
      const evt = trimmed.slice(6).trim();
      if (evt === 'response.reasoning_text.delta') {
        state.sawReasoningTextDelta = true;
        markFirstToken();
      } else if (evt === 'response.reasoning_summary_text.delta') {
        state.sawReasoningSummaryDelta = true;
        markFirstToken();
      } else if (evt === 'response.output_text.delta' || evt === 'response.function_call_arguments.delta') {
        markFirstToken();
      }
      return;
    }
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    if (payload.includes('"response.reasoning_text.delta"')) {
      state.sawReasoningTextDelta = true;
      markFirstToken();
      return;
    }
    if (payload.includes('"response.reasoning_summary_text.delta"')) {
      state.sawReasoningSummaryDelta = true;
      markFirstToken();
      return;
    }
    if (payload.includes('"response.output_text.delta"')) {
      state.sawMessageOutput = true;
      markFirstToken();
      return;
    }
    if (payload.includes('"response.function_call_arguments.delta"')) {
      state.sawFunctionCall = true;
      markFirstToken();
      return;
    }
    if (
      !payload.includes('"response.created"')
      && !payload.includes('"response.output_item.done"')
      && !payload.includes('"response.output_item.added"')
      && !payload.includes('"response.completed"')
      && !payload.includes('"response.incomplete"')
      && !payload.includes('"response.failed"')
    ) {
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const type = parsed.type;
    if (type === 'response.created' && parsed.response && typeof parsed.response === 'object') {
      if (typeof parsed.response.id === 'string' && parsed.response.id) state.responseId = parsed.response.id;
      if (typeof parsed.response.model === 'string' && parsed.response.model) state.returnedModel = parsed.response.model;
    } else if ((type === 'response.output_item.added' || type === 'response.output_item.done') && parsed.item && typeof parsed.item === 'object') {
      const it = parsed.item;
      if (it.type === 'function_call') state.sawFunctionCall = true;
      if (it.type === 'message') state.sawMessageOutput = true;
      if (it.type === 'reasoning') {
        const cls = classifyReasoningPoolFromItem(it);
        if (cls && (type === 'response.output_item.done' || !state.pool)) {
          if (cls.pool !== 'other' || !state.pool) {
            state.pool = cls.pool;
            state.rFmt = cls.rFmt;
          }
        }
      }
    } else if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      if (type === 'response.completed') state.sawCompleted = true;
      const resp = parsed.response;
      if (resp && typeof resp === 'object') {
        if (typeof resp.id === 'string' && resp.id) state.responseId = resp.id;
        if (typeof resp.model === 'string' && resp.model) state.returnedModel = resp.model;
        if (typeof resp.status === 'string' && resp.status) state.responseStatus = resp.status;
        if (resp.usage) state.usage = extractUsageSummary(resp.usage);
        if (Array.isArray(resp.output)) {
          for (const it of resp.output) {
            if (!it || typeof it !== 'object') continue;
            if (it.type === 'function_call') state.sawFunctionCall = true;
            if (it.type === 'message') state.sawMessageOutput = true;
            if (it.type === 'reasoning') {
              const cls = classifyReasoningPoolFromItem(it);
              if (cls && (cls.pool === 'pool_a' || cls.pool === 'pool_b' || !state.pool)) {
                state.pool = cls.pool;
                state.rFmt = cls.rFmt;
              }
            }
          }
        }
      }
    }
  }

  return {
    push(chunkText) {
      if (!chunkText) return;
      const combined = carry + chunkText;
      const lines = combined.split(/\r?\n/);
      carry = lines.pop() || '';
      for (const line of lines) processLine(line);
    },
    finish(finishedAt = Date.now()) {
      if (carry) {
        processLine(carry);
        carry = '';
      }
      return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'responses', expectedUpstreamModel });
    },
  };
}

/**
 * 解析非流式 OpenAI Responses 200 JSON 诊断信息。
 */
function inspectNonStreamResponsesBody(
  rawText,
  { startedAt = Date.now(), finishedAt = Date.now(), expectedUpstreamModel = CHANNELS.responses.expectedUpstreamModel } = {},
) {
  const state = {
    responseId: null,
    returnedModel: null,
    responseStatus: null,
    pool: null,
    rFmt: null,
    sawReasoningTextDelta: false,
    sawReasoningSummaryDelta: false,
    sawMessageOutput: false,
    sawFunctionCall: false,
    sawCompleted: false,
    eventCount: 1,
    firstTokenAt: finishedAt,
    usage: null,
  };
  let parsed = null;
  try {
    parsed = JSON.parse(String(rawText || ''));
  } catch {
    return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'responses', expectedUpstreamModel });
  }
  if (!parsed || typeof parsed !== 'object') {
    return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'responses', expectedUpstreamModel });
  }
  if (typeof parsed.id === 'string' && parsed.id) state.responseId = parsed.id;
  if (typeof parsed.model === 'string' && parsed.model) state.returnedModel = parsed.model;
  if (typeof parsed.status === 'string' && parsed.status) {
    state.responseStatus = parsed.status;
    if (parsed.status === 'completed') state.sawCompleted = true;
  }
  if (parsed.usage) state.usage = extractUsageSummary(parsed.usage);
  if (Array.isArray(parsed.output)) {
    for (const it of parsed.output) {
      if (!it || typeof it !== 'object') continue;
      if (it.type === 'function_call') state.sawFunctionCall = true;
      if (it.type === 'message') state.sawMessageOutput = true;
      if (it.type === 'reasoning') {
        const cls = classifyReasoningPoolFromItem(it);
        if (cls) {
          state.pool = cls.pool;
          state.rFmt = cls.rFmt;
        }
      }
    }
  }
  return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'responses', expectedUpstreamModel });
}

/**
 * O(1) 内存增量解析 OpenAI Chat Completions SSE 流诊断信息（不缓存正文内容）。
 */
function createChatSseDiagnosticsTap({ startedAt = Date.now(), expectedUpstreamModel = CHANNELS.chat.expectedUpstreamModel } = {}) {
  let carry = '';
  const state = {
    responseId: null,
    returnedModel: null,
    responseStatus: null,
    pool: null,
    rFmt: null,
    sawReasoningTextDelta: false,
    sawReasoningSummaryDelta: false,
    sawMessageOutput: false,
    sawFunctionCall: false,
    sawCompleted: false,
    eventCount: 0,
    firstTokenAt: null,
    usage: null,
  };

  function markFirstToken() {
    if (state.firstTokenAt === null) state.firstTokenAt = Date.now();
  }

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      state.sawCompleted = true;
      return;
    }
    state.eventCount += 1;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (typeof parsed.id === 'string' && parsed.id) state.responseId = parsed.id;
    if (typeof parsed.model === 'string' && parsed.model) state.returnedModel = parsed.model;
    if (parsed.usage) state.usage = extractUsageSummary(parsed.usage);
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    for (const ch of choices) {
      if (!ch || typeof ch !== 'object') continue;
      if (typeof ch.finish_reason === 'string' && ch.finish_reason) {
        state.responseStatus = ch.finish_reason;
        state.sawCompleted = true;
      }
      const delta = ch.delta && typeof ch.delta === 'object' ? ch.delta : null;
      if (!delta) continue;
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        state.sawReasoningTextDelta = true;
        markFirstToken();
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        state.sawMessageOutput = true;
        markFirstToken();
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        state.sawFunctionCall = true;
        markFirstToken();
      }
    }
  }

  return {
    push(chunkText) {
      if (!chunkText) return;
      const combined = carry + chunkText;
      const lines = combined.split(/\r?\n/);
      carry = lines.pop() || '';
      for (const line of lines) processLine(line);
    },
    finish(finishedAt = Date.now()) {
      if (carry) {
        processLine(carry);
        carry = '';
      }
      return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'chat', expectedUpstreamModel });
    },
  };
}

/**
 * 解析非流式 OpenAI Chat Completions 200 JSON 诊断信息。
 */
function inspectNonStreamChatBody(
  rawText,
  { startedAt = Date.now(), finishedAt = Date.now(), expectedUpstreamModel = CHANNELS.chat.expectedUpstreamModel } = {},
) {
  const state = {
    responseId: null,
    returnedModel: null,
    responseStatus: null,
    pool: null,
    rFmt: null,
    sawReasoningTextDelta: false,
    sawReasoningSummaryDelta: false,
    sawMessageOutput: false,
    sawFunctionCall: false,
    sawCompleted: false,
    eventCount: 1,
    firstTokenAt: finishedAt,
    usage: null,
  };
  let parsed = null;
  try {
    parsed = JSON.parse(String(rawText || ''));
  } catch {
    return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'chat', expectedUpstreamModel });
  }
  if (!parsed || typeof parsed !== 'object') {
    return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'chat', expectedUpstreamModel });
  }
  if (typeof parsed.id === 'string' && parsed.id) state.responseId = parsed.id;
  if (typeof parsed.model === 'string' && parsed.model) state.returnedModel = parsed.model;
  if (parsed.usage) state.usage = extractUsageSummary(parsed.usage);
  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  for (const ch of choices) {
    if (!ch || typeof ch !== 'object') continue;
    if (typeof ch.finish_reason === 'string' && ch.finish_reason) {
      state.responseStatus = ch.finish_reason;
      state.sawCompleted = true;
    }
    const msg = ch.message && typeof ch.message === 'object' ? ch.message : null;
    if (!msg) continue;
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0) {
      state.sawReasoningTextDelta = true;
    }
    if (typeof msg.content === 'string' && msg.content.length > 0) {
      state.sawMessageOutput = true;
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      state.sawFunctionCall = true;
    }
  }
  return finalizeDiagMetrics(state, startedAt, finishedAt, { route: 'chat', expectedUpstreamModel });
}

module.exports = {
  MODE_VERSION,
  MODE_EXPERIMENTAL,
  MODE_LABEL,
  CHANNELS,
  ALLOWED_MODEL,
  ALLOWED_MODELS,
  EXPECTED_UPSTREAM_MODEL,
  getChannelSpec,
  openaiError,
  classifyDs1214Route,
  validateAndPrepareDs1214Request,
  fallbackDs1214ModelEntry,
  filterModelsToDs1214,
  extractUpstreamMetaHeaders,
  classifyReasoningPoolFromItem,
  extractUsageSummary,
  createResponsesSseDiagnosticsTap,
  inspectNonStreamResponsesBody,
  createChatSseDiagnosticsTap,
  inspectNonStreamChatBody,
};
