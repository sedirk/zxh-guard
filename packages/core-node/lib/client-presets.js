'use strict';

/**
 * Multi-client connection presets for zxh-nuaa-connect v2.0.1:
 * - PI-Desktop (thin bridge plugin + legacy-compatible provider config)
 * - Codex (CC Switch / ~/.codex/config.toml via OpenAI Responses API)
 * - Antigravity (CC Switch via Anthropic Messages + OpenAI compatible)
 * - DSH (classic zxh-guard compatible endpoint + 429 cooldown Retry-After)
 */

function normalizeBase(port, host = '127.0.0.1') {
  const safePort = Number(port) > 0 ? Math.floor(Number(port)) : 41900;
  return `http://${host}:${safePort}`;
}

function resolveClientPorts(config = {}, liveInfo = {}) {
  const primaryPort = Number(liveInfo.primaryPort || liveInfo.livePort || config.gatewayPort || 41900) || 41900;
  const endpoints = Array.isArray(liveInfo.endpoints) ? liveInfo.endpoints : [];
  const findSlot = (hint) => endpoints.find((e) => e && (e.id === hint || e.slot === hint));

  const openaiSlot = findSlot('openai') || endpoints[0];
  const claudeSlot = findSlot('claude') || endpoints[1];
  const dshSlot = findSlot('dsh') || endpoints[2];

  return {
    primaryPort,
    openaiPort: (openaiSlot && openaiSlot.port) || primaryPort,
    claudePort: (claudeSlot && claudeSlot.port) || primaryPort,
    dshPort: (dshSlot && dshSlot.port) || primaryPort,
  };
}

function buildClientPresets({ config = {}, liveInfo = {}, models = [] } = {}) {
  const ports = resolveClientPorts(config, liveInfo);
  const primaryBase = normalizeBase(ports.primaryPort);
  const openaiBase = normalizeBase(ports.openaiPort);
  const claudeBase = normalizeBase(ports.claudePort);
  const dshBase = normalizeBase(ports.dshPort);

  const modelIds = Array.isArray(models) && models.length > 0
    ? models.slice(0, 8).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean)
    : ['gpt-5.4', 'deepseek-r1', 'qwen3-coder-plus', 'claude-sonnet-4-5'];

  const codexCcSwitch = {
    name: 'zxh-nuaa-connect (Codex)',
    client: 'codex',
    providerType: 'openai-responses',
    baseUrl: `${openaiBase}/v1`,
    apiKey: 'zxh-managed-by-core',
    wireApi: 'responses',
    models: modelIds,
  };

  const codexToml = [
    'model_provider = "zxh_nuaa"',
    '',
    '[model_providers.zxh_nuaa]',
    'name = "NUAA Zhixiaohang (zxh-nuaa-connect)"',
    `base_url = "${openaiBase}/v1"`,
    'wire_api = "responses"',
    'env_key = "ZXH_LOCAL_API_KEY"',
    '',
    '# 启动 Codex 前可设置任意非空占位环境变量（真实号池 Key 由主核注入）：',
    '# $env:ZXH_LOCAL_API_KEY = "zxh-managed-by-core"',
  ].join('\n');

  const antigravityCcSwitch = {
    name: 'zxh-nuaa-connect (Antigravity)',
    client: 'antigravity',
    providerType: 'anthropic',
    baseUrl: claudeBase,
    apiKey: 'zxh-managed-by-core',
    openaiCompatBaseUrl: `${openaiBase}/v1`,
    headers: {
      'anthropic-version': '2023-06-01',
    },
    models: modelIds,
  };

  const dshConfig = {
    name: 'zxh-nuaa-connect (DSH)',
    client: 'dsh',
    baseUrl: `${dshBase}/v1`,
    healthUrl: `${dshBase}/health`,
    apiKey: 'zxh-managed-by-core',
    features: {
      cooldownEmptyStreamAs429: true,
      retryAfterHeader: true,
      retryAfterSecondsField: true,
      autoCampusTunnel: true,
    },
  };

  const piDesktopText = [
    `# zxh-nuaa-connect v2.0.1 · PI-Desktop 接入摘要`,
    `# 推荐安装薄桥接插件 packages/pi-desktop-plugin，自动发现 %LOCALAPPDATA%\\zxh-nuaa-connect\\core-runtime.json`,
    ``,
    `OpenAI Responses / Chat Base URL: ${openaiBase}/v1`,
    `Anthropic Messages Base URL:     ${claudeBase}`,
    `Core Control API v2:             ${primaryBase}/api/v2`,
    `API Key (占位，主核自动注入号池): zxh-managed-by-core`,
  ].join('\n');

  return {
    version: '2.0.1',
    primaryBaseUrl: primaryBase,
    ports,
    clients: {
      'pi-desktop': {
        id: 'pi-desktop',
        title: 'PI-Desktop（薄桥接插件 · 零退化兼容）',
        summary: '通过薄桥接插件自动连接独立主核并保留 PI-Desktop 状态卡片、快捷命令与 Provider 配置同步；同时兼容手动 Provider 配置。',
        endpoints: {
          openaiBaseUrl: `${openaiBase}/v1`,
          anthropicBaseUrl: claudeBase,
          controlApiBaseUrl: `${primaryBase}/api/v2`,
        },
        blocks: [
          { label: 'PI-Desktop 接入与手动配置文本', code: piDesktopText },
        ],
      },
      codex: {
        id: 'codex',
        title: 'Codex（CC Switch 接入）',
        summary: '完整适配 OpenAI Responses API（/v1/responses 双向桥接、推理摘要、函数工具调用、SSE 事件序与 usage 信封），支持 CC Switch 一键切换与原生 config.toml。',
        endpoints: {
          baseUrl: `${openaiBase}/v1`,
          responsesUrl: `${openaiBase}/v1/responses`,
          modelsUrl: `${openaiBase}/v1/models`,
        },
        ccSwitch: codexCcSwitch,
        blocks: [
          { label: 'CC Switch · Codex Provider JSON', code: JSON.stringify(codexCcSwitch, null, 2) },
          { label: '~/.codex/config.toml 参考配置', code: codexToml },
        ],
      },
      antigravity: {
        id: 'antigravity',
        title: 'Antigravity（CC Switch 接入）',
        summary: '支持 Anthropic Messages (/v1/messages) 与 OpenAI 兼容协议；自动剥离客户端占位密钥并同步注入号池 x-api-key 与 Authorization，放行浏览器 CORS 预检头。',
        endpoints: {
          anthropicBaseUrl: claudeBase,
          messagesUrl: `${claudeBase}/v1/messages`,
          openaiBaseUrl: `${openaiBase}/v1`,
        },
        ccSwitch: antigravityCcSwitch,
        blocks: [
          { label: 'CC Switch · Antigravity Provider JSON', code: JSON.stringify(antigravityCcSwitch, null, 2) },
        ],
      },
      dsh: {
        id: 'dsh',
        title: 'DSH（参考原版 zxh-guard 兼容模式）',
        summary: '保留原版 zxh-guard 兼容体验：当上游处于 429/熔断冷却期却返回 200 空流时自动转为 HTTP 429 + Retry-After 头 + retry_after_seconds 字段，防止客户端死等或错判。',
        endpoints: {
          baseUrl: `${dshBase}/v1`,
          healthUrl: `${dshBase}/health`,
        },
        dshConfig,
        blocks: [
          { label: 'DSH 接入配置 JSON', code: JSON.stringify(dshConfig, null, 2) },
        ],
      },
    },
  };
}

module.exports = {
  buildClientPresets,
  resolveClientPorts,
};
