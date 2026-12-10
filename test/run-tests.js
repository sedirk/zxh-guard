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
const { loadConfig } = require(path.join(root, 'lib/config.js'));
const transport = require(path.join(root, 'lib/transport.js'));
const { TunnelManager } = require(path.join(root, 'lib/tunnel.js'));
const { createGateway } = require(path.join(root, 'lib/gateway.js'));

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

function baseConfig(overrides = {}) {
  const cfg = loadConfig({ packageRoot: root, logger: () => {} });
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
    assert.strictEqual(mf.version, '1.7.0');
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