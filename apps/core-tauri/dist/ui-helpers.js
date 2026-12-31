(function (global) {
  'use strict';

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

  function formatPoints(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '0';
    const rounded = Math.round(n * 10) / 10;
    if (Math.abs(rounded - Math.round(rounded)) < 0.05) {
      return Math.round(rounded).toLocaleString('en-US');
    }
    return rounded.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }

  function quotaLevelClass(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n) || n <= 10) return 'low';
    if (n <= 25) return 'warn';
    return 'ok';
  }

  function formatClockTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatResetLocal(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtPriceNum(n) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return '-';
    const v = Number(n);
    if (Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
    return String(Number(v.toFixed(4)));
  }

  function makePill(text, cls) {
    const el = document.createElement('span');
    el.className = 'qpill ' + (cls || 'muted');
    el.textContent = text;
    return el;
  }

  function makeSep() {
    const el = document.createElement('span');
    el.className = 'qsep';
    el.textContent = '·';
    return el;
  }

  function findQuotaKeyInfo(quotaSnap, keyId) {
    if (!quotaSnap || !Array.isArray(quotaSnap.keys)) return null;
    return quotaSnap.keys.find((k) => k && k.id === keyId) || null;
  }

  function fillQuotaLine(lineEl, item, quotaSnap, quotaLoading) {
    if (!lineEl) return;
    lineEl.innerHTML = '';
    if (!item) return;

    const info = findQuotaKeyInfo(quotaSnap, item.id);
    if (item.enabled === false) {
      lineEl.appendChild(makePill('已停用', 'muted'));
      if (info && info.quota) {
        lineEl.appendChild(makeSep());
        const t = document.createElement('span');
        t.textContent = `周期 ${formatPoints(info.quota.dailyRemainingPoints)}/${formatPoints(info.quota.dailyMaxPoints)} · 临时 ${formatPoints(info.quota.walletBalancePoints)}`;
        lineEl.appendChild(t);
      }
      return;
    }

    if (!item.hasKey) {
      lineEl.appendChild(makePill('未保存', 'muted'));
      const hint = document.createElement('span');
      hint.textContent = '保存配置后自动查询实时算力额度';
      lineEl.appendChild(hint);
      return;
    }

    if (!info) {
      lineEl.appendChild(makePill(quotaLoading ? '查询中' : '未查询', 'muted'));
      const hint = document.createElement('span');
      hint.textContent = quotaLoading ? '正在获取 /v1/me 算力余额…' : '点击右上角「刷新全部额度」同步该账号余额';
      lineEl.appendChild(hint);
      return;
    }

    if (info.active) {
      lineEl.appendChild(makePill('当前', 'active'));
    }

    const q = info.quota;
    if (info.state === 'daily') {
      const pct = q ? q.dailyRemainingPct : 100;
      lineEl.appendChild(makePill('周期可用', quotaLevelClass(pct)));
    } else if (info.state === 'wallet_only') {
      lineEl.appendChild(makePill('仅临时额度', 'warn'));
    } else if (info.state === 'exhausted') {
      lineEl.appendChild(makePill(info.passiveExhausted ? '上游报耗尽' : '额度耗尽', 'low'));
    } else if (info.error) {
      lineEl.appendChild(makePill('查询失败', 'low'));
    } else {
      lineEl.appendChild(makePill('未查询', 'muted'));
    }

    if (q) {
      const pct = Number.isFinite(Number(q.dailyRemainingPct)) ? Number(q.dailyRemainingPct) : 0;
      if ((q.dailyMaxPoints || 0) > 0) {
        const bar = document.createElement('div');
        bar.className = 'qbar mini';
        const barFill = document.createElement('i');
        barFill.className = quotaLevelClass(pct);
        barFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
        bar.appendChild(barFill);
        lineEl.appendChild(bar);
      }

      const dailySpan = document.createElement('span');
      dailySpan.innerHTML = `周期 <span class="qval">${formatPoints(q.dailyRemainingPoints)}/${formatPoints(q.dailyMaxPoints)}</span> (${pct}%)`;
      lineEl.appendChild(dailySpan);

      lineEl.appendChild(makeSep());
      const walletSpan = document.createElement('span');
      walletSpan.innerHTML = `临时 <span class="qval">${formatPoints(q.walletBalancePoints)}</span>`;
      lineEl.appendChild(walletSpan);

      if (q.countdown) {
        lineEl.appendChild(makeSep());
        const resetSpan = document.createElement('span');
        resetSpan.textContent = '重置 ' + q.countdown;
        if (q.resetAt) resetSpan.title = '预计本地重置时间：' + formatResetLocal(q.resetAt);
        lineEl.appendChild(resetSpan);
      }

      if (info.stale) {
        const staleSpan = document.createElement('span');
        staleSpan.style.color = '#eab308';
        staleSpan.textContent = '(缓存)';
        lineEl.appendChild(staleSpan);
      }
    }

    if (info.error) {
      lineEl.appendChild(makeSep());
      const errSpan = document.createElement('span');
      errSpan.className = 'qerr';
      errSpan.textContent = String(info.error).slice(0, 80);
      errSpan.title = String(info.error);
      lineEl.appendChild(errSpan);
    }

    if (info.rateLimit) {
      const rl = info.rateLimit;
      lineEl.appendChild(makeSep());
      const rpmSpan = document.createElement('span');
      rpmSpan.innerHTML = `RPM <span class="qval">${rl.admitted || 0}/${rl.rpm || 28}</span>${(rl.waiting || 0) > 0 ? ` (排队 ${rl.waiting})` : ''}`;
      lineEl.appendChild(rpmSpan);
    }
  }

  function renderPoolQuotaStrip(els, snap, poolLength, quotaLoading) {
    const { totalEl, barEl, fillEl, subEl, updEl } = els;
    if (!totalEl || !barEl || !fillEl || !subEl || !updEl) return;

    if (!snap || snap.running === false) {
      totalEl.textContent = '算力额度：网关未运行';
      barEl.classList.add('hidden');
      subEl.textContent = '';
      updEl.textContent = quotaLoading ? '查询中…' : '未连接';
      return;
    }

    const s = snap.summary || {};
    if ((s.activeKeys || 0) === 0 && poolLength === 0) {
      totalEl.textContent = '算力额度：尚未添加后端 API Key';
      barEl.classList.add('hidden');
      subEl.textContent = '';
      updEl.textContent = '—';
      return;
    }

    if ((s.knownKeys || 0) === 0) {
      const failedKeys = Array.isArray(snap.keys)
        ? snap.keys.filter((k) => k && k.enabled !== false && k.error)
        : [];
      if (!quotaLoading && failedKeys.length > 0) {
        totalEl.textContent = `算力额度：查询失败（${failedKeys.length} 个账号连接异常，点击右侧「刷新全部额度」重试）`;
        barEl.classList.add('hidden');
        subEl.textContent = String(failedKeys[0].error || '').slice(0, 120);
        updEl.textContent = '查询失败';
        return;
      }
      totalEl.textContent = quotaLoading
        ? '算力额度：正在查询 /v1/me…'
        : '算力额度：尚未同步（点击右侧「刷新全部额度」立即查询）';
      barEl.classList.add('hidden');
      subEl.textContent = snap.error ? ('错误：' + snap.error) : '';
      updEl.textContent = quotaLoading ? '查询中…' : '未查询';
      return;
    }

    const dailyPct = Number.isFinite(Number(s.dailyRemainingPct)) ? Number(s.dailyRemainingPct) : 0;
    totalEl.textContent = `总余量 ${formatPoints(s.totalRemainingPoints)} 算力值（周期 ${formatPoints(s.dailyRemainingPoints)}/${formatPoints(s.dailyMaxPoints)} · 临时 ${formatPoints(s.walletBalancePoints)}）`;

    if ((s.dailyMaxPoints || 0) > 0) {
      barEl.classList.remove('hidden');
      fillEl.className = quotaLevelClass(dailyPct);
      fillEl.style.width = Math.max(0, Math.min(100, dailyPct)) + '%';
    } else {
      barEl.classList.add('hidden');
    }

    const subParts = [];
    if (s.availableDailyKeys > 0) subParts.push('周期可用 ' + s.availableDailyKeys);
    if (s.availableWalletKeys > 0) subParts.push('仅临时 ' + s.availableWalletKeys);
    if (s.exhaustedKeys > 0) subParts.push('已耗尽 ' + s.exhaustedKeys);
    if (s.earliestResetCountdown) subParts.push('最早重置 ' + s.earliestResetCountdown);
    subEl.textContent = subParts.join(' · ');

    if (quotaLoading) {
      updEl.textContent = '刷新中…';
    } else if (snap.updatedAt) {
      updEl.textContent = '更新于 ' + formatClockTime(snap.updatedAt);
      updEl.title = '60 秒本地缓存（1 单位 = 100 算力值）';
    } else {
      updEl.textContent = '已同步';
    }
  }

  function renderOverviewQuotaBox(boxEl, snap, quotaLoading) {
    if (!boxEl) return;
    const sig = JSON.stringify({
      loading: Boolean(quotaLoading),
      running: snap ? snap.running !== false : false,
      updatedAt: snap && snap.updatedAt ? snap.updatedAt : '',
      summary: snap && snap.summary ? snap.summary : null,
      keys: snap && Array.isArray(snap.keys) ? snap.keys.slice(0, 6) : [],
      totalKeys: snap && Array.isArray(snap.keys) ? snap.keys.length : 0,
    });
    if (boxEl._lastRenderSig === sig || hasSelectionInside(boxEl)) return;
    boxEl._lastRenderSig = sig;
    if (!snap || snap.running === false) {
      boxEl.textContent = quotaLoading ? '正在同步实时算力额度…' : '等待 AI 网关就绪…';
      return;
    }
    const keys = Array.isArray(snap.keys) ? snap.keys : [];
    const s = snap.summary || {};
    if (keys.length === 0 && (s.activeKeys || 0) === 0) {
      boxEl.textContent = '尚未配置后端 API Key（请前往「多账号号池与端点」添加账号）。';
      return;
    }

    boxEl.innerHTML = '';
    const head = document.createElement('div');
    head.style.display = 'flex';
    head.style.justifyContent = 'space-between';
    head.style.alignItems = 'center';
    head.style.flexWrap = 'wrap';
    head.style.gap = '8px';

    const title = document.createElement('strong');
    if ((s.knownKeys || 0) > 0) {
      title.textContent = `总余量 ${formatPoints(s.totalRemainingPoints)} 算力值（周期 ${formatPoints(s.dailyRemainingPoints)}/${formatPoints(s.dailyMaxPoints)} · 临时 ${formatPoints(s.walletBalancePoints)}）`;
    } else {
      title.textContent = quotaLoading ? '正在查询 /v1/me 算力余额…' : '尚未同步账号额度（点击「刷新额度」）';
    }
    head.appendChild(title);

    if ((s.dailyMaxPoints || 0) > 0) {
      const pct = Number.isFinite(Number(s.dailyRemainingPct)) ? Number(s.dailyRemainingPct) : 0;
      const bar = document.createElement('div');
      bar.className = 'qbar';
      const fill = document.createElement('i');
      fill.className = quotaLevelClass(pct);
      fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
      bar.appendChild(fill);
      head.appendChild(bar);
    }
    boxEl.appendChild(head);

    keys.slice(0, 6).forEach((k, idx) => {
      const row = document.createElement('div');
      row.className = 'api-quota-line';
      const label = document.createElement('span');
      label.style.color = '#e2e8f0';
      label.style.fontWeight = '600';
      label.textContent = `#${idx + 1} ${k.label || k.maskedKey || k.id}`;
      row.appendChild(label);
      row.appendChild(makeSep());

      const fakeItem = { id: k.id, enabled: k.enabled !== false, hasKey: true };
      const detail = document.createElement('span');
      detail.style.display = 'inline-flex';
      detail.style.alignItems = 'center';
      detail.style.gap = '6px';
      detail.style.flexWrap = 'wrap';
      fillQuotaLine(detail, fakeItem, snap, quotaLoading);
      row.appendChild(detail);
      boxEl.appendChild(row);
    });

    if (keys.length > 6) {
      const more = document.createElement('div');
      more.className = 'field-hint';
      more.textContent = `还有 ${keys.length - 6} 个账号，前往「多账号号池与端点」查看全部。`;
      boxEl.appendChild(more);
    }
  }

  function computeAutoPriorityPreview(apiPoolState, quotaSnap, strategy) {
    const mode = strategy === 'priority' ? 'priority' : 'daily_first';
    const nowMs = Date.now();
    const tierForState = (st) => {
      if (st === 'exhausted') return 99;
      if (mode === 'daily_first') {
        if (st === 'daily') return 0;
        if (st === 'unknown') return 1;
        if (st === 'wallet_only') return 2;
      }
      return 0;
    };
    const list = [];
    let hasAnyReset = false;
    (apiPoolState || []).forEach((item, idx) => {
      if (!item || item.enabled === false) return;
      const info = findQuotaKeyInfo(quotaSnap, item.id);
      const st = info && info.state ? info.state : 'unknown';
      const q = info && info.quota ? info.quota : null;
      const resetAtMs = q && Number.isFinite(Number(q.resetAtMs)) ? Number(q.resetAtMs) : NaN;
      const hasReset = st === 'daily' && Number.isFinite(resetAtMs) && resetAtMs > nowMs;
      if (hasReset) hasAnyReset = true;
      list.push({
        id: item.id,
        label: (item.label || '').trim() || ('#' + (idx + 1)),
        manualRank: idx + 1,
        idx,
        state: st,
        tier: tierForState(st),
        resetSortKey: hasReset ? resetAtMs : Infinity,
        countdown: hasReset && q && q.countdown ? q.countdown : '',
        hasReset,
      });
    });
    list.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.resetSortKey !== b.resetSortKey) return a.resetSortKey - b.resetSortKey;
      return a.idx - b.idx;
    });
    const rankById = new Map();
    list.forEach((entry, i) => {
      entry.effectiveRank = i + 1;
      rankById.set(entry.id, i + 1);
    });
    return { rankById, ordered: list, hasAnyReset };
  }

  function formatModelPriceSub(pricing) {
    if (!pricing || !pricing.hasPricing) {
      return { text: '未标固定单价（按实际路由计价）', cls: 'muted' };
    }
    if (pricing.isFree) {
      return { text: '免费（0 算力/M）', cls: 'free' };
    }
    const inPts = pricing.effectiveInputPoints;
    const crPts = pricing.effectiveCacheReadPoints;
    const outPts = pricing.effectiveOutputPoints;
    const parts = [];
    if (inPts !== null && inPts !== undefined) parts.push('入' + fmtPriceNum(inPts));
    if (crPts !== null && crPts !== undefined) parts.push('缓' + fmtPriceNum(crPts));
    if (outPts !== null && outPts !== undefined) parts.push('出' + fmtPriceNum(outPts));
    let text = parts.join(' · ') + ' 算力/M';
    if (pricing.hasTiers) text += ' · 阶梯';
    let cls = '';
    if (pricing.tone === 'bad' || (outPts !== null && outPts >= 2000)) cls = 'high';
    else if (pricing.tone === 'warn') cls = 'warn';
    return { text, cls };
  }

  function createModelInlinePrice(pricing) {
    if (!pricing || !pricing.hasPricing) return null;
    const span = document.createElement('span');
    span.className = 'model-price-inline';
    span.setAttribute('data-price-inline', '');
    if (pricing.isFree) {
      span.textContent = '免费';
      return span;
    }
    span.textContent = `入${fmtPriceNum(pricing.effectiveInputPoints)}/出${fmtPriceNum(pricing.effectiveOutputPoints)}`;
    return span;
  }

  function createModelPriceTag(pricing) {
    if (!pricing || !pricing.badge) return null;
    const span = document.createElement('span');
    const tone = pricing.tone === 'bad' ? 'bad' : (pricing.tone === 'warn' ? 'warn' : 'ok');
    span.className = 'model-tag ' + tone;
    span.setAttribute('data-price-tag', '');
    span.textContent = pricing.badge;
    return span;
  }

  function buildModelPricingTooltip(m) {
    const p = m && m.pricing;
    if (!p) return m && m.id ? m.id : '';
    const parts = [];
    if (p.badge) parts.push('当前倍率：' + p.badge);
    if (p.hasPricing) {
      if (p.isFree) {
        parts.push('实时单价：免费（0 算力/M）');
      } else {
        const ptsSegs = ['输入 ' + fmtPriceNum(p.effectiveInputPoints)];
        const cnySegs = ['¥' + fmtPriceNum(p.effectiveInputPrice)];
        if (p.effectiveCacheReadPoints !== null && p.effectiveCacheReadPoints !== undefined) {
          ptsSegs.push('缓读 ' + fmtPriceNum(p.effectiveCacheReadPoints));
          cnySegs.push('缓¥' + fmtPriceNum(p.effectiveCacheReadPrice));
        }
        ptsSegs.push('输出 ' + fmtPriceNum(p.effectiveOutputPoints));
        cnySegs.push('出¥' + fmtPriceNum(p.effectiveOutputPrice));
        parts.push(`实时有效单价：${ptsSegs.join(' / ')} 算力/M（${cnySegs.join(' / ')} /M）`);
        if (Math.abs((p.effectiveFactor || 1) - 1) > 0.005 && p.inputPointsPerM !== null && p.outputPointsPerM !== null) {
          const basePts = ['输入 ' + fmtPriceNum(p.inputPointsPerM)];
          if (p.cacheReadPointsPerM !== null && p.cacheReadPointsPerM !== undefined) {
            basePts.push('缓读 ' + fmtPriceNum(p.cacheReadPointsPerM));
          }
          basePts.push('输出 ' + fmtPriceNum(p.outputPointsPerM));
          parts.push('基准目录价：' + basePts.join(' / ') + ' 算力/M');
        }
      }
    } else {
      parts.push('未标固定单价（路由型/动态计价模型）');
    }
    if (p.hasTiers && Array.isArray(p.tiers) && p.tiers.length > 1) {
      const tierDesc = p.tiers.map((t, idx) => {
        const cap = t.maxPromptTokens ? ('≤' + Math.round(t.maxPromptTokens / 1000) + 'K') : ('第' + (idx + 1) + '档');
        return `${cap} 入${fmtPriceNum(t.effectiveInputPoints)}/出${fmtPriceNum(t.effectiveOutputPoints)}`;
      }).join('；');
      parts.push('阶梯价（算力/M）：' + tierDesc);
    }
    if (p.nextChange && p.nextChange.label) parts.push('下次切换：' + p.nextChange.label);
    if (p.scheduleSummary) parts.push('峰谷规则：' + p.scheduleSummary);
    else if (p.isSurcharge) parts.push('当前为高倍率渠道加成模型，消耗算力高于常规 1× 模型');
    else parts.push('全天固定 1× 计价');
    return parts.join(' | ');
  }

  function renderModelsPricingNotice(boxEl, summary) {
    if (!boxEl) return;
    if (!summary) {
      boxEl.classList.remove('open');
      boxEl.textContent = '';
      return;
    }
    const lines = [];
    const scheduled = Array.isArray(summary.scheduledModels) ? summary.scheduledModels : [];
    const surcharges = Array.isArray(summary.surchargeModels) ? summary.surchargeModels : [];
    if (scheduled.length > 0) {
      const desc = scheduled.map((s) => {
        const extra = [];
        if (s.effectiveInputPoints !== null && s.effectiveOutputPoints !== null) {
          extra.push(`入${fmtPriceNum(s.effectiveInputPoints)}/出${fmtPriceNum(s.effectiveOutputPoints)} 算力/M`);
        }
        if (s.nextChange && s.nextChange.label) extra.push(s.nextChange.label);
        if (s.scheduleSummary) extra.push(s.scheduleSummary);
        return `${s.id} 当前 ${s.badge}${extra.length ? '（' + extra.join('；') + '）' : ''}`;
      }).join('；');
      lines.push('🕒 分时峰谷：' + desc);
    }
    if (surcharges.length > 0) {
      const sample = surcharges.slice(0, 3).map((s) => {
        const pTxt = (s.effectiveInputPoints !== null && s.effectiveOutputPoints !== null)
          ? ` · 入${fmtPriceNum(s.effectiveInputPoints)}/出${fmtPriceNum(s.effectiveOutputPoints)}`
          : '';
        return `${s.id} ${s.badge}${pTxt}`;
      }).join('、');
      lines.push(`⚡ 渠道加成：当前 ${surcharges.length} 个模型为高倍率（如 ${sample}${surcharges.length > 3 ? ' 等' : ''}），请结合下方实时单价选型。`);
    }
    if (lines.length > 0) {
      boxEl.textContent = lines.join('\n');
      boxEl.classList.add('open');
    } else {
      boxEl.classList.remove('open');
      boxEl.textContent = '';
    }
  }

  function renderTunWarning(boxEl, tunInterfaces) {
    if (!boxEl) return;
    const list = Array.isArray(tunInterfaces) ? tunInterfaces : [];
    if (list.length === 0) {
      boxEl.classList.add('hidden');
      boxEl.textContent = '';
      return;
    }
    const desc = list.map((t) => `${t.name || 'TUN'}${t.address ? ' (' + t.address + ')' : ''}`).join('、');
    boxEl.textContent = `⚠️ 检测到活动虚拟 TUN 网卡：${desc}。若校内/校外访问异常，请将 token.nuaa.edu.cn 与 v.nuaa.edu.cn 加入代理工具直连白名单，或临时关闭 TUN 模式。`;
    boxEl.classList.remove('hidden');
  }

  function renderRecentRequests(listEl, recentRequests) {
    if (!listEl) return;
    const items = Array.isArray(recentRequests) ? recentRequests.slice().reverse() : [];
    const sig = JSON.stringify(items.slice(0, 15));
    if (listEl._lastRenderSig === sig || hasSelectionInside(listEl)) return;
    listEl._lastRenderSig = sig;
    if (items.length === 0) {
      listEl.innerHTML = '<div class="req-row"><span class="field-hint">暂无转发请求（发起一次模型调用后此处将实时显示选路、状态码与耗时）</span></div>';
      return;
    }
    listEl.innerHTML = '';
    items.slice(0, 15).forEach((r) => {
      const row = document.createElement('div');
      row.className = 'req-row';
      const timeStr = r.at ? String(r.at).slice(11, 19) : '--:--:--';
      const codeColor = r.upstreamStatus >= 200 && r.upstreamStatus < 300
        ? '#86efac'
        : (r.upstreamStatus >= 400 ? '#fca5a5' : '#94a3b8');
      const left = document.createElement('span');
      left.textContent = `${timeStr}  ${r.path || '/v1/...'}`;

      const right = document.createElement('span');
      right.style.color = codeColor;
      const tags = [];
      if (r.apiKeyFailovers) tags.push(`[切Key×${r.apiKeyFailovers}→${r.apiKeyLabel || ('#' + r.apiKeyPriority)}]`);
      if (r.rpmOverflowed) tags.push('[RPM分流]');
      if (r.apiPoolExhausted) tags.push('[全部额度用尽]');
      if (r.outboundRewrites) tags.push(`[脱敏×${r.outboundRewrites}]`);
      if (r.wafRecovered) tags.push('[WAF自愈]');
      if (r.wafBlocked) tags.push('[WAF拦截]');
      if (r.circuitWaitedMs) tags.push(`[熔断等${Math.ceil(r.circuitWaitedMs / 1000)}s]`);
      if (r.protocolBridge) tags.push(r.protocolBridge.reason === 'fallback_404' ? '[自动回退→Chat]' : '[桥接→Chat]');
      if (r.localBlocked) tags.push('[超限拦截]');
      if (r.emptyRetries) tags.push(`[空流重试×${r.emptyRetries}]`);
      if (r.emptyStreamStopLoss) tags.push('[空流止损]');
      if (r.streamError) tags.push('[上游断流]');
      if (r.streamDiag && typeof r.streamDiag.ttftMs === 'number') {
        const ttft = r.streamDiag.ttftMs >= 1000
          ? (r.streamDiag.ttftMs / 1000).toFixed(1) + 's'
          : r.streamDiag.ttftMs + 'ms';
        tags.push(`[首字${ttft}]`);
      }
      if (r.streamDiag && r.streamDiag.sawReasoning) tags.push('[思考]');
      if (r.streamDiag && r.streamDiag.sawToolCall) tags.push('[工具]');
      if (r.aborted) tags.push('[已取消]');
      right.textContent = `${r.route || '-'} · HTTP ${r.upstreamStatus || 0} · ${r.ms || 0}ms${tags.length ? ' ' + tags.join(' ') : ''}`;

      row.appendChild(left);
      row.appendChild(right);
      listEl.appendChild(row);
    });
  }

  function buildFallbackPresets(nodeBaseUrl) {
    const base = String(nodeBaseUrl || 'http://127.0.0.1:41900').replace(/\/+$/, '');
    return {
      'pi-desktop': {
        title: 'PI-Desktop 薄桥接插件（原功能零退化）',
        summary: '薄桥接插件会自动读取 %LOCALAPPDATA%\\zxh-nuaa-connect\\core-runtime.json 并与主核通信；也可直接按原版自定义 Provider 方式填写。',
        blocks: [
          {
            label: 'PI-Desktop Provider 兼容配置',
            code: `OpenAI Responses / Chat Base URL: ${base}/v1\nAnthropic Messages Base URL: ${base}\nAPI Key: zxh-local-managed（客户端填任意占位符，真实号池 Key 由主核自动注入）`,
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
              models: ['minimax-m4', 'glm-5.4', 'deepseek-v4.1-flash'],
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
        summary: '同时支持 Anthropic Messages (/v1/messages，已支持 x-api-key 与 Authorization 双头注入及 CORS 预检) 与 OpenAI 兼容协议。',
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

  global.ZxhUiHelpers = {
    formatPoints,
    quotaLevelClass,
    formatClockTime,
    formatResetLocal,
    fmtPriceNum,
    findQuotaKeyInfo,
    fillQuotaLine,
    renderPoolQuotaStrip,
    renderOverviewQuotaBox,
    computeAutoPriorityPreview,
    formatModelPriceSub,
    createModelInlinePrice,
    createModelPriceTag,
    buildModelPricingTooltip,
    renderModelsPricingNotice,
    renderTunWarning,
    renderRecentRequests,
    buildFallbackPresets,
  };
})(window);
