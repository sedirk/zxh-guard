'use strict';

/**
 * OpenAI Responses <-> Chat Completions 透明协议兼容层。
 *
 * 背景：南航智小航（Octafuse）上游的部分新模型（如 minimax-m4、glm-5.4、kimi-k3、
 * mimo-v2.6-*、step-5 等）在 model_info.inbound 中仅开通了 openai:chat，未开通
 * openai:responses；客户端配置为 OpenAI Responses 协议时会收到
 * HTTP 404 {"error":"No available route","code":"gateway.no_route"}。
 *
 * 本模块提供：
 * 1) /v1/models 的 model_info.inbound 能力提取（零硬编码，新模型自动发现）；
 * 2) 上游 no-route 错误判定（未刷新 /v1/models 时的兜底回退触发）；
 * 3) Responses 请求 -> Chat Completions 请求转换（含 developer/system、多模态、
 *    reasoning_content、function_call / function_call_output、tools、reasoning_effort）；
 * 4) Chat Completions 非流式 JSON & 流式 SSE -> 标准 OpenAI Responses 响应转换。
 */

const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

const VALID_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

function shortId(prefix) {
  return `${prefix}_${crypto.randomBytes(10).toString('hex')}`;
}

function safeJsonParse(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 从 GET /v1/models 的 200 JSON 中提取各模型的 inbound 协议能力表。
 * 仅收录明确声明了非空 inbound 数组的模型条目。
 * @param {string} text
 * @returns {Array<{ id: string, responses: boolean, chat: boolean, messages: boolean }>}
 */
function parseModelsInbound(text) {
  const parsed = safeJsonParse(text);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) return [];
  const results = [];
  for (const entry of parsed.data) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const inbound = Array.isArray(entry.model_info && entry.model_info.inbound)
      ? entry.model_info.inbound
      : (Array.isArray(entry.inbound) ? entry.inbound : null);
    if (!inbound || inbound.length === 0) continue;
    let responses = false;
    let chat = false;
    let messages = false;
    for (const item of inbound) {
      if (!item || typeof item !== 'object') continue;
      const protocol = String(item.protocol || '').trim().toLowerCase();
      const operation = String(item.operation || '').trim().toLowerCase();
      if (protocol === 'openai' && operation === 'responses') responses = true;
      else if (protocol === 'openai' && (operation === 'chat' || operation === 'chat_completions' || operation === 'completions')) chat = true;
      else if (protocol === 'anthropic' && operation === 'messages') messages = true;
    }
    results.push({ id: entry.id.trim(), responses, chat, messages });
  }
  return results;
}

/**
 * 判断上游对 POST /v1/responses 的错误响应是否表示“该模型/端点未开通 responses 路由”。
 * 注意：不匹配显式 model_not_found（避免对拼错的模型名做无意义重试）。
 * @param {number} status
 * @param {string} bodyText
 * @returns {boolean}
 */
function isNoRouteResponse(status, bodyText) {
  if (status !== 404 && status !== 405 && status !== 501) return false;
  const text = typeof bodyText === 'string' ? bodyText : '';
  const parsed = safeJsonParse(text);
  const code = String(
    (parsed && (parsed.code || (parsed.error && typeof parsed.error === 'object' ? parsed.error.code : ''))) || '',
  ).trim().toLowerCase();
  const message = String(
    (parsed && (typeof parsed.error === 'string'
      ? parsed.error
      : ((parsed.error && parsed.error.message) || parsed.message)))
    || text,
  ).trim();

  if (code === 'model_not_found') return false;
  if (/model\s+['"`]?[^'"`\s]+['"`]?\s+(?:not found|does not exist)/i.test(message)) return false;

  if (code === 'gateway.no_route' || code === 'no_route' || code === 'route_not_found') return true;
  if (status === 405 || status === 501) return true;
  return /no available route|route not found|unsupported.*responses|does not support.*responses|unknown (?:endpoint|path|url).*responses|invalid url.*responses/i.test(message);
}

function normalizeImagePart(part) {
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'image_url' && part.image_url) {
    return {
      type: 'image_url',
      image_url: typeof part.image_url === 'string' ? { url: part.image_url } : part.image_url,
    };
  }
  if (part.type === 'input_image') {
    const rawUrl = part.image_url;
    if (typeof rawUrl === 'string' && rawUrl) {
      return {
        type: 'image_url',
        image_url: part.detail ? { url: rawUrl, detail: part.detail } : { url: rawUrl },
      };
    }
    if (rawUrl && typeof rawUrl === 'object' && typeof rawUrl.url === 'string') {
      return {
        type: 'image_url',
        image_url: part.detail && !rawUrl.detail ? { ...rawUrl, detail: part.detail } : rawUrl,
      };
    }
  }
  return null;
}

function convertMessageContent(content, { allowMultimodal = true } = {}) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (!Array.isArray(content)) return String(content);

  const parts = [];
  let hasNonText = false;
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      const t = typeof part.text === 'string' ? part.text : '';
      if (t) parts.push({ type: 'text', text: t });
      continue;
    }
    if (part.type === 'refusal' && typeof part.refusal === 'string') {
      if (part.refusal) parts.push({ type: 'text', text: part.refusal });
      continue;
    }
    const img = normalizeImagePart(part);
    if (img) {
      if (allowMultimodal) {
        parts.push(img);
        hasNonText = true;
      } else {
        parts.push({ type: 'text', text: '[image]' });
      }
      continue;
    }
    if (part.type === 'input_file') {
      const label = part.filename || part.file_id || 'attachment';
      parts.push({ type: 'text', text: `[file: ${label}]` });
      continue;
    }
    if (typeof part.text === 'string' && part.text) {
      parts.push({ type: 'text', text: part.text });
    }
  }

  if (parts.length === 0) return '';
  if (!hasNonText) {
    return parts.map((p) => p.text).join('\n');
  }
  return parts;
}

function extractReasoningText(item) {
  if (!item || typeof item !== 'object') return '';
  const chunks = [];
  if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (typeof part === 'string' && part) chunks.push(part);
      else if (part && typeof part.text === 'string' && part.text) chunks.push(part.text);
    }
  }
  if (chunks.length === 0 && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (typeof part === 'string' && part) chunks.push(part);
      else if (part && typeof part.text === 'string' && part.text) chunks.push(part.text);
    }
  }
  if (chunks.length === 0 && typeof item.text === 'string' && item.text) {
    chunks.push(item.text);
  }
  return chunks.join('\n');
}

function convertToolOutput(output) {
  if (typeof output === 'string') return { text: output, images: [] };
  if (output === null || output === undefined) return { text: '', images: [] };
  if (Array.isArray(output)) {
    const texts = [];
    const images = [];
    for (const part of output) {
      if (typeof part === 'string') {
        texts.push(part);
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
        if (typeof part.text === 'string') texts.push(part.text);
        continue;
      }
      const img = normalizeImagePart(part);
      if (img) {
        images.push(img);
        continue;
      }
      texts.push(JSON.stringify(part));
    }
    const text = texts.join('\n') || (images.length > 0 ? '[Image output attached in follow-up user message]' : '');
    return { text, images };
  }
  return { text: JSON.stringify(output), images: [] };
}

function convertTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const toolType = typeof tool.type === 'string' ? tool.type : (typeof tool.name === 'string' ? 'function' : '');
    if (toolType !== 'function') continue;
    if (tool.function && typeof tool.function === 'object' && typeof tool.function.name === 'string') {
      out.push({ type: 'function', function: tool.function });
      continue;
    }
    if (typeof tool.name === 'string' && tool.name) {
      const fn = { name: tool.name };
      if (tool.description !== undefined) fn.description = tool.description;
      if (tool.parameters !== undefined) fn.parameters = tool.parameters;
      if (tool.strict !== undefined) fn.strict = tool.strict;
      out.push({ type: 'function', function: fn });
    }
  }
  return out.length > 0 ? out : undefined;
}

function convertToolChoice(toolChoice) {
  if (toolChoice === undefined || toolChoice === null) return undefined;
  if (typeof toolChoice === 'string') return toolChoice;
  if (typeof toolChoice === 'object') {
    if (toolChoice.type === 'function') {
      if (toolChoice.function && typeof toolChoice.function.name === 'string') {
        return { type: 'function', function: { name: toolChoice.function.name } };
      }
      if (typeof toolChoice.name === 'string' && toolChoice.name) {
        return { type: 'function', function: { name: toolChoice.name } };
      }
    }
    if (toolChoice.type === 'auto' || toolChoice.type === 'none' || toolChoice.type === 'required') {
      return toolChoice.type;
    }
  }
  return undefined;
}

function convertTextFormat(textSpec) {
  if (!textSpec || typeof textSpec !== 'object') return undefined;
  const fmt = textSpec.format;
  if (!fmt || typeof fmt !== 'object') return undefined;
  if (fmt.type === 'json_object') return { type: 'json_object' };
  if (fmt.type === 'json_schema' && fmt.schema) {
    const jsonSchema = {
      name: typeof fmt.name === 'string' && fmt.name ? fmt.name : 'response_schema',
      schema: fmt.schema,
    };
    if (fmt.description !== undefined) jsonSchema.description = fmt.description;
    if (fmt.strict !== undefined) jsonSchema.strict = fmt.strict;
    return { type: 'json_schema', json_schema: jsonSchema };
  }
  return undefined;
}

/**
 * 将 OpenAI Responses API 请求对象转换为 OpenAI Chat Completions 请求对象。
 * @param {object} req
 * @returns {object}
 */
function convertResponsesRequestToChat(req) {
  if (!req || typeof req !== 'object') {
    throw new Error('Invalid Responses API request payload');
  }
  const messages = [];
  if (typeof req.instructions === 'string' && req.instructions.length > 0) {
    messages.push({ role: 'system', content: req.instructions });
  } else if (Array.isArray(req.instructions) && req.instructions.length > 0) {
    const merged = req.instructions
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
    if (merged) messages.push({ role: 'system', content: merged });
  }

  let pendingReasoning = '';
  let pendingToolImages = [];

  const flushPendingToolImages = () => {
    if (pendingToolImages.length === 0) return;
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: '[Tool output image(s)]' }, ...pendingToolImages],
    });
    pendingToolImages = [];
  };

  const input = req.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        flushPendingToolImages();
        pendingReasoning = '';
        messages.push({ role: 'user', content: item });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const type = item.type;

      if (type === 'reasoning') {
        flushPendingToolImages();
        const text = extractReasoningText(item);
        if (text) pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${text}` : text;
        continue;
      }

      if (type === 'function_call') {
        flushPendingToolImages();
        const callId = String(item.call_id || item.id || shortId('call'));
        const args = typeof item.arguments === 'string'
          ? item.arguments
          : JSON.stringify(item.arguments !== undefined ? item.arguments : {});
        const tc = {
          id: callId,
          type: 'function',
          function: { name: String(item.name || ''), arguments: args },
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          if (!Array.isArray(prev.tool_calls)) prev.tool_calls = [];
          prev.tool_calls.push(tc);
          if (pendingReasoning) {
            prev.reasoning_content = prev.reasoning_content
              ? `${prev.reasoning_content}\n${pendingReasoning}`
              : pendingReasoning;
            pendingReasoning = '';
          }
        } else {
          const assistantMsg = { role: 'assistant', content: null, tool_calls: [tc] };
          if (pendingReasoning) {
            assistantMsg.reasoning_content = pendingReasoning;
            pendingReasoning = '';
          }
          messages.push(assistantMsg);
        }
        continue;
      }

      if (type === 'function_call_output') {
        pendingReasoning = '';
        const callId = String(item.call_id || item.id || '');
        const { text, images } = convertToolOutput(item.output);
        messages.push({ role: 'tool', tool_call_id: callId, content: text });
        if (images.length > 0) pendingToolImages.push(...images);
        continue;
      }

      if (type === 'message' || (!type && typeof item.role === 'string')) {
        flushPendingToolImages();
        const rawRole = String(item.role || 'user').toLowerCase();
        const role = rawRole === 'developer' ? 'system' : rawRole;
        const allowMultimodal = role === 'user';
        const content = convertMessageContent(item.content, { allowMultimodal });
        if (role === 'assistant') {
          const msg = { role: 'assistant', content };
          if (pendingReasoning) {
            msg.reasoning_content = pendingReasoning;
            pendingReasoning = '';
          }
          messages.push(msg);
        } else {
          pendingReasoning = '';
          messages.push({ role, content });
        }
      }
    }
    flushPendingToolImages();
  }

  const chatReq = {
    model: req.model,
    messages,
  };

  if (req.stream === true) {
    chatReq.stream = true;
    chatReq.stream_options = { include_usage: true };
  } else if (req.stream === false) {
    chatReq.stream = false;
  }

  if (typeof req.max_output_tokens === 'number' && Number.isFinite(req.max_output_tokens) && req.max_output_tokens > 0) {
    chatReq.max_tokens = Math.floor(req.max_output_tokens);
  } else if (typeof req.max_completion_tokens === 'number' && Number.isFinite(req.max_completion_tokens) && req.max_completion_tokens > 0) {
    chatReq.max_tokens = Math.floor(req.max_completion_tokens);
  } else if (typeof req.max_tokens === 'number' && Number.isFinite(req.max_tokens) && req.max_tokens > 0) {
    chatReq.max_tokens = Math.floor(req.max_tokens);
  }

  const tools = convertTools(req.tools);
  if (tools) chatReq.tools = tools;

  const toolChoice = convertToolChoice(req.tool_choice);
  if (toolChoice !== undefined) chatReq.tool_choice = toolChoice;

  if (typeof req.parallel_tool_calls === 'boolean') chatReq.parallel_tool_calls = req.parallel_tool_calls;

  for (const key of ['temperature', 'top_p', 'stop', 'user', 'seed', 'presence_penalty', 'frequency_penalty']) {
    if (req[key] !== undefined && req[key] !== null) chatReq[key] = req[key];
  }

  const responseFormat = req.response_format || convertTextFormat(req.text);
  if (responseFormat) chatReq.response_format = responseFormat;

  const effort = req.reasoning && typeof req.reasoning === 'object'
    ? String(req.reasoning.effort || '').trim().toLowerCase()
    : (typeof req.reasoning_effort === 'string' ? req.reasoning_effort.trim().toLowerCase() : '');
  if (effort && VALID_REASONING_EFFORTS.has(effort)) {
    chatReq.reasoning_effort = effort;
  }

  return chatReq;
}

function mapChatUsageToResponses(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens) || 0;
  const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens) || 0;
  const totalTokens = Number(usage.total_tokens) || (inputTokens + outputTokens);
  const cachedTokens = Number(
    (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens)
    ?? (usage.input_tokens_details && usage.input_tokens_details.cached_tokens)
    ?? 0,
  ) || 0;
  const reasoningTokens = Number(
    (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens)
    ?? (usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens)
    ?? 0,
  ) || 0;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    input_tokens_details: { cached_tokens: cachedTokens },
    output_tokens_details: { reasoning_tokens: reasoningTokens },
  };
}

/**
 * 将非流式 OpenAI Chat Completions JSON 转换为标准 OpenAI Responses JSON。
 * @param {string|object} input
 * @param {string} [requestedModel]
 * @returns {string}
 */
function convertChatResponseToResponses(input, requestedModel = '') {
  const data = typeof input === 'string' ? safeJsonParse(input) : input;
  if (!data || typeof data !== 'object' || !Array.isArray(data.choices)) {
    return typeof input === 'string' ? input : JSON.stringify(input);
  }
  const choice = data.choices[0] || {};
  const msg = choice.message || {};
  const finishReason = choice.finish_reason || 'stop';
  const isLength = finishReason === 'length';
  const output = [];

  const reasoningText = typeof msg.reasoning_content === 'string'
    ? msg.reasoning_content
    : (typeof msg.reasoning === 'string' ? msg.reasoning : '');
  if (reasoningText) {
    output.push({
      type: 'reasoning',
      id: shortId('rs'),
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoningText }],
    });
  }

  const contentText = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) ? convertMessageContent(msg.content, { allowMultimodal: false }) : '');
  if (contentText) {
    output.push({
      type: 'message',
      id: shortId('msg'),
      status: isLength ? 'incomplete' : 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: contentText, annotations: [] }],
    });
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const fn = tc.function || {};
      output.push({
        type: 'function_call',
        id: shortId('fc'),
        call_id: String(tc.id || shortId('call')),
        name: String(fn.name || ''),
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        status: 'completed',
      });
    }
  }

  const respId = data.id ? (String(data.id).startsWith('resp_') ? String(data.id) : `resp_${data.id}`) : shortId('resp');
  const isContentFilter = finishReason === 'content_filter';
  const isIncomplete = isLength || isContentFilter;
  const response = {
    id: respId,
    object: 'response',
    created_at: Number(data.created) || Math.floor(Date.now() / 1000),
    status: isIncomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: isIncomplete
      ? { reason: isContentFilter ? 'content_filter' : 'max_output_tokens' }
      : null,
    instructions: null,
    parallel_tool_calls: true,
    tools: [],
    tool_choice: 'auto',
    temperature: 1,
    top_p: 1,
    metadata: {},
    model: data.model || requestedModel || '',
    output,
    output_text: contentText,
    usage: mapChatUsageToResponses(data.usage),
  };
  return JSON.stringify(response);
}

/**
 * 创建流式 Chat Completions SSE -> OpenAI Responses SSE 的有状态转换器。
 * - 自动按 output_index 维护 reasoning / message / function_call 生命周期；
 * - 支持任意 TCP 分片、跨 chunk 拆分的参数与尾包 usage；
 * - 通过 hasContent 标识是否已见到真实输出，与网关空流重试/HTML 拦截机制无缝衔接。
 */
function createChatToResponsesStreamAdapter({ model = '', cleaner = null } = {}) {
  const decoder = new StringDecoder('utf8');
  let lineBuffer = '';
  let seq = 0;
  let started = false;
  let finished = false;
  let hasContent = false;
  let rawSample = '';

  let responseId = shortId('resp');
  let createdAt = Math.floor(Date.now() / 1000);
  let resolvedModel = model;
  let finishReason = null;
  let finalUsage = null;
  let nextOutputIndex = 0;

  let reasoningItem = null; // { id, outputIndex, text, closed }
  let messageItem = null;   // { id, outputIndex, text, closed }
  const toolCallsByIndex = new Map(); // chatTcIndex -> { id, callId, outputIndex, name, arguments, opened, closed }
  const completedItems = []; // { outputIndex, item }

  function formatEvent(type, payload) {
    const body = { type, sequence_number: seq++, ...payload };
    return `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`;
  }

  function envelope(status, output, usage, extra = {}) {
    const incompleteReason = extra.incompleteReason
      || (finishReason === 'content_filter' ? 'content_filter' : 'max_output_tokens');
    const rest = { ...extra };
    delete rest.incompleteReason;
    return {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status,
      error: null,
      incomplete_details: status === 'incomplete' ? { reason: incompleteReason } : null,
      instructions: null,
      parallel_tool_calls: true,
      tools: [],
      tool_choice: 'auto',
      metadata: {},
      model: resolvedModel || model || '',
      output: output || [],
      usage: usage || null,
      ...rest,
    };
  }

  function ensureStarted(out) {
    if (started) return;
    started = true;
    out.push(formatEvent('response.created', { response: envelope('in_progress', [], null) }));
    out.push(formatEvent('response.in_progress', { response: envelope('in_progress', [], null) }));
  }

  function closeReasoning(out) {
    if (!reasoningItem || reasoningItem.closed) return;
    reasoningItem.closed = true;
    const item = {
      type: 'reasoning',
      id: reasoningItem.id,
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoningItem.text }],
    };
    out.push(formatEvent('response.reasoning_summary_text.done', {
      item_id: reasoningItem.id,
      output_index: reasoningItem.outputIndex,
      summary_index: 0,
      text: reasoningItem.text,
    }));
    out.push(formatEvent('response.reasoning_summary_part.done', {
      item_id: reasoningItem.id,
      output_index: reasoningItem.outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: reasoningItem.text },
    }));
    out.push(formatEvent('response.output_item.done', {
      output_index: reasoningItem.outputIndex,
      item,
    }));
    completedItems.push({ outputIndex: reasoningItem.outputIndex, item });
  }

  function closeMessage(out, isLength = false) {
    if (!messageItem || messageItem.closed) return;
    messageItem.closed = true;
    const item = {
      type: 'message',
      id: messageItem.id,
      status: isLength ? 'incomplete' : 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: messageItem.text, annotations: [] }],
    };
    out.push(formatEvent('response.output_text.done', {
      item_id: messageItem.id,
      output_index: messageItem.outputIndex,
      content_index: 0,
      text: messageItem.text,
    }));
    out.push(formatEvent('response.content_part.done', {
      item_id: messageItem.id,
      output_index: messageItem.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: messageItem.text, annotations: [] },
    }));
    out.push(formatEvent('response.output_item.done', {
      output_index: messageItem.outputIndex,
      item,
    }));
    completedItems.push({ outputIndex: messageItem.outputIndex, item });
  }

  function closeToolCalls(out) {
    const entries = Array.from(toolCallsByIndex.entries()).sort((a, b) => a[0] - b[0]);
    for (const [, tc] of entries) {
      if (tc.closed) continue;
      if (!tc.opened) {
        tc.opened = true;
        tc.outputIndex = nextOutputIndex++;
        out.push(formatEvent('response.output_item.added', {
          output_index: tc.outputIndex,
          item: {
            type: 'function_call',
            id: tc.id,
            call_id: tc.callId,
            name: tc.name,
            arguments: '',
            status: 'in_progress',
          },
        }));
        if (tc.arguments) {
          out.push(formatEvent('response.function_call_arguments.delta', {
            item_id: tc.id,
            output_index: tc.outputIndex,
            delta: tc.arguments,
          }));
        }
      }
      tc.closed = true;
      const item = {
        type: 'function_call',
        id: tc.id,
        call_id: tc.callId,
        name: tc.name,
        arguments: tc.arguments,
        status: 'completed',
      };
      out.push(formatEvent('response.function_call_arguments.done', {
        item_id: tc.id,
        output_index: tc.outputIndex,
        name: tc.name,
        arguments: tc.arguments,
      }));
      out.push(formatEvent('response.output_item.done', {
        output_index: tc.outputIndex,
        item,
      }));
      completedItems.push({ outputIndex: tc.outputIndex, item });
    }
  }

  function finalize(out) {
    if (finished || !hasContent) return;
    finished = true;
    ensureStarted(out);
    const isLength = finishReason === 'length';
    const isContentFilter = finishReason === 'content_filter';
    const isIncomplete = isLength || isContentFilter;
    closeReasoning(out);
    closeMessage(out, isIncomplete);
    closeToolCalls(out);
    const orderedOutput = completedItems
      .slice()
      .sort((a, b) => a.outputIndex - b.outputIndex)
      .map((x) => x.item);
    const status = isIncomplete ? 'incomplete' : 'completed';
    const eventType = isIncomplete ? 'response.incomplete' : 'response.completed';
    out.push(formatEvent(eventType, {
      response: envelope(status, orderedOutput, finalUsage, {
        incompleteReason: isContentFilter ? 'content_filter' : 'max_output_tokens',
      }),
    }));
  }

  function processDataLine(payloadText, out) {
    const trimmed = payloadText.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      finalize(out);
      return;
    }
    const chunk = safeJsonParse(trimmed);
    if (!chunk || typeof chunk !== 'object') return;

    if (chunk.error && typeof chunk.error === 'object') {
      if (!finished) {
        hasContent = true;
        ensureStarted(out);
        finished = true;
        out.push(formatEvent('response.failed', {
          response: envelope('failed', [], finalUsage, {
            error: {
              code: String(chunk.error.code || 'upstream_error'),
              message: String(chunk.error.message || 'Upstream error'),
            },
          }),
        }));
      }
      return;
    }

    if (chunk.id && !started) {
      responseId = String(chunk.id).startsWith('resp_') ? String(chunk.id) : `resp_${chunk.id}`;
    }
    if (typeof chunk.created === 'number' && Number.isFinite(chunk.created) && !started) {
      createdAt = chunk.created;
    }
    if (typeof chunk.model === 'string' && chunk.model) {
      resolvedModel = chunk.model;
    }
    if (chunk.usage && typeof chunk.usage === 'object') {
      finalUsage = mapChatUsageToResponses(chunk.usage);
    }

    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice || typeof choice !== 'object') return;
    const delta = choice.delta || {};

    const reasoningPiece = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
    if (reasoningPiece) {
      hasContent = true;
      ensureStarted(out);
      if (!reasoningItem || reasoningItem.closed) {
        reasoningItem = { id: shortId('rs'), outputIndex: nextOutputIndex++, text: '', closed: false };
        out.push(formatEvent('response.output_item.added', {
          output_index: reasoningItem.outputIndex,
          item: { type: 'reasoning', id: reasoningItem.id, status: 'in_progress', summary: [] },
        }));
        out.push(formatEvent('response.reasoning_summary_part.added', {
          item_id: reasoningItem.id,
          output_index: reasoningItem.outputIndex,
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        }));
      }
      reasoningItem.text += reasoningPiece;
      out.push(formatEvent('response.reasoning_summary_text.delta', {
        item_id: reasoningItem.id,
        output_index: reasoningItem.outputIndex,
        summary_index: 0,
        delta: reasoningPiece,
      }));
    }

    const contentPiece = typeof delta.content === 'string' ? delta.content : '';
    if (contentPiece) {
      hasContent = true;
      ensureStarted(out);
      closeReasoning(out);
      if (!messageItem || messageItem.closed) {
        messageItem = { id: shortId('msg'), outputIndex: nextOutputIndex++, text: '', closed: false };
        out.push(formatEvent('response.output_item.added', {
          output_index: messageItem.outputIndex,
          item: { type: 'message', id: messageItem.id, status: 'in_progress', role: 'assistant', content: [] },
        }));
        out.push(formatEvent('response.content_part.added', {
          item_id: messageItem.id,
          output_index: messageItem.outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        }));
      }
      messageItem.text += contentPiece;
      out.push(formatEvent('response.output_text.delta', {
        item_id: messageItem.id,
        output_index: messageItem.outputIndex,
        content_index: 0,
        delta: contentPiece,
      }));
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      hasContent = true;
      ensureStarted(out);
      closeReasoning(out);
      closeMessage(out, false);
      for (const rawTc of delta.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue;
        const idx = Number.isInteger(rawTc.index) ? rawTc.index : 0;
        let tc = toolCallsByIndex.get(idx);
        if (!tc) {
          tc = {
            id: shortId('fc'),
            callId: rawTc.id ? String(rawTc.id) : shortId('call'),
            outputIndex: -1,
            name: '',
            arguments: '',
            opened: false,
            closed: false,
          };
          toolCallsByIndex.set(idx, tc);
        } else if (rawTc.id && (!tc.callId || tc.callId.startsWith('call_'))) {
          tc.callId = String(rawTc.id);
        }
        const fn = rawTc.function || {};
        if (typeof fn.name === 'string' && fn.name) {
          tc.name += fn.name;
        }
        const argChunk = typeof fn.arguments === 'string' ? fn.arguments : '';
        if (!tc.opened && tc.name) {
          tc.opened = true;
          tc.outputIndex = nextOutputIndex++;
          out.push(formatEvent('response.output_item.added', {
            output_index: tc.outputIndex,
            item: {
              type: 'function_call',
              id: tc.id,
              call_id: tc.callId,
              name: tc.name,
              arguments: '',
              status: 'in_progress',
            },
          }));
          if (tc.arguments) {
            out.push(formatEvent('response.function_call_arguments.delta', {
              item_id: tc.id,
              output_index: tc.outputIndex,
              delta: tc.arguments,
            }));
          }
        }
        if (argChunk) {
          tc.arguments += argChunk;
          if (tc.opened) {
            out.push(formatEvent('response.function_call_arguments.delta', {
              item_id: tc.id,
              output_index: tc.outputIndex,
              delta: argChunk,
            }));
          }
        }
      }
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
  }

  function consumeDecoded(decoded, out) {
    if (!decoded) return;
    if (rawSample.length < 2048) rawSample += decoded.slice(0, 2048 - rawSample.length);
    lineBuffer += decoded;
    for (;;) {
      const nl = lineBuffer.indexOf('\n');
      if (nl < 0) break;
      const line = lineBuffer.slice(0, nl).replace(/\r$/, '');
      lineBuffer = lineBuffer.slice(nl + 1);
      if (line.startsWith('data:')) {
        processDataLine(line.slice(5), out);
      }
    }
  }

  return {
    push(chunk) {
      const out = [];
      let decoded = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (cleaner) decoded = cleaner.push(decoded);
      consumeDecoded(decoded, out);
      return { eventsText: out.join(''), hasContent, finished, sample: rawSample };
    },
    end() {
      const out = [];
      let tail = decoder.end();
      if (cleaner) tail = cleaner.push(tail) + cleaner.flush();
      consumeDecoded(tail, out);
      if (lineBuffer.trim().startsWith('data:')) {
        processDataLine(lineBuffer.trim().slice(5), out);
        lineBuffer = '';
      }
      finalize(out);
      return { eventsText: out.join(''), hasContent, finished, sample: rawSample };
    },
    sample() {
      return rawSample;
    },
  };
}

module.exports = {
  parseModelsInbound,
  isNoRouteResponse,
  convertResponsesRequestToChat,
  convertChatResponseToResponses,
  mapChatUsageToResponses,
  createChatToResponsesStreamAdapter,
};
