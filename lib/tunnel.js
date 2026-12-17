'use strict';

/**
 * 模块 2：按需启停的私有 EasyConnect 隧道（zju-connect / EasierConnect 协议）。
 *
 * 设计要点：
 *  - 默认不启动任何进程；只有网关判定“不在校园网”时才 ensureReady()。
 *  - 只在 127.0.0.1 上开 SOCKS5(11080) / HTTP(11081)，不建虚拟网卡、不改系统路由表，
 *    因此不会污染日常流量。
 *  - 闲置 idleTimeoutMs（默认 20 分钟）无请求后自动 kill，平时完全不挂 VPN。
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { cleanChildEnv } = require('./net-isolate');
const { waitForPort, waitForPortClosed, parseBind } = require('./transport');

const STDERR_RING = 40;
const DEFAULT_EXE_REL = 'bin/zju-connect.exe';

function tail(lines) {
  return lines.filter(Boolean).slice(-STDERR_RING).join('\n');
}

/** 实时识别 zju-connect 单行日志中的会话健康信号（多端互踢 / KeepAlive 失败 / panic）。 */
function classifyTunnelLogLine(line = '') {
  const text = String(line || '').trim();
  if (!text) return '';
  if (/server returned SHUTDOWN|SHUTDOWN\s*\(cmd 0x08\)|服务端.*SHUTDOWN|\bkicked\b|kick\s*out|other\s+(?:device|client|location)|login\s+elsewhere|session\s+(?:expired|invalid|closed|terminated)|force\s*logout|已被迫下线|异地登录/i.test(text)) {
    return 'multi_login_kick';
  }
  if (/KeepAlive.*(?::\s*OK\b|\bOK\b)/i.test(text)) {
    return 'keepalive_ok';
  }
  if (/KeepAlive.*(?:fail|error|timeout|EOF|closed|reset)|SessionKeepAlive.*(?:fail|error|closed)|VPN client (?:closed|stopped)|underlay.*(?:closed|broken|EOF)/i.test(text)) {
    return 'keepalive_failed';
  }
  if (/panic:/i.test(text)) {
    return 'panic';
  }
  return '';
}

/** 根据 zju-connect 的日志与退出错误提取人话排障提示（不泄露命令行凭据）。 */
function diagnoseTunnelFailure(stderrText = '', fallbackError = '') {
  const combined = `${stderrText}\n${fallbackError}`;
  if (!combined.trim()) return '';
  if (/server returned SHUTDOWN|SHUTDOWN\s*\(cmd 0x08\)|服务端.*SHUTDOWN|\bkicked\b|kick\s*out|login\s+elsewhere|已被迫下线|异地登录/i.test(combined)) {
    return '服务端主动断开 VPN 会话（SHUTDOWN）：同一学号可能在手机、官方客户端或另一台设备登录引发单会话互踢，或受全局/TUN 代理干扰，请保持单一连接后再试。';
  }
  if (/login failed|auth.*fail|wrong password|invalid credential|密码错误|认证失败|user.*not.*exist|account.*lock/i.test(combined)) {
    return 'EasyConnect 登录认证失败：请在配置面板核对南航学号与统一身份认证密码（连续输错可能触发短期锁定）。';
  }
  if (/bind:.*(?:address already in use|Only one usage of each socket address|10048)/i.test(combined)) {
    return '本地隧道代理端口已被其他进程占用，请检查是否有残留的 zju-connect 或修改隧道绑定端口。';
  }
  if (/KeepAlive.*(?:fail|error|timeout|EOF|closed|reset)|VPN client (?:closed|stopped)/i.test(combined)) {
    return 'VPN 隧道心跳保活失败或底层连接中断（可能受网络波动或多端互踢影响），网关将自动重建隧道。';
  }
  if (/panic:/i.test(combined)) {
    return 'zju-connect 内部异常退出（panic）：远端解析或会话异常，网关将在下次请求时按需自动重连。';
  }
  return '';
}

/**
 * 解析 zju-connect 可执行文件路径：
 *  1. 用户自定义了非默认 exePath 时严格按其配置解析（不悄悄回退，便于排障与单测）；
 *  2. 默认 'bin/zju-connect.exe' 时优先使用插件数据目录 <dataPath>/runtime/zju-connect.exe（跨 slim 升级持久化），
 *     不存在则回退到插件目录 <packageRoot>/bin/zju-connect.exe（兼容 full 包、开发目录与独立托盘）。
 */
function resolveEngineExePath({ cfgExePath = DEFAULT_EXE_REL, dataPath = '', packageRoot = '' } = {}) {
  const raw = String(cfgExePath || DEFAULT_EXE_REL).trim() || DEFAULT_EXE_REL;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized === DEFAULT_EXE_REL && dataPath) {
    const persisted = path.join(dataPath, 'runtime', 'zju-connect.exe');
    if (fs.existsSync(persisted)) return persisted;
  }
  return path.isAbsolute(raw) ? raw : path.join(packageRoot || '.', raw);
}
/** 向本地 HTTP 代理发一个 CONNECT，判断 RVPN 是否真的能转发（端口 listening 不代表会话就绪）。 */
function connectProbe(proxyHost, proxyPort, targetHost, targetPort = 443, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buffer.length > 8192) finish(false);
        return;
      }
      const head = buffer.subarray(0, end).toString('latin1');
      const matched = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(head.trim());
      finish(Boolean(matched) && Number(matched[1]) / 100 === 2);
    });
  });
}

class TunnelManager {
  /**
   * @param {object} options
   * @param {() => object} options.getConfig 返回最新 config（热重载后仍读新值）
   * @param {(message: string) => void} [options.log]
   * @param {object} [options.deps] 测试注入：{ spawn, waitForPort, now }
   */
  constructor(options) {
    this.getConfig = options.getConfig;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.root = options.packageRoot;
    this.dataPath = options.dataPath || '';
    this.onPidChange = typeof options.onPidChange === 'function' ? options.onPidChange : null;
    this.deps = options.deps || {};
    this.overrides = options.overrides || null;
    // 就绪探针用的主机：裸域（如 nuaa.edu.cn）常常没有 A 记录，会让 zju-connect 解析器 panic
    this.probeHost = options.probeHost || null;
    this.spawnImpl = this.deps.spawn || spawn;
    this.waitForPort = this.deps.waitForPort || waitForPort;
    this.waitForPortClosed = this.deps.waitForPortClosed || waitForPortClosed;
    this.connectProbeImpl = this.deps.connectProbe || connectProbe;
    this.now = this.deps.now || (() => Date.now());

    this.state = 'stopped'; // stopped | starting | ready | failed
    this.external = false;
    this.child = null;
    this.stderrLines = [];
    this.lastError = '';
    this.startedAt = 0;
    this.lastActivityAt = 0;
    this.startAttempts = 0;
    this.idleStops = 0;
    this.abnormalExits = 0;
    this.kickCount = 0;
    this.kickTimestamps = [];
    this.lastKickAt = 0;
    this.lastDisconnectReason = '';
    this.degraded = false;
    this.degradedReason = '';
    this.keepAliveFailures = 0;
    this.lastKeepAliveOkAt = 0;
    // 外部隧道探活的时间戳（undefined 表示还没探过，第一次会立刻探）
    this.lastExternalCheckAt = 0;
    this.startPromise = null;
    this.stopPromise = null;
    this.idleTimer = null;
  }

  config() {
    const base = this.getConfig().tunnel;
    if (!this.overrides) return base;
    return {
      ...base,
      ...this.overrides,
      proxyDomains: Array.isArray(this.overrides.domains) ? this.overrides.domains : base.proxyDomains,
    };
  }

  bindings() {
    const cfg = this.config();
    return {
      http: parseBind(cfg.httpBind, '127.0.0.1'),
      socks: parseBind(cfg.socksBind, '127.0.0.1'),
    };
  }

  exePath() {
    const cfg = this.config();
    return resolveEngineExePath({
      cfgExePath: cfg.exePath,
      dataPath: this.dataPath,
      packageRoot: this.root,
    });
  }

  recentKicks(windowMs = 5 * 60 * 1000) {
    const cutoff = this.now() - windowMs;
    this.kickTimestamps = this.kickTimestamps.filter((t) => t >= cutoff);
    return this.kickTimestamps.length;
  }

  status() {
    const bindings = this.bindings();
    const stderrTail = tail(this.stderrLines);
    const recentKicks5m = this.recentKicks();
    let hint = diagnoseTunnelFailure(stderrTail, this.lastError);
    if (!hint && recentKicks5m >= 2) {
      hint = `近 5 分钟内检测到 ${recentKicks5m} 次 VPN 服务端主动断链（SHUTDOWN），疑似同一学号在多端同时登录互踢，请退出其他设备的 EasyConnect/VPN。`;
    }
    return {
      state: this.state,
      external: this.external,
      pid: this.child ? this.child.pid : null,
      exePath: this.exePath(),
      httpProxy: bindings.http,
      socksProxy: bindings.socks,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      idleTimeoutMs: this.config().idleTimeoutMs,
      mode: this.overrides ? 'browse' : 'api',
      domains: this.proxyDomains(),
      startAttempts: this.startAttempts,
      idleStops: this.idleStops,
      abnormalExits: this.abnormalExits,
      kickCount: this.kickCount,
      recentKicks5m,
      lastKickAt: this.lastKickAt,
      lastDisconnectReason: this.lastDisconnectReason,
      degraded: this.degraded,
      degradedReason: this.degradedReason,
      keepAliveFailures: this.keepAliveFailures,
      lastKeepAliveOkAt: this.lastKeepAliveOkAt,
      lastError: this.lastError,
      hint,
      stderrTail,
    };
  }

  /** 记录一次“本插件还要用隧道”的活动，重置闲置计时。 */
  touch() {
    this.lastActivityAt = this.now();
    if (this.state === 'ready' && !this.degraded) this.armIdleTimer();
  }

  ready() {
    return this.state === 'ready' && !this.degraded;
  }

  /** 轻量同步健康检查：判断当前隧道进程与会话是否仍健康（供等待响应头期间的防卡死巡检调用）。 */
  isHealthy() {
    if (this.state !== 'ready' || this.degraded) return false;
    if (!this.external) {
      if (!this.child) return false;
      if (this.child.exitCode !== null && this.child.exitCode !== undefined) return false;
    }
    return true;
  }

  /** 标记当前隧道会话已失活/降级（如检测到 SHUTDOWN 多端互踢或 KeepAlive 连续失败）。 */
  markDegraded(reason = 'stalled', { countKick = false } = {}) {
    const firstDegrade = !this.degraded || this.degradedReason !== reason;
    this.degraded = true;
    this.degradedReason = reason || 'stalled';
    this.lastDisconnectReason = this.degradedReason;
    if (countKick) {
      const now = this.now();
      this.kickCount += 1;
      this.lastKickAt = now;
      this.kickTimestamps.push(now);
      this.recentKicks();
    }
    if (firstDegrade) {
      this.log(`tunnel marked degraded (${this.degradedReason})${countKick ? ` — kickCount=${this.kickCount}` : ''}`);
    }
  }

  /** 清除外部隧道探活节流缓存，使下一次 ensureReady 立即重新检测端口健康度。 */
  invalidate(reason = '') {
    this.lastExternalCheckAt = 0;
    if (this.external && this.state === 'ready') {
      this.log(`tunnel invalidated (${reason || 'recover'}) — will re-verify port`);
    }
  }

  /** 用 CONNECT 探针确认隧道可用（默认 15s 内轮询）。 */
  async verifyTunnel(timeoutMs = 15000) {
    // 注意：不要用 CONNECT 去探目标域名。这个 zju-connect 构建的远端 DNS 解析器
    // 在解析某些名字（例如 API 主机）时会 panic，一崩就会连累正在浏览的会话。
    // 端口起来后再等一小段，让 VPN 会话就绪即可。
    if (typeof this.deps.connectProbe === 'function') {
      const domains = this.proxyDomains();
      if (domains.length === 0) return true;
      const { http } = this.bindings();
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const target = this.probeHost || domains[0];
        const ok = await this.deps.connectProbe(http.host, http.port, target, 443, 4000);
        if (ok) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => { const t = setTimeout(resolve, 700); if (t.unref) t.unref(); });
      }
    }
    await new Promise((resolve) => { const t = setTimeout(resolve, 1500); if (t.unref) t.unref(); });
    return true;
  }

  /** zju-connect 的 HTTP 代理默认会把目标域名判成 DIRECT（校外就连不上）；
   *  必须显式 -custom-proxy-domain 才能强制走 RVPN 隧道。默认取 baseUrl 的主机名。 */
  proxyDomains() {
    const cfg = this.config();
    if (Array.isArray(cfg.proxyDomains) && cfg.proxyDomains.length > 0) {
      return cfg.proxyDomains.filter((d) => typeof d === 'string' && d.length > 0);
    }
    try { return [new URL(this.getConfig().baseUrl).hostname]; } catch { return []; }
  }

  /** zju-connect 的命令行参数（顺序与官方 README 一致）。 */
  buildArgs() {
    const cfg = this.config();
    const args = [
      '-protocol', cfg.protocol,
      '-server', cfg.server,
      '-port', String(cfg.port),
      '-username', this.getConfig().studentId || '',
      '-password', this.getConfig().password || '',
      '-disable-zju-config',
      ...(cfg.skipDomainResource === false ? [] : ['-skip-domain-resource']),
      '-remote-dns-server', 'auto',
      '-http-bind', cfg.httpBind,
      '-socks-bind', cfg.socksBind,
    ];
    for (const domain of this.proxyDomains()) args.push('-custom-proxy-domain', domain);
    if (cfg.bindInterface) args.push('-bind-interface', cfg.bindInterface);
    if (Array.isArray(cfg.extraArgs)) args.push(...cfg.extraArgs);
    return args;
  }
  /** 闲置计时器：idleTimeoutMs 内没有任何隧道请求就自动关掉进程。 */
  armIdleTimer() {
    const idle = Math.max(60_000, Number(this.config().idleTimeoutMs) || 1_200_000);
    if (this.idleTimer) clearInterval(this.idleTimer);
    const interval = Math.max(5_000, Math.min(30_000, Math.floor(idle / 8)));
    this.idleTimer = setInterval(() => {
      if (this.state !== 'ready') return;
      const silentFor = this.now() - (this.lastActivityAt || this.startedAt || 0);
      if (silentFor >= idle) {
        this.log(`tunnel idle for ${Math.round(silentFor / 1000)}s — closing private tunnel`);
        void this.stop('idle');
      }
    }, interval);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  disposeIdleTimer() {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * 确保隧道可用（并发调用共享同一次启动）。
   *
   * 复用「用户自己的 zju-connect」（external=true）时没有子进程可监听 exit：
   * 一旦那个进程被关掉或掉线，state 会一直停在 ready，网关就会一直往死端口发包。
   * 所以外部隧道要按间隔探一次端口（默认 30s，见 tunnel.externalCheckMs），
   * 探不到就降级为「自己拉起」——start() 里的预检仍会优先复用刚恢复的外部隧道。
   * @returns {Promise<boolean>}
   */
  async ensureReady(reason = '') {
    if (this.stopPromise) {
      try { await this.stopPromise; } catch { /* ignore */ }
    }
    if (this.state === 'ready') {
      if (this.degraded) {
        const why = this.degradedReason || 'degraded';
        this.log(`tunnel degraded (${why}) — restarting before serving request`);
        if (!this.external) {
          await this.stop(`degraded-${why}`);
        } else {
          this.external = false;
          this.state = 'stopped';
          this.degraded = false;
          this.degradedReason = '';
        }
      } else {
        this.touch();
        if (!this.external || await this.externalHealthy()) return true;
        this.log('external tunnel is gone — starting our own');
        this.external = false;
        this.state = 'stopped';
      }
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start(reason).finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  /** 外部隧道的端口探活（带节流，避免每个请求都探）。 */
  async externalHealthy() {
    const cfg = this.config();
    const interval = Number(cfg.externalCheckMs) > 0 ? Number(cfg.externalCheckMs) : 30_000;
    if (this.lastExternalCheckAt && this.now() - this.lastExternalCheckAt < interval) return true;
    const { http } = this.bindings();
    const ok = await this.waitForPort(http.host, http.port, { timeoutMs: 800 });
    this.lastExternalCheckAt = this.now();
    return ok;
  }

  async start(reason = '') {
    const cfg = this.config();
    if (!cfg.enabled) {
      this.lastError = 'tunnel.enabled=false';
      return false;
    }
    const bindings = this.bindings();

    // 同一学号只允许一条 EasyConnect 会话：如果托盘的校园客户端正在登录，
    // 先等它把端口开出来，然后复用它，绝不抢先登录（否则两方互踢）。
    const marker = path.join(os.tmpdir(), 'nuaa-campus-vpn.starting');
    if (fs.existsSync(marker)) {
      const ageMs = Date.now() - fs.statSync(marker).mtimeMs;
      if (ageMs < 60_000) {
        this.log('campus client is logging in — waiting for its tunnel instead of a second login');
        await this.waitForPort(bindings.http.host, bindings.http.port, { timeoutMs: cfg.startTimeoutMs });
      }
    }

    // 端口已经有人监听：可能用户自己开了 zju-connect，直接复用，绝不重复拉起。
    const alreadyUp = await this.waitForPort(bindings.http.host, bindings.http.port, { timeoutMs: 800 });
    if (alreadyUp) {
      this.state = 'ready';
      this.external = true;
      this.startedAt = this.now();
      this.lastActivityAt = this.now();
      // 刚确认过端口在监听，节流从此刻算起
      this.lastExternalCheckAt = this.now();
      this.lastError = '';
      this.log(`tunnel already listening on ${bindings.http.host}:${bindings.http.port} — reusing it`);
      this.armIdleTimer();
      return true;
    }

    if (!this.getConfig().studentId || !this.getConfig().password) {
      this.state = 'failed';
      this.lastError = '缺少 studentId/password，无法登录 EasyConnect';
      this.log(this.lastError);
      return false;
    }

    const exe = this.exePath();
    if (!fs.existsSync(exe)) {
      this.state = 'failed';
      this.lastError = `找不到 zju-connect 可执行文件：${exe}`;
      this.log(this.lastError);
      return false;
    }

    // 防多端互踢抢登风暴：若 5 分钟内被服务端连续踢下线 >= 3 次，做短暂温和退避，避免高频互踢触发账号锁定。
    const recentKicks5m = this.recentKicks();
    if (recentKicks5m >= 3 && this.lastKickAt > 0) {
      const defaultBackoff = Math.min(6_000, 1_500 * (recentKicks5m - 2));
      const backoffMs = this.deps.kickBackoffMs !== undefined ? Math.max(0, Number(this.deps.kickBackoffMs)) : defaultBackoff;
      const sinceKick = this.now() - this.lastKickAt;
      if (backoffMs > 0 && sinceKick >= 0 && sinceKick < backoffMs) {
        const waitMs = backoffMs - sinceKick;
        this.log(`multi-login kick backoff: ${recentKicks5m} kicks in 5m — waiting ${waitMs}ms before reconnecting`);
        await new Promise((resolve) => { const t = setTimeout(resolve, waitMs); if (t.unref) t.unref(); });
      }
    }

    this.state = 'starting';
    this.external = false;
    this.degraded = false;
    this.degradedReason = '';
    this.keepAliveFailures = 0;
    this.startAttempts += 1;
    this.stderrLines = [];
    const args = this.buildArgs();
    this.log(`starting zju-connect (${reason || 'on demand'}): ${path.basename(exe)} -server ${cfg.server} -http-bind ${cfg.httpBind}`);

    let child;
    try {
      child = this.spawnImpl(exe, args, {
        cwd: path.dirname(exe),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanChildEnv(),
      });
    } catch (error) {
      this.state = 'failed';
      this.lastError = `无法启动 zju-connect：${error && error.message}`;
      this.log(this.lastError);
      return false;
    }
    this.child = child;
    this.startedAt = this.now();
    this.lastActivityAt = this.now();
    if (this.onPidChange && child.pid) {
      try { this.onPidChange(child.pid); } catch { /* ignore */ }
    }
    let childKickCounted = false;
    const collect = (chunk) => {
      const text = String(chunk);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrLines.push(trimmed);
        if (this.stderrLines.length > STDERR_RING) this.stderrLines.shift();
        if (this.child !== child) continue;
        const signal = classifyTunnelLogLine(trimmed);
        if (signal === 'keepalive_ok') {
          this.keepAliveFailures = 0;
          this.lastKeepAliveOkAt = this.now();
        } else if (signal === 'multi_login_kick') {
          const countKick = !childKickCounted;
          childKickCounted = true;
          this.markDegraded('multi_login_kick', { countKick });
        } else if (signal === 'keepalive_failed') {
          this.keepAliveFailures += 1;
          if (this.keepAliveFailures >= 2 || /VPN client (?:closed|stopped)/i.test(trimmed)) {
            this.markDegraded('keepalive_failed');
          }
        } else if (signal === 'panic') {
          this.markDegraded('panic');
        }
      }
    };
    if (child.stdout) child.stdout.on('data', collect);
    if (child.stderr) child.stderr.on('data', collect);
    const exitedEarly = new Promise((resolve) => {
      child.once('exit', () => resolve(false));
    });
    child.once('exit', (code, signal) => {
      const wasReady = this.state === 'ready' || this.state === 'starting';
      const isCurrentChild = this.child === child;
      if (isCurrentChild) {
        this.child = null;
        if (this.onPidChange) {
          try { this.onPidChange(null); } catch { /* ignore */ }
        }
        this.disposeIdleTimer();
      }
      if (isCurrentChild && this.state !== 'stopped') {
        this.state = 'failed';
        this.abnormalExits += 1;
        if (!this.degradedReason) this.lastDisconnectReason = 'exit';
        const stderrSnippet = this.stderrLines.length ? `：${tail(this.stderrLines).slice(-400)}` : '';
        const hint = diagnoseTunnelFailure(tail(this.stderrLines), '');
        this.lastError = `zju-connect 退出（code=${code} signal=${signal || ''}）${hint ? ` [${hint}]` : ''}${stderrSnippet}`;
        if (wasReady) this.log(this.lastError);
      }
    });
    // 进程如果先自己退了（常见于密码错/服务端不可达），不必干等到 startTimeoutMs。
    const ready = await Promise.race([
      this.waitForPort(bindings.http.host, bindings.http.port, {
        timeoutMs: cfg.startTimeoutMs,
        intervalMs: 300,
      }),
      exitedEarly,
    ]);
    if (!ready) {
      const stderrSnippet = this.stderrLines.length ? `：${tail(this.stderrLines).slice(-400)}` : '';
      const hint = diagnoseTunnelFailure(tail(this.stderrLines), '');
      this.lastError = `隧道未在 ${Math.round(cfg.startTimeoutMs / 1000)}s 内就绪${hint ? ` [${hint}]` : ''}${stderrSnippet}`;
      this.log(this.lastError);
      await this.stop('start-timeout');
      this.state = 'failed';
      return false;
    }

    // 端口 listening 只说明 HTTP 代理起来了；VPN 会话/域名路由还要几百毫秒。
    // 不补这一步，第一个真实请求常会撞上 ECONNRESET。
    const verified = await this.verifyTunnel(cfg.startTimeoutMs);
    if (!verified) {
      this.lastError = `隧道端口已起，但 ${Math.round(cfg.startTimeoutMs / 1000)}s 内无法通过它访问 ${this.probeHost || this.proxyDomains()[0] || '目标域名'}`
        + (this.stderrLines.length ? `：${tail(this.stderrLines).slice(-300)}` : '');
      this.log(this.lastError);
      await this.stop('verify-failed');
      this.state = 'failed';
      return false;
    }

    this.state = 'ready';
    this.lastError = '';
    this.lastActivityAt = this.now();
    this.armIdleTimer();
    this.log(`tunnel ready on ${bindings.http.host}:${bindings.http.port}`);
    return true;
  }

  /** 结束 zju-connect：Windows 用 taskkill /T /F 连子进程一起清掉，并等待进程退出与端口释放。 */
  async stop(reason = 'manual') {
    if (this.stopPromise) return this.stopPromise;
    const runStop = async () => {
      this.disposeIdleTimer();
      const child = this.child;
      const wasExternal = this.external;
      this.child = null;
      this.external = false;
      this.degraded = false;
      this.degradedReason = '';
      this.keepAliveFailures = 0;
      this.lastExternalCheckAt = 0;
      if (reason === 'idle') {
        this.idleStops += 1;
        this.lastDisconnectReason = 'idle';
      } else if (!this.lastDisconnectReason || reason === 'manual') {
        this.lastDisconnectReason = reason || 'manual';
      }
      if (this.state !== 'failed') this.state = 'stopped';
      if (this.onPidChange) {
        try { this.onPidChange(null); } catch { /* ignore */ }
      }
      const waitEvent = (emitter, events, timeoutMs) => new Promise((resolve) => {
        if (!emitter || typeof emitter.once !== 'function') { resolve(); return; }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          for (const ev of events) {
            try { emitter.removeListener(ev, done); } catch { /* ignore */ }
          }
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        for (const ev of events) emitter.once(ev, done);
      });

      if (child && child.pid) {
        this.log(`stopping zju-connect (${reason}) pid=${child.pid}`);
        const shouldAwaitRealKill = !this.deps.spawn || Boolean(this.deps.awaitKill);
        const childAlreadyExited = child.exitCode !== null && child.exitCode !== undefined;
        const childExitWait = (shouldAwaitRealKill && !childAlreadyExited)
          ? waitEvent(child, ['exit', 'close'], 2500)
          : null;
        let killerWait = null;
        try {
          if (process.platform === 'win32') {
            const killer = this.spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            if (killer && typeof killer.on === 'function') {
              killer.on('error', () => { try { child.kill(); } catch { /* ignore */ } });
            }
            if (shouldAwaitRealKill) {
              killerWait = waitEvent(killer, ['exit', 'close', 'error'], 3000);
            }
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          try { child.kill(); } catch { /* ignore */ }
        }
        if (killerWait) await killerWait;
        if (childExitWait) await childExitWait;
        if (shouldAwaitRealKill || typeof this.deps.waitForPortClosed === 'function') {
          const bindings = this.bindings();
          if (bindings.http && bindings.http.port > 0) {
            await this.waitForPortClosed(bindings.http.host, bindings.http.port, { timeoutMs: 2500, intervalMs: 80 });
          }
        }
      } else if (!wasExternal) {
        this.log(`stop requested (${reason}) but no tunnel process is owned by this plugin`);
      } else {
        this.log(`tunnel was external (not started by this plugin) — leaving it alone`);
      }
      if (this.state !== 'failed') this.state = 'stopped';
      return true;
    };
    this.stopPromise = runStop().finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }
}

module.exports = { TunnelManager, diagnoseTunnelFailure, classifyTunnelLogLine, resolveEngineExePath, DEFAULT_EXE_REL };