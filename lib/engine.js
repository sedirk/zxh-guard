'use strict';

/**
 * 融合自 antigravity-acp 的运行时工程化能力（适配 zju-connect v1.3.1）：
 *  1. 数据目录持久化引擎管理（跨 slim .piplug 升级不丢失 zju-connect.exe，内置严格 SHA-256 校验与下载进度）；
 *  2. 插件自有隧道 PID 登记与崩溃残留孤儿进程清理（绝不误杀独立托盘进程）；
 *  3. 原生 Windows clip.exe UTF-16LE（无 BOM）剪贴板写入（解决插件面板 WebView 点击复制失效问题）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFile, execFileSync } = require('node:child_process');
const { resolveEngineExePath, DEFAULT_EXE_REL } = require('./tunnel');

const ENGINE = Object.freeze({
  version: 'v1.3.1',
  url: 'https://github.com/Mythologyli/zju-connect/releases/download/v1.3.1/zju-connect-windows-amd64.zip',
  exeSha256: 'AEE7D8DBBF4DB98FBFF2B36D657094D95F3F6209DC3168914C62AEA01A8732BE',
  expectedZipBytes: 6_200_000,
  expectedExeBytes: 15_052_800,
});

const hashCache = new Map();

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

function verifyEngineFile(file) {
  if (!file) return { exists: false, bytes: 0, sha256: '', valid: false };
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { exists: false, bytes: 0, sha256: '', valid: false };
  }
  if (!st.isFile() || st.size <= 0) {
    return { exists: false, bytes: 0, sha256: '', valid: false };
  }
  const cacheKey = `${path.resolve(file)}|${st.size}|${st.mtimeMs}`;
  let digest = hashCache.get(cacheKey);
  if (!digest) {
    try {
      digest = sha256Buffer(fs.readFileSync(file));
      if (hashCache.size > 16) hashCache.clear();
      hashCache.set(cacheKey, digest);
    } catch {
      return { exists: true, bytes: st.size, sha256: '', valid: false };
    }
  }
  return {
    exists: true,
    bytes: st.size,
    sha256: digest,
    valid: digest === ENGINE.exeSha256,
  };
}

/**
 * 首次加载时若插件内置了校验通过的 bin/zju-connect.exe，自动备份一份到 <dataPath>/runtime/zju-connect.exe，
 * 这样日后使用 slim 包更新插件目录时不会把引擎清掉。
 */
function seedPersistedEngine({ dataPath = '', packageRoot = '', log = () => {} } = {}) {
  if (!dataPath || !packageRoot) return false;
  const persisted = path.join(dataPath, 'runtime', 'zju-connect.exe');
  if (verifyEngineFile(persisted).valid) return false;
  const bundled = path.join(packageRoot, 'bin', 'zju-connect.exe');
  const check = verifyEngineFile(bundled);
  if (!check.valid) return false;
  try {
    const dir = path.dirname(persisted);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${persisted}.${process.pid}.tmp`;
    fs.copyFileSync(bundled, tmp);
    try {
      fs.renameSync(tmp, persisted);
    } catch {
      fs.copyFileSync(tmp, persisted);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    log(`已将校验通过的 zju-connect ${ENGINE.version} 持久化至数据目录`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 仅用于从 GitHub 下载官方 zju-connect 压缩包时读取 Windows 系统代理（不影响网关直连隔离）。
 */
function readWindowsSystemProxy(execImpl = execFileSync) {
  if (process.platform !== 'win32') return '';
  try {
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const out = execImpl('reg.exe', ['query', regKey], {
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
    if (!enabled) return '';
    const match = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (!match) return '';
    let raw = match[1].trim();
    if (!raw) return '';
    if (raw.includes('=')) {
      const pairs = raw.split(';').map((s) => s.trim()).filter(Boolean);
      const httpsPair = pairs.find((p) => /^https=/i.test(p)) || pairs.find((p) => /^http=/i.test(p));
      raw = httpsPair ? httpsPair.split('=')[1] : '';
    }
    if (!raw) return '';
    if (!/^[a-z]+:\/\//i.test(raw)) raw = `http://${raw}`;
    return raw;
  } catch {
    return '';
  }
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      timeout: options.timeout || 180_000,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

function findFileRecursive(dir, targetName) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  const matches = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = findFileRecursive(full, targetName);
      if (sub) matches.push(sub);
    } else if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
      matches.push(full);
    }
  }
  return matches.length === 1 ? matches[0] : (matches[0] || '');
}

function createEngineManager(options = {}) {
  const getDataPath = options.getDataPath || (() => '');
  const getPackageRoot = options.getPackageRoot || (() => '.');
  const getConfig = options.getConfig || (() => null);
  const stopTunnels = options.stopTunnels || (async () => {});
  const log = typeof options.log === 'function' ? options.log : () => {};
  const deps = options.deps || {};

  let installState = {
    phase: 'idle', // idle | downloading | extracting | verifying | ready | error
    received: 0,
    total: ENGINE.expectedZipBytes,
    startedAt: 0,
    error: '',
  };
  let installPromise = null;

  function setInstall(patch) {
    installState = { ...installState, ...patch };
  }

  function status(tunnelSnap = null) {
    const dataPath = getDataPath();
    const packageRoot = getPackageRoot();
    const cfg = getConfig();
    const cfgExePath = (cfg && cfg.tunnel && cfg.tunnel.exePath) || DEFAULT_EXE_REL;
    const activePath = resolveEngineExePath({ cfgExePath, dataPath, packageRoot });
    const persistedPath = dataPath ? path.join(dataPath, 'runtime', 'zju-connect.exe') : '';
    const bundledPath = path.join(packageRoot, 'bin', 'zju-connect.exe');
    const check = verifyEngineFile(activePath);

    let source = 'missing';
    if (check.exists) {
      if (persistedPath && path.resolve(activePath) === path.resolve(persistedPath)) source = 'data';
      else if (path.resolve(activePath) === path.resolve(bundledPath)) source = 'bundled';
      else source = 'custom';
    }

    return {
      version: ENGINE.version,
      expectedSha256: ENGINE.exeSha256,
      ready: check.exists && (source === 'custom' ? check.bytes > 0 : check.valid),
      exists: check.exists,
      valid: check.valid,
      bytes: check.bytes,
      sha256: check.sha256,
      source,
      path: activePath,
      persistedPath,
      bundledPath,
      install: { ...installState },
      tunnel: tunnelSnap,
    };
  }

  async function downloadArchive(zipPath, proxyUrl) {
    const spawnImpl = deps.spawn || spawn;
    const partial = `${zipPath}.part`;
    try { if (fs.existsSync(partial)) fs.unlinkSync(partial); } catch { /* ignore */ }
    const args = ['-L', '--fail', '--connect-timeout', '20', '--retry', '2', '-o', partial, ENGINE.url];
    if (proxyUrl) args.unshift('--proxy', proxyUrl);

    setInstall({
      phase: 'downloading',
      received: 0,
      total: ENGINE.expectedZipBytes,
      startedAt: Date.now(),
      error: '',
    });
    log(`正在下载官方 zju-connect ${ENGINE.version}${proxyUrl ? `（经系统代理 ${proxyUrl}）` : '（直连）'}`);

    const child = spawnImpl('curl.exe', args, { windowsHide: true });
    const timer = setInterval(() => {
      try {
        const size = fs.statSync(partial).size;
        setInstall({ received: size, total: Math.max(ENGINE.expectedZipBytes, size) });
      } catch { /* 尚未落盘 */ }
    }, 400);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`curl 下载失败（退出码 ${code}）`))));
      });
    } finally {
      clearInterval(timer);
    }

    const finalBytes = fs.statSync(partial).size;
    setInstall({ received: finalBytes, total: finalBytes });
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    fs.renameSync(partial, zipPath);
    return finalBytes;
  }

  async function runInstall() {
    if (process.platform !== 'win32' && !deps.allowNonWindows) {
      throw new Error('自动下载仅支持 Windows x64 环境');
    }
    const dataPath = getDataPath();
    const packageRoot = getPackageRoot();
    const targetDir = dataPath ? path.join(dataPath, 'runtime') : path.join(packageRoot, 'bin');
    fs.mkdirSync(targetDir, { recursive: true });

    const tempBase = process.env.PI_SCRATCH_DIR && fs.existsSync(process.env.PI_SCRATCH_DIR)
      ? process.env.PI_SCRATCH_DIR
      : os.tmpdir();
    const stageDir = fs.mkdtempSync(path.join(tempBase, 'zxh-engine-'));
    const zipPath = path.join(stageDir, 'zju-connect.zip');
    const unpackDir = path.join(stageDir, 'unpacked');

    try {
      const proxyUrl = deps.proxyUrl !== undefined ? deps.proxyUrl : readWindowsSystemProxy(deps.execFileSync);
      if (typeof deps.downloadArchive === 'function') {
        await deps.downloadArchive(zipPath, setInstall);
      } else {
        await downloadArchive(zipPath, proxyUrl);
      }

      setInstall({ phase: 'extracting' });
      if (typeof deps.extractArchive === 'function') {
        await deps.extractArchive(zipPath, unpackDir);
      } else {
        fs.mkdirSync(unpackDir, { recursive: true });
        const cmd = `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(unpackDir)} -Force`;
        await runExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 120_000 });
      }

      setInstall({ phase: 'verifying' });
      const extractedExe = findFileRecursive(unpackDir, 'zju-connect.exe');
      if (!extractedExe) {
        throw new Error('压缩包中未找到 zju-connect.exe');
      }
      const check = verifyEngineFile(extractedExe);
      if (!check.valid) {
        throw new Error(`SHA-256 校验不匹配（期望 ${ENGINE.exeSha256.slice(0, 16)}…，实际 ${(check.sha256 || '空').slice(0, 16)}…），已拒绝安装`);
      }

      await stopTunnels('engine upgrade');
      const targetExe = path.join(targetDir, 'zju-connect.exe');
      const tmpExe = `${targetExe}.${process.pid}.tmp`;
      fs.copyFileSync(extractedExe, tmpExe);
      try {
        fs.renameSync(tmpExe, targetExe);
      } catch {
        fs.copyFileSync(tmpExe, targetExe);
        try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
      }

      // 若插件目录 bin/ 下尚无引擎，顺带同步一份以便独立托盘脚本也能直接使用
      const bundledExe = path.join(packageRoot, 'bin', 'zju-connect.exe');
      if (path.resolve(targetExe) !== path.resolve(bundledExe) && !fs.existsSync(bundledExe)) {
        try {
          fs.mkdirSync(path.dirname(bundledExe), { recursive: true });
          fs.copyFileSync(targetExe, bundledExe);
        } catch { /* 插件目录可能只读，忽略 */ }
      }

      hashCache.clear();
      setInstall({ phase: 'ready', error: '' });
      log(`zju-connect ${ENGINE.version} 安装并校验完成：${targetExe}`);
      return status();
    } catch (error) {
      const msg = String((error && error.message) || error).slice(0, 300);
      setInstall({ phase: 'error', error: msg });
      log(`引擎安装失败：${msg}`);
      throw error;
    } finally {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  function startInstall() {
    if (installPromise) {
      return { ok: true, started: false, alreadyRunning: true, status: status() };
    }
    installPromise = runInstall()
      .catch(() => {})
      .finally(() => { installPromise = null; });
    return { ok: true, started: true, status: status() };
  }

  async function cleanupPersisted() {
    const dataPath = getDataPath();
    if (!dataPath) return { ok: false, error: '未配置插件数据目录' };
    const persisted = path.join(dataPath, 'runtime', 'zju-connect.exe');
    await stopTunnels('engine cleanup');
    if (fs.existsSync(persisted)) {
      fs.unlinkSync(persisted);
      hashCache.clear();
      log(`已清理数据目录持久化引擎：${persisted}`);
    }
    setInstall({ phase: 'idle', received: 0, error: '' });
    return { ok: true, status: status() };
  }

  return {
    status,
    startInstall,
    runInstall,
    cleanupPersisted,
  };
}

// --------------------------------------------------------------------------
// 插件自有 zju-connect PID 追踪与崩溃残留清理（绝不触碰独立托盘进程）
// --------------------------------------------------------------------------

function pidRegistryFile(dataPath) {
  return dataPath ? path.join(dataPath, 'plugin-tunnels.json') : '';
}

function readPidRegistry(dataPath) {
  const file = pidRegistryFile(dataPath);
  if (!file || !fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function updateTrackedPid(dataPath, slot, pid) {
  const file = pidRegistryFile(dataPath);
  if (!file) return;
  try {
    const current = readPidRegistry(dataPath);
    if (pid && Number(pid) > 0) {
      current[slot] = { pid: Number(pid), recordedAt: new Date().toISOString() };
    } else {
      delete current[slot];
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (Object.keys(current).length === 0) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return;
    }
    fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  } catch { /* ignore */ }
}

function readTrayOwnedPid(tempDir = os.tmpdir()) {
  const trayState = path.join(tempDir, 'nuaa-campus-vpn.json');
  if (!fs.existsSync(trayState)) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(trayState, 'utf8'));
    return Number(parsed && parsed.pid) || 0;
  } catch {
    return 0;
  }
}

function isZjuConnectPid(pid, execImpl = execFileSync) {
  if (!pid || pid <= 0) return false;
  if (process.platform !== 'win32') {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  try {
    const out = execImpl('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
    return /"zju-connect\.exe"/i.test(out);
  } catch {
    return false;
  }
}

function reapTrackedOrphans({ dataPath = '', activePids = [], log = () => {}, deps = {} } = {}) {
  if (!dataPath) return 0;
  const registry = readPidRegistry(dataPath);
  const slots = Object.entries(registry);
  if (slots.length === 0) return 0;

  const trayPid = readTrayOwnedPid(deps.tempDir || os.tmpdir());
  const activeSet = new Set(activePids.filter(Boolean).map(Number));
  const checkPid = deps.isZjuConnectPid || ((pid) => isZjuConnectPid(pid, deps.execFileSync));
  const killPid = deps.killPid || ((pid) => {
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000, stdio: 'ignore' });
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    }
  });

  let reaped = 0;
  for (const [slot, info] of slots) {
    const pid = Number(info && info.pid) || 0;
    if (!pid || activeSet.has(pid)) continue;
    if (trayPid && pid === trayPid) {
      updateTrackedPid(dataPath, slot, null);
      continue;
    }
    if (checkPid(pid)) {
      killPid(pid);
      reaped += 1;
    }
    updateTrackedPid(dataPath, slot, null);
  }
  if (reaped > 0) {
    log(`已清理 ${reaped} 个上次异常退出残留的插件隧道进程（避免单会话互踢）`);
  }
  return reaped;
}

// --------------------------------------------------------------------------
// 原生剪贴板复制（免 clipboard.write 权限弹窗，支持插件面板一键复制）
// --------------------------------------------------------------------------

async function writeClipboardText(text, options = {}) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (!value || value.length > 65536) {
    return { ok: false, error: '复制内容为空或超出长度限制' };
  }
  const hostPi = options.pi;
  if (hostPi && hostPi.clipboard && typeof hostPi.clipboard.writeText === 'function') {
    try {
      await hostPi.clipboard.writeText(value);
      return { ok: true, method: 'host', length: value.length };
    } catch { /* 无宿主剪贴板权限时自动走系统原生通道 */ }
  }

  if (process.env.ZXH_DISABLE_SYSTEM_CLIPBOARD === '1' && !options.spawnSync) {
    return { ok: false, error: '系统剪贴板已在测试模式下禁用' };
  }
  const runSync = options.spawnSync || spawnSync;
  if ((options.platform || process.platform) === 'win32') {
    try {
      // UTF-16LE（无 BOM）直传 clip.exe，ASCII 与中文路径均零乱码、无首字符 \uFEFF 污染
      const res = runSync('clip.exe', [], {
        input: Buffer.from(value, 'utf16le'),
        windowsHide: true,
        timeout: 3000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (!res.error && res.status === 0) {
        return { ok: true, method: 'clip.exe', length: value.length };
      }
      return { ok: false, error: (res.error && res.error.message) || `clip.exe 退出码 ${res.status}` };
    } catch (error) {
      return { ok: false, error: (error && error.message) || 'clip.exe 调用失败' };
    }
  }

  return { ok: false, error: '当前系统环境不支持免权限剪贴板写入' };
}

module.exports = {
  ENGINE,
  verifyEngineFile,
  seedPersistedEngine,
  readWindowsSystemProxy,
  createEngineManager,
  updateTrackedPid,
  reapTrackedOrphans,
  writeClipboardText,
};
