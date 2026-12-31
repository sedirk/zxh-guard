'use strict';

/**
 * zxh-nuaa-connect v2.0.1 — Standalone Node Core Service (Zero PI-Desktop host coupling).
 *
 * Reuses all 1.x gateway/retry/rate-limit/sanitize/quota/responses-compat/engine modules
 * while exposing `/api/v2/*` control endpoints on the same loopback gateway listener
 * and delegating VPN lifecycle to the Rust unified VPN supervisor when
 * `ZXH_RUST_VPN_CONTROL_URL` / `ZXH_RUST_CONTROL_URL` is provided.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const {
  loadConfig,
  getActiveApiKeys,
  normalizeEndpointMode,
  resolveEndpointSwitches,
  getMultiEndpointSlots,
} = require(path.join(REPO_ROOT, 'lib', 'config'));
const { scrubProxyEnv, detectSangforInterface, detectTunInterfaces, invalidateInterfaceCache } = require(path.join(REPO_ROOT, 'lib', 'net-isolate'));
const { createGateway, readContextWindow } = require(path.join(REPO_ROOT, 'lib', 'gateway'));
const { createTunnelProvider, createRustVpnGatewayHooks } = require(path.join(REPO_ROOT, 'lib', 'vpn-provider'));
const transport = require(path.join(REPO_ROOT, 'lib', 'transport'));
const sanitize = require(path.join(REPO_ROOT, 'lib', 'sanitize'));
const configAdmin = require(path.join(REPO_ROOT, 'lib', 'config-admin'));
const { parseModelPricing, summarizeModelsPricing } = require(path.join(REPO_ROOT, 'lib', 'quota'));
const {
  seedPersistedEngine,
  createEngineManager,
  updateTrackedPid,
  reapTrackedOrphans,
  readWindowsSystemProxy,
} = require(path.join(REPO_ROOT, 'lib', 'engine'));
const { buildClientPresets } = require('./client-presets');

function resolveDefaultDataPath() {
  if (process.env.ZXH_CORE_DATA_DIR && process.env.ZXH_CORE_DATA_DIR.trim()) {
    return process.env.ZXH_CORE_DATA_DIR.trim();
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'zxh-nuaa-connect');
  }
  return path.join(os.homedir(), '.zxh-nuaa-connect');
}

function stableJson(value) {
  try { return JSON.stringify(value ?? null); } catch { return ''; }
}

function classifyConfigChanges(prevCfg, nextCfg) {
  if (!prevCfg || !nextCfg) {
    return {
      needGatewayRestart: true,
      needListenerReconcile: false,
      needTunnelRestart: true,
      needBrowseRestart: true,
    };
  }
  const needGatewayRestart = prevCfg.gatewayPort !== nextCfg.gatewayPort
    || prevCfg.baseUrl !== nextCfg.baseUrl;
  const prevSwitches = resolveEndpointSwitches(prevCfg);
  const nextSwitches = resolveEndpointSwitches(nextCfg);
  const slotSignature = (cfg) => getMultiEndpointSlots(cfg).map((s) => ({
    slotIndex: s.slotIndex,
    port: s.port,
    id: s.id,
    enabled: s.enabled,
    hasKey: Boolean(s.apiKey),
    active: s.active,
  }));
  const needListenerReconcile = !needGatewayRestart && (
    prevSwitches.sequentialEndpointEnabled !== nextSwitches.sequentialEndpointEnabled
    || prevSwitches.concurrentEndpointEnabled !== nextSwitches.concurrentEndpointEnabled
    || (nextSwitches.concurrentEndpointEnabled && stableJson(slotSignature(prevCfg)) !== stableJson(slotSignature(nextCfg)))
  );
  const pt = prevCfg.tunnel || {};
  const nt = nextCfg.tunnel || {};
  const needTunnelRestart = needGatewayRestart
    || (prevCfg.studentId || '') !== (nextCfg.studentId || '')
    || (prevCfg.password || '') !== (nextCfg.password || '')
    || Boolean(pt.enabled) !== Boolean(nt.enabled)
    || (pt.directFirst !== false) !== (nt.directFirst !== false)
    || (pt.protocol || '') !== (nt.protocol || '')
    || (pt.server || '') !== (nt.server || '')
    || Number(pt.port || 0) !== Number(nt.port || 0)
    || (pt.httpBind || '') !== (nt.httpBind || '')
    || (pt.socksBind || '') !== (nt.socksBind || '')
    || (pt.exePath || '') !== (nt.exePath || '')
    || (pt.bindInterface || '') !== (nt.bindInterface || '')
    || Boolean(pt.skipDomainResource) !== Boolean(nt.skipDomainResource)
    || stableJson(pt.proxyDomains || []) !== stableJson(nt.proxyDomains || [])
    || stableJson(pt.extraArgs || []) !== stableJson(nt.extraArgs || []);
  const needBrowseRestart = needTunnelRestart
    || stableJson(prevCfg.campusClient || null) !== stableJson(nextCfg.campusClient || null);
  return { needGatewayRestart, needListenerReconcile, needTunnelRestart, needBrowseRestart };
}

function normalizeUiConfigPatch(raw = {}) {
  if (!raw || typeof raw !== 'object') return {};
  const out = { ...raw };
  // Support Tauri UI nested fields seamlessly alongside legacy 1.x flat savePanel fields
  if (raw.tunnel && typeof raw.tunnel === 'object') {
    if (out.studentId === undefined && raw.tunnel.username !== undefined) {
      out.studentId = raw.tunnel.username;
    }
    if (out.studentId === undefined && raw.tunnel.studentId !== undefined) {
      out.studentId = raw.tunnel.studentId;
    }
    if (out.password === undefined && raw.tunnel.password !== undefined && String(raw.tunnel.password) !== '') {
      out.password = raw.tunnel.password;
    }
    if (out.tunnelEnabled === undefined && raw.tunnel.enabled !== undefined) {
      out.tunnelEnabled = raw.tunnel.enabled;
    }
    if (out.directFirst === undefined && raw.tunnel.directFirst !== undefined) {
      out.directFirst = raw.tunnel.directFirst;
    }
    if (out.tunnelServer === undefined && raw.tunnel.server !== undefined) {
      out.tunnelServer = raw.tunnel.server;
    }
    if (out.tunnelPort === undefined && raw.tunnel.port !== undefined) {
      out.tunnelPort = raw.tunnel.port;
    }
    if (out.httpBind === undefined && raw.tunnel.httpBind !== undefined) {
      out.httpBind = raw.tunnel.httpBind;
    }
    if (out.socksBind === undefined && raw.tunnel.socksBind !== undefined) {
      out.socksBind = raw.tunnel.socksBind;
    }
    if (out.proxyDomains === undefined && raw.tunnel.proxyDomains !== undefined) {
      out.proxyDomains = raw.tunnel.proxyDomains;
    }
  }
  if (out.endpointMode === undefined && raw.listenMode !== undefined) {
    const lm = String(raw.listenMode).trim().toLowerCase();
    out.endpointMode = (lm === 'multi' || lm === 'both') ? lm : 'single';
    out.sequentialEndpointEnabled = lm !== 'multi';
    out.concurrentEndpointEnabled = lm === 'multi' || lm === 'both';
  }
  if (raw.campusClient && typeof raw.campusClient === 'object') {
    const doms = raw.campusClient.domains !== undefined
      ? raw.campusClient.domains
      : raw.campusClient.extraDomains;
    if (out.campusDomains === undefined && doms !== undefined) {
      out.campusDomains = doms;
    }
  }
  return out;
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON: ${err.message}`), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return true;
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(buf);
  return true;
}

function fetchLocalJson(port, reqPath, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      timeout: timeoutMs,
      headers: { accept: 'application/json' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`local request timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
  });
}

function postLoopbackJson(baseUrl, reqPath, bodyObj = {}, extraHeaders = {}, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(reqPath, `${String(baseUrl || '').replace(/\/+$/, '')}/`);
    } catch (err) {
      return reject(err);
    }
    const payload = Buffer.from(JSON.stringify(bodyObj || {}), 'utf8');
    const req = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(payload.length),
        ...extraHeaders,
      },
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
          text,
          json,
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`loopback POST timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
function createCoreService(options = {}) {
  const packageRoot = options.packageRoot || process.env.ZXH_CORE_APP_ROOT || REPO_ROOT;
  const dataPath = options.dataPath || resolveDefaultDataPath();
  const env = options.env || process.env;
  const rustControlUrl = String(options.rustControlUrl || env.ZXH_RUST_VPN_CONTROL_URL || env.ZXH_RUST_CONTROL_URL || '').trim();
  const rustControlToken = String(options.rustControlToken || env.ZXH_RUST_CONTROL_TOKEN || '').trim();
  const rustVpnManaged = Boolean(rustControlUrl);
  const onShutdownRequest = typeof options.onShutdownRequest === 'function' ? options.onShutdownRequest : null;

  let config = null;
  let tunnel = null;
  let gateway = null;
  let proxyEnvRemoved = [];
  const bridgeEvents = [];
  const externalLog = typeof options.log === 'function' ? options.log : null;

  function writeLogLine(message) {
    const line = `[${new Date().toISOString()}] ${message}`;
    if (externalLog) {
      try { externalLog(line); } catch { /* ignore */ }
    }
    if (!dataPath) return;
    try {
      fs.mkdirSync(dataPath, { recursive: true });
      fs.appendFileSync(path.join(dataPath, 'core-node.log'), `${line}\n`, 'utf8');
    } catch { /* ignore */ }
  }

  const engineManager = createEngineManager({
    getDataPath: () => dataPath,
    getPackageRoot: () => packageRoot,
    getConfig: () => config,
    stopTunnels: async (reason) => {
      if (tunnel) {
        try { await tunnel.stop(reason); } catch { /* ignore */ }
      }
    },
    log: writeLogLine,
  });

  function reloadConfig() {
    configAdmin.migrateLegacy({ packageRoot, dataPath });
    config = loadConfig({ packageRoot, dataPath });
    return config;
  }

  function writeStatusFile() {
    if (!dataPath) return;
    try {
      fs.mkdirSync(dataPath, { recursive: true });
      const snap = gateway ? gateway.statusSnapshot() : null;
      const payload = {
        version: '2.0.1',
        pid: process.pid,
        updatedAt: new Date().toISOString(),
        rustVpnManaged,
        running: Boolean(gateway),
        port: snap ? snap.port : null,
        primaryPort: snap ? (snap.primaryPort || snap.port || null) : null,
        ports: snap ? (snap.ports || []) : [],
        endpoints: snap ? (snap.endpoints || []) : [],
        tunnel: tunnel ? tunnel.status() : null,
      };
      fs.writeFileSync(path.join(dataPath, 'status.json'), JSON.stringify(payload, null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  function buildGatewayStatusPayload() {
    if (!gateway) {
      const cfgSwitches = resolveEndpointSwitches(config || {});
      return {
        ok: true,
        version: '2.0.1',
        rustVpnManaged,
        running: false,
        baseUrl: config ? config.baseUrl : '',
        configuredPort: config ? config.gatewayPort : 41900,
        sequentialEndpointEnabled: cfgSwitches.sequentialEndpointEnabled,
        concurrentEndpointEnabled: cfgSwitches.concurrentEndpointEnabled,
        endpointMode: cfgSwitches.endpointMode,
        ports: [],
        endpoints: [],
        tunInterfaces: detectTunInterfaces(),
        proxyEnvRemoved,
        tunnel: tunnel ? tunnel.status() : { state: 'stopped', pid: null },
      };
    }
    const snap = gateway.statusSnapshot();
    const t = snap.tunnel || (tunnel ? tunnel.status() : {});
    return {
      ok: true,
      version: '2.0.1',
      rustVpnManaged,
      running: true,
      baseUrl: snap.baseUrl,
      port: snap.port,
      primaryPort: snap.primaryPort || snap.port || null,
      ports: snap.ports || [],
      configuredPort: snap.configuredPort,
      sequentialEndpointEnabled: snap.sequentialEndpointEnabled,
      concurrentEndpointEnabled: snap.concurrentEndpointEnabled,
      endpointMode: snap.endpointMode,
      activeListenMode: snap.activeListenMode,
      endpoints: snap.endpoints || [],
      rpm: snap.rateLimit.rpm,
      waiting: snap.rateLimit.waiting,
      rateLimit: snap.rateLimit,
      quota: snap.quota,
      route: { kind: snap.lastRoute || null, reason: snap.lastProbe ? snap.lastProbe.kind : null },
      pool: {
        total: snap.apiPool ? snap.apiPool.total : 0,
        active: snap.apiPool ? snap.apiPool.active : 0,
        healthy: snap.apiPool ? snap.apiPool.active : 0,
      },
      lastRoute: snap.lastRoute,
      lastError: snap.lastError,
      lastProbe: snap.lastProbe,
      apiKeyPresent: snap.apiKeyPresent,
      credentialsPresent: snap.credentialsPresent,
      directFirst: snap.directFirst,
      apiPool: snap.apiPool,
      vpnInterface: snap.vpnInterface,
      tunInterfaces: snap.tunInterfaces || [],
      proxyEnvRemoved,
      counters: snap.counters,
      recentRequests: snap.recentRequests || [],
      sanitize: snap.sanitize || null,
      protocolBridge: snap.protocolBridge,
      tunnel: t,
      browseVpn: rustVpnManaged ? t : { state: 'stopped', pid: null },
    };
  }

  function buildProviderConfigText(explicitPort) {
    const snap = gateway ? gateway.statusSnapshot() : null;
    const port = Number(explicitPort) || (snap && (snap.primaryPort || snap.port)) || (config && config.gatewayPort) || 41900;
    const presets = buildClientPresets({ config: config || {}, liveInfo: snap || { primaryPort: port } });
    return presets.clients['pi-desktop'].blocks[0].code;
  }

  function buildNativeVpnHooks() {
    return {
      async status() {
        return tunnel ? { ...tunnel.status(), running: tunnel.ready(), mode: 'native-unified' } : { state: 'stopped', running: false };
      },
      async start() {
        if (!tunnel) return { ok: false, error: 'tunnel not initialized' };
        const res = await tunnel.ensureReady('vpn-start');
        const ok = Boolean(res === true || (res && res.ok));
        return { ok, ...tunnel.status() };
      },
      async stop() {
        if (!tunnel) return { ok: true, state: 'stopped' };
        await tunnel.stop('vpn-stop');
        return { ok: true, ...tunnel.status() };
      },
      async stopApiTunnel() {
        if (!tunnel) return { ok: true, state: 'stopped' };
        await tunnel.stop('api-tunnel-stop');
        return { ok: true, ...tunnel.status() };
      },
      async pac() {
        const b = tunnel && typeof tunnel.bindings === 'function' ? tunnel.bindings().http : { host: '127.0.0.1', port: 11081 };
        const domains = ['nuaa.edu.cn', 'token.nuaa.edu.cn', 'v.nuaa.edu.cn'];
        const checks = domains.map((d) => `dnsDomainIs(host, ".${d}") || host === "${d}"`).join(' || ');
        return `function FindProxyForURL(url, host) {\n  if (${checks}) return "PROXY ${b.host}:${b.port}; DIRECT";\n  return "DIRECT";\n}\n`;
      },
    };
  }

  async function handleV2Route(req, res, parsed) {
    const pathname = parsed.pathname || '';
    if (!pathname.startsWith('/api/v2/')) return false;

    const method = (req.method || 'GET').toUpperCase();
    try {
      if (method === 'GET' && pathname === '/api/v2/health') {
        const snap = gateway ? gateway.statusSnapshot() : null;
        return sendJson(res, 200, {
          ok: true,
          schema: 2,
          service: 'zxh-nuaa-connect-core-node',
          version: '2.0.1',
          pid: process.pid,
          rustVpnManaged,
          rustControlUrl: rustControlUrl || '',
          running: Boolean(gateway),
          primaryPort: snap ? (snap.primaryPort || snap.port || config.gatewayPort) : (config ? config.gatewayPort : 41900),
          ports: snap ? (snap.ports || []) : [],
          dataPath,
        });
      }

      if (method === 'POST' && pathname === '/api/v2/window/show') {
        if (!rustControlUrl) {
          return sendJson(res, 503, {
            ok: false,
            error: '当前核心以无窗口 Node 模式运行（未连接 Tauri 2 Rust 主核），请启动 zxh-nuaa-connect 桌面主程序。',
          });
        }
        try {
          const headers = rustControlToken ? { 'x-zxh-core-token': rustControlToken } : {};
          const r = await postLoopbackJson(rustControlUrl, '/internal/window/show', {}, headers, 3_000);
          return sendJson(res, r.ok ? 200 : 502, {
            ok: Boolean(r.ok && r.json && r.json.ok),
            status: r.status,
            rustControlUrl,
            ...(r.json && typeof r.json === 'object' ? r.json : {}),
          });
        } catch (err) {
          return sendJson(res, 502, {
            ok: false,
            rustControlUrl,
            error: `转发窗口唤起至 Rust 主核失败：${(err && err.message) || err}`,
          });
        }
      }
      if (method === 'GET' && pathname === '/api/v2/status') {
        const forceRefresh = parsed.searchParams.get('refresh') === '1' || parsed.searchParams.get('force') === '1';
        if (rustVpnManaged && tunnel && typeof tunnel.syncStatus === 'function') {
          if (forceRefresh || typeof tunnel.syncStatusIfStale !== 'function') {
            await tunnel.syncStatus().catch(() => {});
          } else {
            await tunnel.syncStatusIfStale(5_000).catch(() => {});
          }
        }
        return sendJson(res, 200, buildGatewayStatusPayload());
      }

      if (method === 'GET' && pathname === '/api/v2/config') {
        const view = configAdmin.readPanel({ packageRoot, dataPath, load: () => config });
        const snap = gateway ? gateway.statusSnapshot() : null;
        const campusDomains = Array.isArray(view.campusDomains) ? view.campusDomains : ['nuaa.edu.cn'];
        return sendJson(res, 200, {
          ok: true,
          ...view,
          listenMode: view.endpointMode || 'single',
          tunnel: {
            enabled: Boolean(view.tunnelEnabled),
            directFirst: view.directFirst !== false,
            server: view.tunnelServer || 'v.nuaa.edu.cn',
            port: Number(view.tunnelPort) || 443,
            username: view.studentId || '',
            studentId: view.studentId || '',
            hasPassword: Boolean(view.hasPassword),
            httpBind: view.httpBind || '127.0.0.1:11081',
            socksBind: view.socksBind || '127.0.0.1:11080',
            proxyDomains: view.proxyDomains || '',
          },
          campusClient: {
            domains: campusDomains,
            extraDomains: campusDomains,
          },
          livePort: snap ? (Number(snap.port) || 0) : 0,
          primaryPort: snap ? (Number(snap.primaryPort || snap.port) || 0) : 0,
          livePorts: snap && Array.isArray(snap.ports) ? snap.ports : [],
          activeListenMode: snap ? snap.activeListenMode : null,
          endpoints: snap && Array.isArray(snap.endpoints) ? snap.endpoints : [],
        });
      }

      if ((method === 'PUT' || method === 'POST') && pathname === '/api/v2/config') {
        const rawBody = await readJsonBody(req);
        const normalized = normalizeUiConfigPatch(rawBody);
        const prevConfig = config;
        const result = configAdmin.savePanel({ packageRoot, dataPath }, normalized);
        if (!result.ok) {
          return sendJson(res, 400, result);
        }
        reloadConfig();
        if (rustVpnManaged && tunnel && typeof tunnel.reloadConfig === 'function') {
          await tunnel.reloadConfig().catch(() => {});
        }
        if (!gateway) {
          return sendJson(res, 200, { ...result, restarted: false });
        }
        const snapBefore = gateway.statusSnapshot();
        const changes = classifyConfigChanges(prevConfig, config);
        const currentPrimaryPort = Number(snapBefore && (snapBefore.primaryPort || snapBefore.port)) || 0;
        const portUnchanged = currentPrimaryPort > 0 && Number(config.gatewayPort) === currentPrimaryPort;
        const effectiveGatewayRestart = changes.needGatewayRestart
          && (prevConfig.baseUrl !== config.baseUrl || !portUnchanged);
        if (!effectiveGatewayRestart) {
          if (changes.needTunnelRestart && !rustVpnManaged && tunnel && typeof tunnel.stop === 'function') {
            await tunnel.stop('config-changed').catch(() => {});
          }
          if (changes.needListenerReconcile && typeof gateway.reconcileListeners === 'function') {
            const reconciled = await gateway.reconcileListeners({ fallbackRange: 4 });
            writeStatusFile();
            return sendJson(res, 200, {
              ...result,
              restarted: false,
              hotReloaded: true,
              tunnelReloaded: Boolean(changes.needTunnelRestart),
              listenersReconciled: true,
              ...reconciled,
            });
          }
          const snap = gateway.statusSnapshot();
          writeStatusFile();
          return sendJson(res, 200, {
            ...result,
            restarted: false,
            hotReloaded: true,
            tunnelReloaded: Boolean(changes.needTunnelRestart),
            listenersReconciled: false,
            mode: snap.endpointMode,
            port: Number(snap.port) || config.gatewayPort,
            primaryPort: snap.primaryPort || snap.port || null,
            ports: snap.ports || [],
            endpoints: snap.endpoints || [],
          });
        }
        sendJson(res, 200, {
          ...result,
          restarted: true,
          scheduledRestart: true,
          hotReloaded: false,
          port: config.gatewayPort,
          primaryPort: config.gatewayPort,
        });
        res.once('finish', () => {
          setTimeout(() => {
            restart().catch((err) => writeLogLine(`deferred restart failed: ${err && err.message ? err.message : err}`));
          }, 25);
        });
        return true;
      }

      if (method === 'GET' && pathname === '/api/v2/quota') {
        if (!gateway) return sendJson(res, 503, { ok: false, running: false, error: '网关未启动', keys: [] });
        const force = parsed.searchParams.get('force') === '1';
        const refresh = parsed.searchParams.get('refresh') === '1' || parsed.searchParams.get('refresh') === 'true';
        const includeDisabled = parsed.searchParams.get('all') !== '0';
        const cur = gateway.quotaSnapshot();
        const needFetch = force || refresh || (cur && cur.enabled && cur.summary && cur.summary.knownKeys === 0 && cur.summary.activeKeys > 0);
        const data = needFetch ? await gateway.refreshQuota({ force, includeDisabled }) : cur;
        return sendJson(res, 200, { ok: true, running: true, ...data });
      }

      if (method === 'POST' && pathname === '/api/v2/quota/refresh') {
        if (!gateway) return sendJson(res, 503, { ok: false, running: false, error: '网关未启动', keys: [] });
        const body = await readJsonBody(req);
        const includeDisabled = body.includeDisabled !== undefined ? Boolean(body.includeDisabled) : true;
        const data = await gateway.refreshQuota({ force: true, includeDisabled });
        return sendJson(res, 200, { ok: true, running: true, ...data });
      }

      if (method === 'GET' && pathname === '/api/v2/engine') {
        return sendJson(res, 200, {
          ok: true,
          ...engineManager.status(tunnel ? tunnel.status() : null),
          systemProxy: readWindowsSystemProxy(),
        });
      }

      if (method === 'POST' && pathname === '/api/v2/engine/install') {
        return sendJson(res, 200, await engineManager.startInstall());
      }

      if (method === 'POST' && pathname === '/api/v2/engine/cleanup') {
        return sendJson(res, 200, await engineManager.cleanupPersisted());
      }

      if (method === 'DELETE' && pathname === '/api/v2/waf/rules') {
        if (!gateway || typeof gateway.clearWafLearnedRules !== 'function') {
          return sendJson(res, 503, { ok: false, error: '网关未启动' });
        }
        const cleared = gateway.clearWafLearnedRules();
        writeLogLine(`waf-learn: cleared ${cleared} learned rule(s) via /api/v2/waf/rules`);
        return sendJson(res, 200, { ok: true, cleared, count: 0 });
      }

      if (method === 'POST' && pathname === '/api/v2/tunnel/control') {
        const body = await readJsonBody(req);
        const action = String(body.action || 'status');
        if (!tunnel) return sendJson(res, 503, { ok: false, error: '隧道尚未初始化' });
        if (action === 'stop') {
          await tunnel.stop('api-v2-stop');
          if (gateway) gateway.resetAgents();
          return sendJson(res, 200, { ok: true, tunnel: tunnel.status() });
        }
        if (action === 'probe' && typeof tunnel.probeLive === 'function') {
          const resProbe = await tunnel.probeLive();
          return sendJson(res, 200, { ok: resProbe.ok, probe: resProbe.probe, tunnel: tunnel.status() });
        }
        if (action === 'start' || action === 'restart') {
          if (action === 'restart' && !rustVpnManaged) await tunnel.stop('api-v2-restart');
          if (gateway) gateway.resetAgents();
          const r = await tunnel.ensureReady(action === 'restart' ? 'api-v2-restart' : 'api-v2-start', {
            forceRestart: action === 'restart',
            pinned: body.pinned !== false,
          });
          const ok = Boolean(r === true || (r && r.ok));
          const st = tunnel.status();
          return sendJson(res, ok ? 200 : 502, { ok, tunnel: st, error: ok ? '' : (st.hint || st.lastError || '隧道启动失败') });
        }
        if (rustVpnManaged && typeof tunnel.syncStatus === 'function') {
          await tunnel.syncStatus().catch(() => {});
        }
        return sendJson(res, 200, { ok: true, tunnel: tunnel.status() });
      }

      if (method === 'POST' && pathname === '/api/v2/probe') {
        if (!config) reloadConfig();
        if (gateway) gateway.resetAgents();
        invalidateInterfaceCache();
        const nic = detectSangforInterface(config.vpnInterface);
        const tunList = detectTunInterfaces();
        const activeKeys = getActiveApiKeys(config);
        const probeKey = activeKeys[0] ? activeKeys[0].apiKey : config.apiKey;
        const directFirst = config.tunnel.directFirst !== false;
        const direct = await transport.probeEndpoint({
          baseUrl: config.baseUrl,
          apiKey: probeKey,
          timeoutMs: config.probe.timeoutMs,
          agent: transport.createDirectAgent({ localAddress: nic ? nic.address : null }),
        });
        const directOffCampus = sanitize.looksOffCampus(direct.sample || '', config.sanitize);
        const directUsable = Boolean(direct.ok && !directOffCampus);
        const serverReachable5xx = Boolean(direct.serverError && !directOffCampus);
        let tunnelResult = { attempted: false, ok: false, state: tunnel ? tunnel.status().state : 'stopped', hint: '', lastError: '' };
        const shouldTryTunnel = config.tunnel.enabled && (!directFirst || (!directUsable && !serverReachable5xx));
        if (shouldTryTunnel && tunnel) {
          if (config.studentId && config.password) {
            const resReady = await tunnel.ensureReady('api-v2-probe');
            const ok = Boolean(resReady === true || (resReady && resReady.ok));
            const st = tunnel.status();
            tunnelResult = { attempted: true, ok, state: st.state, pid: st.pid, external: st.external, hint: st.hint || '', lastError: st.lastError || '' };
          } else {
            tunnelResult = {
              attempted: false,
              ok: false,
              state: tunnel.status().state,
              hint: '直连不可用（校外环境），请填写校园网学号与密码以自动走统一 VPN 隧道。',
              lastError: '缺少学号或密码',
            };
          }
        }
        let selectedRoute = 'unavailable';
        if (directFirst && (directUsable || serverReachable5xx)) selectedRoute = nic ? 'nic' : 'direct';
        else if (tunnelResult.ok) selectedRoute = 'tunnel';
        else if (directUsable || serverReachable5xx) selectedRoute = nic ? 'nic' : 'direct';
        return sendJson(res, 200, {
          ok: Boolean(directUsable || tunnelResult.ok),
          direct: { ...direct, directUsable, offCampus: directOffCampus },
          directUsable,
          directFirst,
          selectedRoute,
          serverReachable5xx,
          vpnInterface: nic ? { name: nic.name, address: nic.address } : null,
          tunInterfaces: tunList,
          tunnel: tunnelResult,
          apiKeyPresent: activeKeys.length > 0,
          activeApiKeyCount: activeKeys.length,
          credentialsPresent: Boolean(config.studentId && config.password),
        });
      }

      if (method === 'GET' && pathname === '/api/v2/models') {
        if (!gateway) return sendJson(res, 503, { ok: false, error: '网关尚未启动' });
        const snap = gateway.statusSnapshot();
        const reqPort = Number(parsed.searchParams.get('port')) || 0;
        const port = reqPort || Number(snap.primaryPort || snap.port) || 0;
        if (!port) return sendJson(res, 503, { ok: false, error: '本地网关尚未监听端口' });
        const upstream = await fetchLocalJson(port, '/v1/models', 30_000);
        if (upstream.status !== 200 || !upstream.json || !Array.isArray(upstream.json.data)) {
          const errMsg = (upstream.json && upstream.json.error && upstream.json.error.message) || upstream.text.slice(0, 240) || `HTTP ${upstream.status}`;
          return sendJson(res, upstream.status >= 400 ? upstream.status : 502, { ok: false, status: upstream.status, error: errMsg });
        }
        const nowMs = Date.now();
        const models = upstream.json.data
          .filter((item) => item && typeof item.id === 'string')
          .map((item) => {
            const info = (item && item.model_info) || {};
            const pricing = parseModelPricing(item, nowMs);
            return {
              id: item.id,
              displayName: info.display_name || item.display_name || item.id,
              owned_by: info.vendor || item.owned_by || '',
              vendor: info.vendor || item.owned_by || '',
              contextWindow: readContextWindow(item) || readContextWindow(info) || Number(info.context_window) || 0,
              pricing,
            };
          });
        const pricingSummary = summarizeModelsPricing(upstream.json.data, nowMs);
        return sendJson(res, 200, { ok: true, status: 200, count: models.length, models, pricingSummary });
      }

      if (method === 'GET' && pathname === '/api/v2/provider-config') {
        const reqPort = Number(parsed.searchParams.get('port')) || 0;
        return sendJson(res, 200, { ok: true, text: buildProviderConfigText(reqPort) });
      }

      if (method === 'GET' && pathname === '/api/v2/clients/presets') {
        const snap = gateway ? gateway.statusSnapshot() : {};
        return sendJson(res, 200, {
          ok: true,
          ...buildClientPresets({ config: config || {}, liveInfo: snap || {} }),
        });
      }

      if (method === 'GET' && pathname === '/api/v2/events/bridge') {
        const since = Number(parsed.searchParams.get('since')) || 0;
        const items = bridgeEvents.filter((ev) => ev.at > since);
        return sendJson(res, 200, { ok: true, events: items });
      }

      if (pathname.startsWith('/api/v2/vpn/')) {
        const sub = pathname.slice('/api/v2/vpn/'.length);
        const hooks = rustVpnManaged && tunnel ? createRustVpnGatewayHooks(tunnel) : buildNativeVpnHooks();
        if (method === 'GET' && sub === 'status') return sendJson(res, 200, { ok: true, ...(await hooks.status()) });
        if (method === 'GET' && sub === 'pac') {
          const pacBody = await hooks.pac();
          res.writeHead(200, {
            'content-type': 'application/x-ns-proxy-autoconfig; charset=utf-8',
            'content-length': String(Buffer.byteLength(pacBody)),
            'cache-control': 'no-store',
          });
          res.end(pacBody);
          return true;
        }
        if (method === 'POST' && sub === 'start') {
          const r = await hooks.start();
          return sendJson(res, r.ok ? 200 : 502, r);
        }
        if (method === 'POST' && sub === 'stop') return sendJson(res, 200, await hooks.stop());
        if (method === 'POST' && sub === 'restart') {
          if (tunnel) {
            const r = await tunnel.ensureReady('vpn-restart', { forceRestart: true, pinned: true });
            const ok = Boolean(r === true || (r && r.ok));
            return sendJson(res, ok ? 200 : 502, { ok, ...tunnel.status() });
          }
          return sendJson(res, 503, { ok: false, error: 'tunnel unavailable' });
        }
        if (method === 'POST' && sub === 'probe') {
          if (tunnel && typeof tunnel.probeLive === 'function') {
            return sendJson(res, 200, await tunnel.probeLive());
          }
          return sendJson(res, 200, { ok: Boolean(tunnel && tunnel.isHealthy()), vpn: tunnel ? tunnel.status() : null });
        }
        if (method === 'POST' && sub === 'proxy-mode') {
          const body = await readJsonBody(req);
          if (tunnel && typeof tunnel.setProxyMode === 'function') {
            const r = await tunnel.setProxyMode(body.mode || 'direct');
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          return sendJson(res, 501, { ok: false, error: '仅在 Rust 主核托管模式下支持系统代理切换' });
        }
      }
      if (method === 'POST' && (pathname === '/api/v2/service/restart' || pathname === '/api/v2/restart')) {
        sendJson(res, 200, {
          ok: true,
          restarting: true,
          port: config ? config.gatewayPort : 41900,
        });
        res.once('finish', () => {
          setTimeout(() => {
            restart().catch((err) => writeLogLine(`restart failed: ${err && err.message ? err.message : err}`));
          }, 25);
        });
        return true;
      }

      if (method === 'POST' && pathname === '/api/v2/internal/shutdown') {
        const hdrToken = String(req.headers['x-zxh-core-token'] || '').trim();
        if (rustControlToken && hdrToken !== rustControlToken) {
          return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          stop().catch(() => {}).finally(() => {
            if (onShutdownRequest) onShutdownRequest();
          });
        }, 30);
        return true;
      }

      return sendJson(res, 404, { ok: false, error: `Unknown v2 endpoint: ${method} ${pathname}` });
    } catch (err) {
      const code = Number(err && err.statusCode) || 500;
      return sendJson(res, code, { ok: false, error: String((err && err.message) || err) });
    }
  }

  async function start() {
    proxyEnvRemoved = scrubProxyEnv();
    if (dataPath) {
      try { fs.mkdirSync(dataPath, { recursive: true }); } catch { /* ignore */ }
      if (!rustVpnManaged) {
        try { reapTrackedOrphans({ dataPath, activePids: [], log: writeLogLine }); } catch { /* ignore */ }
      }
      try { seedPersistedEngine({ packageRoot, dataPath, log: writeLogLine }); } catch { /* ignore */ }
    }
    reloadConfig();

    tunnel = tunnel || createTunnelProvider({
      packageRoot,
      dataPath,
      getConfig: () => config,
      log: writeLogLine,
      env,
      controlUrl: rustControlUrl,
      controlToken: rustControlToken,
      onPidChange: (pid) => updateTrackedPid(dataPath, 'api', pid),
    });

    const vpnHooks = rustVpnManaged
      ? createRustVpnGatewayHooks(tunnel)
      : buildNativeVpnHooks();

    gateway = createGateway({
      getConfig: () => config,
      log: writeLogLine,
      tunnel,
      vpn: vpnHooks,
      dataPath,
      onExtraRoute: handleV2Route,
      onProtocolBridge: (ev) => {
        bridgeEvents.push({ ...ev, at: Date.now() });
        if (bridgeEvents.length > 50) bridgeEvents.shift();
      },
    });

    const started = await gateway.listenConfigured({ fallbackRange: 4 });
    writeStatusFile();
    const primaryPort = started.primaryPort || started.port || config.gatewayPort;
    const controlBaseUrl = `http://127.0.0.1:${primaryPort}`;
    writeLogLine(`core-node started · port=${primaryPort} · rustVpnManaged=${rustVpnManaged} · dataPath=${dataPath}`);

    return {
      port: started.port,
      primaryPort,
      controlBaseUrl,
      ports: started.ports || (started.port ? [started.port] : []),
      mode: started.mode || normalizeEndpointMode(config.endpointMode),
      endpoints: started.endpoints || [],
      rustVpnManaged,
    };
  }

  async function stop() {
    if (gateway) {
      try { gateway.close(); } catch { /* ignore */ }
      gateway = null;
    }
    if (tunnel) {
      if (typeof tunnel.dispose === 'function') {
        tunnel.dispose();
      } else if (!rustVpnManaged) {
        try { await tunnel.stop('core-node stop'); } catch { /* ignore */ }
      }
      tunnel = null;
    }
    writeStatusFile();
  }

  async function restart() {
    if (gateway) {
      try { gateway.close(); } catch { /* ignore */ }
      gateway = null;
    }
    if (tunnel && !rustVpnManaged) {
      try { await tunnel.stop('core-node restart'); } catch { /* ignore */ }
      tunnel = null;
    }
    return start();
  }

  return {
    start,
    stop,
    restart,
    reloadConfig,
    getStatus: buildGatewayStatusPayload,
    getGateway: () => gateway,
    getTunnel: () => tunnel,
    getConfig: () => config,
    dataPath,
    packageRoot,
    rustVpnManaged,
  };
}

module.exports = {
  createCoreService,
  resolveDefaultDataPath,
  classifyConfigChanges,
  normalizeUiConfigPatch,
};
