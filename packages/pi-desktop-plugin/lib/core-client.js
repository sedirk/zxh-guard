'use strict';

/**
 * Zero-dependency Core HTTP Client for the thin PI-Desktop bridge plugin.
 * Discovers the running standalone zxh-nuaa-connect core via:
 *   1. Explicit override (plugin setting `coreBaseUrl` or env `ZXH_CORE_CONTROL_URL`)
 *   2. `%LOCALAPPDATA%\zxh-nuaa-connect\core-runtime.json` (written by Rust core)
 *   3. Loopback fallback `http://127.0.0.1:41900`
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

function normalizeBaseUrl(raw) {
  const str = String(raw || '').trim().replace(/\/+$/, '');
  if (!str) return '';
  if (!/^https?:\/\//i.test(str)) return '';
  return str;
}

function resolveRuntimeDiscoveryPath(env = process.env) {
  if (env.ZXH_CORE_RUNTIME_FILE && String(env.ZXH_CORE_RUNTIME_FILE).trim()) {
    return String(env.ZXH_CORE_RUNTIME_FILE).trim();
  }
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, 'zxh-nuaa-connect', 'core-runtime.json');
  }
  return path.join(os.homedir(), '.zxh-nuaa-connect', 'core-runtime.json');
}

function readRuntimeDiscovery(env = process.env) {
  const filePath = resolveRuntimeDiscoveryPath(env);
  if (!fs.existsSync(filePath)) {
    return { exists: false, filePath, record: null };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const record = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!record || typeof record !== 'object') {
      return { exists: true, filePath, record: null };
    }
    return { exists: true, filePath, record };
  } catch {
    return { exists: true, filePath, record: null };
  }
}

function requestHttp(baseUrl, method, reqPath, bodyObj = null, timeoutMs = 10_000, extraHeaders = null) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(reqPath, `${normalizeBaseUrl(baseUrl)}/`);
    } catch (err) {
      return reject(err);
    }
    const payload = bodyObj != null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      accept: 'application/json, text/plain, */*',
      ...(extraHeaders || {}),
    };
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
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({
          ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
          status: res.statusCode || 0,
          headers: res.headers || {},
          text,
          json,
        });
      });
    });

    req.on('timeout', () => req.destroy(new Error(`core request timeout (${method} ${reqPath}, ${timeoutMs}ms)`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createCoreClient(options = {}) {
  const env = options.env || process.env;
  const getOverrideUrl = typeof options.getOverrideUrl === 'function' ? options.getOverrideUrl : () => '';
  const fallbackBaseUrl = normalizeBaseUrl(options.fallbackBaseUrl || 'http://127.0.0.1:41900');

  function resolveEndpoints() {
    const override = normalizeBaseUrl(getOverrideUrl() || env.ZXH_CORE_CONTROL_URL || '');
    const disc = readRuntimeDiscovery(env);
    const rec = disc.record || {};
    const controlBaseUrl = override
      || normalizeBaseUrl(rec.controlBaseUrl)
      || (rec.primaryPort ? `http://127.0.0.1:${rec.primaryPort}` : '')
      || fallbackBaseUrl;
    const rustControlUrl = normalizeBaseUrl(rec.rustControlUrl) || '';
    return {
      source: override ? 'override' : (disc.record ? 'runtime-discovery' : 'fallback'),
      discoveryPath: disc.filePath,
      discoveryExists: disc.exists,
      controlBaseUrl,
      rustControlUrl,
      pacUrl: rec.pacUrl || (rustControlUrl ? `${rustControlUrl}/proxy.pac` : `${controlBaseUrl}/api/v2/vpn/pac`),
      pid: rec.pid || null,
      version: rec.version || null,
      dataDir: rec.dataDir || null,
      exePath: rec.exePath || null,
      updatedAt: rec.updatedAt || null,
    };
  }

  async function api(method, reqPath, bodyObj = null, timeoutMs = 15_000) {
    const ep = resolveEndpoints();
    const res = await requestHttp(ep.controlBaseUrl, method, reqPath, bodyObj, timeoutMs);
    if (res.json && typeof res.json === 'object') {
      return { ...res.json, _httpStatus: res.status, _controlBaseUrl: ep.controlBaseUrl };
    }
    return {
      ok: res.ok,
      _httpStatus: res.status,
      _controlBaseUrl: ep.controlBaseUrl,
      text: res.text,
      error: res.ok ? undefined : (res.text || `HTTP ${res.status}`),
    };
  }

  async function discoverCore() {
    const ep = resolveEndpoints();
    let health = null;
    let rustHealth = null;
    try {
      const r = await requestHttp(ep.controlBaseUrl, 'GET', '/api/v2/health', null, 2_500);
      if (r.ok && r.json) health = r.json;
    } catch { /* core offline */ }
    if (ep.rustControlUrl) {
      try {
        const rr = await requestHttp(ep.rustControlUrl, 'GET', '/internal/health', null, 2_000);
        if (rr.ok && rr.json) rustHealth = rr.json;
      } catch { /* rust core offline */ }
    }
    return {
      online: Boolean(health && health.ok),
      rustOnline: Boolean(rustHealth && rustHealth.ok),
      ...ep,
      health,
      rustHealth,
    };
  }

  async function showCoreWindow() {
    const ep = resolveEndpoints();
    if (!ep.rustControlUrl) {
      return {
        ok: false,
        error: '未检测到运行中的 Tauri 2 Rust 主核（core-runtime.json 中无 rustControlUrl），请先启动 zxh-nuaa-connect 独立主核。',
        discoveryPath: ep.discoveryPath,
        exePath: ep.exePath,
      };
    }
    try {
      const r = await requestHttp(ep.rustControlUrl, 'POST', '/internal/window/show', {}, 3_000);
      return { ok: Boolean(r.ok && r.json && r.json.ok), status: r.status, rustControlUrl: ep.rustControlUrl };
    } catch (err) {
      return {
        ok: false,
        error: `唤起独立主核窗口失败：${(err && err.message) || err}`,
        rustControlUrl: ep.rustControlUrl,
        exePath: ep.exePath,
      };
    }
  }

  return {
    resolveEndpoints,
    discoverCore,
    showCoreWindow,
    getHealth: () => api('GET', '/api/v2/health', null, 3_000),
    getStatus: () => api('GET', '/api/v2/status', null, 5_000),
    getConfig: () => api('GET', '/api/v2/config', null, 5_000),
    saveConfig: (patch) => api('PUT', '/api/v2/config', patch || {}, 20_000),
    getQuota: (opts = {}) => {
      const qs = new URLSearchParams();
      if (opts.force) qs.set('force', '1');
      if (opts.refresh) qs.set('refresh', '1');
      if (opts.includeDisabled === false) qs.set('all', '0');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return api('GET', `/api/v2/quota${suffix}`, null, 20_000);
    },
    refreshQuota: (opts = {}) => api('POST', '/api/v2/quota/refresh', opts, 25_000),
    getModels: (port) => api('GET', port ? `/api/v2/models?port=${encodeURIComponent(port)}` : '/api/v2/models', null, 30_000),
    getProviderConfig: (port) => api('GET', port ? `/api/v2/provider-config?port=${encodeURIComponent(port)}` : '/api/v2/provider-config', null, 5_000),
    getClientPresets: () => api('GET', '/api/v2/clients/presets', null, 5_000),
    probeNetwork: () => api('POST', '/api/v2/probe', {}, 35_000),
    getEngineStatus: () => api('GET', '/api/v2/engine', null, 5_000),
    installEngine: () => api('POST', '/api/v2/engine/install', {}, 60_000),
    cleanupEngine: () => api('POST', '/api/v2/engine/cleanup', {}, 15_000),
    clearWafRules: () => api('DELETE', '/api/v2/waf/rules', null, 5_000),
    controlTunnel: (payload) => api('POST', '/api/v2/tunnel/control', payload || {}, 35_000),
    getVpnStatus: () => api('GET', '/api/v2/vpn/status', null, 5_000),
    startVpn: () => api('POST', '/api/v2/vpn/start', { pinned: true }, 35_000),
    stopVpn: () => api('POST', '/api/v2/vpn/stop', {}, 12_000),
    restartVpn: () => api('POST', '/api/v2/vpn/restart', { pinned: true }, 35_000),
    probeVpn: () => api('POST', '/api/v2/vpn/probe', {}, 12_000),
    setProxyMode: (mode) => api('POST', '/api/v2/vpn/proxy-mode', { mode: String(mode || 'direct') }, 10_000),
    pollBridgeEvents: (since = 0) => api('GET', `/api/v2/events/bridge?since=${encodeURIComponent(since)}`, null, 3_000),
    restartService: () => api('POST', '/api/v2/service/restart', {}, 25_000),
  };
}

module.exports = {
  createCoreClient,
  resolveRuntimeDiscoveryPath,
  readRuntimeDiscovery,
  normalizeBaseUrl,
};
