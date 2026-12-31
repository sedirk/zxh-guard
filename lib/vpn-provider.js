'use strict';

const http = require('http');
const { URL } = require('url');
const { TunnelManager } = require('./tunnel');
const transport = require('./transport');

function normalizeControlUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function requestControl(baseUrl, token, method, reqPath, bodyObj = null, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(reqPath, `${baseUrl}/`);
    } catch (err) {
      return reject(err);
    }
    const payload = bodyObj != null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      accept: 'application/json, text/plain, */*',
    };
    if (token) headers['x-zxh-core-token'] = token;
    if (payload) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(payload.length);
    }

    const req = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          text,
          json,
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`rust control timeout after ${timeoutMs}ms (${method} ${reqPath})`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseBindOrFallback(raw, fallback) {
  const parsed = transport.parseBind(raw || fallback || '127.0.0.1:11081', '127.0.0.1');
  if (!parsed || !parsed.port) {
    return transport.parseBind(fallback || '127.0.0.1:11081', '127.0.0.1');
  }
  return parsed;
}

/**
 * RustVpnTunnelProxy:
 * Drop-in proxy compatible with 1.x TunnelManager, delegating lifecycle & health
 * to the single unified Rust VPN supervisor (`control_server.rs`).
 * Eliminates dual zju-connect process mutual-kicking completely.
 */
class RustVpnTunnelProxy {
  constructor(options = {}) {
    this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({});
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.controlUrl = normalizeControlUrl(
      options.controlUrl
      || (options.env && (options.env.ZXH_RUST_VPN_CONTROL_URL || options.env.ZXH_RUST_CONTROL_URL))
      || process.env.ZXH_RUST_VPN_CONTROL_URL
      || process.env.ZXH_RUST_CONTROL_URL,
    );
    this.controlToken = String(
      options.controlToken
      || (options.env && options.env.ZXH_RUST_CONTROL_TOKEN)
      || process.env.ZXH_RUST_CONTROL_TOKEN
      || '',
    ).trim();
    this.external = true;
    this.mode = 'rust';
    this._localDegraded = false;
    this._localDegradedReason = null;
    this._lastSyncAt = 0;
    this._lastEnsureOkAt = 0;
    this._lastTouchAt = 0;
    this._ensureInflight = null;
    this._snap = {
      state: 'stopped',
      ready: false,
      pid: null,
      httpBind: '127.0.0.1:11081',
      socksBind: '127.0.0.1:11080',
      lastError: null,
      hint: null,
      kickCount: 0,
      reconnectCount: 0,
      lastProbe: null,
      systemProxy: null,
      pacUrl: `${this.controlUrl}/proxy.pac`,
      pinnedByUser: false,
    };
    this._syncInflight = null;
    this._pollTimer = setInterval(() => {
      this.syncStatus().catch(() => {});
    }, Math.max(5_000, Number((this.config().tunnel || {}).externalCheckMs) || 15_000));
    if (this._pollTimer && typeof this._pollTimer.unref === 'function') {
      this._pollTimer.unref();
    }
    // Warm up initial snapshot
    this.syncStatus().catch(() => {});
  }

  config() {
    try {
      return this.getConfig() || {};
    } catch {
      return {};
    }
  }

  _applyRustSnapshot(vpnSnap) {
    if (!vpnSnap || typeof vpnSnap !== 'object') return;
    this._snap = {
      ...this._snap,
      ...vpnSnap,
      ready: Boolean(vpnSnap.ready || vpnSnap.state === 'ready'),
    };
    if (this._snap.state === 'ready' && !vpnSnap.lastError) {
      this._localDegraded = false;
      this._localDegradedReason = null;
      this._lastEnsureOkAt = Date.now();
    } else if (this._snap.state !== 'ready') {
      this._lastEnsureOkAt = 0;
    }
    this._lastSyncAt = Date.now();
  }

  async syncStatusIfStale(maxAgeMs = 5_000) {
    if (this._lastSyncAt > 0 && maxAgeMs > 0 && (Date.now() - this._lastSyncAt) < maxAgeMs) {
      return this.status();
    }
    return this.syncStatus();
  }

  async syncStatus() {
    if (!this.controlUrl) return this.status();
    if (this._syncInflight) return this._syncInflight;
    this._syncInflight = (async () => {
      try {
        const res = await requestControl(this.controlUrl, this.controlToken, 'GET', '/internal/vpn/status', null, 4_000);
        if (res.status === 200 && res.json && res.json.vpn) {
          this._applyRustSnapshot(res.json.vpn);
        }
      } catch (err) {
        this._snap.lastError = `Rust VPN 控制面不可达: ${err && err.message ? err.message : err}`;
      } finally {
        this._syncInflight = null;
      }
      return this.status();
    })();
    return this._syncInflight;
  }

  bindings() {
    const tcfg = (this.config().tunnel) || {};
    const httpBind = parseBindOrFallback(this._snap.httpBind, tcfg.httpBind || '127.0.0.1:11081');
    const socksBind = parseBindOrFallback(this._snap.socksBind, tcfg.socksBind || '127.0.0.1:11080');
    return { http: httpBind, socks: socksBind };
  }

  ready() {
    return Boolean(this._snap.ready || this._snap.state === 'ready');
  }

  isHealthy() {
    if (this._localDegraded) return false;
    return this._snap.state === 'ready' || this._snap.ready === true;
  }

  touch() {
    if (!this.controlUrl) return;
    const now = Date.now();
    if (now - this._lastTouchAt < 5_000) return;
    this._lastTouchAt = now;
    requestControl(this.controlUrl, this.controlToken, 'POST', '/internal/vpn/touch', {}, 2_500).catch(() => {});
  }

  invalidate() {
    this._lastSyncAt = 0;
    this._lastEnsureOkAt = 0;
  }

  markDegraded(reason = 'stalled') {
    this._localDegraded = true;
    this._localDegradedReason = String(reason || 'stalled');
    this._lastEnsureOkAt = 0;
    if (this.controlUrl) {
      requestControl(this.controlUrl, this.controlToken, 'POST', '/internal/vpn/probe', {}, 8_000)
        .then((res) => {
          if (res && res.json && res.json.vpn) this._applyRustSnapshot(res.json.vpn);
        })
        .catch(() => {});
    }
  }

  status() {
    const b = this.bindings();
    const state = this._snap.state || 'stopped';
    const kicked = state === 'kicked';
    const hint = kicked
      ? '校园 VPN 账号在异地登录或被踢下线，已暂停自动重连；请在 zxh-nuaa-connect 主核确认后重新启动。'
      : (this._snap.lastError || null);
    return {
      state,
      ready: this.ready(),
      pid: this._snap.pid || null,
      httpBind: `${b.http.host}:${b.http.port}`,
      socksBind: `${b.socks.host}:${b.socks.port}`,
      external: true,
      upstream: 'rust',
      degraded: Boolean(this._localDegraded || state === 'degraded'),
      degradedReason: this._localDegradedReason || (state === 'degraded' ? 'rust_degraded' : null),
      lastError: this._snap.lastError || null,
      hint,
      kickCount: Number(this._snap.kickCount) || 0,
      reconnectCount: Number(this._snap.reconnectCount) || 0,
      lastProbe: this._snap.lastProbe || null,
      systemProxy: this._snap.systemProxy || null,
      pacUrl: this._snap.pacUrl || `${this.controlUrl}/proxy.pac`,
      pinnedByUser: Boolean(this._snap.pinnedByUser),
    };
  }

  /**
   * Ensure unified Rust VPN is ready.
   * Returns strict boolean (`true`/`false`), matching 1.x `TunnelManager.ensureReady()` contract.
   * Uses a fast-path cache when already healthy and not force-restarting/pinning to avoid per-request loopback RTT.
   * @returns {Promise<boolean>}
   */
  async ensureReady(reason = 'gateway', opts = {}) {
    const forceRestart = Boolean(
      (opts && opts.forceRestart)
      || (typeof reason === 'string' && /(force|self-heal|restart|reconnect)/i.test(reason)),
    );
    const pinned = Boolean(opts && opts.pinned);
    if (!forceRestart && !pinned && this.isHealthy()) {
      const checkIntervalMs = Math.max(3_000, Number((this.config().tunnel || {}).externalCheckMs) || 30_000);
      if (this._lastEnsureOkAt > 0 && (Date.now() - this._lastEnsureOkAt) < checkIntervalMs) {
        this.touch();
        return true;
      }
    }
    if (!forceRestart && !pinned && this._ensureInflight) {
      return this._ensureInflight;
    }
    const task = (async () => {
      try {
        const res = await requestControl(
          this.controlUrl,
          this.controlToken,
          'POST',
          '/internal/vpn/ensure',
          { pinned, forceRestart },
          35_000,
        );
        if (res.json && res.json.vpn) {
          this._applyRustSnapshot(res.json.vpn);
        }
        if (res.status === 200 && res.json && res.json.ok) {
          if (this._snap.state === 'ready') {
            this._localDegraded = false;
            this._localDegradedReason = null;
            this._lastEnsureOkAt = Date.now();
          } else {
            this._lastEnsureOkAt = 0;
          }
          return true;
        }
        this._lastEnsureOkAt = 0;
        const errMsg = (res.json && res.json.error) || `HTTP ${res.status}`;
        this._snap.lastError = errMsg;
        return false;
      } catch (err) {
        this._lastEnsureOkAt = 0;
        const msg = err && err.message ? err.message : String(err);
        this._snap.lastError = msg;
        this.log(`rust vpn ensureReady(${reason}) failed: ${msg}`);
        return false;
      }
    })();
    if (!forceRestart && !pinned) {
      this._ensureInflight = task;
      task.finally(() => {
        if (this._ensureInflight === task) this._ensureInflight = null;
      });
    }
    return task;
  }

  async probeLive() {
    try {
      const res = await requestControl(this.controlUrl, this.controlToken, 'POST', '/internal/vpn/probe', {}, 10_000);
      if (res.json && res.json.vpn) {
        this._applyRustSnapshot(res.json.vpn);
      }
      return {
        ok: Boolean(res.json && res.json.ok),
        probe: (res.json && res.json.probe) || null,
        vpn: this.status(),
      };
    } catch (err) {
      return {
        ok: false,
        probe: { ok: false, detail: err && err.message ? err.message : String(err) },
        vpn: this.status(),
      };
    }
  }

  async reloadConfig() {
    try {
      const res = await requestControl(this.controlUrl, this.controlToken, 'POST', '/internal/vpn/reload-config', {}, 5_000);
      if (res.json && res.json.vpn) this._applyRustSnapshot(res.json.vpn);
      return { ok: res.status === 200, status: this.status() };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  async setProxyMode(mode) {
    try {
      const res = await requestControl(
        this.controlUrl,
        this.controlToken,
        'POST',
        '/internal/vpn/proxy-mode',
        { mode: String(mode || 'direct') },
        8_000,
      );
      if (res.json && res.json.vpn) this._applyRustSnapshot(res.json.vpn);
      return { ok: Boolean(res.json && res.json.ok), error: res.json && res.json.error, status: this.status() };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err), status: this.status() };
    }
  }

  async pacScript() {
    try {
      const res = await requestControl(this.controlUrl, this.controlToken, 'GET', '/proxy.pac', null, 4_000);
      if (res.status === 200 && res.text) return res.text;
    } catch { /* fallback below */ }
    return 'function FindProxyForURL(url, host) { return "DIRECT"; }';
  }

  async stop(reason = 'stop') {
    this._lastEnsureOkAt = 0;
    this._lastTouchAt = 0;
    try {
      const res = await requestControl(this.controlUrl, this.controlToken, 'POST', '/internal/vpn/stop', { reason }, 10_000);
      if (res.json && res.json.vpn) this._applyRustSnapshot(res.json.vpn);
      return { ok: true, status: this.status() };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err), status: this.status() };
    }
  }

  dispose() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}

function createTunnelProvider(options = {}) {
  const env = options.env || process.env;
  const controlUrl = normalizeControlUrl(
    options.controlUrl || env.ZXH_RUST_VPN_CONTROL_URL || env.ZXH_RUST_CONTROL_URL,
  );
  if (!controlUrl) {
    return new TunnelManager(options);
  }
  return new RustVpnTunnelProxy({
    ...options,
    controlUrl,
    controlToken: options.controlToken || env.ZXH_RUST_CONTROL_TOKEN || '',
  });
}

function createRustVpnGatewayHooks(tunnelProxy) {
  return {
    async status() {
      const st = await tunnelProxy.syncStatus();
      return {
        ...st,
        running: st.ready,
        mode: 'rust-unified',
      };
    },
    async start() {
      const ok = Boolean(await tunnelProxy.ensureReady('vpn-start', { pinned: true }));
      const st = tunnelProxy.status();
      return { ok, error: ok ? null : (st.lastError || null), ...st };
    },
    async stop() {
      const res = await tunnelProxy.stop('vpn-stop');
      return { ok: res.ok, error: res.error || null, ...tunnelProxy.status() };
    },
    async stopApiTunnel() {
      // Unified single session: API and browse share one Rust VPN process; only report status
      const st = await tunnelProxy.syncStatus();
      return { ok: true, unified: true, message: 'v2 主核已合并为统一单会话 VPN，无需单独停止 API 隧道', status: st };
    },
    async pac() {
      return tunnelProxy.pacScript();
    },
  };
}

module.exports = {
  RustVpnTunnelProxy,
  createTunnelProvider,
  createRustVpnGatewayHooks,
  requestControl,
};
