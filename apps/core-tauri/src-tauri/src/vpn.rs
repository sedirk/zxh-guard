use crate::job_guard::ChildJobGuard;
use crate::pac;
use crate::sysproxy::{ProxyMode, SystemProxyManager, SystemProxyStatus};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, RwLock};

pub const PINNED_ZJU_CONNECT_SHA256: &str =
    "aee7d8dbbf4db98fbff2b36d657094d95f3f6209dc3168914c62aea01a8732be";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VpnState {
    Stopped,
    Starting,
    Ready,
    Degraded,
    Reconnecting,
    Kicked,
    Failed,
}

impl VpnState {
    pub fn as_str(&self) -> &'static str {
        match self {
            VpnState::Stopped => "stopped",
            VpnState::Starting => "starting",
            VpnState::Ready => "ready",
            VpnState::Degraded => "degraded",
            VpnState::Reconnecting => "reconnecting",
            VpnState::Kicked => "kicked",
            VpnState::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogSignal {
    None,
    MultiLoginKick,
    KeepaliveOk,
    KeepaliveFailed,
    AuthFailed,
    Panic,
    Connected,
}

/// Pure structured log classifier for `zju-connect` stdout/stderr lines.
pub fn classify_zju_log_line(line: &str) -> LogSignal {
    let lower = line.to_ascii_lowercase();
    if lower.contains("shutdown")
        || lower.contains("kicked")
        || lower.contains("another device")
        || lower.contains("other place")
        || line.contains("异地登录")
        || line.contains("已被踢")
        || line.contains("强制下线")
    {
        return LogSignal::MultiLoginKick;
    }
    if lower.contains("panic:") || lower.contains("fatal error:") {
        return LogSignal::Panic;
    }
    if lower.contains("wrong username or password")
        || lower.contains("invalid username or password")
        || lower.contains("auth failed")
        || lower.contains("login failed")
        || line.contains("用户名或密码错误")
        || line.contains("认证失败")
    {
        return LogSignal::AuthFailed;
    }
    if lower.contains("keepalive failed")
        || lower.contains("keep-alive failed")
        || lower.contains("vpn client closed")
        || lower.contains("connection closed by remote")
        || lower.contains("eof while reading")
        || lower.contains("broken pipe")
    {
        return LogSignal::KeepaliveFailed;
    }
    if lower.contains("keepalive") && (lower.contains("ok") || lower.contains("success")) {
        return LogSignal::KeepaliveOk;
    }
    if lower.contains("http proxy listening")
        || lower.contains("socks5 proxy listening")
        || lower.contains("login succeeded")
        || lower.contains("successfully logged in")
        || lower.contains("vpn connected")
    {
        return LogSignal::Connected;
    }
    LogSignal::None
}

pub fn redact_line(line: &str, password: &str, student_id: &str) -> String {
    let mut out = line.to_string();
    if !password.is_empty() {
        out = out.replace(password, "******");
    }
    if student_id.len() >= 4 {
        let masked = format!(
            "{}***{}",
            &student_id[..2],
            &student_id[student_id.len() - 2..]
        );
        out = out.replace(student_id, &masked);
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnConfig {
    pub enabled: bool,
    pub server: String,
    pub port: u16,
    pub student_id: String,
    pub password: String,
    pub http_port: u16,
    pub socks_port: u16,
    pub bind_interface: String,
    pub domains: Vec<String>,
    pub api_base_url: String,
    pub start_timeout_ms: u64,
    pub idle_timeout_ms: u64,
    pub health_probe_interval_secs: u64,
    pub auto_reconnect: bool,
    pub max_reconnect_attempts: u32,
    pub skip_domain_resource: bool,
    pub extra_args: Vec<String>,
    pub binary_path: String,
}
impl Default for VpnConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            server: "v.nuaa.edu.cn".to_string(),
            port: 443,
            student_id: String::new(),
            password: String::new(),
            http_port: 11081,
            socks_port: 11080,
            bind_interface: String::new(),
            domains: vec!["nuaa.edu.cn".to_string(), "token.nuaa.edu.cn".to_string()],
            api_base_url: "https://token.nuaa.edu.cn/v1".to_string(),
            start_timeout_ms: 25_000,
            idle_timeout_ms: 1_200_000, // 20m only for non-pinned on-demand API use
            health_probe_interval_secs: 45,
            auto_reconnect: true,
            max_reconnect_attempts: 5,
            skip_domain_resource: false,
            extra_args: Vec::new(),
            binary_path: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeOutcome {
    pub ok: bool,
    pub checked_at: String,
    pub latency_ms: u64,
    pub http_status: Option<u16>,
    pub off_campus_html: bool,
    pub target_url: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnSnapshot {
    pub state: VpnState,
    pub running: bool,
    pub ready: bool,
    pub degraded: bool,
    pub kicked: bool,
    pub pinned_by_user: bool,
    pub pid: Option<u32>,
    pub server: String,
    pub port: u16,
    pub http_port: u16,
    pub socks_port: u16,
    pub http_bind: String,
    pub socks_bind: String,
    pub http_proxy_url: String,
    pub socks_proxy_url: String,
    pub pac_url: String,
    pub domains: Vec<String>,
    pub binary_path: Option<String>,
    pub binary_sha256_ok: bool,
    pub credentials_configured: bool,
    pub started_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub last_error: Option<String>,
    pub hint: Option<String>,
    pub reconnect_attempts: u32,
    pub reconnect_count: u32,
    pub kick_count: u32,
    pub max_reconnect_attempts: u32,
    pub keepalive_failures: u32,
    pub consecutive_probe_failures: u32,
    pub last_probe: Option<ProbeOutcome>,
    pub system_proxy: SystemProxyStatus,
    pub recent_logs: Vec<String>,
}

struct InnerState {
    state: VpnState,
    pinned_by_user: bool,
    desired_running: bool,
    pid: Option<u32>,
    started_at: Option<String>,
    last_activity: Instant,
    last_activity_iso: Option<String>,
    last_real_ok: Option<Instant>,
    last_port_ok: Option<Instant>,
    last_error: Option<String>,
    hint: Option<String>,
    reconnect_attempts: u32,
    reconnect_count: u32,
    kick_count: u32,
    keepalive_failures: u32,
    consecutive_probe_failures: u32,
    last_probe: Option<ProbeOutcome>,
    recent_logs: VecDeque<String>,
    active_binary: Option<PathBuf>,
    binary_sha_ok: bool,
    pac_url: String,
}

impl InnerState {
    fn new(pac_url: String) -> Self {
        Self {
            state: VpnState::Stopped,
            pinned_by_user: false,
            desired_running: false,
            pid: None,
            started_at: None,
            last_activity: Instant::now(),
            last_activity_iso: None,
            last_real_ok: None,
            last_port_ok: None,
            last_error: None,
            hint: None,
            reconnect_attempts: 0,
            reconnect_count: 0,
            kick_count: 0,
            keepalive_failures: 0,
            consecutive_probe_failures: 0,
            last_probe: None,
            recent_logs: VecDeque::with_capacity(80),
            active_binary: None,
            binary_sha_ok: false,
            pac_url,
        }
    }

    fn push_log(&mut self, msg: String) {
        if self.recent_logs.len() >= 80 {
            self.recent_logs.pop_front();
        }
        self.recent_logs.push_back(format!(
            "[{}] {}",
            chrono::Local::now().format("%H:%M:%S"),
            msg
        ));
    }
}

#[derive(Debug, Clone)]
struct CachedBinaryCheck {
    configured_path: String,
    resolved_path: Option<PathBuf>,
    file_len: u64,
    modified: Option<std::time::SystemTime>,
    sha_ok: bool,
    checked_at: Instant,
}

pub struct UnifiedVpnManager {
    data_dir: PathBuf,
    app_root: PathBuf,
    config: RwLock<VpnConfig>,
    inner: RwLock<InnerState>,
    child: Mutex<Option<Child>>,
    op_lock: Mutex<()>,
    binary_cache: std::sync::Mutex<Option<CachedBinaryCheck>>,
    proxy_mgr: SystemProxyManager,
    job_guard: Option<ChildJobGuard>,
}

impl UnifiedVpnManager {
    pub fn new(data_dir: PathBuf, app_root: PathBuf, pac_url: String) -> Arc<Self> {
        let proxy_mgr = SystemProxyManager::new(&data_dir);
        let cfg = load_vpn_config_from_disk(&data_dir);
        let mgr = Arc::new(Self {
            data_dir,
            app_root,
            config: RwLock::new(cfg),
            inner: RwLock::new(InnerState::new(pac_url)),
            child: Mutex::new(None),
            op_lock: Mutex::new(()),
            binary_cache: std::sync::Mutex::new(None),
            proxy_mgr,
            job_guard: ChildJobGuard::new(),
        });
        mgr
    }

    pub async fn set_pac_url(&self, pac_url: String) {
        let mut inner = self.inner.write().await;
        inner.pac_url = pac_url;
    }

    pub async fn reload_config(&self) {
        let cfg = load_vpn_config_from_disk(&self.data_dir);
        {
            let mut guard = self.config.write().await;
            *guard = cfg;
        }
        if let Ok(mut cache) = self.binary_cache.lock() {
            *cache = None;
        }
    }
    pub async fn current_config(&self) -> VpnConfig {
        self.config.read().await.clone()
    }

    pub async fn generate_pac(&self) -> String {
        let cfg = self.config.read().await.clone();
        let api_host = pac::normalize_domain(&cfg.api_base_url);
        let domains = pac::merge_campus_domains(&cfg.domains, api_host.as_deref());
        pac::generate_pac_script(cfg.http_port, cfg.socks_port, &domains)
    }

    pub async fn touch(&self) {
        let mut inner = self.inner.write().await;
        inner.last_activity = Instant::now();
        inner.last_activity_iso = Some(chrono::Utc::now().to_rfc3339());
        if inner.state == VpnState::Ready {
            inner.last_real_ok = Some(Instant::now());
        }
    }

    pub async fn snapshot(&self) -> VpnSnapshot {
        let cfg = self.config.read().await.clone();
        let inner = self.inner.read().await;
        let api_host = pac::normalize_domain(&cfg.api_base_url);
        let domains = pac::merge_campus_domains(&cfg.domains, api_host.as_deref());
        let (bin_path, sha_ok) = if let Some(ref p) = inner.active_binary {
            (Some(p.to_string_lossy().to_string()), inner.binary_sha_ok)
        } else {
            let (found, ok) = self.resolve_binary_cached(&cfg);
            (found.map(|p| p.to_string_lossy().to_string()), ok)
        };
        let running = matches!(
            inner.state,
            VpnState::Starting | VpnState::Ready | VpnState::Degraded | VpnState::Reconnecting
        ) && inner.pid.is_some();

        VpnSnapshot {
            state: inner.state,
            running,
            ready: inner.state == VpnState::Ready,
            degraded: inner.state == VpnState::Degraded,
            kicked: inner.state == VpnState::Kicked,
            pinned_by_user: inner.pinned_by_user,
            pid: inner.pid,
            server: cfg.server.clone(),
            port: cfg.port,
            http_port: cfg.http_port,
            socks_port: cfg.socks_port,
            http_bind: format!("127.0.0.1:{}", cfg.http_port),
            socks_bind: format!("127.0.0.1:{}", cfg.socks_port),
            http_proxy_url: format!("http://127.0.0.1:{}", cfg.http_port),
            socks_proxy_url: format!("socks5://127.0.0.1:{}", cfg.socks_port),
            pac_url: inner.pac_url.clone(),
            domains,
            binary_path: bin_path,
            binary_sha256_ok: sha_ok,
            credentials_configured: !cfg.student_id.trim().is_empty()
                && !cfg.password.trim().is_empty(),
            started_at: inner.started_at.clone(),
            last_activity_at: inner.last_activity_iso.clone(),
            last_error: inner.last_error.clone(),
            hint: inner.hint.clone(),
            reconnect_attempts: inner.reconnect_attempts,
            reconnect_count: inner.reconnect_count,
            kick_count: inner.kick_count,
            max_reconnect_attempts: cfg.max_reconnect_attempts,
            keepalive_failures: inner.keepalive_failures,
            consecutive_probe_failures: inner.consecutive_probe_failures,
            last_probe: inner.last_probe.clone(),
            system_proxy: self.proxy_mgr.read_status(),
            recent_logs: inner.recent_logs.iter().cloned().collect(),
        }
    }

    pub async fn set_system_proxy_mode(&self, mode: ProxyMode) -> Result<VpnSnapshot, String> {
        let cfg = self.config.read().await.clone();
        let pac_url = self.inner.read().await.pac_url.clone();
        if mode != ProxyMode::Direct {
            // Ensure VPN is active if user activates PAC or Global system proxy
            let is_ready = self.inner.read().await.state == VpnState::Ready;
            if !is_ready {
                return Err("请先启动校园 VPN，再开启 PAC 或全局系统代理".to_string());
            }
        }
        self.proxy_mgr.apply_mode(mode, cfg.http_port, &pac_url)?;
        {
            let mut inner = self.inner.write().await;
            inner.push_log(format!("系统代理模式切换为: {}", mode.as_str()));
        }
        Ok(self.snapshot().await)
    }

    /// Ensure the single unified VPN tunnel is started and genuinely healthy.
    /// `pinned = true` when initiated by user (tray / UI); `pinned = false` for on-demand AI API use.
    pub async fn ensure_ready(
        self: &Arc<Self>,
        pinned: bool,
        force_restart: bool,
    ) -> Result<VpnSnapshot, String> {
        // Lock-free fast path (no op_lock contention, no config.json disk reload) when already Ready.
        if !force_restart {
            let (is_ready, recently_verified) = {
                let inner = self.inner.read().await;
                let ok = inner.state == VpnState::Ready && inner.pid.is_some();
                let recent = inner
                    .last_port_ok
                    .map(|t| t.elapsed() < Duration::from_secs(5))
                    .unwrap_or(false);
                (ok, recent)
            };
            if is_ready {
                let child_alive = {
                    let mut child_guard = self.child.lock().await;
                    match child_guard.as_mut() {
                        Some(c) => matches!(c.try_wait(), Ok(None)),
                        None => false,
                    }
                };
                if child_alive {
                    let port_ok = if recently_verified {
                        true
                    } else {
                        let http_port = self.config.read().await.http_port;
                        tcp_port_open(http_port, Duration::from_millis(400)).await
                    };
                    if port_ok {
                        {
                            let mut inner = self.inner.write().await;
                            if pinned {
                                inner.pinned_by_user = true;
                            }
                            inner.last_activity = Instant::now();
                            inner.last_activity_iso = Some(chrono::Utc::now().to_rfc3339());
                            if !recently_verified {
                                inner.last_port_ok = Some(Instant::now());
                            }
                        }
                        return Ok(self.snapshot().await);
                    }
                }
            }
        }

        let _guard = self.op_lock.lock().await;
        let effective_pinned = pinned || self.inner.read().await.pinned_by_user;
        self.reload_config().await;

        if force_restart {
            self.stop_locked(false).await?;
        } else {
            let (alive, cur_state) = {
                let mut child_guard = self.child.lock().await;
                let alive = match child_guard.as_mut() {
                    Some(c) => matches!(c.try_wait(), Ok(None)),
                    None => false,
                };
                let inner = self.inner.read().await;
                (alive, inner.state)
            };
            if alive && cur_state == VpnState::Ready {
                let http_port = self.config.read().await.http_port;
                if tcp_port_open(http_port, Duration::from_millis(500)).await {
                    {
                        let mut inner = self.inner.write().await;
                        if effective_pinned {
                            inner.pinned_by_user = true;
                        }
                        inner.last_activity = Instant::now();
                        inner.last_activity_iso = Some(chrono::Utc::now().to_rfc3339());
                        inner.last_port_ok = Some(Instant::now());
                    }
                    return Ok(self.snapshot().await);
                }
                // Port died under us -> tear down cleanly before restart
                self.stop_locked(false).await?;
            } else if alive && cur_state == VpnState::Degraded {
                // Re-probe active Degraded child before tearing down so transient upstream blips recover in place
                // instead of falling through into start_locked and failing with "port occupied".
                let http_port = self.config.read().await.http_port;
                if tcp_port_open(http_port, Duration::from_millis(500)).await {
                    let probe = self.probe_live().await;
                    if probe.ok {
                        {
                            let mut inner = self.inner.write().await;
                            if effective_pinned {
                                inner.pinned_by_user = true;
                            }
                            inner.last_activity = Instant::now();
                            inner.last_activity_iso = Some(chrono::Utc::now().to_rfc3339());
                            inner.last_port_ok = Some(Instant::now());
                        }
                        return Ok(self.snapshot().await);
                    }
                }
                self.stop_locked(false).await?;
            } else if alive {
                // Cleanly stop any lingering child before spawning a fresh one to avoid self-port conflict
                self.stop_locked(false).await?;
            }
        }

        self.start_locked(effective_pinned).await
    }

    pub async fn stop(self: &Arc<Self>) -> Result<VpnSnapshot, String> {
        let _guard = self.op_lock.lock().await;
        self.stop_locked(true).await?;
        Ok(self.snapshot().await)
    }

    pub async fn restart(self: &Arc<Self>, pinned: bool) -> Result<VpnSnapshot, String> {
        self.ensure_ready(pinned, true).await
    }

    /// Perform an active end-to-end probe through the unified VPN HTTP proxy against
    /// the campus AI gateway (or campus target), distinguishing genuine connectivity
    /// from "port listening but EasyConnect session dead" (假在线).
    pub async fn probe_live(self: &Arc<Self>) -> ProbeOutcome {
        let cfg = self.config.read().await.clone();
        let outcome = run_proxy_probe(&cfg).await;
        {
            let mut inner = self.inner.write().await;
            inner.last_probe = Some(outcome.clone());
            if outcome.ok {
                inner.consecutive_probe_failures = 0;
                inner.keepalive_failures = 0;
                inner.last_real_ok = Some(Instant::now());
                if inner.state == VpnState::Degraded {
                    inner.state = VpnState::Ready;
                    inner.last_error = None;
                    inner.hint = None;
                    inner.push_log(format!("业务探活恢复正常 ({}ms)", outcome.latency_ms));
                }
            } else {
                inner.consecutive_probe_failures = inner.consecutive_probe_failures.saturating_add(1);
                if inner.state == VpnState::Ready {
                    inner.state = VpnState::Degraded;
                    inner.last_error = Some(outcome.detail.clone());
                    inner.hint = Some(
                        "检测到 VPN 端口在线但校内业务探活失败（假在线），守护将自动重连"
                            .to_string(),
                    );
                }
                inner.push_log(format!("业务探活失败: {}", outcome.detail));
            }
        }
        outcome
    }

    /// Start background watchdog loop to prevent silent disconnects & fake-online hangs.
    pub fn spawn_watchdog(self: &Arc<Self>) {
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(15));
            loop {
                tick.tick().await;
                mgr.watchdog_step().await;
            }
        });
    }

    async fn watchdog_step(self: &Arc<Self>) {
        let cfg = self.config.read().await.clone();

        // 1. Check if child process exited unexpectedly
        let exited_status = {
            let mut child_guard = self.child.lock().await;
            match child_guard.as_mut() {
                Some(c) => match c.try_wait() {
                    Ok(Some(status)) => {
                        *child_guard = None;
                        Some(status.code())
                    }
                    _ => None,
                },
                None => None,
            }
        };

        if let Some(code) = exited_status {
            let mut inner = self.inner.write().await;
            inner.pid = None;
            if inner.state != VpnState::Kicked && inner.state != VpnState::Stopped {
                inner.state = VpnState::Failed;
                inner.last_error = Some(format!("zju-connect 进程意外退出 (exit={:?})", code));
                inner.push_log(format!("看门狗检测到 zju-connect 意外退出 (exit={:?})", code));
            }
        }

        let (state, desired, pinned, last_activity, last_real_ok, attempts) = {
            let inner = self.inner.read().await;
            (
                inner.state,
                inner.desired_running,
                inner.pinned_by_user,
                inner.last_activity,
                inner.last_real_ok,
                inner.reconnect_attempts,
            )
        };

        // 2. Idle shutdown ONLY for non-pinned on-demand API sessions
        if state == VpnState::Ready
            && !pinned
            && cfg.idle_timeout_ms > 0
            && last_activity.elapsed() > Duration::from_millis(cfg.idle_timeout_ms)
        {
            if let Ok(_guard) = self.op_lock.try_lock() {
                let _ = self.stop_locked(true).await;
                let mut inner = self.inner.write().await;
                inner.push_log("按需 API 隧道闲置超时，已自动释放会话".to_string());
            }
            return;
        }

        // 3. Active health probe when Ready / Degraded and interval elapsed
        if matches!(state, VpnState::Ready | VpnState::Degraded) {
            let interval = Duration::from_secs(cfg.health_probe_interval_secs.max(20));
            let need_probe = match last_real_ok {
                Some(t) => t.elapsed() >= interval,
                None => true,
            };
            if need_probe {
                let _ = self.probe_live().await;
            }
        }

        // 4. Controlled auto-reconnect on Degraded (>=2 probe fails) or Failed (never on Kicked!)
        let should_reconnect = {
            let inner = self.inner.read().await;
            desired
                && cfg.auto_reconnect
                && inner.state != VpnState::Kicked
                && (inner.state == VpnState::Failed
                    || (inner.state == VpnState::Degraded
                        && (inner.consecutive_probe_failures >= 2
                            || inner.keepalive_failures >= 2)))
                && attempts < cfg.max_reconnect_attempts
        };

        if should_reconnect {
            let backoff_secs = match attempts {
                0 => 3,
                1 => 8,
                2 => 20,
                _ => 40,
            };
            {
                let mut inner = self.inner.write().await;
                inner.state = VpnState::Reconnecting;
                inner.reconnect_attempts = inner.reconnect_attempts.saturating_add(1);
                inner.reconnect_count = inner.reconnect_count.saturating_add(1);
                inner.hint = Some(format!(
                    "检测到断联，正在自动重连（第 {}/{} 次，等待 {}s）",
                    inner.reconnect_attempts, cfg.max_reconnect_attempts, backoff_secs
                ));
                let attempts_now = inner.reconnect_attempts;
                inner.push_log(format!(
                    "触发看门狗自动重连（{}/{}），退避 {}s",
                    attempts_now, cfg.max_reconnect_attempts, backoff_secs
                ));
            }
            tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
            // Re-check user didn't stop or get kicked during backoff
            let still_wanted = {
                let inner = self.inner.read().await;
                inner.desired_running && inner.state != VpnState::Kicked
            };
            if still_wanted {
                let _ = self.ensure_ready(pinned, true).await;
            }
        }
    }

    async fn start_locked(self: &Arc<Self>, pinned: bool) -> Result<VpnSnapshot, String> {
        let cfg = self.config.read().await.clone();
        if cfg.student_id.trim().is_empty() || cfg.password.trim().is_empty() {
            let msg = "尚未配置校园 VPN 学号或密码，请先在主核「设置 / VPN」中填写".to_string();
            let mut inner = self.inner.write().await;
            inner.state = VpnState::Failed;
            inner.last_error = Some(msg.clone());
            inner.hint = Some(msg.clone());
            return Err(msg);
        }

        let bin = self.locate_zju_connect_sync(&cfg).ok_or_else(|| {
            "未找到 zju-connect.exe，请在主核「设置 → 引擎管理」中一键安装".to_string()
        })?;
        let sha_ok = verify_zju_connect_sha256(&bin);

        // If an orphan process is squatting on our port, do NOT blindly reuse an unknown half-dead proxy
        if tcp_port_open(cfg.http_port, Duration::from_millis(350)).await {
            let msg = format!(
                "本地端口 127.0.0.1:{} 已被其他进程占用（可能是旧版插件或残留 zju-connect），请先关闭旧版隧道或在设置中更换端口",
                cfg.http_port
            );
            let mut inner = self.inner.write().await;
            inner.state = VpnState::Failed;
            inner.last_error = Some(msg.clone());
            inner.hint = Some(msg.clone());
            return Err(msg);
        }

        {
            let mut inner = self.inner.write().await;
            inner.state = VpnState::Starting;
            inner.desired_running = true;
            if pinned {
                inner.pinned_by_user = true;
            }
            inner.last_error = None;
            inner.hint = Some("正在建立统一校园 VPN 隧道并进行真实链路校验...".to_string());
            inner.keepalive_failures = 0;
            inner.consecutive_probe_failures = 0;
            inner.active_binary = Some(bin.clone());
            inner.binary_sha_ok = sha_ok;
            inner.push_log(format!(
                "启动统一 VPN: {}:{} -> HTTP :{} / SOCKS :{}",
                cfg.server, cfg.port, cfg.http_port, cfg.socks_port
            ));
        }

        let mut cmd = Command::new(&bin);
        for arg in build_zju_connect_args(&cfg) {
            cmd.arg(arg);
        }
        // Scrub proxy env vars so zju-connect connects directly to v.nuaa.edu.cn
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
        ] {
            cmd.env_remove(key);
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            format!("拉起 zju-connect.exe 失败: {}", e)
        })?;

        let pid = child.id();
        if let (Some(p), Some(ref job)) = (pid, &self.job_guard) {
            let _ = job.assign_pid(p);
        }

        // Attach async log readers to classify keepalive / multi-login kick in real time
        if let Some(stdout) = child.stdout.take() {
            self.attach_log_stream(stdout, cfg.password.clone(), cfg.student_id.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            self.attach_log_stream(stderr, cfg.password.clone(), cfg.student_id.clone());
        }

        {
            let mut child_guard = self.child.lock().await;
            *child_guard = Some(child);
        }
        {
            let mut inner = self.inner.write().await;
            inner.pid = pid;
            inner.started_at = Some(chrono::Utc::now().to_rfc3339());
            inner.last_activity = Instant::now();
            inner.last_activity_iso = Some(chrono::Utc::now().to_rfc3339());
        }

        // Wait for local HTTP port readiness while watching for premature exit
        let deadline = Instant::now() + Duration::from_millis(cfg.start_timeout_ms.max(8_000));
        let mut port_ready = false;
        while Instant::now() < deadline {
            {
                let mut child_guard = self.child.lock().await;
                if let Some(c) = child_guard.as_mut() {
                    if let Ok(Some(exit)) = c.try_wait() {
                        *child_guard = None;
                        let mut inner = self.inner.write().await;
                        inner.pid = None;
                        if inner.state != VpnState::Kicked {
                            inner.state = VpnState::Failed;
                        }
                        let msg = inner
                            .last_error
                            .clone()
                            .unwrap_or_else(|| format!("zju-connect 启动阶段退出 (exit={:?})", exit.code()));
                        inner.last_error = Some(msg.clone());
                        return Err(msg);
                    }
                }
            }
            if tcp_port_open(cfg.http_port, Duration::from_millis(300)).await {
                port_ready = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        if !port_ready {
            self.stop_locked(false).await?;
            let msg = format!(
                "等待 VPN 本地代理端口 127.0.0.1:{} 超时（{}ms）",
                cfg.http_port, cfg.start_timeout_ms
            );
            let mut inner = self.inner.write().await;
            inner.state = VpnState::Failed;
            inner.last_error = Some(msg.clone());
            inner.hint = Some("请检查校园网门户 v.nuaa.edu.cn 是否可达以及学号密码是否正确".to_string());
            return Err(msg);
        }

        // Wait brief routing settle window then execute genuine end-to-end probe
        tokio::time::sleep(Duration::from_millis(1200)).await;
        let probe = run_proxy_probe(&cfg).await;
        {
            let mut inner = self.inner.write().await;
            inner.last_probe = Some(probe.clone());
            if inner.state == VpnState::Kicked {
                return Err(inner
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "学号在别处登录，已被踢下线".to_string()));
            }
            if probe.ok {
                inner.state = VpnState::Ready;
                inner.reconnect_attempts = 0;
                inner.consecutive_probe_failures = 0;
                inner.keepalive_failures = 0;
                inner.last_real_ok = Some(Instant::now());
                inner.last_port_ok = Some(Instant::now());
                inner.last_error = None;
                inner.hint = None;
                inner.push_log(format!(
                    "统一校园 VPN 就绪并通过真实链路探活 ({}ms, HTTP {:?})",
                    probe.latency_ms, probe.http_status
                ));
                // Port is up, process alive, but real campus probe failed -> explicitly Degraded (never fake Ready)
                inner.state = VpnState::Degraded;
                inner.consecutive_probe_failures = 1;
                inner.last_error = Some(probe.detail.clone());
                inner.hint = Some(format!(
                    "VPN 端口已监听，但校内真实探活未通过：{}（看门狗将继续校验并在需要时自动重连）",
                    probe.detail
                ));
                inner.push_log(format!("端口就绪但真实探活未通过，标记 Degraded: {}", probe.detail));
            }
        }

        Ok(self.snapshot().await)
    }

    async fn stop_locked(&self, restore_proxy: bool) -> Result<(), String> {
        let cfg = self.config.read().await.clone();
        if restore_proxy {
            let _ = self.proxy_mgr.restore_if_owned();
        }
        {
            let mut inner = self.inner.write().await;
            inner.desired_running = false;
            inner.pinned_by_user = false;
            inner.reconnect_attempts = 0;
        }

        let taken = {
            let mut child_guard = self.child.lock().await;
            child_guard.take()
        };

        if let Some(mut child) = taken {
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(4), child.wait()).await;
        }

        // Wait strictly until HTTP & SOCKS ports are actually released
        let release_deadline = Instant::now() + Duration::from_secs(6);
        let mut released = false;
        while Instant::now() < release_deadline {
            let http_open = tcp_port_open(cfg.http_port, Duration::from_millis(200)).await;
            let socks_open = tcp_port_open(cfg.socks_port, Duration::from_millis(200)).await;
            if !http_open && !socks_open {
                released = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        {
            let mut inner = self.inner.write().await;
            inner.pid = None;
            inner.state = VpnState::Stopped;
            inner.keepalive_failures = 0;
            inner.consecutive_probe_failures = 0;
            inner.last_port_ok = None;
            inner.started_at = None;
            if !released {
                inner.hint = Some(format!(
                    "已终止 VPN 进程，但端口 :{} 释放超时，可能有外部实例占用",
                    cfg.http_port
                ));
            } else {
                inner.hint = None;
                inner.last_error = None;
            }
            inner.push_log(if released {
                "统一校园 VPN 已完全停止且端口已释放".to_string()
            } else {
                "已停止子进程，但本地端口尚未完全释放".to_string()
            });
        }

        Ok(())
    }

    fn resolve_binary_cached(&self, cfg: &VpnConfig) -> (Option<PathBuf>, bool) {
        let configured = cfg.binary_path.trim();
        if let Ok(guard) = self.binary_cache.lock() {
            if let Some(ref cached) = *guard {
                if cached.configured_path == configured
                    && cached.checked_at.elapsed() < Duration::from_secs(30)
                {
                    match &cached.resolved_path {
                        Some(p) => {
                            if let Ok(meta) = fs::metadata(p) {
                                let mtime = meta.modified().ok();
                                if meta.len() == cached.file_len && mtime == cached.modified {
                                    return (Some(p.clone()), cached.sha_ok);
                                }
                            }
                        }
                        None => return (None, false),
                    }
                }
            }
        }
        let found = self.locate_zju_connect_sync(cfg);
        let (file_len, modified, sha_ok) = match &found {
            Some(p) => {
                let meta = fs::metadata(p).ok();
                let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let mtime = meta.and_then(|m| m.modified().ok());
                let ok = verify_zju_connect_sha256(p);
                (len, mtime, ok)
            }
            None => (0, None, false),
        };
        if let Ok(mut guard) = self.binary_cache.lock() {
            *guard = Some(CachedBinaryCheck {
                configured_path: configured.to_string(),
                resolved_path: found.clone(),
                file_len,
                modified,
                sha_ok,
                checked_at: Instant::now(),
            });
        }
        (found, sha_ok)
    }

    fn locate_zju_connect_sync(&self, cfg: &VpnConfig) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        let bp = cfg.binary_path.trim();
        if !bp.is_empty() {
            let raw_path = PathBuf::from(bp);
            if raw_path.is_absolute() {
                candidates.push(raw_path);
            } else {
                candidates.push(self.app_root.join(&raw_path));
                candidates.push(self.data_dir.join(&raw_path));
                candidates.push(raw_path);
            }
        }
        candidates.push(self.data_dir.join("runtime").join("zju-connect.exe"));
        candidates.push(self.app_root.join("bin").join("zju-connect.exe"));
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("bin").join("zju-connect.exe"));
                candidates.push(dir.join("resources").join("bin").join("zju-connect.exe"));
            }
        }
        if let Some(home) = dirs::home_dir() {
            candidates.push(
                home.join(".pi-desktop")
                    .join("plugins")
                    .join("data")
                    .join("local.zhixiaohang-guard")
                    .join("runtime")
                    .join("zju-connect.exe"),
            );
            candidates.push(
                home.join(".pi-desktop")
                    .join("plugins")
                    .join("installed")
                    .join("local.zhixiaohang-guard")
                    .join("bin")
                    .join("zju-connect.exe"),
            );
        }
        candidates.into_iter().find(|p| p.is_file())
    }
}

impl UnifiedVpnManager {
    /// Attach async stdout/stderr log classifier that updates InnerState directly.
    pub fn attach_log_stream<R>(self: &Arc<Self>, reader: R, password: String, student_id: String)
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
    {
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let clean = redact_line(line.trim(), &password, &student_id);
                if clean.is_empty() {
                    continue;
                }
                let sig = classify_zju_log_line(&clean);
                let mut inner = mgr.inner.write().await;
                inner.push_log(clean.clone());
                match sig {
                    LogSignal::MultiLoginKick => {
                        if inner.state != VpnState::Kicked {
                            inner.kick_count = inner.kick_count.saturating_add(1);
                        }
                        inner.state = VpnState::Kicked;
                        inner.desired_running = false;
                        inner.last_error =
                            Some("检测到同账号异地登录互踢（SHUTDOWN），已停止自动重连".to_string());
                        inner.hint = Some(
                            "请确认没有同时运行官方 EasyConnect 或旧版 VPN 托盘，然后手动重新连接"
                                .to_string(),
                        );
                    }
                    LogSignal::AuthFailed => {
                        inner.state = VpnState::Failed;
                        inner.desired_running = false;
                        inner.last_error = Some("校园 VPN 学号或密码认证失败".to_string());
                        inner.hint = Some("请在设置中核对学号与统一身份认证密码".to_string());
                    }
                    LogSignal::KeepaliveOk => {
                        inner.keepalive_failures = 0;
                        inner.last_real_ok = Some(Instant::now());
                    }
                    LogSignal::KeepaliveFailed | LogSignal::Panic => {
                        inner.keepalive_failures = inner.keepalive_failures.saturating_add(1);
                        if inner.keepalive_failures >= 2 && inner.state == VpnState::Ready {
                            inner.state = VpnState::Degraded;
                            inner.last_error = Some(format!("VPN 心跳异常: {}", clean));
                            inner.hint = Some("检测到 VPN 心跳连续失败，看门狗将自动重连".to_string());
                        }
                    }
                    LogSignal::Connected | LogSignal::None => {}
                }
            }
        });
    }
}

pub fn build_zju_connect_args(cfg: &VpnConfig) -> Vec<String> {
    let api_host = pac::normalize_domain(&cfg.api_base_url);
    let merged_domains = pac::merge_campus_domains(&cfg.domains, api_host.as_deref());
    let mut args = vec![
        "-protocol".to_string(),
        "easyconnect".to_string(),
        "-server".to_string(),
        cfg.server.clone(),
        "-port".to_string(),
        cfg.port.to_string(),
        "-username".to_string(),
        cfg.student_id.clone(),
        "-password".to_string(),
        cfg.password.clone(),
        "-disable-zju-config".to_string(),
    ];
    if cfg.skip_domain_resource {
        args.push("-skip-domain-resource".to_string());
    }
    args.extend([
        "-remote-dns-server".to_string(),
        "auto".to_string(),
        "-http-bind".to_string(),
        format!("127.0.0.1:{}", cfg.http_port),
        "-socks-bind".to_string(),
        format!("127.0.0.1:{}", cfg.socks_port),
    ]);
    if !merged_domains.is_empty() {
        args.push("-custom-proxy-domain".to_string());
        args.push(merged_domains.join(","));
    }
    if !cfg.bind_interface.trim().is_empty() {
        args.push("-bind-interface".to_string());
        args.push(cfg.bind_interface.trim().to_string());
    }
    for arg in &cfg.extra_args {
        if !arg.trim().is_empty() {
            args.push(arg.trim().to_string());
        }
    }
    args
}

pub fn verify_zju_connect_sha256(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let digest = hex::encode(Sha256::digest(&bytes));
    digest.eq_ignore_ascii_case(PINNED_ZJU_CONNECT_SHA256)
}

pub async fn tcp_port_open(port: u16, timeout: Duration) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    tokio::time::timeout(timeout, TcpStream::connect(addr))
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false)
}

async fn run_proxy_probe(cfg: &VpnConfig) -> ProbeOutcome {
    let started = Instant::now();
    let base = cfg.api_base_url.trim().trim_end_matches('/');
    let target = if base.is_empty() {
        "https://token.nuaa.edu.cn/v1/models".to_string()
    } else if base.ends_with("/models") {
        base.to_string()
    } else {
        format!("{}/models", base)
    };
    let proxy_url = format!("http://127.0.0.1:{}", cfg.http_port);

    let proxy = match reqwest::Proxy::all(&proxy_url) {
        Ok(p) => p,
        Err(e) => {
            return ProbeOutcome {
                ok: false,
                checked_at: chrono::Utc::now().to_rfc3339(),
                latency_ms: started.elapsed().as_millis() as u64,
                http_status: None,
                off_campus_html: false,
                target_url: target,
                detail: format!("构造代理配置失败: {}", e),
            };
        }
    };

    let client = match reqwest::Client::builder()
        .proxy(proxy)
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ProbeOutcome {
                ok: false,
                checked_at: chrono::Utc::now().to_rfc3339(),
                latency_ms: started.elapsed().as_millis() as u64,
                http_status: None,
                off_campus_html: false,
                target_url: target,
                detail: format!("构建 HTTP 探针客户端失败: {}", e),
            };
        }
    };

    match client
        .get(&target)
        .header("User-Agent", "zxh-nuaa-connect/2.0.1 (vpn-health-probe)")
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let ctype = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let body = resp.text().await.unwrap_or_default();
            let snippet = body.chars().take(600).collect::<String>();
            let lower = snippet.to_ascii_lowercase();
            let is_html = ctype.contains("text/html")
                || lower.contains("<!doctype html")
                || lower.contains("<html")
                || snippet.contains("仅限校内访问")
                || snippet.contains("综合服务门户");

            // Campus AI gateway returns 200 (with key) or 401/403 JSON (without key) when genuinely reachable
            let reachable = !is_html && matches!(status, 200 | 401 | 403);
            ProbeOutcome {
                ok: reachable,
                checked_at: chrono::Utc::now().to_rfc3339(),
                latency_ms: started.elapsed().as_millis() as u64,
                http_status: Some(status),
                off_campus_html: is_html,
                target_url: target,
                detail: if reachable {
                    format!("校内网关可达 (HTTP {})", status)
                } else if is_html {
                    format!("经隧道仍命中校外拦截/认证页面 (HTTP {})", status)
                } else {
                    format!("校内探针返回异常状态 HTTP {}", status)
                },
            }
        }
        Err(e) => ProbeOutcome {
            ok: false,
            checked_at: chrono::Utc::now().to_rfc3339(),
            latency_ms: started.elapsed().as_millis() as u64,
            http_status: None,
            off_campus_html: false,
            target_url: target,
            detail: format!("隧道请求失败: {}", e),
        },
    }
}

/// Parse a `host:port` bind string (e.g. `127.0.0.1:11081`) or numeric port string into a valid unprivileged port.
pub fn parse_bind_port(bind: &str) -> Option<u16> {
    let trimmed = bind.trim();
    if trimmed.is_empty() {
        return None;
    }
    let port_str = trimmed.rsplit(':').next().unwrap_or(trimmed).trim();
    let p: u64 = port_str.parse().ok()?;
    if (1024..=65535).contains(&p) {
        Some(p as u16)
    } else {
        None
    }
}

/// Parse VPN settings from a JSON value (supports 1.x top-level + `tunnel` + `campusClient` AND v2 `vpn` overrides).
pub fn parse_vpn_config_json(json: &serde_json::Value) -> VpnConfig {
    let mut cfg = VpnConfig::default();

    // 1. Top-level 1.x fields
    if let Some(base) = json.get("baseUrl").and_then(|v| v.as_str()) {
        if !base.trim().is_empty() {
            cfg.api_base_url = base.trim().to_string();
        }
    }
    if let Some(s) = json.get("studentId").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            cfg.student_id = s.trim().to_string();
        }
    }
    if let Some(s) = json.get("password").and_then(|v| v.as_str()) {
        if !s.is_empty() {
            cfg.password = s.to_string();
        }
    }

    // 2. Legacy 1.x `campusClient` section
    if let Some(cc) = json.get("campusClient").and_then(|v| v.as_object()) {
        if let Some(b) = cc.get("httpBind").and_then(|v| v.as_str()) {
            if let Some(p) = parse_bind_port(b) {
                cfg.http_port = p;
            }
        }
        if let Some(b) = cc.get("socksBind").and_then(|v| v.as_str()) {
            if let Some(p) = parse_bind_port(b) {
                cfg.socks_port = p;
            }
        }
        if let Some(ms) = cc.get("startTimeoutMs").and_then(|v| v.as_u64()) {
            cfg.start_timeout_ms = ms.clamp(5_000, 120_000);
        }
        if let Some(ms) = cc.get("idleTimeoutMs").and_then(|v| v.as_u64()) {
            cfg.idle_timeout_ms = ms;
        }
        let dom_arr = cc
            .get("domains")
            .and_then(|v| v.as_array())
            .or_else(|| cc.get("extraDomains").and_then(|v| v.as_array()));
        if let Some(arr) = dom_arr {
            let list: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect();
            if !list.is_empty() {
                cfg.domains = list;
            }
        }
    }

    // 3. Legacy 1.x `tunnel` section (authoritative for 1.x config.json)
    if let Some(tun) = json.get("tunnel").and_then(|v| v.as_object()) {
        if let Some(b) = tun.get("enabled").and_then(|v| v.as_bool()) {
            cfg.enabled = b;
        }
        if let Some(s) = tun.get("server").and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                cfg.server = s.trim().to_string();
            }
        }
        if let Some(p) = tun.get("port").and_then(|v| v.as_u64()) {
            if (1..=65535).contains(&p) {
                cfg.port = p as u16;
            }
        }
        if let Some(s) = tun
            .get("studentId")
            .or_else(|| tun.get("username"))
            .and_then(|v| v.as_str())
        {
            if !s.trim().is_empty() {
                cfg.student_id = s.trim().to_string();
            }
        }
        if let Some(s) = tun.get("password").and_then(|v| v.as_str()) {
            if !s.is_empty() {
                cfg.password = s.to_string();
            }
        }
        if let Some(b) = tun.get("httpBind").and_then(|v| v.as_str()) {
            if let Some(p) = parse_bind_port(b) {
                cfg.http_port = p;
            }
        }
        if let Some(b) = tun.get("socksBind").and_then(|v| v.as_str()) {
            if let Some(p) = parse_bind_port(b) {
                cfg.socks_port = p;
            }
        }
        if let Some(p) = tun.get("httpPort").and_then(|v| v.as_u64()) {
            if (1024..=65535).contains(&p) {
                cfg.http_port = p as u16;
            }
        }
        if let Some(p) = tun.get("socksPort").and_then(|v| v.as_u64()) {
            if (1024..=65535).contains(&p) {
                cfg.socks_port = p as u16;
            }
        }
        if let Some(s) = tun.get("bindInterface").and_then(|v| v.as_str()) {
            cfg.bind_interface = s.trim().to_string();
        }
        if let Some(s) = tun
            .get("binaryPath")
            .or_else(|| tun.get("exePath"))
            .and_then(|v| v.as_str())
        {
            if !s.trim().is_empty() {
                cfg.binary_path = s.trim().to_string();
            }
        }
        if let Some(ms) = tun.get("startTimeoutMs").and_then(|v| v.as_u64()) {
            cfg.start_timeout_ms = ms.clamp(5_000, 120_000);
        }
        if let Some(ms) = tun.get("idleTimeoutMs").and_then(|v| v.as_u64()) {
            cfg.idle_timeout_ms = ms;
        }
        if let Some(b) = tun.get("skipDomainResource").and_then(|v| v.as_bool()) {
            cfg.skip_domain_resource = b;
        }
        if let Some(arr) = tun.get("extraArgs").and_then(|v| v.as_array()) {
            cfg.extra_args = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
        }
        if let Some(arr) = tun.get("proxyDomains").and_then(|v| v.as_array()) {
            for d in arr.iter().filter_map(|v| v.as_str()) {
                let t = d.trim().to_string();
                if !t.is_empty() && !cfg.domains.contains(&t) {
                    cfg.domains.push(t);
                }
            }
        }
    }

    // 4. Optional v2 `vpn` override section
    if let Some(vpn) = json.get("vpn").and_then(|v| v.as_object()) {
        if let Some(b) = vpn.get("enabled").and_then(|v| v.as_bool()) {
            cfg.enabled = b;
        }
        if let Some(s) = vpn.get("server").and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                cfg.server = s.trim().to_string();
            }
        }
        if let Some(p) = vpn.get("port").and_then(|v| v.as_u64()) {
            if (1..=65535).contains(&p) {
                cfg.port = p as u16;
            }
        }
        if let Some(s) = vpn
            .get("studentId")
            .or_else(|| vpn.get("username"))
            .and_then(|v| v.as_str())
        {
            if !s.trim().is_empty() {
                cfg.student_id = s.trim().to_string();
            }
        }
        if let Some(s) = vpn.get("password").and_then(|v| v.as_str()) {
            if !s.is_empty() {
                cfg.password = s.to_string();
            }
        }
        if let Some(b) = vpn.get("httpBind").and_then(|v| v.as_str()) {
            if let Some(p) = parse_bind_port(b) {
                cfg.http_port = p;
            }
        }
        if let Some(b) = vpn.get("socksBind").and_then(|v| v.as_str()) {
            if let Some(p) = parse_bind_port(b) {
                cfg.socks_port = p;
            }
        }
        if let Some(p) = vpn.get("httpPort").and_then(|v| v.as_u64()) {
            if (1024..=65535).contains(&p) {
                cfg.http_port = p as u16;
            }
        }
        if let Some(p) = vpn.get("socksPort").and_then(|v| v.as_u64()) {
            if (1024..=65535).contains(&p) {
                cfg.socks_port = p as u16;
            }
        }
        if let Some(s) = vpn.get("bindInterface").and_then(|v| v.as_str()) {
            cfg.bind_interface = s.trim().to_string();
        }
        if let Some(s) = vpn
            .get("binaryPath")
            .or_else(|| vpn.get("exePath"))
            .and_then(|v| v.as_str())
        {
            if !s.trim().is_empty() {
                cfg.binary_path = s.trim().to_string();
            }
        }
        if let Some(ms) = vpn.get("startTimeoutMs").and_then(|v| v.as_u64()) {
            cfg.start_timeout_ms = ms.clamp(5_000, 120_000);
        }
        if let Some(ms) = vpn.get("idleTimeoutMs").and_then(|v| v.as_u64()) {
            cfg.idle_timeout_ms = ms;
        }
        if let Some(b) = vpn.get("skipDomainResource").and_then(|v| v.as_bool()) {
            cfg.skip_domain_resource = b;
        }
        if let Some(arr) = vpn.get("extraArgs").and_then(|v| v.as_array()) {
            cfg.extra_args = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
        }
        if let Some(b) = vpn.get("autoReconnect").and_then(|v| v.as_bool()) {
            cfg.auto_reconnect = b;
        }
        if let Some(n) = vpn.get("maxReconnectAttempts").and_then(|v| v.as_u64()) {
            cfg.max_reconnect_attempts = n.clamp(0, 20) as u32;
        }
        if let Some(secs) = vpn.get("healthProbeIntervalSecs").and_then(|v| v.as_u64()) {
            cfg.health_probe_interval_secs = secs.clamp(15, 600);
        }
        if let Some(arr) = vpn.get("domains").and_then(|v| v.as_array()) {
            let list: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect();
            if !list.is_empty() {
                cfg.domains = list;
            }
        }
    }

    cfg
}

/// Read VPN settings directly from unified `config.json` (100% compatible with 1.x schema).
pub fn load_vpn_config_from_disk(data_dir: &Path) -> VpnConfig {
    let path = data_dir.join("config.json");
    let Ok(raw) = fs::read_to_string(&path) else {
        return VpnConfig::default();
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return VpnConfig::default();
    };
    parse_vpn_config_json(&json)
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_vpn_log_lines_accurately() {
        assert_eq!(
            classify_zju_log_line("ERROR received SHUTDOWN from server"),
            LogSignal::MultiLoginKick
        );
        assert_eq!(
            classify_zju_log_line("账号异地登录，当前会话已被踢下线"),
            LogSignal::MultiLoginKick
        );
        assert_eq!(
            classify_zju_log_line("keepalive failed: timeout"),
            LogSignal::KeepaliveFailed
        );
        assert_eq!(
            classify_zju_log_line("keepalive ok"),
            LogSignal::KeepaliveOk
        );
        assert_eq!(
            classify_zju_log_line("HTTP proxy listening on 127.0.0.1:11081"),
            LogSignal::Connected
        );
    }

    #[test]
    fn redacts_password_and_student_id() {
        let out = redact_line("login -username 162010234 -password mySecretPass!", "mySecretPass!", "162010234");
        assert!(!out.contains("mySecretPass!"));
        assert!(!out.contains("162010234"));
        assert!(out.contains("******"));
        assert!(out.contains("16***34"));
    }

    #[test]
    fn parses_legacy_v1_top_level_and_tunnel_config() {
        let v = serde_json::json!({
            "baseUrl": "https://token.nuaa.edu.cn/v1",
            "studentId": "162010234",
            "password": "secret-password",
            "tunnel": {
                "enabled": true,
                "server": "vpn2.nuaa.edu.cn",
                "port": 4443,
                "httpBind": "127.0.0.1:12081",
                "socksBind": "127.0.0.1:12080",
                "exePath": "bin/zju-connect.exe",
                "proxyDomains": ["aao.nuaa.edu.cn"]
            },
            "campusClient": {
                "domains": ["nuaa.edu.cn", "lib.nuaa.edu.cn"]
            }
        });
        let cfg = parse_vpn_config_json(&v);
        assert_eq!(cfg.student_id, "162010234");
        assert_eq!(cfg.password, "secret-password");
        assert_eq!(cfg.server, "vpn2.nuaa.edu.cn");
        assert_eq!(cfg.port, 4443);
        assert_eq!(cfg.http_port, 12081);
        assert_eq!(cfg.socks_port, 12080);
        assert_eq!(cfg.binary_path, "bin/zju-connect.exe");
        assert!(cfg.domains.contains(&"lib.nuaa.edu.cn".to_string()));
        assert!(cfg.domains.contains(&"aao.nuaa.edu.cn".to_string()));
    }

    #[test]
    fn v2_vpn_section_overrides_v1_fields() {
        let v = serde_json::json!({
            "studentId": "old_id",
            "password": "old_pw",
            "tunnel": { "httpBind": "127.0.0.1:11081" },
            "vpn": {
                "studentId": "new_id",
                "httpPort": 13081,
                "healthProbeIntervalSecs": 30,
                "autoReconnect": false
            }
        });
        let cfg = parse_vpn_config_json(&v);
        assert_eq!(cfg.student_id, "new_id");
        assert_eq!(cfg.password, "old_pw");
        assert_eq!(cfg.http_port, 13081);
        assert_eq!(cfg.health_probe_interval_secs, 30);
        assert!(!cfg.auto_reconnect);
    }

    #[test]
    fn builds_zju_connect_args_with_comma_domains_and_optional_skip_resource() {
        let mut cfg = VpnConfig::default();
        cfg.student_id = "162010234".to_string();
        cfg.password = "pw".to_string();
        cfg.domains = vec!["nuaa.edu.cn".to_string(), "lib.nuaa.edu.cn".to_string()];
        cfg.api_base_url = "https://token.nuaa.edu.cn/v1".to_string();
        cfg.http_port = 11081;
        cfg.socks_port = 11080;

        let args = build_zju_connect_args(&cfg);
        assert!(args.contains(&"-disable-zju-config".to_string()));
        assert!(!args.contains(&"-skip-domain-resource".to_string()));
        let idx = args
            .iter()
            .position(|a| a == "-custom-proxy-domain")
            .expect("missing -custom-proxy-domain");
        let joined = &args[idx + 1];
        assert!(joined.contains("nuaa.edu.cn"));
        assert!(joined.contains("lib.nuaa.edu.cn"));
        assert!(joined.contains("token.nuaa.edu.cn"));
        assert!(joined.contains(','));

        cfg.skip_domain_resource = true;
        let args_skip = build_zju_connect_args(&cfg);
        assert!(args_skip.contains(&"-skip-domain-resource".to_string()));
    }
}
