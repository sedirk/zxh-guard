'use strict';

/**
 * zxh-nuaa-connect v2.0.1 — Decoupled Core, Multi-Client & Thin Bridge Test Suite
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createTunnelProvider, RustVpnTunnelProxy } = require('../lib/vpn-provider');
const { createGateway } = require('../lib/gateway');
const responsesCompat = require('../lib/responses-compat');
const { createCoreService } = require('../packages/core-node/lib/core-service');
const { buildClientPresets } = require('../packages/core-node/lib/client-presets');
const { createCoreClient } = require('../packages/pi-desktop-plugin/lib/core-client');
const bridgePlugin = require('../packages/pi-desktop-plugin/main');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8'));
    const hdrs = { ...headers };
    if (payload && !hdrs['content-type']) hdrs['content-type'] = 'application/json';
    if (payload) hdrs['content-length'] = String(payload.length);
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers: hdrs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function startMockRustControlServer(token = 'secret-v2-token') {
  const calls = [];
  let state = 'stopped';
  let proxyMode = 'direct';
  let windowShown = 0;
  let failEnsure = false;
  const snap = () => ({
    state,
    running: state === 'ready',
    ready: state === 'ready',
    degraded: state === 'degraded',
    kicked: state === 'kicked',
    pinnedByUser: true,
    pid: state === 'ready' ? 42424 : null,
    httpPort: 11081,
    socksPort: 11080,
    httpBind: '127.0.0.1:11081',
    socksBind: '127.0.0.1:11080',
    reconnectCount: 1,
    kickCount: state === 'kicked' ? 1 : 0,
    lastProbe: { ok: state === 'ready', latencyMs: 18, httpStatus: 200, detail: 'ok' },
    systemProxy: { mode: proxyMode, ownedByCore: proxyMode !== 'direct' },
  });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { body = {}; }
      calls.push({ method: req.method, url: req.url, body, token: req.headers['x-zxh-core-token'] || '' });

      if (req.url === '/proxy.pac') {
        res.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig' });
        return res.end('function FindProxyForURL(u,h){ return "PROXY 127.0.0.1:11081; DIRECT"; }');
      }
      if (req.url === '/internal/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, service: 'mock-rust-core', vpnState: state }));
      }
      if (req.url === '/internal/window/show' && req.method === 'POST') {
        windowShown += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, shown: windowShown }));
      }
      if (token && req.headers['x-zxh-core-token'] !== token) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      if (req.url === '/internal/vpn/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, vpn: snap() }));
      }
      if (req.url === '/internal/vpn/ensure' || req.url === '/internal/vpn/start' || req.url === '/internal/vpn/restart') {
        if (failEnsure) {
          state = 'failed';
          res.writeHead(502, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'mock_vpn_failed', vpn: snap() }));
        }
        state = 'ready';
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, vpn: snap() }));
      }
      if (req.url === '/internal/vpn/stop') {
        state = 'stopped';
        proxyMode = 'direct';
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, vpn: snap() }));
      }
      if (req.url === '/internal/vpn/probe') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: state === 'ready', probe: { ok: state === 'ready', latencyMs: 12 }, vpn: snap() }));
      }
      if (req.url === '/internal/vpn/proxy-mode') {
        proxyMode = body.mode || 'direct';
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, vpn: snap() }));
      }
      if (req.url === '/internal/vpn/reload-config' || req.url === '/internal/vpn/touch') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, vpn: snap() }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        getWindowShown: () => windowShown,
        setState: (s) => { state = s; },
        setFailEnsure: (v) => { failEnsure = Boolean(v); },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('vpn-provider: RustVpnTunnelProxy 委托单会话控制、鉴权头、PAC 与 kicked 提示', async () => {
  const rust = await startMockRustControlServer('tok-123');
  const proxy = createTunnelProvider({
    env: { ZXH_RUST_VPN_CONTROL_URL: rust.url, ZXH_RUST_CONTROL_TOKEN: 'tok-123' },
    getConfig: () => ({ tunnel: { httpBind: '127.0.0.1:11081', socksBind: '127.0.0.1:11080' } }),
  });
  try {
    assert.ok(proxy instanceof RustVpnTunnelProxy);
    const ensured = await proxy.ensureReady('test', { pinned: true });
    assert.strictEqual(ensured, true, 'ensureReady 必须返回严格布尔 true 兼容 1.x gateway');
    assert.equal(proxy.ready(), true);
    assert.equal(proxy.status().httpBind, '127.0.0.1:11081');

    // Fast path: cached healthy tunnel should not hit /internal/vpn/ensure again within window
    const ensureCountBefore = rust.calls.filter((c) => c.url === '/internal/vpn/ensure').length;
    const cachedOk = await proxy.ensureReady('cached-tunnel-check');
    assert.strictEqual(cachedOk, true);
    const ensureCountAfter = rust.calls.filter((c) => c.url === '/internal/vpn/ensure').length;
    assert.equal(ensureCountAfter, ensureCountBefore, '缓存命中时不应重复请求 /internal/vpn/ensure');

    // syncStatusIfStale skips redundant loopback call within freshness window
    const statusCallsBefore = rust.calls.filter((c) => c.url === '/internal/vpn/status').length;
    await proxy.syncStatusIfStale(5_000);
    assert.equal(rust.calls.filter((c) => c.url === '/internal/vpn/status').length, statusCallsBefore);

    // Failure must return strict false (never a truthy object)
    rust.setFailEnsure(true);
    const failedEnsure = await proxy.ensureReady('force-fail', { forceRestart: true });
    assert.strictEqual(failedEnsure, false, 'ensureReady 失败必须返回严格布尔 false');
    rust.setFailEnsure(false);
    assert.strictEqual(await proxy.ensureReady('recover', { pinned: true }), true);
    const pm = await proxy.setProxyMode('pac');
    assert.equal(pm.ok, true);
    assert.equal(proxy.status().systemProxy.mode, 'pac');

    const pac = await proxy.pacScript();
    assert.match(pac, /PROXY 127\.0\.0\.1:11081/);

    rust.setState('kicked');
    await proxy.syncStatus();
    assert.equal(proxy.status().state, 'kicked');
    assert.match(proxy.status().hint, /异地登录|被踢下线/);

    const stopped = await proxy.stop('test-done');
    assert.equal(stopped.ok, true);
    assert.equal(proxy.status().state, 'stopped');
    assert.ok(rust.calls.some((c) => c.url === '/internal/vpn/ensure' && c.token === 'tok-123'));
  } finally {
    proxy.dispose();
    await rust.close();
  }
});

test('responses-compat: Codex 扁平 tool、数组 instructions、max_output_tokens 与流式事件闭环', () => {
  const converted = responsesCompat.convertResponsesRequestToChat({
    model: 'gpt-5.4',
    instructions: [{ text: 'System A' }, 'System B'],
    input: 'Run ls',
    max_output_tokens: 512,
    tools: [
      { type: 'function', name: 'run_shell', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
    ],
    tool_choice: { type: 'function', name: 'run_shell' },
    stream: true,
  });
  assert.equal(converted.max_tokens, 512);
  assert.equal(converted.messages[0].role, 'system');
  assert.match(converted.messages[0].content, /System A[\s\S]*System B/);
  assert.equal(converted.tools[0].function.name, 'run_shell');
  assert.equal(converted.tool_choice.function.name, 'run_shell');

  const adapter = responsesCompat.createChatToResponsesStreamAdapter({ model: 'gpt-5.4', requestId: 'resp_test_1' });
  const events = [];
  const collect = (chunk) => {
    const out = adapter.push(chunk);
    if (out && out.eventsText) events.push(out.eventsText);
  };
  collect('data: {"choices":[{"delta":{"reasoning_content":"Think 1"}}]}\n\n');
  collect('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
  collect('data: {"choices":[{"delta":{"reasoning_content":"Think 2"}}]}\n\n');
  collect('data: {"choices":[{"delta":{"content":"World"},"finish_reason":"content_filter"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n');
  collect('data: [DONE]\n\n');
  const tail = adapter.end();
  if (tail && tail.eventsText) events.push(tail.eventsText);
  const full = events.join('');
  assert.match(full, /event: response\.created/);
  assert.match(full, /event: response\.reasoning_summary_text\.delta/);
  assert.match(full, /event: response\.output_text\.delta/);
  assert.match(full, /event: response\.incomplete/);
  assert.match(full, /"reason":"content_filter"/);

  const errAdapter = responsesCompat.createChatToResponsesStreamAdapter({ model: 'gpt-5.4', requestId: 'resp_err_1' });
  const errOut = errAdapter.push('data: {"error":{"message":"upstream exploded","code":"server_error"}}\n\n');
  assert.match(errOut.eventsText, /event: response\.failed/);
});

test('gateway v2: 冷却期内 200 空流自动转 HTTP 429 + Retry-After，且剥离占位密钥并双头注入 x-api-key', async () => {
  let reqIndex = 0;
  let capturedHeaders = null;
  const upstream = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }));
    }
    reqIndex += 1;
    capturedHeaders = req.headers;
    if (reqIndex === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '15' });
      return res.end(JSON.stringify({ error: { message: 'rate limited', retry_after_seconds: 15 } }));
    }
    // 200 empty SSE stream during capacity cooldown
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end();
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const gw = createGateway({
    getConfig: () => ({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      gatewayPort: 0,
      apiKey: 'real-pool-key-999',
      apiKeys: [{ id: 'k1', label: 'primary', apiKey: 'real-pool-key-999', enabled: true }],
      upstreamTimeoutMs: 5_000,
      rateLimit: { rpm: 100, windowMs: 60_000 },
      quota: { enabled: false },
      tunnel: { enabled: false, directFirst: true, httpBind: '127.0.0.1:11081', socksBind: '127.0.0.1:11080' },
      vpnInterface: { bindEnabled: false },
      probe: { timeoutMs: 2_000, cacheMs: 30_000 },
      retry: { maxRetries: 0, minDelayMs: 50, maxDelayMs: 500, emptyStreamRetries: 0, circuitBreakerEnabled: false },
      sanitize: { enabled: true, outboundEnabled: false },
    }),
    tunnel: {
      ready: () => false,
      status: () => ({ state: 'stopped' }),
      ensureReady: async () => false,
      touch: () => {},
      stop: async () => {},
    },
    log: () => {},
  });

  try {
    const gwPort = await gw.listen(0);
    // 1st call hits 429 (maxRetries: 0) -> seeds shared capacityCooldown window
    const r1 = await httpRequest(gwPort, '/v1/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer client-placeholder-key',
        'x-api-key': 'client-placeholder-key',
        'anthropic-version': '2023-06-01',
      },
      body: { model: 'claude-sonnet-4-5', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(r1.status, 429);
    assert.equal(capturedHeaders.authorization, 'Bearer real-pool-key-999');
    assert.equal(capturedHeaders['x-api-key'], 'real-pool-key-999');

    // 2nd call receives 200 empty stream during active cooldown -> converted to 429 + Retry-After + retry_after_seconds
    const r2 = await httpRequest(gwPort, '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'placeholder' },
      body: { model: 'claude-sonnet-4-5', stream: true, messages: [{ role: 'user', content: 'hi again' }] },
    });
    assert.equal(r2.status, 429);
    assert.ok(Number(r2.headers['retry-after']) >= 1);
    assert.ok(r2.json && r2.json.error && Number(r2.json.error.retry_after_seconds) >= 1);
    assert.equal(r2.json.error.code, 'upstream_capacity_cooldown');
    assert.equal(gw.statusSnapshot().counters.emptyStream429, 1);
  } finally {
    gw.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('core-node + pi-desktop-plugin: 独立主核 /api/v2/*、多客户端预设、配置热同步与薄桥接插件全链路', async () => {
  const rust = await startMockRustControlServer('core-secret');
  const dataDir = makeTempDir('zxh-v2-core-');
  const runtimeFile = path.join(dataDir, 'core-runtime.json');
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    baseUrl: 'https://token.nuaa.edu.cn/v1',
    gatewayPort: 0,
    apiKey: 'test-key-alpha',
    studentId: '162010001',
    tunnel: { enabled: true, directFirst: true, httpBind: '127.0.0.1:11081', socksBind: '127.0.0.1:11080' },
  }), 'utf8');

  const core = createCoreService({
    dataPath: dataDir,
    rustControlUrl: rust.url,
    rustControlToken: 'core-secret',
    log: () => {},
  });

  try {
    const started = await core.start();
    assert.ok(started.primaryPort > 0);
    assert.equal(started.rustVpnManaged, true);

    // Write core-runtime.json exactly as Rust core does
    fs.writeFileSync(runtimeFile, JSON.stringify({
      schemaVersion: 2,
      product: 'zxh-nuaa-connect',
      version: '2.0.1',
      pid: process.pid,
      controlBaseUrl: started.controlBaseUrl,
      rustControlUrl: rust.url,
      primaryPort: started.primaryPort,
      pacUrl: `${rust.url}/proxy.pac`,
      dataDir,
    }), 'utf8');

    // Thin bridge client discovers Core from core-runtime.json
    const client = createCoreClient({ env: { ZXH_CORE_RUNTIME_FILE: runtimeFile } });
    const disc = await client.discoverCore();
    assert.equal(disc.online, true);
    assert.equal(disc.rustOnline, true);
    assert.equal(disc.source, 'runtime-discovery');

    // Presets cover PI-Desktop / Codex / Antigravity / DSH
    const presets = await client.getClientPresets();
    assert.equal(presets.ok, true);
    for (const id of ['pi-desktop', 'codex', 'antigravity', 'dsh']) {
      assert.ok(presets.clients[id], `missing client preset: ${id}`);
    }
    assert.match(presets.clients.codex.endpoints.responsesUrl, /\/v1\/responses$/);
    assert.equal(presets.clients.dsh.dshConfig.features.cooldownEmptyStreamAs429, true);

    // Tauri nested config PUT round-trip through /api/v2/config
    const saveRes = await client.saveConfig({
      gatewayPort: started.primaryPort,
      tunnel: { server: 'v2.nuaa.edu.cn', port: 4443, username: '162010999', directFirst: false },
      campusClient: { extraDomains: ['nuaa.edu.cn', 'lib.nuaa.edu.cn'] },
    });
    assert.equal(saveRes.ok, true);
    const readBack = await client.getConfig();
    assert.equal(readBack.studentId, '162010999');
    assert.equal(readBack.tunnel.server, 'v2.nuaa.edu.cn');
    assert.equal(readBack.tunnel.port, 4443);
    assert.deepEqual(readBack.campusClient.domains, ['nuaa.edu.cn', 'lib.nuaa.edu.cn']);

    // Thin PI-Desktop plugin lifecycle, commands, context cards, panel invoke & window show
    const registeredCommands = new Map();
    const toasts = [];
    let openedPanel = 0;
    globalThis.pi = {
      commands: {
        register: (cmd) => registeredCommands.set(cmd.id, cmd),
        unregister: (id) => registeredCommands.delete(id),
      },
      services: { register: () => {} },
      ui: {
        showToast: async (msg, kind) => { toasts.push({ msg, kind }); },
        openPanel: async () => { openedPanel += 1; },
      },
      clipboard: { writeText: async () => {} },
    };

    bridgePlugin._internals.setClient(client);
    bridgePlugin._internals.resetCardCache();
    await bridgePlugin.onLoad();
    assert.equal(registeredCommands.size, 8);

    const vpnStart = await bridgePlugin.onPanelInvoke('vpn:start');
    assert.equal(vpnStart.ok, true);
    const proxyRes = await bridgePlugin.onPanelInvoke('vpn:proxy-mode', { mode: 'pac' });
    assert.equal(proxyRes.ok, true);

    const showRes = await bridgePlugin.onPanelInvoke('core:show-window');
    assert.equal(showRes.ok, true);
    assert.equal(rust.getWindowShown(), 1);

    bridgePlugin._internals.resetCardCache();
    const cardRows = await bridgePlugin.onContextCardItems({ id: 'zxh-nuaa-connect-status', locale: 'zh-CN' });
    assert.ok(cardRows.some((r) => r.id === 'core-gateway' && /主核在线/.test(r.title)));
    assert.ok(cardRows.some((r) => r.id === 'vpn' && /就绪/.test(r.title)));

    await bridgePlugin.onContextCardAction({ id: 'zxh-nuaa-connect-status', action: 'open_config' });
    assert.equal(openedPanel, 1);

    await registeredCommands.get('zxh-nuaa-connect.status').run();
    assert.ok(toasts.some((t) => /主核在线/.test(t.msg)));

    await bridgePlugin.onUnload();
    assert.equal(registeredCommands.size, 0);

    // Control plane polling (/api/v2/*) must NOT pollute counters.requests or requests.jsonl
    const stAfterPolls = await client.getStatus();
    assert.equal(stAfterPolls.counters.requests, 0, '/api/v2/* 控制面轮询不应计入 counters.requests');
    const reqLogFile = path.join(dataDir, 'requests.jsonl');
    if (fs.existsSync(reqLogFile)) {
      const reqLogContent = fs.readFileSync(reqLogFile, 'utf8').trim();
      assert.equal(reqLogContent, '', '/api/v2/* 控制面轮询不应写入 requests.jsonl');
    }

    // Direct preset helper sanity
    const directPresets = buildClientPresets({ config: { gatewayPort: 41900 }, liveInfo: { primaryPort: 41900 } });
    assert.equal(directPresets.version, '2.0.1');
  } finally {
    delete globalThis.pi;
    await core.stop();
    await rust.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

(async () => {
  console.log('zxh-nuaa-connect v2.0.1 核心解耦与多客户端自测');
  let failed = 0;
  for (const t of tests) {
    const start = Date.now();
    try {
      await t.fn();
      console.log(`  PASS  ${t.name} (${Date.now() - start}ms)`);
    } catch (err) {
      failed += 1;
      console.error(`  FAIL  ${t.name}\n${(err && err.stack) || err}`);
    }
  }
  console.log(`\n共 ${tests.length} 项 v2 测试，通过 ${tests.length - failed} 项，失败 ${failed} 项`);
  if (failed > 0) process.exit(1);
})();
