'use strict';

/**
 * zxh-nuaa-connect v2.0.0 — Thin PI-Desktop Bridge Plugin
 *
 * Strictly decoupled from gateway/VPN internals:
 *   - Discovers the standalone zxh-nuaa-connect Core (Tauri 2 + Rust/Node) via core-runtime.json
 *   - Communicates exclusively over loopback `/api/v2/*` & `/internal/window/show`
 *   - Preserves 100% of PI-Desktop UX (Context Cards, Commands, Panel, Toast, Clipboard)
 */

const { execFile } = require('node:child_process');
const { createCoreClient } = require('./lib/core-client');

const SERVICE_ID = 'zxh-nuaa-connect-bridge';
const CONTEXT_CARD_ID = 'zxh-nuaa-connect-status';
const COMMANDS = Object.freeze({
  status: 'zxh-nuaa-connect.status',
  probe: 'zxh-nuaa-connect.probe',
  providerConfig: 'zxh-nuaa-connect.provider-config',
  openCore: 'zxh-nuaa-connect.open-core',
  config: 'zxh-nuaa-connect.config',
  vpnStart: 'zxh-nuaa-connect.vpn-start',
  vpnRestart: 'zxh-nuaa-connect.vpn-restart',
  vpnStop: 'zxh-nuaa-connect.vpn-stop',
});

let pi = null;
let coreOverrideUrl = '';
let coreClient = null;
let pollTimer = null;
let lastBridgeEventAt = Date.now();
let cachedCard = { at: 0, online: false, status: null, quota: null, discovery: null };
let cardRefreshInflight = null;

function ensureClient() {
  if (!coreClient) {
    coreClient = createCoreClient({
      getOverrideUrl: () => coreOverrideUrl,
    });
  }
  return coreClient;
}

async function toast(message, kind = 'info') {
  try {
    if (pi && pi.ui && typeof pi.ui.showToast === 'function') {
      await pi.ui.showToast(String(message), kind);
    }
  } catch { /* ignore */ }
}

async function copyClipboard(text) {
  const value = String(text || '');
  try {
    if (pi && pi.clipboard && typeof pi.clipboard.writeText === 'function') {
      await pi.clipboard.writeText(value);
      return { ok: true, method: 'pi.clipboard' };
    }
  } catch { /* fallback below */ }
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      try {
        const child = execFile('clip.exe', [], { windowsHide: true }, (err) => {
          resolve(err ? { ok: false, error: err.message } : { ok: true, method: 'clip.exe' });
        });
        if (child.stdin) {
          child.stdin.end(value, 'utf8');
        }
      } catch (err) {
        resolve({ ok: false, error: (err && err.message) || String(err) });
      }
    });
  }
  return { ok: false, error: 'clipboard unavailable' };
}

function fmtPts(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return '-';
  if (Math.abs(num) >= 10000) return `${(num / 10000).toFixed(2)}万`;
  return String(Math.round(num * 100) / 100);
}

function clampCardText(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

async function refreshSettings() {
  try {
    if (pi && pi.settings && typeof pi.settings.get === 'function') {
      const val = await pi.settings.get('coreBaseUrl');
      if (typeof val === 'string') coreOverrideUrl = val.trim();
    }
  } catch { /* ignore */ }
}

async function refreshCardSnapshot() {
  if (cardRefreshInflight) return cardRefreshInflight;
  cardRefreshInflight = (async () => {
    const client = ensureClient();
    const discovery = await client.discoverCore();
    if (!discovery.online) {
      cachedCard = { at: Date.now(), online: false, status: null, quota: null, discovery };
      return cachedCard;
    }
    const [status, quota] = await Promise.all([
      client.getStatus().catch(() => null),
      client.getQuota({ force: false }).catch(() => null),
    ]);
    cachedCard = { at: Date.now(), online: true, status, quota, discovery };
    return cachedCard;
  })().finally(() => {
    cardRefreshInflight = null;
  });
  return cardRefreshInflight;
}

async function pollCoreEventsOnce() {
  const client = ensureClient();
  try {
    const res = await client.pollBridgeEvents(lastBridgeEventAt);
    if (res && res.ok && Array.isArray(res.events) && res.events.length > 0) {
      for (const ev of res.events) {
        if (ev && Number(ev.at) > lastBridgeEventAt) {
          lastBridgeEventAt = Number(ev.at);
        }
        if (ev && ev.type === 'protocol_bridge') {
          const fallback = ev.reason === 'fallback_404' ? '（404 自动回退）' : '';
          await toast(
            `智小航主核：已为 ${ev.model || '模型'} 自动桥接 Responses → Chat${fallback}`,
            'info',
          );
        }
      }
    }
  } catch { /* core may be offline */ }
}

function registerCommands() {
  const client = ensureClient();

  pi.commands.register({
    id: COMMANDS.status,
    title: '智小航: 显示主核与网关状态',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', '状态', 'status', 'vpn'],
    run: async () => {
      const disc = await client.discoverCore();
      if (!disc.online) {
        await toast(
          `zxh-nuaa-connect 主核未运行（探测地址 ${disc.controlBaseUrl}）。请先启动独立主核应用。`,
          'warning',
        );
        return;
      }
      const st = await client.getStatus();
      const t = st.tunnel || {};
      const c = st.counters || {};
      const ports = Array.isArray(st.ports) && st.ports.length ? st.ports.map((p) => `:${p}`).join(', ') : `:${st.primaryPort || 41900}`;
      await toast(
        `zxh-nuaa-connect v2.0.0 主核在线 · 端口 ${ports} (${st.endpointMode || 'single'})\n`
        + `号池 ${st.apiPool ? st.apiPool.active : 0} 个可用 · 选路 ${st.lastRoute || 'auto'} · 统一校园 VPN ${t.state || 'stopped'}${t.pid ? ` (pid ${t.pid})` : ''}\n`
        + `请求 ${c.requests || 0} · 协议桥接 ${c.responsesBridged || 0} · 冷却转429 ${c.emptyStream429 || 0} · WAF自愈 ${c.wafAutoRecovered || 0}`,
        st.apiKeyPresent ? 'info' : 'warning',
      );
    },
  });

  pi.commands.register({
    id: COMMANDS.probe,
    title: '智小航: 网络探测诊断',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', '探测', 'probe', '诊断'],
    run: async () => {
      try {
        const res = await client.probeNetwork();
        if (!res || res.error) {
          await toast(`智小航探测失败: ${(res && res.error) || '主核不可达'}`, 'warning');
          return;
        }
        await toast(
          `智小航诊断 · 结论: ${res.selectedRoute || 'unavailable'}\n`
          + `直连: ${res.directUsable ? '校内直连可用' : (res.direct && res.direct.offCampus ? '校外拦截' : (res.direct && res.direct.kind) || '失败')}`
          + ` · 统一 VPN: ${(res.tunnel && res.tunnel.state) || 'stopped'}${res.tunnel && res.tunnel.hint ? ` (${res.tunnel.hint})` : ''}`,
          res.ok ? 'info' : 'warning',
        );
      } catch (err) {
        await toast(`智小航探测失败（主核未启动或不可达）: ${(err && err.message) || err}`, 'warning');
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.providerConfig,
    title: '智小航: 复制兼容服务配置',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', 'provider', 'codex', 'antigravity', 'dsh'],
    run: async () => {
      try {
        const res = await client.getProviderConfig();
        const text = (res && res.text) || '';
        if (!text) {
          await toast('智小航: 主核未返回配置文本，请先启动独立主核', 'warning');
          return;
        }
        const copied = await copyClipboard(text);
        await toast(
          copied.ok
            ? 'zxh-nuaa-connect: 已复制兼容服务配置，可在 PI-Desktop / Codex / Antigravity / DSH 中粘贴使用。'
            : text.replace(/\n/g, ' | '),
          copied.ok ? 'info' : 'warning',
        );
      } catch (err) {
        await toast(`智小航: 读取配置失败（${(err && err.message) || err}）`, 'warning');
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.openCore,
    title: '智小航: 唤起独立主核窗口 (Tauri 2)',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', '主核', 'core', 'window', 'tauri'],
    run: async () => {
      const res = await client.showCoreWindow();
      if (res.ok) {
        await toast('已唤起 zxh-nuaa-connect 独立主核窗口', 'info');
      } else {
        await toast(res.error || '未能唤起独立主核，请确认 zxh-nuaa-connect 已运行', 'warning');
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.config,
    title: '智小航: 打开主核桥接面板',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', '配置', 'config', 'bridge'],
    run: async () => {
      if (pi && pi.ui && typeof pi.ui.openPanel === 'function') {
        await pi.ui.openPanel({ title: 'zxh-nuaa-connect · 主核桥接' });
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.vpnStart,
    title: '智小航: 启动统一校园 VPN',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', 'vpn', '启动', '校园网'],
    run: async () => {
      try {
        const res = await client.startVpn();
        await toast(
          res && res.ok
            ? `统一校园 VPN 已就绪 (${res.httpBind || '127.0.0.1:11081'})`
            : `校园 VPN 启动失败: ${(res && (res.error || res.hint)) || '未知错误'}`,
          res && res.ok ? 'info' : 'warning',
        );
      } catch (err) {
        await toast(`校园 VPN 启动失败（主核不可达）: ${(err && err.message) || err}`, 'warning');
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.vpnRestart,
    title: '智小航: 重启校园 VPN（修复断联）',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', 'vpn', '重启', '断联'],
    run: async () => {
      try {
        const res = await client.restartVpn();
        await toast(
          res && res.ok
            ? `统一校园 VPN 已重建并恢复连通 (${res.httpBind || '127.0.0.1:11081'})`
            : `校园 VPN 重启失败: ${(res && (res.error || res.hint)) || '未知错误'}`,
          res && res.ok ? 'info' : 'warning',
        );
      } catch (err) {
        await toast(`校园 VPN 重启失败: ${(err && err.message) || err}`, 'warning');
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.vpnStop,
    title: '智小航: 停止统一校园 VPN',
    category: 'AI',
    keywords: ['zxh-nuaa-connect', 'zhixiaohang', '智小航', 'vpn', '停止', '关闭'],
    run: async () => {
      try {
        await client.stopVpn();
        await toast('统一校园 VPN 已停止并恢复系统代理', 'info');
      } catch (err) {
        await toast(`校园 VPN 停止失败: ${(err && err.message) || err}`, 'warning');
      }
    },
  });
}

function unregisterCommands() {
  if (!pi || !pi.commands) return;
  for (const id of Object.values(COMMANDS)) {
    try { pi.commands.unregister(id); } catch { /* ignore */ }
  }
}

async function onPanelInvoke(channel, payload) {
  await refreshSettings();
  const client = ensureClient();

  switch (channel) {
    case 'core:discover':
      return client.discoverCore();
    case 'core:show-window':
      return client.showCoreWindow();
    case 'clients:presets':
      return client.getClientPresets();
    case 'service:restart':
      return client.restartService();

    // Legacy 1.x compatible channels forwarded transparently to Core `/api/v2/*`
    case 'config:read':
      return client.getConfig();
    case 'config:write':
      return client.saveConfig(payload || {});
    case 'gateway:status':
      return client.getStatus();
    case 'quota:status':
      return client.getQuota(payload || {});
    case 'quota:refresh':
      return client.refreshQuota(payload || {});
    case 'engine:status':
      return client.getEngineStatus();
    case 'engine:install':
      return client.installEngine();
    case 'engine:cleanup':
      return client.cleanupEngine();
    case 'waf:clear':
      return client.clearWafRules();
    case 'tunnel:control':
      return client.controlTunnel(payload || {});
    case 'gateway:probe':
      return client.probeNetwork();
    case 'gateway:models':
      return client.getModels(payload && payload.port);
    case 'clipboard:copy':
      return copyClipboard(payload && payload.text);
    case 'clipboard:provider-config': {
      const res = await client.getProviderConfig(payload && payload.port);
      const text = (res && res.text) || '';
      if (!text) return { ok: false, error: '主核未返回配置文本' };
      const copied = await copyClipboard(text);
      return { ...copied, text };
    }

    // Unified v2 Rust VPN direct channels
    case 'vpn:status':
      return client.getVpnStatus();
    case 'vpn:start':
      return client.startVpn();
    case 'vpn:stop':
      return client.stopVpn();
    case 'vpn:restart':
      return client.restartVpn();
    case 'vpn:probe':
      return client.probeVpn();
    case 'vpn:proxy-mode':
      return client.setProxyMode(payload && payload.mode);

    default:
      return { ok: false, error: `Unknown bridge panel channel: ${channel}` };
  }
}

async function onContextCardItems(input = {}) {
  if (input && input.id && input.id !== CONTEXT_CARD_ID) return [];
  const zh = !input || !input.locale || /^zh/i.test(String(input.locale));
  const now = Date.now();
  if (now - cachedCard.at > 1_500) {
    await refreshCardSnapshot();
  }

  const rows = [];
  if (!cachedCard.online || !cachedCard.status) {
    const ep = cachedCard.discovery || ensureClient().resolveEndpoints();
    rows.push({
      id: 'core-offline',
      title: zh ? '独立主核未连接 (zxh-nuaa-connect)' : 'Standalone core offline',
      detail: zh
        ? `探测 ${ep.controlBaseUrl} 无响应 · 请先启动 zxh-nuaa-connect 主核或打开桥接面板检查`
        : `No response at ${ep.controlBaseUrl} · Start zxh-nuaa-connect core`,
      status: 'failed',
      onSelect: 'open_config',
    });
    return rows;
  }

  const snap = cachedCard.status;
  const ports = Array.isArray(snap.ports) && snap.ports.length ? snap.ports.map((p) => `:${p}`).join(', ') : `:${snap.primaryPort || 41900}`;
  const poolActive = snap.apiPool ? snap.apiPool.active : 0;
  rows.push({
    id: 'core-gateway',
    title: zh ? `主核在线 · ${ports} (${snap.endpointMode || 'single'})` : `Core online · ${ports}`,
    detail: zh
      ? `号池 ${poolActive} 可用 · 选路 ${snap.lastRoute || 'auto'} · 请求 ${(snap.counters && snap.counters.requests) || 0}`
      : `${poolActive} active key(s) · route ${snap.lastRoute || 'auto'} · ${(snap.counters && snap.counters.requests) || 0} req`,
    status: snap.apiKeyPresent ? 'completed' : 'running',
    onSelect: 'open_config',
  });

  const q = cachedCard.quota;
  const qs = q && q.summary;
  if (qs && qs.knownKeys > 0) {
    const allExhausted = Number(qs.totalRemainingPoints) <= 0;
    rows.push({
      id: 'quota',
      title: allExhausted
        ? (zh ? '算力额度已耗尽' : 'Compute quota exhausted')
        : (zh
          ? `算力余额 ${fmtPts(qs.totalRemainingPoints)}（周期 ${qs.dailyRemainingPct}%）`
          : `Compute ${fmtPts(qs.totalRemainingPoints)} (${qs.dailyRemainingPct}% daily)`),
      detail: zh
        ? `周期 ${fmtPts(qs.dailyRemainingPoints)}/${fmtPts(qs.dailyMaxPoints)} · 临时 ${fmtPts(qs.walletBalancePoints)}`
        : `Daily ${fmtPts(qs.dailyRemainingPoints)}/${fmtPts(qs.dailyMaxPoints)} · Wallet ${fmtPts(qs.walletBalancePoints)}`,
      status: allExhausted ? 'failed' : (Number(qs.dailyRemainingPct) <= 20 ? 'running' : 'completed'),
      onSelect: 'open_config',
    });
  }

  const t = snap.tunnel || {};
  if (t.state) {
    const stateMapZh = {
      ready: '统一校园 VPN 就绪',
      starting: '校园 VPN 启动中',
      reconnecting: '校园 VPN 自动重连中',
      degraded: '校园 VPN 降级待恢复',
      kicked: '校园 VPN 异地互踢已暂停',
      stopped: '校园 VPN 待机（校内直连或按需启动）',
      failed: '校园 VPN 异常',
    };
    const statusVal = t.state === 'ready'
      ? 'completed'
      : (t.state === 'kicked' || t.state === 'failed' ? 'failed' : (t.state === 'stopped' ? 'idle' : 'running'));
    const proxyMode = t.systemProxy && t.systemProxy.mode ? ` · 代理 ${t.systemProxy.mode}` : '';
    rows.push({
      id: 'vpn',
      title: zh ? (stateMapZh[t.state] || `校园 VPN: ${t.state}`) : `Campus VPN: ${t.state}`,
      detail: t.hint || t.lastError || `${t.httpBind || '127.0.0.1:11081'}${proxyMode}${t.upstream === 'rust' ? ' · Rust单会话守护' : ''}`,
      status: statusVal,
      onSelect: 'open_config',
    });
  }

  const c = snap.counters || {};
  if ((c.responsesBridged || 0) > 0 || (c.emptyStream429 || 0) > 0 || (c.wafAutoRecovered || 0) > 0) {
    rows.push({
      id: 'guard',
      title: zh ? '协议桥接与守护统计' : 'Bridge & guard counters',
      detail: zh
        ? `Responses桥接 ${c.responsesBridged || 0} · 冷却转429 ${c.emptyStream429 || 0} · WAF自愈 ${c.wafAutoRecovered || 0}`
        : `Responses bridged ${c.responsesBridged || 0} · 429 cooldown ${c.emptyStream429 || 0} · WAF ${c.wafAutoRecovered || 0}`,
      status: 'completed',
      onSelect: 'open_config',
    });
  }

  return rows.map((row) => ({
    id: row.id,
    title: clampCardText(row.title, 256),
    ...(row.detail ? { detail: clampCardText(row.detail, 1024) } : {}),
    ...(row.status ? { status: row.status } : {}),
    ...(row.onSelect ? { onSelect: row.onSelect } : {}),
  }));
}

async function onContextCardAction(input) {
  if (!input || input.id !== CONTEXT_CARD_ID) return;
  if (input.action === 'open_core') {
    await ensureClient().showCoreWindow();
    return;
  }
  if (input.action === 'open_config') {
    if (pi && pi.ui && typeof pi.ui.openPanel === 'function') {
      await pi.ui.openPanel({ title: 'zxh-nuaa-connect · 主核桥接' });
    }
  }
}

async function onLoad() {
  pi = globalThis.pi;
  if (!pi) throw new Error('宿主 plugin API 不可用：onLoad 之前应当存在全局 pi');
  await refreshSettings();
  ensureClient();

  if (pi.services && typeof pi.services.register === 'function') {
    pi.services.register({
      id: SERVICE_ID,
      start: async () => {
        await refreshSettings();
        await refreshCardSnapshot();
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(() => {
          pollCoreEventsOnce().catch(() => {});
        }, 4_000);
        if (pollTimer.unref) pollTimer.unref();
      },
      stop: async () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      },
    });
  }

  registerCommands();
}

async function onUnload() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  unregisterCommands();
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  onContextCardItems,
  onContextCardAction,
  _internals: {
    COMMANDS,
    SERVICE_ID,
    CONTEXT_CARD_ID,
    setClient: (client) => { coreClient = client; },
    resetCardCache: () => { cachedCard = { at: 0, online: false, status: null, quota: null, discovery: null }; },
  },
};
