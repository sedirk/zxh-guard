'use strict';

/**
 * 出站传输层：完全不使用 fetch/undici（那才是会读环境代理的地方）。
 *  - createDirectAgent(): 直连，IPv4 固定 + 可绑定 localAddress（官方 EasyConnect 虚拟网卡）。
 *  - createTunnelAgent(): 走本地私有 HTTP 代理（zju-connect 的 127.0.0.1:11081），
 *    自己发 CONNECT 再套 TLS，因此不依赖任何第三方代理库。
 *  - probeEndpoint(): 直连探测，用来判断“在不在校园网里”。
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

/** 直连 Agent：keepAlive + 强制 IPv4 + 可选本地地址绑定。 */
function createDirectAgent({ localAddress, maxSockets = 16, keepAlive = true } = {}) {
  const options = {
    keepAlive,
    keepAliveMsecs: 15_000,
    maxSockets,
    maxFreeSockets: 8,
    family: 4,
    autoSelectFamily: false,
  };
  if (localAddress) options.localAddress = localAddress;
  return new https.Agent(options);
}

/**
 * 经本地私有 HTTP 代理（CONNECT）转发到目标 HTTPS 站点的 Agent。
 * https.Agent 会调用 createConnection(options, cb)，我们在这里完成
 * TCP -> CONNECT -> TLS 三步，返回一个已经握手的 TLSSocket。
 *
 * 加固：zju-connect / Sangfor SSL VPN 会静默回收空闲 TCP 流（约 30-60s），
 * 若连接池长期复用半死连接，下一次请求会直接撞上 ECONNRESET。
 * 因此开启底层 TCP Keep-Alive 并主动清理超过 freeSocketTimeoutMs 的空闲连接。
 */
class ConnectTunnelAgent extends https.Agent {
  constructor({
    proxy,
    connectTimeoutMs = 8000,
    maxSockets = 8,
    freeSocketTimeoutMs = 12000,
    keepAliveMsecs = 5000,
  } = {}) {
    const keepAliveInterval = Math.max(1000, Number(keepAliveMsecs) || 5000);
    super({ keepAlive: true, keepAliveMsecs: keepAliveInterval, maxSockets, maxFreeSockets: 4 });
    this.proxy = { host: proxy.host, port: proxy.port };
    this.connectTimeoutMs = Math.max(500, Number(connectTimeoutMs) || 8000);
    this.freeSocketTimeoutMs = Math.max(0, Number(freeSocketTimeoutMs ?? 12000));
    this.keepAliveMsecs = keepAliveInterval;
    this.on('free', (sock) => {
      if (this.freeSocketTimeoutMs <= 0 || sock.destroyed) return;
      if (sock._zxhFreeTimer) clearTimeout(sock._zxhFreeTimer);
      const timer = setTimeout(() => {
        sock._zxhFreeTimer = null;
        if (!sock._httpMessage && !sock.destroyed) sock.destroy();
      }, this.freeSocketTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      sock._zxhFreeTimer = timer;
    });
  }

  reuseSocket(socket, req) {
    if (socket && socket._zxhFreeTimer) {
      clearTimeout(socket._zxhFreeTimer);
      socket._zxhFreeTimer = null;
    }
    super.reuseSocket(socket, req);
  }
  createConnection(options, callback) {
    const targetHost = options.host;
    const targetPort = options.port || 443;
    const proxyHost = this.proxy.host;
    const proxyPort = this.proxy.port;
    const deadline = Date.now() + this.connectTimeoutMs;
    let settled = false;
    let tlsTimer = null;
    let activeTls = null;
    const socket = net.connect({ host: proxyHost, port: proxyPort });

    const clearTlsTimer = () => {
      if (tlsTimer) {
        clearTimeout(tlsTimer);
        tlsTimer = null;
      }
    };

    const makeTimeoutError = (phase) => Object.assign(
      new Error(`tunnel ${phase} via ${proxyHost}:${proxyPort} timed out after ${this.connectTimeoutMs}ms`),
      { code: 'ETUNNELTIMEOUT', phase },
    );

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTlsTimer();
      try { if (activeTls) activeTls.destroy(); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      callback(error);
    };

    const onConnectTimeout = () => fail(makeTimeoutError('CONNECT'));
    const onEarlyClose = () => fail(Object.assign(
      new Error(`proxy CONNECT closed before response headers (${proxyHost}:${proxyPort})`),
      { code: 'ECONNRESET' },
    ));

    socket.setTimeout(this.connectTimeoutMs);
    socket.once('timeout', onConnectTimeout);
    socket.once('error', fail);
    socket.once('close', onEarlyClose);
    socket.once('end', onEarlyClose);

    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buffer.length > 32768) fail(new Error('proxy CONNECT response is too large'));
        return;
      }
      socket.removeListener('data', onData);
      socket.removeListener('timeout', onConnectTimeout);
      socket.removeListener('error', fail);
      socket.removeListener('close', onEarlyClose);
      socket.removeListener('end', onEarlyClose);
      socket.setTimeout(0);

      const head = buffer.subarray(0, end).toString('latin1');
      const statusLine = head.split('\r\n')[0] || '';
      const matched = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(statusLine.trim());
      if (!matched) { fail(new Error(`proxy CONNECT: malformed status line (${statusLine.slice(0, 80)})`)); return; }
      const status = Number(matched[1]);
      if (status < 200 || status >= 300) {
        const error = new Error(`proxy CONNECT rejected with HTTP ${status}`);
        error.code = 'ETUNNELSTATUS';
        error.status = status;
        fail(error);
        return;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        fail(makeTimeoutError('TLS handshake'));
        return;
      }

      const rest = buffer.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);

      const tlsSocket = tls.connect({
        socket,
        servername: options.servername || targetHost,
        rejectUnauthorized: options.rejectUnauthorized !== false,
        ALPNProtocols: options.ALPNProtocols,
      });
      activeTls = tlsSocket;
      const onTlsClose = () => fail(Object.assign(
        new Error(`TLS handshake closed prematurely via ${proxyHost}:${proxyPort}`),
        { code: 'ECONNRESET' },
      ));
      tlsTimer = setTimeout(() => fail(makeTimeoutError('TLS handshake')), Math.max(200, remainingMs));
      if (typeof tlsTimer.unref === 'function') tlsTimer.unref();
      tlsSocket.once('error', fail);
      tlsSocket.once('close', onTlsClose);
      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        clearTlsTimer();
        tlsSocket.removeListener('error', fail);
        tlsSocket.removeListener('close', onTlsClose);
        callback(null, tlsSocket);
      });
    };

    socket.on('data', onData);
    socket.once('connect', () => {
      try {
        socket.setNoDelay(true);
        socket.setKeepAlive(true, this.keepAliveMsecs);
      } catch { /* ignore */ }
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n`
        + `Host: ${targetHost}:${targetPort}\r\n`
        + 'User-Agent: zhixiaohang-guard\r\n'
        + 'Proxy-Connection: keep-alive\r\n\r\n',
      );
    });
  }
}

function createTunnelAgent({ proxy, connectTimeoutMs, freeSocketTimeoutMs, keepAliveMsecs }) {
  return new ConnectTunnelAgent({ proxy, connectTimeoutMs, freeSocketTimeoutMs, keepAliveMsecs });
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

function sanitizeRequestHeaders(headers, { keepLength = false } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) {
      if (keepLength && lower === 'content-length') out[key] = value;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * 发一次请求，拿到响应头即 resolve（响应体由调用方消费）。
 * @returns {Promise<{ req: import('node:http').ClientRequest, res: import('node:http').IncomingMessage }>}
 */
function sendUpstream({
  url,
  method = 'POST',
  headers = {},
  body = null,
  agent,
  timeoutMs = 600000,
  signal,
  stallCheck = null,
}) {
  return new Promise((resolve, reject) => {
    const target = typeof url === 'string' ? new URL(url) : url;
    const isHttps = target.protocol === 'https:';
    const mod = isHttps ? https : http;
    // Agent 与目标协议必须一致：https.Agent 交给 http.request 会抛 ERR_INVALID_PROTOCOL。
    // 生产环境上游固定 https；这里让 http 目标（自测 / 本地回环）也能走通。
    let clientAgent = agent;
    if (clientAgent && clientAgent.protocol && clientAgent.protocol !== target.protocol) clientAgent = undefined;
    const options = {
      method,
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers: sanitizeRequestHeaders(headers, { keepLength: body !== null }),
      agent: clientAgent,
    };
    if (isHttps) options.servername = target.hostname;
    if (body !== null && body !== undefined) options.headers['Content-Length'] = Buffer.byteLength(body);

    let settled = false;
    let stallTimer = null;
    let stallInflight = false;
    const clearStallTimer = () => {
      if (stallTimer) {
        clearInterval(stallTimer);
        stallTimer = null;
      }
    };

    const req = mod.request(options, (res) => {
      clearStallTimer();
      if (settled) { res.destroy(); return; }
      settled = true;
      resolve({ req, res });
    });
    req.setTimeout(timeoutMs, () => {
      clearStallTimer();
      req.destroy(Object.assign(new Error(`upstream timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (error) => {
      clearStallTimer();
      if (settled) return;
      settled = true;
      if (error && typeof error === 'object' && error.reusedSocket === undefined) {
        error.reusedSocket = Boolean(req.reusedSocket);
      }
      reject(error);
    });
    if (stallCheck && typeof stallCheck.check === 'function' && Number(stallCheck.intervalMs) > 0) {
      const intervalMs = Math.max(100, Number(stallCheck.intervalMs));
      stallTimer = setInterval(() => {
        if (settled || stallInflight) return;
        stallInflight = true;
        Promise.resolve()
          .then(() => stallCheck.check())
          .then((healthy) => {
            if (!settled && healthy === false) {
              clearStallTimer();
              req.destroy(Object.assign(
                new Error('tunnel stalled while waiting for upstream response headers'),
                { code: 'ETUNNELSTALL', reusedSocket: Boolean(req.reusedSocket) },
              ));
            }
          })
          .catch(() => { /* ignore transient probe errors */ })
          .finally(() => { stallInflight = false; });
      }, intervalMs);
      if (typeof stallTimer.unref === 'function') stallTimer.unref();
    }
    if (signal) {
      const onAbort = () => {
        clearStallTimer();
        req.destroy(Object.assign(new Error('aborted by client'), { code: 'EABORTED' }));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

/** 读取响应体，带字节上限（防止整页 base64 把内存吃满）。 */
function readBody(res, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let truncated = false;
    res.on('data', (chunk) => {
      if (truncated) return;
      size += chunk.length;
      if (size > limit) {
        truncated = true;
        chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (size - limit))));
        res.destroy();
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve({ buffer: Buffer.concat(chunks), truncated }));
    res.on('close', () => resolve({ buffer: Buffer.concat(chunks), truncated }));
    res.on('error', (error) => {
      if (truncated) { resolve({ buffer: Buffer.concat(chunks), truncated }); return; }
      reject(error);
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });
}

/** 探测本地 TCP 端口是否已经可用（zju-connect 就绪判定）。 */
function waitForPort(host, port, { timeoutMs = 25000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        socket.destroy();
        if (ok) resolve(true);
        else if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, intervalMs).unref?.();
      };
      socket.setTimeout(1500, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    };
    attempt();
  });
}

/** 等待本地 TCP 端口完全停止监听（防止 taskkill 异步退出期间新实例误复用垂死端口）。 */
function waitForPortClosed(host, port, { timeoutMs = 2500, intervalMs = 80 } = {}) {
  if (!port || port <= 0) return Promise.resolve(true);
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      let done = false;
      const finish = (closed) => {
        if (done) return;
        done = true;
        socket.destroy();
        if (closed) resolve(true);
        else if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, intervalMs).unref?.();
      };
      socket.setTimeout(300, () => finish(true));
      socket.once('connect', () => finish(false));
      socket.once('error', () => finish(true));
    };
    attempt();
  });
}

/** 把形如 127.0.0.1:11081 的绑定串拆开；兼容 ":11081"。 */
function parseBind(text, fallbackHost = '127.0.0.1') {
  const raw = String(text || '').trim();
  const index = raw.lastIndexOf(':');
  if (index < 0) return { host: fallbackHost, port: Number(raw) || 0 };
  const host = raw.slice(0, index) || fallbackHost;
  const port = Number(raw.slice(index + 1)) || 0;
  return { host: host === '0.0.0.0' ? fallbackHost : host, port };
}

/**
 * 直连探测：请求 /v1/models，只看“回了什么”。
 * 判定优先级：JSON -> 在校园网可达；HTML/登录页 -> 被拦截；超时/拒连 -> 不在校园网。
 */
async function probeEndpoint({
  baseUrl,
  apiKey = '',
  timeoutMs = 6000,
  agent,
  path = '/models',
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}${path}`;
  const headers = { accept: 'application/json', 'user-agent': 'zhixiaohang-guard-probe' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const startedAt = Date.now();
  try {
    const { req, res } = await sendUpstream({ url, method: 'GET', headers, agent, timeoutMs });
    const { buffer } = await readBody(res, 256 * 1024);
    const bodyText = buffer.toString('utf8');
    const contentType = String(res.headers['content-type'] || '');
    const sample = bodyText.slice(0, 300);
    let kind = 'text';
    if (/^\s*[[{]/.test(sample)) kind = 'json';
    else if (/<html|<!doctype|<head|<body/i.test(sample) || /text\/html/i.test(contentType)) kind = 'html';
    const status = res.statusCode || 0;
    return {
      ok: kind === 'json',
      kind,
      status,
      serverError: status >= 500 && status < 600,
      contentType,
      sample,
      elapsedMs: Date.now() - startedAt,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      kind: 'error',
      status: 0,
      serverError: false,
      contentType: '',
      sample: '',
      elapsedMs: Date.now() - startedAt,
      error: (error && (error.code || error.message)) || 'unknown error',
    };
  }
}

module.exports = {
  createDirectAgent,
  createTunnelAgent,
  ConnectTunnelAgent,
  sendUpstream,
  readBody,
  probeEndpoint,
  waitForPort,
  waitForPortClosed,
  parseBind,
  sleep,
  sanitizeRequestHeaders,
};