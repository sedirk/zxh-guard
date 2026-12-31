(function () {
  'use strict';

  const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke
    ? window.__TAURI__.core.invoke.bind(window.__TAURI__.core)
    : null;
  const H = window.ZxhUiHelpers;

  const TAB_META = {
    overview: {
      title: '概览与校园 VPN 守护',
      subtitle: '统一单会话 Rust VPN 守护 · 多账号智能轮询 · 实时定价查询 · 多客户端兼容',
    },
    pool: {
      title: '多账号号池与双开关端点',
      subtitle: '实时 /v1/me 算力余额 · 周期额度优先 · 按重置时间自动编排 · RPM 拥塞分流 · 顺序/并发端口映射',
    },
    models: {
      title: '模型查询、实时定价与多客户端接入',
      subtitle: '实时算力单价与分时峰谷提示 · 厂商/倍率筛选 · PI-Desktop / Codex / Antigravity / DSH 一键复制',
    },
    config: {
      title: '网关、安全防护与校园 VPN 设置',
      subtitle: '本地网关端口与限流 · 出站脱敏与 0-Token WAF 自学习 · 南航 VPN 凭据与 PAC 分流域名',
    },
    logs: {
      title: '实时守护指标、请求观测与运行日志',
      subtitle: '全链路连通性探测 · zju-connect SHA-256 引擎校验 · 最近转发请求与 Rust/Node 双端日志',
    },
  };

  const state = {
    bootstrap: null,
    nodeBaseUrl: 'http://127.0.0.1:41900',
    vpn: null,
    sidecar: null,
    gatewayStatus: null,
    configView: null,
    configLoaded: false,
    configLoading: false,
    quotaSnap: null,
    quotaLoading: false,
    apiPool: [],
    poolDirty: false,
    models: [],
    pricingSummary: null,
    modelsLoaded: false,
    modelsLoading: false,
    presets: null,
    activeClient: 'pi-desktop',
    activeTab: 'overview',
    engineLoaded: false,
  };

  const $ = (id) => document.getElementById(id);

  function makeLocalApiId() {
    return 'api_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  }

  function showToast(msg, isError) {
    const bar = $('toast-bar');
    if (!bar) return;
    bar.textContent = msg;
    bar.classList.remove('hidden', 'err', 'ok');
    bar.classList.add(isError ? 'err' : 'ok');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => bar.classList.add('hidden'), 4200);
  }

  function flashButtonCopied(btn) {
    if (!btn) return;
    if (!btn.classList.contains('copied')) {
      btn._origHtml = btn.innerHTML;
      if (btn.classList.contains('model-chip')) {
        const h = btn.offsetHeight;
        if (h > 0) btn.style.minHeight = h + 'px';
      }
    }
    btn.textContent = '✓ 已复制';
    btn.classList.add('copied');
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      if (typeof btn._origHtml === 'string') btn.innerHTML = btn._origHtml;
      btn.classList.remove('copied');
      if (btn.classList.contains('model-chip')) btn.style.minHeight = '';
    }, 1500);
  }

  async function copyText(text, label, btn) {
    const val = String(text || '').trim();
    if (!val) return;
    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(val);
        ok = true;
      } catch (_) { /* fallback below */ }
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (_) { /* ignore */ }
    }
    if (ok) {
      flashButtonCopied(btn);
      showToast('已复制：' + (label || val.slice(0, 40)));
    } else {
      showToast('复制失败，请手动选中复制', true);
    }
  }

  async function apiFetch(reqPath, options) {
    const url = state.nodeBaseUrl.replace(/\/+$/, '') + reqPath;
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options && options.headers ? options.headers : {}) },
      ...(options || {}),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
    if (!res.ok) {
      const errMsg = (data && Array.isArray(data.errors) && data.errors.length)
        ? data.errors.join('；')
        : (data && (typeof data.error === 'string' ? data.error : (data.error && data.error.message))) || ('HTTP ' + res.status);
      throw new Error(errMsg);
    }
    return data;
  }

  function hasSelectionInside(el) {
    if (!el || typeof window.getSelection !== 'function') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !String(sel)) return false;
    try {
      if (sel.anchorNode && el.contains(sel.anchorNode)) return true;
      if (sel.focusNode && el.contains(sel.focusNode)) return true;
      if (sel.rangeCount > 0 && typeof sel.getRangeAt(0).intersectsNode === 'function') {
        return sel.getRangeAt(0).intersectsNode(el);
      }
    } catch (_) { /* ignore */ }
    return false;
  }

  function setTextIfChanged(el, text, respectSelection) {
    if (!el) return;
    const next = String(text ?? '');
    if (el.textContent === next) return;
    if (respectSelection && hasSelectionInside(el)) return;
    el.textContent = next;
  }

  function applyBadge(el, text, level) {
    if (!el) return;
    setTextIfChanged(el, text, false);
    const cls = 'badge' + (level ? ' ' + level : '');
    if (el.className !== cls) el.className = cls;
  }

  function applyDot(el, level) {
    if (!el) return;
    el.className = 'dot' + (level ? ' ' + level : '');
  }

  function currentBaseGatewayPort() {
    const input = $('cfg-gateway-port');
    const n = input ? Number(input.value) : 0;
    if (Number.isFinite(n) && n >= 1024 && n <= 65535) return Math.round(n);
    if (state.configView && Number(state.configView.gatewayPort)) return Number(state.configView.gatewayPort);
    if (state.gatewayStatus && Number(state.gatewayStatus.configuredPort)) return Number(state.gatewayStatus.configuredPort);
    return 41900;
  }

  function isSeqEnabled() {
    return Boolean($('cfg-seq-enabled') && $('cfg-seq-enabled').checked);
  }

  function isConEnabled() {
    return Boolean($('cfg-con-enabled') && $('cfg-con-enabled').checked);
  }

  function currentEndpointMode() {
    const seq = isSeqEnabled();
    const con = isConEnabled();
    if (seq && con) return 'both';
    if (!seq && con) return 'multi';
    return 'single';
  }

  function isAutoPriorityEnabled() {
    return isSeqEnabled() && Boolean($('cfg-auto-priority') && $('cfg-auto-priority').checked);
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === 'tab-' + tabName);
    });
    const meta = TAB_META[tabName] || TAB_META.overview;
    if ($('page-title')) $('page-title').textContent = meta.title;
    if ($('page-subtitle')) $('page-subtitle').textContent = meta.subtitle;

    if ((tabName === 'pool' || tabName === 'config') && !state.configLoaded && !state.configLoading) {
      ensureInitialConfigLoaded(true);
    }
    if (tabName === 'models' && !state.modelsLoaded && !state.modelsLoading) {
      fetchModels(true);
    }
    if (tabName === 'logs' && !state.engineLoaded) {
      refreshEngineStatus(true);
    }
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
    setTextIfChanged($('sidebar-vpn-text'), '校园 VPN: ' + st, false);

    const httpBind = vpn.httpBind || (vpn.httpPort ? `127.0.0.1:${vpn.httpPort}` : '--');
    const socksBind = vpn.socksBind || (vpn.socksPort ? `127.0.0.1:${vpn.socksPort}` : '--');
    setTextIfChanged($('vpn-binds'), `HTTP ${httpBind} · SOCKS ${socksBind}`, true);
    setTextIfChanged($('vpn-pid'), vpn.pid ? String(vpn.pid) : '未运行', true);
    const reconnects = vpn.reconnectCount ?? vpn.reconnectAttempts ?? 0;
    const kicks = vpn.kickCount ?? (vpn.kicked ? 1 : 0);
    setTextIfChanged($('vpn-counters'), `${reconnects} / ${kicks}`, true);

    if (vpn.lastProbe) {
      const p = vpn.lastProbe;
      const code = p.httpStatus ?? p.statusCode ?? 200;
      setTextIfChanged($('vpn-probe-info'), p.ok
        ? `正常 (${p.latencyMs}ms · HTTP ${code})`
        : `异常 (${p.detail || 'probe failed'})`, true);
    } else {
      setTextIfChanged($('vpn-probe-info'), '尚未探活', true);
    }

    const alertBox = $('vpn-alert-box');
    if (st === 'kicked' || vpn.lastError) {
      alertBox.classList.remove('hidden');
      setTextIfChanged(alertBox, st === 'kicked'
        ? '检测到校园 VPN 异地登录 / 被踢下线，已自动暂停重连避免死循环；请确认无其他设备占用后点击「启动校园 VPN」。'
        : String(vpn.lastError), true);
    } else {
      alertBox.classList.add('hidden');
    }

    const proxy = vpn.systemProxy || {};
    const mode = proxy.mode || 'direct';
    applyBadge($('proxy-mode-badge'), mode, mode === 'direct' ? 'badge-info' : 'ok');
    setTextIfChanged($('proxy-owned-text'), proxy.ownedByCore ? '已由主核接管（退出自动还原）' : '未修改系统代理', true);
    document.querySelectorAll('#proxy-mode-group .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });

    if (vpn.pacUrl) setTextIfChanged($('pac-url-text'), vpn.pacUrl, true);
    setTextIfChanged($('rust-vpn-logs'), (vpn.recentLogs && vpn.recentLogs.length)
      ? vpn.recentLogs.join('\n')
      : '暂无 Rust VPN 日志', true);
  }

  function renderSidecar(sidecar) {
    state.sidecar = sidecar;
    if (!sidecar) return;
    if (sidecar.controlBaseUrl) {
      state.nodeBaseUrl = sidecar.controlBaseUrl;
    }
    const ok = Boolean(sidecar.running);
    const pPort = sidecar.primaryPort || 41900;
    applyBadge($('gw-state-badge'), ok ? 'running' : 'stopped', ok ? 'ok' : 'warn');
    applyDot($('sidebar-gw-dot'), ok ? 'ok' : 'warn');
    setTextIfChanged($('sidebar-gw-text'), ok ? `AI 网关 :${pPort}` : 'AI 网关未就绪', false);
    setTextIfChanged($('pill-port'), `网关 :${pPort}`, true);
    setTextIfChanged($('clients-base-url'), sidecar.controlBaseUrl || `http://127.0.0.1:${pPort}`, true);
    setTextIfChanged($('sidecar-logs'), (sidecar.recentLogs && sidecar.recentLogs.length)
      ? sidecar.recentLogs.join('\n')
      : (sidecar.lastError || '等待 Node 核心后端输出日志...'), true);
  }

  function renderQuotaAll() {
    H.renderOverviewQuotaBox($('quota-summary'), state.quotaSnap, state.quotaLoading);
    H.renderPoolQuotaStrip({
      totalEl: $('pool-quota-total'),
      barEl: $('pool-quota-bar'),
      fillEl: $('pool-quota-bar-fill'),
      subEl: $('pool-quota-sub'),
      updEl: $('pool-quota-updated'),
    }, state.quotaSnap, state.apiPool.length, state.quotaLoading);

    const listEl = $('api-pool-list');
    if (listEl) {
      listEl.querySelectorAll('.api-quota-line[data-quota-key-id]').forEach((lineEl) => {
        const keyId = lineEl.getAttribute('data-quota-key-id');
        const item = state.apiPool.find((x) => x && x.id === keyId);
        if (item) H.fillQuotaLine(lineEl, item, state.quotaSnap, state.quotaLoading);
      });
    }
    updateApiPoolRanks();
  }

  function updateApiPoolHint() {
    const total = state.apiPool.length;
    const enabledCount = state.apiPool.filter((x) => x && x.enabled !== false).length;
    const hint = $('pool-hint');
    if (hint) {
      hint.textContent = total === 0
        ? '尚未添加账号'
        : `共 ${total} 个 · 启用 ${enabledCount} 个${state.poolDirty ? '（未保存）' : ''}`;
    }
    const navBadge = $('nav-pool-badge');
    if (navBadge) {
      navBadge.textContent = total === enabledCount ? String(total) : `${enabledCount}/${total}`;
    }
  }

  function renderAutoOrderBanner(preview) {
    const banner = $('auto-order-banner');
    const previewEl = $('auto-order-preview');
    if (!banner || !previewEl) return;
    if (!isAutoPriorityEnabled() || state.apiPool.length === 0) {
      banner.classList.remove('open');
      previewEl.innerHTML = '';
      return;
    }
    banner.classList.add('open');
    previewEl.innerHTML = '';
    const ordered = preview && Array.isArray(preview.ordered) ? preview.ordered : [];
    if (ordered.length === 0) {
      const empty = document.createElement('span');
      empty.textContent = '当前没有已启用的账号，启用后将按周期重置时间自动编排。';
      previewEl.appendChild(empty);
      return;
    }
    const prefix = document.createElement('span');
    prefix.textContent = '生效顺序：';
    previewEl.appendChild(prefix);
    ordered.forEach((entry, i) => {
      if (i > 0) {
        const arrow = document.createElement('span');
        arrow.textContent = '→';
        arrow.style.color = '#64748b';
        previewEl.appendChild(arrow);
      }
      const chip = document.createElement('span');
      chip.className = 'auto-order-chip';
      const suffix = entry.countdown
        ? ` (${entry.countdown})`
        : (entry.state === 'wallet_only'
          ? ' (仅临时·兜底)'
          : (entry.state === 'exhausted' ? ' (耗尽)' : ' (原序兜底)'));
      chip.textContent = `#${entry.effectiveRank} ${entry.label}${suffix}`;
      chip.title = `自动顺位 #${entry.effectiveRank} · 已冻结手动顺位 #${entry.manualRank}`;
      previewEl.appendChild(chip);
    });
    if (!preview || !preview.hasAnyReset) {
      const note = document.createElement('span');
      note.className = 'auto-order-sub';
      note.textContent = '（点击「刷新全部额度」同步重置时间后自动排序，未同步前按冻结顺序兜底）';
      previewEl.appendChild(note);
    }
  }

  function updateApiPoolRanks() {
    const seqOn = isSeqEnabled();
    const conOn = isConEnabled();
    const autoMode = seqOn && isAutoPriorityEnabled();
    const basePort = currentBaseGatewayPort();

    const stratEl = $('cfg-quota-strategy');
    const rpmEl = $('cfg-rpm-overflow');
    const autoEl = $('cfg-auto-priority');
    if (stratEl) stratEl.disabled = !seqOn;
    if (rpmEl) rpmEl.disabled = !seqOn;
    if (autoEl) autoEl.disabled = !seqOn;

    const policyNote = $('multi-mode-policy-note');
    if (policyNote) {
      if (conOn && !seqOn) {
        policyNote.textContent = '🔒 当前仅开启「并发端点」（顺序主端口已关闭）：以下顺序池调度/自动优先级/RPM 分流暂不生效，每个并发端口严格锁定对应账号（不切号、不分流、独立限流）。';
        policyNote.classList.remove('hidden');
      } else if (conOn && seqOn) {
        policyNote.textContent = `ℹ️ 当前同时开启「顺序 + 并发」：以下策略对顺序主端口 (:${basePort}) 生效；并发槽位端口 (:${basePort + 1}+) 始终严格锁定对应账号、独立限流。`;
        policyNote.classList.remove('hidden');
      } else {
        policyNote.classList.add('hidden');
      }
    }

    const strategy = stratEl ? stratEl.value : 'daily_first';
    const preview = autoMode ? H.computeAutoPriorityPreview(state.apiPool, state.quotaSnap, strategy) : null;
    renderAutoOrderBanner(preview);

    const listEl = $('api-pool-list');
    if (!listEl) return;
    listEl.querySelectorAll('.api-rank-group[data-rank-key-id]').forEach((groupEl) => {
      const keyId = groupEl.getAttribute('data-rank-key-id');
      const manualRank = Number(groupEl.getAttribute('data-manual-rank')) || 1;
      const item = state.apiPool.find((x) => x && x.id === keyId);
      groupEl.innerHTML = '';

      const appendPortBadge = () => {
        if (!conOn) return;
        const mappedPort = basePort + manualRank;
        const portBadge = document.createElement('span');
        portBadge.className = 'api-rank slot-port';
        portBadge.textContent = mappedPort <= 65535 ? (':' + mappedPort) : '端口超限';
        portBadge.title = item && item.enabled === false
          ? `并发槽位端口 :${mappedPort}（当前账号已停用，保存后不监听此端口）`
          : `并发端点固定映射到 127.0.0.1:${mappedPort}（严格锁定此账号）`;
        groupEl.appendChild(portBadge);
      };

      if (!autoMode) {
        const rank = document.createElement('span');
        rank.className = 'api-rank';
        rank.textContent = '#' + manualRank;
        groupEl.appendChild(rank);
        appendPortBadge();
        return;
      }

      const effRank = preview && preview.rankById ? preview.rankById.get(keyId) : null;
      if (item && item.enabled !== false && Number.isFinite(effRank)) {
        const autoBadge = document.createElement('span');
        autoBadge.className = 'api-rank auto';
        autoBadge.textContent = '自动#' + effRank;
        autoBadge.title = '按周期重置时间自动编排后的生效优先级（作用于顺序端点）';
        groupEl.appendChild(autoBadge);
      } else {
        const offBadge = document.createElement('span');
        offBadge.className = 'api-rank frozen';
        offBadge.textContent = '停用';
        groupEl.appendChild(offBadge);
      }
      const frozenBadge = document.createElement('span');
      frozenBadge.className = 'api-rank frozen';
      frozenBadge.textContent = '原#' + manualRank;
      frozenBadge.title = '已冻结的手动顺序（关闭自动优先级后无损恢复）';
      groupEl.appendChild(frozenBadge);
      appendPortBadge();
    });

    listEl.querySelectorAll('button[data-move-dir]').forEach((btn) => {
      const idx = Number(btn.getAttribute('data-idx'));
      const dir = btn.getAttribute('data-move-dir');
      btn.disabled = autoMode || (dir === 'up' ? idx === 0 : idx === state.apiPool.length - 1);
      btn.title = autoMode
        ? '自动优先级模式已开启，手动顺序已冻结（关闭后可调整）'
        : (dir === 'up' ? '提高优先级' : '降低优先级');
    });
  }

  function updateEndpointPreview(force) {
    const seqOn = isSeqEnabled();
    const conOn = isConEnabled();
    const mode = currentEndpointMode();
    const basePort = currentBaseGatewayPort();
    const gw = state.gatewayStatus || {};
    const seqPort = Number(gw.primaryPort || gw.port) || basePort;

    setTextIfChanged($('seq-switch-title'), `顺序端点（主端口 :${basePort}）`, false);
    setTextIfChanged($('con-switch-title'), `并发端点（槽位端口 :${basePort + 1}+）`, false);
    setTextIfChanged($('seq-endpoint-url'), `http://127.0.0.1:${seqPort}/v1`, true);

    const badge = $('pool-mode-badge');
    if (badge) {
      if (mode === 'both') applyBadge(badge, `顺序+并发 (:${seqPort} & :${basePort + 1}+)`, 'badge-info');
      else if (mode === 'multi') applyBadge(badge, `仅并发 (:${basePort + 1}+)`, 'badge-info');
      else applyBadge(badge, `顺序端点 (:${seqPort})`, 'ok');
    }

    const singleBox = $('single-endpoint-box');
    const multiBox = $('multi-endpoint-box');
    if (singleBox) singleBox.classList.toggle('hidden', !seqOn);
    if (multiBox) multiBox.classList.toggle('hidden', !conOn);
    if (!conOn) return;

    const headerEl = $('multi-endpoint-header');
    if (headerEl) {
      setTextIfChanged(headerEl, seqOn
        ? `并发端点（与顺序主端口 :${seqPort} 同时开启）：以下按账号顺序固定映射（严格锁定账号、不切号、独立限流）：`
        : `并发端点（顺序主端口 :${basePort} 已关闭）：以下按账号顺序固定映射（严格锁定账号、不切号、独立限流）：`, true);
    }

    const listEl = $('multi-endpoint-list');
    if (!listEl) return;
    const liveEndpoints = Array.isArray(gw.endpoints) ? gw.endpoints : [];
    const liveBySlot = new Map(liveEndpoints.filter((x) => x && x.mode === 'multi').map((x) => [x.slotIndex, x]));
    const sig = JSON.stringify({
      basePort,
      items: state.apiPool.map((item, index) => {
        const mappedPort = basePort + index + 1;
        const live = liveBySlot.get(index);
        return {
          id: item.id,
          label: (item.label || '').trim(),
          disabled: item.enabled === false,
          hasKey: Boolean(item.hasKey || (item.pendingApiKey && item.pendingApiKey.trim())),
          mappedPort,
          isLiveMatch: Boolean(live && live.listening && live.port === mappedPort && live.id === item.id),
          liveErr: live && live.error ? String(live.error) : '',
        };
      }),
    });
    if (!force && (listEl._lastRenderSig === sig || hasSelectionInside(listEl))) {
      return;
    }
    listEl._lastRenderSig = sig;
    listEl.innerHTML = '';
    if (state.apiPool.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'field-hint';
      empty.textContent = `暂无账号槽位：请先添加后端 API Key，将自动固定映射为 :${basePort + 1}、:${basePort + 2} …`;
      listEl.appendChild(empty);
      return;
    }

    state.apiPool.forEach((item, index) => {
      const slotNum = index + 1;
      const mappedPort = basePort + slotNum;
      const epUrl = `http://127.0.0.1:${mappedPort}/v1`;
      const live = liveBySlot.get(index);
      const isLiveMatch = Boolean(live && live.listening && live.port === mappedPort && live.id === item.id);
      const disabled = item.enabled === false;
      const hasKey = Boolean(item.hasKey || (item.pendingApiKey && item.pendingApiKey.trim()));
      const row = document.createElement('div');
      row.className = 'multi-ep-row' + (disabled ? ' disabled' : '');

      const left = document.createElement('div');
      left.className = 'multi-ep-left';
      const slotBadge = document.createElement('span');
      slotBadge.className = 'api-rank slot-port';
      slotBadge.textContent = `#${slotNum} :${mappedPort}`;
      left.appendChild(slotBadge);

      const nameSpan = document.createElement('span');
      nameSpan.textContent = (item.label || '').trim() || ('账号 #' + slotNum);
      left.appendChild(nameSpan);

      const urlSpan = document.createElement('span');
      urlSpan.className = 'multi-ep-url';
      urlSpan.textContent = mappedPort <= 65535 ? epUrl : '端口超出 65535';
      left.appendChild(urlSpan);

      const stBadge = document.createElement('span');
      applyBadge(
        stBadge,
        isLiveMatch ? '监听中' : (disabled ? '已停用' : (!hasKey ? '缺 Key' : (live && live.error ? live.error : '保存后生效'))),
        isLiveMatch ? 'ok' : (disabled || !hasKey ? 'warn' : 'badge-info'),
      );
      left.appendChild(stBadge);
      row.appendChild(left);

      const ops = document.createElement('div');
      ops.className = 'multi-ep-ops';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-xs';
      copyBtn.textContent = '复制端点';
      copyBtn.disabled = mappedPort > 65535;
      copyBtn.addEventListener('click', () => copyText(epUrl, `账号 #${slotNum} 端点`, copyBtn));
      ops.appendChild(copyBtn);

      const guideBtn = document.createElement('button');
      guideBtn.type = 'button';
      guideBtn.className = 'btn btn-ghost btn-xs';
      guideBtn.textContent = '复制说明';
      guideBtn.disabled = mappedPort > 65535;
      guideBtn.addEventListener('click', () => copyProviderGuide(mappedPort, guideBtn));
      ops.appendChild(guideBtn);

      row.appendChild(ops);
      listEl.appendChild(row);
    });
  }

  function renderApiPool() {
    const listEl = $('api-pool-list');
    if (!listEl) return;
    const autoMode = isAutoPriorityEnabled();
    listEl.innerHTML = '';

    if (state.apiPool.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'api-empty';
      empty.textContent = '暂无后端 API Key，请在下方粘贴智小航 API Key 后点击「+ 添加账号」。';
      listEl.appendChild(empty);
      updateApiPoolHint();
      renderQuotaAll();
      updateEndpointPreview();
      return;
    }

    state.apiPool.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'api-row' + (item.enabled === false ? ' disabled' : '');

      const mainRow = document.createElement('div');
      mainRow.className = 'api-row-main';

      const rankGroup = document.createElement('span');
      rankGroup.className = 'api-rank-group';
      rankGroup.setAttribute('data-rank-key-id', item.id);
      rankGroup.setAttribute('data-manual-rank', String(index + 1));
      mainRow.appendChild(rankGroup);

      const labelInput = document.createElement('input');
      labelInput.type = 'text';
      labelInput.className = 'api-label-input';
      labelInput.maxLength = 60;
      labelInput.placeholder = '备注 #' + (index + 1);
      labelInput.value = item.label || '';
      labelInput.addEventListener('input', () => {
        item.label = labelInput.value;
        state.poolDirty = true;
        updateApiPoolHint();
        updateApiPoolRanks();
        updateEndpointPreview();
      });
      mainRow.appendChild(labelInput);

      const keyInput = document.createElement('input');
      keyInput.type = 'password';
      keyInput.className = 'api-key-input';
      keyInput.value = item.pendingApiKey || '';
      keyInput.placeholder = item.hasKey
        ? `已保存 ${item.maskedKey || '••••'}（留空不变）`
        : '必填：粘贴新的 API Key (sk-...)';
      keyInput.addEventListener('input', () => {
        item.pendingApiKey = keyInput.value;
        state.poolDirty = true;
        updateApiPoolHint();
        updateEndpointPreview();
      });
      mainRow.appendChild(keyInput);

      const ops = document.createElement('div');
      ops.className = 'api-ops';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'btn btn-ghost btn-xs';
      upBtn.textContent = '↑';
      upBtn.setAttribute('data-move-dir', 'up');
      upBtn.setAttribute('data-idx', String(index));
      upBtn.disabled = autoMode || index === 0;
      upBtn.addEventListener('click', () => {
        if (isAutoPriorityEnabled() || index <= 0) return;
        const tmp = state.apiPool[index - 1];
        state.apiPool[index - 1] = state.apiPool[index];
        state.apiPool[index] = tmp;
        state.poolDirty = true;
        renderApiPool();
      });
      ops.appendChild(upBtn);

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'btn btn-ghost btn-xs';
      downBtn.textContent = '↓';
      downBtn.setAttribute('data-move-dir', 'down');
      downBtn.setAttribute('data-idx', String(index));
      downBtn.disabled = autoMode || index === state.apiPool.length - 1;
      downBtn.addEventListener('click', () => {
        if (isAutoPriorityEnabled() || index >= state.apiPool.length - 1) return;
        const tmp = state.apiPool[index + 1];
        state.apiPool[index + 1] = state.apiPool[index];
        state.apiPool[index] = tmp;
        state.poolDirty = true;
        renderApiPool();
      });
      ops.appendChild(downBtn);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-ghost btn-xs';
      toggleBtn.textContent = item.enabled === false ? '已停用' : '启用';
      toggleBtn.addEventListener('click', () => {
        item.enabled = item.enabled === false;
        state.poolDirty = true;
        renderApiPool();
      });
      ops.appendChild(toggleBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-outline btn-xs';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        state.apiPool.splice(index, 1);
        state.poolDirty = true;
        renderApiPool();
      });
      ops.appendChild(delBtn);

      mainRow.appendChild(ops);
      row.appendChild(mainRow);

      const quotaLine = document.createElement('div');
      quotaLine.className = 'api-quota-line';
      quotaLine.setAttribute('data-quota-key-id', item.id);
      H.fillQuotaLine(quotaLine, item, state.quotaSnap, state.quotaLoading);
      row.appendChild(quotaLine);

      listEl.appendChild(row);
    });

    updateApiPoolHint();
    renderQuotaAll();
    updateEndpointPreview();
  }

  function absorbNewApiInputs(requireNonEmpty) {
    const labelEl = $('new-api-label');
    const keyEl = $('new-api-key');
    if (!keyEl) return false;
    const rawKey = keyEl.value.trim();
    const rawLabel = labelEl ? labelEl.value.trim().slice(0, 60) : '';
    if (!rawKey) {
      if (requireNonEmpty) showToast('请先粘贴新的智小航 API Key', true);
      return false;
    }
    state.apiPool.push({
      id: makeLocalApiId(),
      label: rawLabel,
      maskedKey: '',
      hasKey: false,
      enabled: true,
      pendingApiKey: rawKey,
    });
    keyEl.value = '';
    if (labelEl) labelEl.value = '';
    state.poolDirty = true;
    renderApiPool();
    return true;
  }

  function syncPoolFromConfig(cfg) {
    const list = Array.isArray(cfg && cfg.apiKeys) ? cfg.apiKeys : [];
    state.apiPool = list.map((item, idx) => ({
      id: item.id || ('api_' + (idx + 1)),
      label: item.label || '',
      maskedKey: item.maskedKey || '',
      hasKey: Boolean(item.hasKey),
      enabled: item.enabled !== false,
      pendingApiKey: '',
    }));
    if ($('cfg-quota-strategy')) {
      $('cfg-quota-strategy').value = cfg.quotaStrategy === 'priority' ? 'priority' : 'daily_first';
    }
    if ($('cfg-rpm-overflow')) $('cfg-rpm-overflow').checked = Boolean(cfg.rpmOverflowEnabled);
    if ($('cfg-auto-priority')) $('cfg-auto-priority').checked = Boolean(cfg.autoPriorityByReset);
    if ($('cfg-seq-enabled')) {
      $('cfg-seq-enabled').checked = cfg.sequentialEndpointEnabled !== undefined
        ? Boolean(cfg.sequentialEndpointEnabled)
        : (cfg.endpointMode !== 'multi');
    }
    if ($('cfg-con-enabled')) {
      $('cfg-con-enabled').checked = cfg.concurrentEndpointEnabled !== undefined
        ? Boolean(cfg.concurrentEndpointEnabled)
        : (cfg.endpointMode === 'multi' || cfg.endpointMode === 'both');
    }
    state.poolDirty = false;
    renderApiPool();
  }

  async function copyProviderGuide(port, btn) {
    const q = port ? ('?port=' + encodeURIComponent(String(port))) : '';
    try {
      const res = await apiFetch('/api/v2/provider-config' + q);
      const txt = (res && res.text) ? res.text : `http://127.0.0.1:${port || currentBaseGatewayPort()}/v1`;
      await copyText(txt, '兼容服务配置说明', btn);
    } catch (_) {
      const fallback = `http://127.0.0.1:${port || currentBaseGatewayPort()}/v1`;
      await copyText(fallback, 'API 端点', btn);
    }
  }

  async function copyAllEndpoints(btn) {
    const lines = [];
    const basePort = currentBaseGatewayPort();
    const gw = state.gatewayStatus || {};
    const seqPort = Number(gw.primaryPort || gw.port) || basePort;
    if (isSeqEnabled()) {
      lines.push(`顺序端点（多号轮询池）: http://127.0.0.1:${seqPort}/v1`);
    }
    if (isConEnabled()) {
      state.apiPool.forEach((item, idx) => {
        const p = basePort + idx + 1;
        if (p > 65535) return;
        const name = (item.label || '').trim() || ('账号 #' + (idx + 1));
        const tag = item.enabled === false ? ' [已停用]' : '';
        lines.push(`并发槽位 #${idx + 1} (${name}${tag}): http://127.0.0.1:${p}/v1`);
      });
    }
    if (!lines.length) {
      showToast('当前没有可复制的端点', true);
      return;
    }
    await copyText(lines.join('\n'), '全部端点映射表', btn);
  }

  async function savePoolConfig() {
    if (!state.configLoaded) {
      const ok = await loadConfigIntoForm(true, { quiet: false });
      if (ok) {
        showToast('已同步现有配置，请确认号池内容后再次点击保存');
      } else {
        showToast('后端配置尚未加载完成，请稍候待 AI 网关就绪后再保存', true);
      }
      return;
    }
    absorbNewApiInputs(false);
    const seqOn = isSeqEnabled();
    const conOn = isConEnabled();
    if (!seqOn && !conOn) {
      showToast('至少需要开启一个端点（「顺序」与「并发」不能同时关闭）', true);
      return;
    }
    const apiKeysPayload = [];
    for (let i = 0; i < state.apiPool.length; i += 1) {
      const item = state.apiPool[i];
      const pending = (item.pendingApiKey || '').trim();
      if (!item.hasKey && !pending) {
        showToast(`第 ${i + 1} 个账号缺少 API Key，请粘贴后再保存`, true);
        return;
      }
      const entry = {
        id: item.id,
        label: (item.label || '').trim().slice(0, 60),
        enabled: item.enabled !== false,
      };
      if (pending) entry.apiKey = pending;
      apiKeysPayload.push(entry);
    }

    const btn = $('btn-save-pool');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch('/api/v2/config', {
        method: 'PUT',
        body: JSON.stringify({
          apiKeys: apiKeysPayload,
          quotaStrategy: $('cfg-quota-strategy') ? $('cfg-quota-strategy').value : 'daily_first',
          rpmOverflowEnabled: Boolean($('cfg-rpm-overflow') && $('cfg-rpm-overflow').checked),
          autoPriorityByReset: Boolean($('cfg-auto-priority') && $('cfg-auto-priority').checked),
          sequentialEndpointEnabled: seqOn,
          concurrentEndpointEnabled: conOn,
        }),
      });
      state.poolDirty = false;
      const note = res && res.listenersReconciled
        ? '号池与端点开关已热协调生效（隧道未中断）'
        : (res && res.scheduledRestart ? '配置已保存，本地网关正在重启生效…' : '号池与轮询策略已保存并热生效');
      showToast(note);
      if ($('pool-save-hint')) $('pool-save-hint').textContent = note;
      if (res && res.scheduledRestart) {
        await new Promise((r) => setTimeout(r, 1200));
      }
      await loadConfigIntoForm(true);
      await refreshNodeData();
      await fetchQuota(true, true);
    } catch (e) {
      showToast('保存号池失败：' + e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function syncModelsPortSelect(endpoints) {
    const sel = $('models-port-select');
    if (!sel) return;
    const list = Array.isArray(endpoints) ? endpoints.filter((e) => e && e.listening && e.port) : [];
    const sig = JSON.stringify(list.map((ep) => ({
      port: ep.port,
      mode: ep.mode,
      slotNumber: ep.slotNumber,
      slotIndex: ep.slotIndex,
      label: ep.label || '',
    })));
    if (sel._lastRenderSig === sig) return;
    sel._lastRenderSig = sig;
    const prev = sel.value;
    sel.innerHTML = '<option value="">默认主端口</option>';
    list.forEach((ep) => {
      const opt = document.createElement('option');
      opt.value = String(ep.port);
      opt.textContent = ep.mode === 'multi'
        ? `:${ep.port} · 槽位 #${ep.slotNumber || (ep.slotIndex + 1)}${ep.label ? ' (' + ep.label + ')' : ''}`
        : `:${ep.port} · 顺序主端口`;
      sel.appendChild(opt);
    });
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  function renderGatewayStatus(st) {
    state.gatewayStatus = st;
    if (!st) return;
    const running = Boolean(st.running);
    const mode = st.endpointMode || 'single';
    const modeLabel = mode === 'both' ? '顺序+并发' : (mode === 'multi' ? '仅并发' : '顺序端点');
    const ports = Array.isArray(st.ports) && st.ports.length ? st.ports : (st.port ? [st.port] : []);
    const portsText = ports.length ? ports.map((p) => ':' + p).join(', ') : '--';

    setTextIfChanged($('pill-port'), `网关 ${ports[0] ? (':' + ports[0]) : '--'}`, true);
    setTextIfChanged($('pill-mode'), `模式 ${modeLabel}`, true);
    setTextIfChanged($('gw-ports'), portsText, true);

    const routeKind = st.lastRoute || (st.route && st.route.kind) || (st.directFirst === false ? '强制 VPN' : '直连优先');
    setTextIfChanged($('gw-route'), `${routeKind} · ${modeLabel}`, true);

    const ap = st.apiPool || st.pool || {};
    const activeCnt = ap.active ?? ap.healthy ?? 0;
    const totalCnt = ap.total ?? 0;
    const stratLabel = ap.strategy === 'priority' ? '严格顺序' : '周期优先';
    const extras = [];
    if (ap.autoPriorityByResetEffective) extras.push('自动编排');
    if (ap.overflowOnRpmEffective) extras.push('RPM分流');
    setTextIfChanged($('gw-pool'), `${activeCnt} / ${totalCnt}（${stratLabel}${extras.length ? ' · ' + extras.join(' · ') : ''}）`, true);

    const c = st.counters || {};
    setTextIfChanged($('gw-counters'), `请求 ${c.requests || 0} · 切号 ${c.apiKeyFailovers || 0} · 重试 ${c.retries429 || 0} · 空流429 ${c.emptyStream429 || 0}`, true);

    if ($('cfg-waf-summary')) {
      const san = st.sanitize || {};
      const learned = Array.isArray(san.wafLearnedRules) ? san.wafLearnedRules : [];
      const count = Number(san.wafLearnedCount || learned.length || 0);
      const preview = learned.slice(0, 5).map((r) => r && r.pattern).filter(Boolean).join('、');
      const recCount = Number(c.wafAutoRecovered || 0);
      setTextIfChanged($('cfg-waf-summary'), `已自动学习 ${count} 条规则`
        + (recCount > 0 ? ` · 已自愈 ${recCount} 次` : '')
        + (preview ? `（最近：${preview}${count > 5 ? '…' : ''}）` : ''), true);
    }

    H.renderTunWarning($('tun-warning-box'), st.tunInterfaces);
    setTextIfChanged($('m-requests'), String(c.requests || 0), false);
    setTextIfChanged($('m-pool-ops'), `${c.apiKeyFailovers || 0} / ${c.rpmOverflows || 0}`, false);
    setTextIfChanged($('m-retries'), `${c.retries429 || 0} / ${c.emptyStreamRetries || 0}`, false);
    setTextIfChanged($('m-guard-ops'), `${c.responsesBridged || 0} / ${c.wafAutoRecovered || 0}`, false);

    const bridgeLine = $('diag-bridge-line');
    if (bridgeLine) {
      const pb = st.protocolBridge || {};
      const bridgedList = Array.isArray(pb.bridgedModels) ? pb.bridgedModels.map((m) => m && m.id).filter(Boolean) : [];
      if ((c.responsesBridged || 0) > 0 || bridgedList.length > 0) {
        const fb = c.responsesFallbacks || 0;
        const modelsText = bridgedList.length ? bridgedList.join('、') : (pb.lastBridge && pb.lastBridge.model ? pb.lastBridge.model : '未知模型');
        setTextIfChanged(bridgeLine, `协议兼容桥接已生效：${modelsText} 已自动通过 Responses → Chat 桥接转发 ${c.responsesBridged || 0} 次${fb > 0 ? `（含 ${fb} 次 404 自动回退）` : ''}。`, true);
        bridgeLine.classList.remove('hidden');
      } else {
        bridgeLine.classList.add('hidden');
      }
    }

    const nicLine = $('diag-nic-line');
    if (nicLine) {
      const nicText = st.vpnInterface
        ? `检测到官方 Sangfor 网卡：${st.vpnInterface.name} (${st.vpnInterface.address})`
        : '未检测到官方 EasyConnect 网卡（直连不可用时自动走统一 Rust VPN 隧道）';
      const errText = st.lastError ? ` · 最近异常：${String(st.lastError).slice(0, 120)}` : '';
      setTextIfChanged(nicLine, running ? (nicText + errText) : 'AI 网关当前未运行', true);
    }

    H.renderRecentRequests($('recent-req-list'), st.recentRequests);
    syncModelsPortSelect(st.endpoints);

    if (st.quota) {
      state.quotaSnap = { running, ...st.quota };
      renderQuotaAll();
    }
    updateEndpointPreview();
  }

  async function fetchQuota(force, quiet) {
    if (state.quotaLoading) return;
    state.quotaLoading = true;
    const b1 = $('btn-quota-refresh');
    const b2 = $('btn-pool-quota-refresh');
    if (b1) b1.disabled = true;
    if (b2) { b2.disabled = true; b2.textContent = '刷新中…'; }
    renderQuotaAll();
    try {
      const data = force
        ? await apiFetch('/api/v2/quota/refresh', { method: 'POST', body: JSON.stringify({ includeDisabled: true }) })
        : await apiFetch('/api/v2/quota?all=1');
      state.quotaSnap = data;
      renderQuotaAll();
      if (!quiet) {
        const s = (data && data.summary) || {};
        showToast(`算力额度已刷新：总余量 ${H.formatPoints(s.totalRemainingPoints || 0)} 算力值`);
      }
    } catch (e) {
      if (!quiet) showToast('刷新额度失败：' + e.message, true);
    } finally {
      state.quotaLoading = false;
      if (b1) b1.disabled = false;
      if (b2) { b2.disabled = false; b2.textContent = '刷新全部额度'; }
      renderQuotaAll();
    }
  }

  function syncPresetModelBadges(models) {
    const container = $('preset-model-chips');
    if (!container || !Array.isArray(models)) return;
    const byId = new Map();
    models.forEach((m) => { if (m && m.id) byId.set(m.id, m); });
    container.querySelectorAll('.copy-model-btn').forEach((btn) => {
      const id = btn.getAttribute('data-model');
      const matched = id ? byId.get(id) : null;
      if (!matched || !matched.pricing) return;
      btn.title = H.buildModelPricingTooltip(matched);
      const oldTag = btn.querySelector('[data-price-tag]');
      const nextTag = H.createModelPriceTag(matched.pricing);
      if (nextTag) {
        if (oldTag) oldTag.replaceWith(nextTag);
        else btn.appendChild(nextTag);
      }
      const oldInline = btn.querySelector('[data-price-inline]');
      const nextInline = H.createModelInlinePrice(matched.pricing);
      if (nextInline) {
        if (oldInline) oldInline.replaceWith(nextInline);
        else btn.appendChild(nextInline);
      } else if (oldInline) {
        oldInline.remove();
      }
      if (!btn.classList.contains('copied')) {
        btn._origHtml = btn.innerHTML;
      }
    });
  }

  function populateVendorFilter(models) {
    const sel = $('models-filter-vendor');
    if (!sel) return;
    const prev = sel.value || 'all';
    const vendors = Array.from(new Set((models || []).map((m) => (m.vendor || m.owned_by || '').trim()).filter(Boolean))).sort();
    sel.innerHTML = '<option value="all">全部厂商</option>';
    vendors.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = v;
      sel.appendChild(opt);
    });
    sel.value = vendors.includes(prev) ? prev : 'all';
  }

  function renderFilteredModels() {
    const listEl = $('models-list');
    if (!listEl) return;
    const q = ($('models-search') ? $('models-search').value : '').trim().toLowerCase();
    const vendor = $('models-filter-vendor') ? $('models-filter-vendor').value : 'all';
    const tier = $('models-filter-tier') ? $('models-filter-tier').value : 'all';

    const filtered = state.models.filter((m) => {
      if (vendor !== 'all') {
        const mv = (m.vendor || m.owned_by || '').trim();
        if (mv !== vendor) return false;
      }
      const p = m.pricing || {};
      if (tier === 'free') {
        if (!(p.isFree || (!p.isScheduled && !p.isSurcharge))) return false;
      } else if (tier === 'scheduled') {
        if (!p.isScheduled) return false;
      } else if (tier === 'surcharge') {
        if (!(p.isSurcharge || p.tone === 'bad' || p.tone === 'warn')) return false;
      }
      if (q) {
        const hay = `${m.id || ''} ${m.displayName || ''} ${m.vendor || ''} ${m.owned_by || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    listEl.innerHTML = '';
    if (!state.modelsLoaded) {
      listEl.textContent = '尚未拉取模型列表；点击右上角「拉取 /v1/models」即可查询实时模型与定价。';
      return;
    }
    if (filtered.length === 0) {
      listEl.textContent = '当前筛选条件下没有匹配的模型。';
      return;
    }

    filtered.forEach((m) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'model-chip';
      card.title = H.buildModelPricingTooltip(m);

      const head = document.createElement('div');
      head.className = 'm-head';
      const idSpan = document.createElement('span');
      idSpan.className = 'm-id';
      idSpan.textContent = m.id;
      head.appendChild(idSpan);
      const tag = H.createModelPriceTag(m.pricing);
      if (tag) head.appendChild(tag);
      card.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'm-meta';
      const metaParts = [];
      if (m.displayName && m.displayName !== m.id) metaParts.push(m.displayName);
      if (m.vendor || m.owned_by) metaParts.push(m.vendor || m.owned_by);
      if (m.contextWindow >= 1000) metaParts.push(Math.round(m.contextWindow / 1000) + 'K 上下文');
      meta.textContent = metaParts.join(' · ') || '点击复制模型 ID';
      card.appendChild(meta);

      const priceInfo = H.formatModelPriceSub(m.pricing);
      const priceEl = document.createElement('div');
      priceEl.className = 'm-price' + (priceInfo.cls ? (' ' + priceInfo.cls) : '');
      priceEl.textContent = priceInfo.text;
      card.appendChild(priceEl);

      card.addEventListener('click', () => copyText(m.id, '模型 ID: ' + m.id, card));
      listEl.appendChild(card);
    });

    if ($('models-meta')) {
      $('models-meta').textContent = `✓ 显示 ${filtered.length} / ${state.models.length} 个实时可用模型（点击卡片复制模型 ID；1 元 = 100 算力值，悬停查看 ¥/M 与峰谷详情）`;
    }
  }

  async function fetchModels(quiet) {
    if (state.modelsLoading) return;
    const btn = $('btn-load-models');
    const portVal = $('models-port-select') ? $('models-port-select').value : '';
    state.modelsLoading = true;
    if (btn) { btn.disabled = true; btn.textContent = '拉取中…'; }
    if ($('models-meta')) $('models-meta').textContent = '正在通过本地守护网关拉取 /v1/models（校外首次拉取可能需数秒建立 VPN 隧道）…';
    try {
      const q = portVal ? ('?port=' + encodeURIComponent(portVal)) : '';
      const data = await apiFetch('/api/v2/models' + q);
      state.models = Array.isArray(data.models) ? data.models : [];
      state.pricingSummary = data.pricingSummary || null;
      state.modelsLoaded = true;
      if ($('nav-models-badge')) $('nav-models-badge').textContent = String(state.models.length);
      H.renderModelsPricingNotice($('models-pricing-notice'), state.pricingSummary);
      syncPresetModelBadges(state.models);
      populateVendorFilter(state.models);
      renderFilteredModels();
      if (!quiet) showToast(`已拉取 ${state.models.length} 个实时模型与定价`);
    } catch (e) {
      if ($('models-meta')) $('models-meta').textContent = '拉取失败：' + e.message;
      if (!quiet) showToast('拉取模型失败：' + e.message, true);
    } finally {
      state.modelsLoading = false;
      if (btn) { btn.disabled = false; btn.textContent = '拉取 /v1/models（含实时单价 / 峰谷倍率）'; }
    }
  }

  function renderClientPresets(force) {
    const map = state.presets || H.buildFallbackPresets(state.nodeBaseUrl);
    const item = map[state.activeClient] || Object.values(map)[0];
    const container = $('client-preset-view');
    if (!container) return;
    const sig = JSON.stringify({
      activeClient: state.activeClient,
      title: item ? item.title : '',
      summary: item ? (item.summary || '') : '',
      blocks: item && Array.isArray(item.blocks)
        ? item.blocks.map((b) => ({ label: b.label, code: b.code }))
        : [],
    });
    if (!force && (container._lastRenderSig === sig || hasSelectionInside(container))) {
      return;
    }
    container._lastRenderSig = sig;
    container.innerHTML = '';
    if (!item) return;

    const head = document.createElement('p');
    head.className = 'desc';
    head.textContent = `${item.title} — ${item.summary || ''}`;
    container.appendChild(head);

    (item.blocks || []).forEach((b) => {
      const block = document.createElement('div');
      block.className = 'preset-block';
      const top = document.createElement('div');
      top.className = 'preset-block-head';
      const title = document.createElement('strong');
      title.textContent = b.label;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-xs';
      copyBtn.textContent = '复制配置';
      copyBtn.addEventListener('click', () => copyText(b.code, b.label, copyBtn));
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

  async function loadConfigIntoForm(forcePoolSync, opts) {
    const quiet = Boolean(opts && opts.quiet);
    if (state.configLoading) return false;
    state.configLoading = true;
    try {
      const cfg = await apiFetch('/api/v2/config');
      state.configView = cfg;
      state.configLoaded = true;
      if ($('cfg-base-url')) $('cfg-base-url').value = cfg.baseUrl || 'https://token.nuaa.edu.cn/v1';
      if ($('cfg-gateway-port')) $('cfg-gateway-port').value = cfg.gatewayPort || 41900;
      if ($('cfg-rpm')) $('cfg-rpm').value = cfg.rpm || 28;
      if ($('cfg-outbound-keywords')) $('cfg-outbound-keywords').value = cfg.outboundKeywords || '';
      if ($('cfg-max-input-tokens')) $('cfg-max-input-tokens').value = cfg.maxInputTokens || 0;
      if ($('cfg-waf-autolearn')) $('cfg-waf-autolearn').checked = cfg.wafAutoLearn !== false;

      const tun = cfg.tunnel || {};
      if ($('cfg-tunnel-enabled')) $('cfg-tunnel-enabled').checked = (tun.enabled !== undefined ? tun.enabled : cfg.tunnelEnabled) !== false;
      if ($('cfg-direct-first')) $('cfg-direct-first').checked = (tun.directFirst !== undefined ? tun.directFirst : cfg.directFirst) !== false;
      if ($('cfg-vpn-server')) $('cfg-vpn-server').value = tun.server || cfg.tunnelServer || 'v.nuaa.edu.cn';
      if ($('cfg-vpn-port')) $('cfg-vpn-port').value = tun.port || cfg.tunnelPort || 443;
      if ($('cfg-vpn-username')) $('cfg-vpn-username').value = tun.username || tun.studentId || cfg.studentId || '';
      if ($('cfg-vpn-password')) $('cfg-vpn-password').value = '';
      if ($('cfg-password-hint')) {
        $('cfg-password-hint').textContent = (cfg.hasPassword || tun.hasPassword)
          ? '✓ 已保存校园统一身份认证密码（留空保持不变）'
          : '尚未设置校园网密码（校外环境启用 VPN 时需填写）';
      }
      if ($('cfg-vpn-http')) $('cfg-vpn-http').value = tun.httpBind || cfg.httpBind || '127.0.0.1:11081';
      if ($('cfg-vpn-socks')) $('cfg-vpn-socks').value = tun.socksBind || cfg.socksBind || '127.0.0.1:11080';
      if ($('cfg-idle-minutes')) $('cfg-idle-minutes').value = cfg.idleMinutes || 20;
      if ($('cfg-start-seconds')) $('cfg-start-seconds').value = cfg.startSeconds || 25;

      const domains = Array.isArray(cfg.campusDomains)
        ? cfg.campusDomains
        : ((cfg.campusClient && Array.isArray(cfg.campusClient.domains)) ? cfg.campusClient.domains : ['nuaa.edu.cn']);
      if ($('cfg-extra-domains')) $('cfg-extra-domains').value = domains.join('\n');
      if ($('cfg-file-path')) $('cfg-file-path').textContent = cfg.file ? ('配置文件: ' + cfg.file) : '';

      if (forcePoolSync || !state.poolDirty) {
        syncPoolFromConfig(cfg);
      }
      return true;
    } catch (e) {
      if (!quiet) showToast('读取配置失败：' + e.message, true);
      return false;
    } finally {
      state.configLoading = false;
    }
  }

  async function ensureInitialConfigLoaded(quiet) {
    if (state.configLoaded) return true;
    const ok = await loadConfigIntoForm(true, { quiet: Boolean(quiet) });
    if (ok && !state.quotaSnap && !state.quotaLoading && state.apiPool.length > 0) {
      fetchQuota(false, true);
    }
    return ok;
  }

  async function saveGatewayConfig(ev) {
    ev.preventDefault();
    if (!state.configLoaded) {
      const ok = await loadConfigIntoForm(true, { quiet: false });
      if (ok) {
        showToast('已同步现有配置，请核对表单后再次点击保存');
      } else {
        showToast('后端配置尚未加载完成，请稍候待 AI 网关就绪后再保存', true);
      }
      return;
    }
    const campusDomains = ($('cfg-extra-domains') ? $('cfg-extra-domains').value : '')
      .split(/[\r\n,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const patch = {
      baseUrl: $('cfg-base-url').value.trim(),
      gatewayPort: Number($('cfg-gateway-port').value) || 41900,
      rpm: Number($('cfg-rpm').value) || 28,
      outboundKeywords: $('cfg-outbound-keywords').value,
      maxInputTokens: $('cfg-max-input-tokens').value,
      wafAutoLearn: Boolean($('cfg-waf-autolearn').checked),
      tunnelEnabled: Boolean($('cfg-tunnel-enabled').checked),
      directFirst: Boolean($('cfg-direct-first').checked),
      tunnelServer: $('cfg-vpn-server').value.trim() || 'v.nuaa.edu.cn',
      tunnelPort: Number($('cfg-vpn-port').value) || 443,
      studentId: $('cfg-vpn-username').value.trim(),
      httpBind: $('cfg-vpn-http').value.trim() || '127.0.0.1:11081',
      socksBind: $('cfg-vpn-socks').value.trim() || '127.0.0.1:11080',
      idleMinutes: Number($('cfg-idle-minutes').value) || 20,
      startSeconds: Number($('cfg-start-seconds').value) || 25,
      campusDomains,
    };
    const pwd = $('cfg-vpn-password').value;
    if (pwd) patch.password = pwd;

    try {
      const res = await apiFetch('/api/v2/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      if (invoke) {
        const vpn = await invoke('vpn_reload_config').catch(() => null);
        if (vpn) renderVpn(vpn);
      }
      showToast(res && res.scheduledRestart ? '配置已保存，本地网关正在重启生效…' : '网关与 VPN 配置已保存并同步生效');
      if (res && res.scheduledRestart) {
        await new Promise((r) => setTimeout(r, 1200));
      }
      await refreshBootstrap();
      await loadConfigIntoForm(false);
      await refreshNodeData();
    } catch (e) {
      showToast('保存配置失败：' + e.message, true);
    }
  }

  async function runProbe(btn) {
    if (btn) btn.disabled = true;
    const out = $('probe-output');
    if (out) {
      out.classList.remove('hidden');
      out.textContent = '正在执行直连 + VPN 隧道全链路探测…';
    }
    try {
      const res = await apiFetch('/api/v2/probe', { method: 'POST', body: '{}' });
      H.renderTunWarning($('tun-warning-box'), res.tunInterfaces);
      if (out) out.textContent = JSON.stringify(res, null, 2);
      showToast(res.ok ? `全链路探测正常（选路：${res.selectedRoute}）` : '探测发现链路异常，请查看诊断详情', !res.ok);
      await refreshBootstrap();
      await refreshNodeData();
    } catch (e) {
      if (out) out.textContent = '探测失败：' + e.message;
      showToast('全链路探测失败：' + e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function refreshEngineStatus(quiet) {
    try {
      const eng = await apiFetch('/api/v2/engine');
      state.engineLoaded = true;
      const el = $('diag-engine');
      if (el) {
        el.textContent = eng.ready
          ? `就绪 (${eng.source}) · SHA-256 ${(eng.sha256 || '').slice(0, 14)}…`
          : `未就绪 (${eng.source || 'missing'}${eng.install && eng.install.phase && eng.install.phase !== 'idle' ? ' · ' + eng.install.phase : ''})`;
      }
      if (!quiet) showToast(eng.ready ? 'zju-connect 引擎校验通过' : 'zju-connect 引擎未就绪，可点击「安装/修复引擎」', !eng.ready);
    } catch (e) {
      if (!quiet) showToast('检查引擎状态失败：' + e.message, true);
    }
  }

  async function installEngine() {
    const btn = $('btn-install-engine');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch('/api/v2/engine/install', { method: 'POST', body: '{}' });
      showToast(res && res.started ? '已触发 zju-connect 引擎下载与 SHA-256 校验安装' : '引擎安装状态已刷新');
      setTimeout(() => refreshEngineStatus(true), 2500);
    } catch (e) {
      showToast('安装引擎失败：' + e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function clearWafRules() {
    try {
      const res = await apiFetch('/api/v2/waf/rules', { method: 'DELETE' });
      showToast(`已清空 ${res && res.cleared ? res.cleared : 0} 条 WAF 自学习规则`);
      await refreshNodeData();
    } catch (e) {
      showToast('清空 WAF 规则失败：' + e.message, true);
    }
  }

  async function refreshBootstrap() {
    if (!invoke) return;
    try {
      const boot = await invoke('get_core_bootstrap');
      state.bootstrap = boot;
      renderVpn(boot.vpn);
      renderSidecar(boot.sidecar);
      setTextIfChanged($('diag-data-dir'), boot.dataDir || '--', true);
      setTextIfChanged($('diag-discovery'), boot.discoveryPath || '--', true);
      setTextIfChanged($('diag-rust-url'), boot.rustControlUrl || '--', true);
      setTextIfChanged($('pac-url-text'), boot.pacUrl || '--', true);
      if (boot.migration) {
        setTextIfChanged($('migration-text'), boot.migration.migrated
          ? '已自动无损迁移旧插件配置'
          : (boot.migration.reason || '已使用主核独立配置'), true);
      }
    } catch (e) {
      showToast('读取 Rust 主核状态失败：' + e, true);
    }
  }

  async function refreshNodeData() {
    try {
      const [st, presets] = await Promise.all([
        apiFetch('/api/v2/status'),
        apiFetch('/api/v2/clients/presets').catch(() => null),
      ]);
      renderGatewayStatus(st);
      if (presets && presets.clients) {
        state.presets = presets.clients;
      }
      renderClientPresets();
      if (!state.configLoaded && !state.configLoading) {
        await ensureInitialConfigLoaded(true);
      } else if (state.configLoaded && !state.quotaSnap && !state.quotaLoading && state.apiPool.length > 0) {
        fetchQuota(false, true);
      }
    } catch (_) {
      renderClientPresets();
    }
  }

  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    if ($('btn-goto-pool')) $('btn-goto-pool').addEventListener('click', () => switchTab('pool'));
    if ($('btn-refresh-all')) {
      $('btn-refresh-all').addEventListener('click', async () => {
        await refreshBootstrap();
        await refreshNodeData();
        await loadConfigIntoForm(false);
        showToast('已刷新全部运行状态');
      });
    }

    // VPN & System Proxy controls
    if ($('btn-vpn-start')) {
      $('btn-vpn-start').addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const vpn = await invoke('vpn_start', { pinned: true });
          renderVpn(vpn);
          showToast('校园 VPN 隧道已启动');
        } catch (e) { showToast('启动 VPN 失败：' + e, true); }
      });
    }
    if ($('btn-vpn-restart')) {
      $('btn-vpn-restart').addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const vpn = await invoke('vpn_restart', { pinned: true });
          renderVpn(vpn);
          showToast('校园 VPN 已重启修复');
        } catch (e) { showToast('重启 VPN 失败：' + e, true); }
      });
    }
    if ($('btn-vpn-stop')) {
      $('btn-vpn-stop').addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const vpn = await invoke('vpn_stop');
          renderVpn(vpn);
          showToast('校园 VPN 已停止');
        } catch (e) { showToast('停止 VPN 失败：' + e, true); }
      });
    }
    if ($('btn-vpn-probe')) {
      $('btn-vpn-probe').addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const res = await invoke('vpn_probe');
          if (res && res.status) renderVpn(res.status);
          showToast(res && res.ok ? 'VPN 隧道实通探活正常' : 'VPN 隧道探活异常', !(res && res.ok));
        } catch (e) { showToast('VPN 探活失败：' + e, true); }
      });
    }
    document.querySelectorAll('#proxy-mode-group .seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const vpn = await invoke('set_proxy_mode', { mode: btn.dataset.mode });
          renderVpn(vpn);
          showToast('系统代理已切换至：' + btn.dataset.mode);
        } catch (e) { showToast('切换系统代理失败：' + e, true); }
      });
    });
    if ($('btn-copy-pac')) {
      $('btn-copy-pac').addEventListener('click', () => copyText($('pac-url-text').textContent, 'PAC 地址', $('btn-copy-pac')));
    }
    if ($('btn-sidecar-restart')) {
      $('btn-sidecar-restart').addEventListener('click', async () => {
        if (!invoke) return;
        try {
          const sc = await invoke('sidecar_restart');
          renderSidecar(sc);
          showToast('AI 网关后端已重启（校园 VPN 保持在线）');
          setTimeout(refreshNodeData, 1200);
        } catch (e) { showToast('重启后端失败：' + e, true); }
      });
    }

    // Overview + Diagnostics probes / WAF / Quota
    if ($('btn-gw-probe')) $('btn-gw-probe').addEventListener('click', () => { switchTab('logs'); runProbe($('btn-diag-probe')); });
    if ($('btn-diag-probe')) $('btn-diag-probe').addEventListener('click', () => runProbe($('btn-diag-probe')));
    if ($('btn-waf-clear')) $('btn-waf-clear').addEventListener('click', clearWafRules);
    if ($('btn-cfg-waf-clear')) $('btn-cfg-waf-clear').addEventListener('click', clearWafRules);
    if ($('btn-quota-refresh')) $('btn-quota-refresh').addEventListener('click', () => fetchQuota(true, false));
    if ($('btn-pool-quota-refresh')) $('btn-pool-quota-refresh').addEventListener('click', () => fetchQuota(true, false));

    // Tab 2: Pool & Dual-Switch Endpoints
    if ($('btn-add-api-key')) $('btn-add-api-key').addEventListener('click', () => absorbNewApiInputs(true));
    ['new-api-label', 'new-api-key'].forEach((id) => {
      const el = $(id);
      if (el) {
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            absorbNewApiInputs(true);
          }
        });
      }
    });
    if ($('cfg-quota-strategy')) {
      $('cfg-quota-strategy').addEventListener('change', () => { state.poolDirty = true; updateApiPoolHint(); updateApiPoolRanks(); });
    }
    if ($('cfg-rpm-overflow')) {
      $('cfg-rpm-overflow').addEventListener('change', () => { state.poolDirty = true; updateApiPoolHint(); });
    }
    if ($('cfg-auto-priority')) {
      $('cfg-auto-priority').addEventListener('change', () => { state.poolDirty = true; updateApiPoolHint(); updateApiPoolRanks(); });
    }
    if ($('cfg-seq-enabled')) {
      $('cfg-seq-enabled').addEventListener('change', () => {
        if (!isSeqEnabled() && !isConEnabled()) {
          $('cfg-seq-enabled').checked = true;
          showToast('「顺序端点」与「并发端点」至少需开启一个！', true);
          return;
        }
        state.poolDirty = true;
        updateApiPoolHint();
        updateApiPoolRanks();
        updateEndpointPreview();
      });
    }
    if ($('cfg-con-enabled')) {
      $('cfg-con-enabled').addEventListener('change', () => {
        if (!isSeqEnabled() && !isConEnabled()) {
          $('cfg-con-enabled').checked = true;
          showToast('「顺序端点」与「并发端点」至少需开启一个！', true);
          return;
        }
        state.poolDirty = true;
        updateApiPoolHint();
        updateApiPoolRanks();
        updateEndpointPreview();
      });
    }
    if ($('btn-copy-seq-url')) {
      $('btn-copy-seq-url').addEventListener('click', () => copyText($('seq-endpoint-url').textContent, '顺序端点 URL', $('btn-copy-seq-url')));
    }
    if ($('btn-copy-provider-guide')) {
      $('btn-copy-provider-guide').addEventListener('click', () => {
        const gw = state.gatewayStatus || {};
        copyProviderGuide(Number(gw.primaryPort || gw.port) || currentBaseGatewayPort(), $('btn-copy-provider-guide'));
      });
    }
    if ($('btn-copy-all-endpoints')) {
      $('btn-copy-all-endpoints').addEventListener('click', () => copyAllEndpoints($('btn-copy-all-endpoints')));
    }
    if ($('btn-save-pool')) $('btn-save-pool').addEventListener('click', savePoolConfig);
    if ($('btn-reload-pool')) {
      $('btn-reload-pool').addEventListener('click', async () => {
        await loadConfigIntoForm(true);
        showToast('已重新读取已保存的号池与端点配置');
      });
    }

    // Tab 3: Models & Client Presets
    if ($('btn-load-models')) $('btn-load-models').addEventListener('click', () => fetchModels(false));
    if ($('models-port-select')) $('models-port-select').addEventListener('change', () => fetchModels(true));
    if ($('models-search')) $('models-search').addEventListener('input', renderFilteredModels);
    if ($('models-filter-vendor')) $('models-filter-vendor').addEventListener('change', renderFilteredModels);
    if ($('models-filter-tier')) $('models-filter-tier').addEventListener('change', renderFilteredModels);
    document.querySelectorAll('#preset-model-chips .copy-model-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = btn.getAttribute('data-model');
        if (m) copyText(m, '模型 ID: ' + m, btn);
      });
    });
    document.querySelectorAll('#client-selector .client-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeClient = btn.dataset.client;
        document.querySelectorAll('#client-selector .client-pill').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        renderClientPresets(true);
      });
    });

    // Tab 4: Gateway & VPN Config Form
    if ($('config-form')) $('config-form').addEventListener('submit', saveGatewayConfig);
    if ($('btn-reload-config')) {
      $('btn-reload-config').addEventListener('click', async () => {
        await loadConfigIntoForm(false);
        showToast('已重新读取配置文件');
      });
    }
    if ($('cfg-gateway-port')) {
      $('cfg-gateway-port').addEventListener('input', () => {
        updateApiPoolRanks();
        updateEndpointPreview();
      });
    }

    // Tab 5: Engine & Quit
    if ($('btn-refresh-engine')) $('btn-refresh-engine').addEventListener('click', () => refreshEngineStatus(false));
    if ($('btn-install-engine')) $('btn-install-engine').addEventListener('click', installEngine);
    if ($('btn-quit-app')) {
      $('btn-quit-app').addEventListener('click', async () => {
        if (!invoke) return;
        await invoke('quit_app');
      });
    }
  }

  async function init() {
    bindEvents();
    renderClientPresets();
    await refreshBootstrap();

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const loaded = await loadConfigIntoForm(true, { quiet: true });
      if (loaded) break;
      await new Promise((r) => setTimeout(r, 350));
      await refreshBootstrap();
    }
    if (!state.configLoaded) {
      await loadConfigIntoForm(true, { quiet: false });
    }
    await refreshNodeData();
    if (state.configLoaded && !state.quotaSnap && !state.quotaLoading) {
      fetchQuota(false, true);
    }

    setInterval(async () => {
      await refreshBootstrap();
      await refreshNodeData();
    }, 5000);
  }

  init();
})();
