(function () {
  const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke
    ? window.__TAURI__.core.invoke.bind(window.__TAURI__.core)
    : null;

  const state = {
    bootstrap: null,
    nodeBaseUrl: 'http://127.0.0.1:41900',
    vpn: null,
    sidecar: null,
    gatewayStatus: null,
    presets: null,
    activeClient: 'pi-desktop',
    configLoaded: false,
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg, isError) {
    const bar = $('toast-bar');
    bar.textContent = msg;
    bar.classList.remove('hidden', 'err');
    if (isError) bar.classList.add('err');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => bar.classList.add('hidden'), 4200);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制：' + (label || '内容'));
    } catch (_) {
      showToast('复制失败，请手动选中复制', true);
    }
  }

  async function apiFetch(path, options) {
    const url = state.nodeBaseUrl.replace(/\/+$/, '') + path;
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options && options.headers ? options.headers : {}) },
      ...(options || {}),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
    if (!res.ok) {
      throw new Error((data && (data.error || (data.error && data.error.message))) || ('HTTP ' + res.status));
    }
    return data;
  }

  function applyBadge(el, text, level) {
    el.textContent = text;
    el.className = 'badge' + (level ? ' ' + level : '');
  }

  function applyDot(el, level) {
    el.className = 'dot' + (level ? ' ' + level : '');
  }

  function renderVpn(vpn) {
    state.vpn = vpn;
    if (!vpn) return;
    const st = vpn.state || 'stopped';
    const level = st === 'ready'
      ? 'ok'
      : (st === 'kicked' || st === 'failed' || st === 'error'
        ? 'err'
        : (st === 'starting' || st === 'connecting' || st === 'reconnecting' || st === 'degraded' ? 'warn' : ''));
    applyBadge($('vpn-state-badge'), st, level);
    applyDot($('sidebar-vpn-dot'), level);
    $('sidebar-vpn-text').textContent = '校园 VPN: ' + st;

    const httpBind = vpn.httpBind || (vpn.httpPort ? `127.0.0.1:${vpn.httpPort}` : '--');
    const socksBind = vpn.socksBind || (vpn.socksPort ? `127.0.0.1:${vpn.socksPort}` : '--');
    $('vpn-binds').textContent = `HTTP ${httpBind} · SOCKS ${socksBind}`;
    $('vpn-pid').textContent = vpn.pid ? String(vpn.pid) : '未运行';
    const reconnects = vpn.reconnectCount ?? vpn.reconnectAttempts ?? 0;
    const kicks = vpn.kickCount ?? (vpn.kicked ? 1 : 0);
    $('vpn-counters').textContent = `${reconnects} / ${kicks}`;

    if (vpn.lastProbe) {
      const p = vpn.lastProbe;
      const code = p.httpStatus ?? p.statusCode ?? 200;
      $('vpn-probe-info').textContent = p.ok
        ? `正常 (${p.latencyMs}ms · HTTP ${code})`
        : `异常 (${p.detail || 'probe failed'})`;
    } else {
      $('vpn-probe-info').textContent = '尚未探活';
    }

    const alertBox = $('vpn-alert-box');
    if (st === 'kicked' || vpn.lastError) {
      alertBox.classList.remove('hidden');
      alertBox.textContent = st === 'kicked'
        ? '检测到校园 VPN 异地登录 / 被踢下线，已自动暂停重连避免死循环；请确认无其他设备占用后点击「启动校园 VPN」。'
        : String(vpn.lastError);
    } else {
      alertBox.classList.add('hidden');
    }

    const proxy = vpn.systemProxy || {};
    const mode = proxy.mode || 'direct';
    applyBadge($('proxy-mode-badge'), mode, mode === 'direct' ? 'badge-info' : 'ok');
    $('proxy-owned-text').textContent = proxy.ownedByCore ? '已由主核接管（退出自动还原）' : '未修改系统代理';
    document.querySelectorAll('#proxy-mode-group .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });

    if (vpn.pacUrl) $('pac-url-text').textContent = vpn.pacUrl;
    $('rust-vpn-logs').textContent = (vpn.recentLogs && vpn.recentLogs.length)
      ? vpn.recentLogs.join('\n')
      : '暂无 Rust VPN 日志';
  }

  function renderSidecar(sidecar) {
    state.sidecar = sidecar;
    if (!sidecar) return;
    if (sidecar.controlBaseUrl) {
      state.nodeBaseUrl = sidecar.controlBaseUrl;
    }
    const ok = Boolean(sidecar.running);
    applyBadge($('gw-state-badge'), ok ? 'running' : 'stopped', ok ? 'ok' : 'warn');
    applyDot($('sidebar-gw-dot'), ok ? 'ok' : 'warn');
    $('sidebar-gw-text').textContent = ok ? `AI 网关 :${sidecar.primaryPort || 41900}` : 'AI 网关未就绪';
    $('pill-port').textContent = `网关 :${sidecar.primaryPort || 41900}`;
    $('gw-url').textContent = sidecar.controlBaseUrl || 'http://127.0.0.1:41900';
    $('clients-base-url').textContent = sidecar.controlBaseUrl || 'http://127.0.0.1:41900';
    $('sidecar-logs').textContent = (sidecar.recentLogs && sidecar.recentLogs.length)
      ? sidecar.recentLogs.join('\n')
      : (sidecar.lastError || '等待 Node 核心后端输出日志...');
  }

  function renderGatewayStatus(data) {
    state.gatewayStatus = data;
    if (!data) return;
    const gw = data.gateway || data;
    const route = gw.route || {};
    $('gw-route').textContent = route.kind
      ? `${route.kind}${route.reason ? ' (' + route.reason + ')' : ''}`
      : '待探测';
    const pool = gw.pool || {};
    $('gw-pool').textContent = `${pool.healthy ?? pool.active ?? 0} / ${pool.total ?? 0}`;
    const counters = gw.counters || gw.stats || {};
    $('gw-stats').textContent = `${counters.requests ?? 0} / ${counters.emptyStream429 ?? 0}`;
  }

  function renderQuota(q) {
    const box = $('quota-summary');
    if (!q || (!q.keys && !q.summary && !q.accounts)) {
      box.textContent = '暂无额度缓存（请先在「账号与网关配置」填入 API Key 后点击刷新）。';
      return;
    }
    const items = q.accounts || q.keys || [];
    if (!items.length && q.summary) {
      box.textContent = JSON.stringify(q.summary, null, 2);
      return;
    }
    box.innerHTML = '';
    items.forEach((item, idx) => {
      const div = document.createElement('div');
      const label = item.label || item.maskedKey || ('Key #' + (idx + 1));
      const rem = item.remaining != null ? item.remaining : (item.balance != null ? item.balance : '--');
      const used = item.used != null ? item.used : '--';
      div.textContent = `${label} · 余额: ${rem} · 已用: ${used}${item.error ? ' (' + item.error + ')' : ''}`;
      box.appendChild(div);
    });
  }

  function buildFallbackPresets() {
    const base = state.nodeBaseUrl.replace(/\/+$/, '');
    return {
      'pi-desktop': {
        title: 'PI-Desktop 薄桥接插件（原功能零退化）',
        summary: '薄桥接插件会自动读取 %LOCALAPPDATA%\\zxh-nuaa-connect\\core-runtime.json 并与主核通信；也可以直接按原版 Provider 方式配置。',
        blocks: [
          {
            label: 'PI-Desktop Provider 兼容配置',
            code: `OpenAI Responses Base URL: ${base}/v1\nAnthropic Messages Base URL: ${base}\nAPI Key: zxh-local-managed (主核号池自动注入)`,
          },
        ],
      },
      codex: {
        title: 'Codex（CC Switch 接入）',
        summary: '完整适配 OpenAI Responses API (/v1/responses → 智小航 Chat 双向桥接 + 推理/工具调用流式事件)，推荐使用 CC Switch 或 ~/.codex/config.toml 接入。',
        blocks: [
          {
            label: 'CC Switch · Codex Provider JSON',
            code: JSON.stringify({
              name: 'zxh-nuaa-connect (Codex)',
              providerType: 'openai-responses',
              baseUrl: `${base}/v1`,
              apiKey: 'zxh-managed-by-core',
              wireApi: 'responses',
              models: ['gpt-5.4', 'deepseek-r1', 'qwen3-coder-plus'],
            }, null, 2),
          },
          {
            label: '~/.codex/config.toml 片段',
            code: `model_provider = "zxh_nuaa"\n\n[model_providers.zxh_nuaa]\nname = "NUAA Zhixiaohang Core"\nbase_url = "${base}/v1"\nwire_api = "responses"\nenv_key = "ZXH_LOCAL_KEY"`,
          },
        ],
      },
      antigravity: {
        title: 'Antigravity（CC Switch 接入）',
        summary: '同时支持 Anthropic Messages (/v1/messages，已修复 x-api-key 与 Authorization 双头注入和 CORS 预检) 及 OpenAI 兼容协议。',
        blocks: [
          {
            label: 'CC Switch · Antigravity / Claude Provider JSON',
            code: JSON.stringify({
              name: 'zxh-nuaa-connect (Antigravity)',
              providerType: 'anthropic',
              baseUrl: base,
              apiKey: 'zxh-managed-by-core',
              openaiBaseUrl: `${base}/v1`,
            }, null, 2),
          },
        ],
      },
      dsh: {
        title: 'DSH（参考原版 zxh-guard 兼容模式）',
        summary: '保留独立端口与冷却期空流转 429 + Retry-After + retry_after_seconds 保护机制，避免上游容量抖动时客户端误判死锁。',
        blocks: [
          {
            label: 'DSH 接入参数',
            code: `Base URL: ${base}/v1\nHealth Check: ${base}/health\nAPI Key: zxh-managed-by-core\nCooldown 429: 自动返回 HTTP 429 + Retry-After + retry_after_seconds`,
          },
        ],
      },
    };
  }

  function renderClientPresets() {
    const map = state.presets || buildFallbackPresets();
    const item = map[state.activeClient] || Object.values(map)[0];
    const container = $('client-preset-view');
    container.innerHTML = '';
    if (!item) return;

    const head = document.createElement('p');
    head.className = 'desc';
    head.textContent = item.summary || '';
    container.appendChild(head);

    (item.blocks || []).forEach((b) => {
      const block = document.createElement('div');
      block.className = 'preset-block';
      const top = document.createElement('div');
      top.className = 'preset-block-head';
      const title = document.createElement('strong');
      title.textContent = b.label;
      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn btn-ghost btn-xs';
      copyBtn.textContent = '复制配置';
      copyBtn.addEventListener('click', () => copyText(b.code, b.label));
      top.appendChild(title);
      top.appendChild(copyBtn);
      const pre = document.createElement('pre');
      pre.className = 'code-box';
      pre.textContent = b.code;
      block.appendChild(top);
      block.appendChild(pre);
      container.appendChild(block);
    });
  }

  async function refreshBootstrap() {
    if (!invoke) return;
    try {
      const boot = await invoke('get_core_bootstrap');
      state.bootstrap = boot;
      renderVpn(boot.vpn);
      renderSidecar(boot.sidecar);
      $('diag-data-dir').textContent = boot.dataDir || '--';
      $('diag-discovery').textContent = boot.discoveryPath || '--';
      $('diag-rust-url').textContent = boot.rustControlUrl || '--';
      $('pac-url-text').textContent = boot.pacUrl || '--';
      if (boot.migration) {
        $('migration-text').textContent = boot.migration.migrated
          ? '已自动无损迁移旧插件配置'
          : (boot.migration.reason || '已使用主核独立配置');
      }
    } catch (e) {
      showToast('读取 Rust 主核状态失败: ' + e, true);
    }
  }

  async function refreshNodeData() {
    try {
      const [st, presets, quota] = await Promise.all([
        apiFetch('/api/v2/status'),
        apiFetch('/api/v2/clients/presets').catch(() => null),
        apiFetch('/api/v2/quota').catch(() => null),
      ]);
      renderGatewayStatus(st);
      if (presets && presets.clients) {
        state.presets = presets.clients;
      }
      renderClientPresets();
      if (quota) renderQuota(quota);
    } catch (_) {
      renderClientPresets();
    }
  }

  async function loadConfigIntoForm() {
    try {
      const data = await apiFetch('/api/v2/config');
      const cfg = data.config || data;
      $('cfg-base-url').value = cfg.baseUrl || 'https://token.nuaa.edu.cn/v1';
      $('cfg-gateway-port').value = cfg.gatewayPort || 41900;
      $('cfg-listen-mode').value = (cfg.listenMode === 'multi' || cfg.endpointMode === 'multi') ? 'multi' : 'single';
      const tun = cfg.tunnel || {};
      $('cfg-direct-first').checked = (tun.directFirst !== undefined ? tun.directFirst : cfg.directFirst) !== false;
      $('cfg-vpn-server').value = tun.server || cfg.tunnelServer || 'v.nuaa.edu.cn';
      $('cfg-vpn-port').value = tun.port || cfg.tunnelPort || 443;
      $('cfg-vpn-username').value = tun.username || tun.studentId || cfg.studentId || '';
      $('cfg-vpn-password').value = '';
      $('cfg-vpn-http').value = tun.httpBind || cfg.httpBind || '127.0.0.1:11081';
      $('cfg-vpn-socks').value = tun.socksBind || cfg.socksBind || '127.0.0.1:11080';
      const domains = (cfg.campusClient && Array.isArray(cfg.campusClient.domains))
        ? cfg.campusClient.domains
        : ((cfg.campusClient && Array.isArray(cfg.campusClient.extraDomains))
          ? cfg.campusClient.extraDomains
          : (Array.isArray(cfg.campusDomains) ? cfg.campusDomains : []));
      $('cfg-extra-domains').value = domains.join('\n');
      const keyCount = Array.isArray(cfg.apiKeys) ? cfg.apiKeys.length : (cfg.hasApiKey ? 1 : 0);
      $('cfg-keys-hint').textContent = keyCount > 0 ? `当前已保存 ${keyCount} 个 API Key（留空不覆盖）` : '尚未配置 API Key';
      $('cfg-file-path').textContent = data.file ? ('配置文件: ' + data.file) : '';
      state.configLoaded = true;
    } catch (e) {
      showToast('读取配置失败: ' + e.message, true);
    }
  }

  async function saveConfigFromForm(ev) {
    ev.preventDefault();
    const rawKeys = $('cfg-api-keys').value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const extraDomains = $('cfg-extra-domains').value
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const patch = {
      baseUrl: $('cfg-base-url').value.trim(),
      gatewayPort: Number($('cfg-gateway-port').value) || 41900,
      listenMode: $('cfg-listen-mode').value,
      tunnel: {
        directFirst: $('cfg-direct-first').checked,
        server: $('cfg-vpn-server').value.trim() || 'v.nuaa.edu.cn',
        port: Number($('cfg-vpn-port').value) || 443,
        username: $('cfg-vpn-username').value.trim(),
        httpBind: $('cfg-vpn-http').value.trim() || '127.0.0.1:11081',
        socksBind: $('cfg-vpn-socks').value.trim() || '127.0.0.1:11080',
      },
      campusClient: {
        extraDomains,
      },
    };
    if (rawKeys.length > 0) {
      patch.apiKeys = rawKeys;
    }
    const pwd = $('cfg-vpn-password').value;
    if (pwd) {
      patch.tunnel.password = pwd;
    }

    try {
      const res = await apiFetch('/api/v2/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      if (invoke) {
        const vpn = await invoke('vpn_reload_config');
        renderVpn(vpn);
      }
      $('cfg-api-keys').value = '';
      $('cfg-vpn-password').value = '';
      showToast('配置已保存并热同步' + (res.restarted ? '（网关已重启）' : ''));
      await refreshNodeData();
      await loadConfigIntoForm();
    } catch (e) {
      showToast('保存配置失败: ' + e.message, true);
    }
  }

  async function refreshEngine() {
    try {
      const res = await apiFetch('/api/v2/engine');
      const ok = res && res.installed && res.hashVerified !== false;
      $('diag-engine').textContent = ok
        ? `已就绪 (${res.exePath || 'bin/zju-connect.exe'})`
        : `未就绪 (${(res && (res.reason || res.error)) || '请检查 bin/zju-connect.exe'})`;
    } catch (e) {
      $('diag-engine').textContent = '读取失败: ' + e.message;
    }
  }

  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + tab));
        $('page-title').textContent = btn.textContent;
        if (tab === 'config' && !state.configLoaded) loadConfigIntoForm();
        if (tab === 'logs') refreshEngine();
      });
    });

    document.querySelectorAll('#client-selector .client-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeClient = btn.dataset.client;
        document.querySelectorAll('#client-selector .client-pill').forEach((b) => b.classList.toggle('active', b === btn));
        renderClientPresets();
      });
    });

    $('btn-refresh-all').addEventListener('click', async () => {
      await refreshBootstrap();
      await refreshNodeData();
      showToast('状态已刷新');
    });

    $('btn-vpn-start').addEventListener('click', async () => {
      if (!invoke) return;
      try {
        showToast('正在启动统一校园 VPN...');
        const vpn = await invoke('vpn_start', { pinned: true });
        renderVpn(vpn);
        showToast('校园 VPN 已就绪');
      } catch (e) { showToast('启动 VPN 失败: ' + e, true); }
    });

    $('btn-vpn-restart').addEventListener('click', async () => {
      if (!invoke) return;
      try {
        showToast('正在重启校园 VPN...');
        const vpn = await invoke('vpn_restart', { pinned: true });
        renderVpn(vpn);
        showToast('校园 VPN 重启完成');
      } catch (e) { showToast('重启 VPN 失败: ' + e, true); }
    });

    $('btn-vpn-stop').addEventListener('click', async () => {
      if (!invoke) return;
      try {
        const vpn = await invoke('vpn_stop');
        renderVpn(vpn);
        showToast('校园 VPN 已停止并还原系统代理');
      } catch (e) { showToast('停止 VPN 失败: ' + e, true); }
    });

    $('btn-vpn-probe').addEventListener('click', async () => {
      if (!invoke) return;
      try {
        const res = await invoke('vpn_probe');
        renderVpn(res.vpn);
        showToast(res.probe.ok ? `探活成功 (${res.probe.latencyMs}ms)` : `探活异常: ${res.probe.detail}`, !res.probe.ok);
      } catch (e) { showToast('探活失败: ' + e, true); }
    });

    document.querySelectorAll('#proxy-mode-group .seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const vpn = await invoke('set_proxy_mode', { mode: btn.dataset.mode });
          renderVpn(vpn);
          showToast('系统代理已切换为 ' + btn.dataset.mode);
        } catch (e) { showToast(String(e), true); }
      });
    });

    $('btn-copy-pac').addEventListener('click', () => copyText($('pac-url-text').textContent, 'PAC 地址'));

    $('btn-sidecar-restart').addEventListener('click', async () => {
      if (!invoke) return;
      try {
        showToast('正在重启 AI 网关后端...');
        const sc = await invoke('sidecar_restart');
        renderSidecar(sc);
        await refreshNodeData();
        showToast('AI 网关后端已重启');
      } catch (e) { showToast('重启失败: ' + e, true); }
    });

    $('btn-gw-probe').addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/v2/probe', { method: 'POST', body: '{}' });
        const box = $('probe-output');
        box.classList.remove('hidden');
        box.textContent = JSON.stringify(res, null, 2);
        showToast('全链路探测完成，详情见「诊断与实时日志」');
      } catch (e) { showToast('探测失败: ' + e.message, true); }
    });

    $('btn-waf-clear').addEventListener('click', async () => {
      try {
        await apiFetch('/api/v2/waf/rules', { method: 'DELETE' });
        showToast('已清空 WAF 学习规则');
      } catch (e) { showToast('清空失败: ' + e.message, true); }
    });

    $('btn-quota-refresh').addEventListener('click', async () => {
      try {
        const q = await apiFetch('/api/v2/quota/refresh', { method: 'POST', body: '{}' });
        renderQuota(q);
        showToast('额度已刷新');
      } catch (e) { showToast('刷新额度失败: ' + e.message, true); }
    });

    $('btn-load-models').addEventListener('click', async () => {
      try {
        const data = await apiFetch('/api/v2/models');
        const list = (data && (data.models || data.data)) || [];
        const wrap = $('models-list');
        wrap.innerHTML = '';
        if (!list.length) {
          wrap.textContent = '未获取到模型列表，请检查 API Key 或网络连通性。';
          return;
        }
        list.forEach((m) => {
          const card = document.createElement('div');
          card.className = 'model-chip';
          const ctx = m.contextWindow ? `ctx ${Math.round(m.contextWindow / 1024)}K` : '';
          card.innerHTML = `<div class="m-id"></div><div class="m-meta"></div>`;
          card.querySelector('.m-id').textContent = m.id || m.name || 'unknown';
          card.querySelector('.m-meta').textContent = [m.owned_by || '', ctx, m.pricingSummary || ''].filter(Boolean).join(' · ') || '可用';
          wrap.appendChild(card);
        });
      } catch (e) { showToast('拉取模型失败: ' + e.message, true); }
    });

    $('config-form').addEventListener('submit', saveConfigFromForm);
    $('btn-reload-config').addEventListener('click', loadConfigIntoForm);
    $('btn-refresh-engine').addEventListener('click', refreshEngine);

    $('btn-quit-app').addEventListener('click', async () => {
      if (!invoke) return;
      await invoke('quit_app');
    });
  }

  async function init() {
    bindEvents();
    renderClientPresets();
    await refreshBootstrap();
    await refreshNodeData();
    setInterval(async () => {
      await refreshBootstrap();
      await refreshNodeData();
    }, 5000);
  }

  init();
})();
