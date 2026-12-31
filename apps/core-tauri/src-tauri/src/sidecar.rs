use crate::job_guard::ChildJobGuard;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub node_bin: Option<String>,
    pub entry_script: Option<String>,
    pub control_base_url: String,
    pub primary_port: u16,
    pub restart_count: u32,
    pub last_error: Option<String>,
    pub recent_logs: Vec<String>,
}

struct SidecarInner {
    running: bool,
    pid: Option<u32>,
    node_bin: Option<String>,
    entry_script: Option<String>,
    control_base_url: String,
    primary_port: u16,
    restart_count: u32,
    last_error: Option<String>,
    recent_logs: VecDeque<String>,
    shutting_down: bool,
}

pub struct NodeSidecarManager {
    data_dir: PathBuf,
    app_root: PathBuf,
    rust_control_url: String,
    rust_control_token: String,
    inner: RwLock<SidecarInner>,
    child: Mutex<Option<Child>>,
    op_lock: Mutex<()>,
    job_guard: Option<ChildJobGuard>,
}

impl NodeSidecarManager {
    pub fn new(
        data_dir: PathBuf,
        app_root: PathBuf,
        rust_control_url: String,
        rust_control_token: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            app_root,
            rust_control_url,
            rust_control_token,
            inner: RwLock::new(SidecarInner {
                running: false,
                pid: None,
                node_bin: None,
                entry_script: None,
                control_base_url: "http://127.0.0.1:41900".to_string(),
                primary_port: 41900,
                restart_count: 0,
                last_error: None,
                recent_logs: VecDeque::with_capacity(120),
                shutting_down: false,
            }),
            child: Mutex::new(None),
            op_lock: Mutex::new(()),
            job_guard: ChildJobGuard::new(),
        })
    }

    pub async fn status(&self) -> SidecarStatus {
        let inner = self.inner.read().await;
        SidecarStatus {
            running: inner.running,
            pid: inner.pid,
            node_bin: inner.node_bin.clone(),
            entry_script: inner.entry_script.clone(),
            control_base_url: inner.control_base_url.clone(),
            primary_port: inner.primary_port,
            restart_count: inner.restart_count,
            last_error: inner.last_error.clone(),
            recent_logs: inner.recent_logs.iter().cloned().collect(),
        }
    }

    pub async fn control_base_url(&self) -> String {
        self.inner.read().await.control_base_url.clone()
    }

    pub async fn start(self: &Arc<Self>) -> Result<SidecarStatus, String> {
        let _guard = self.op_lock.lock().await;
        {
            let mut inner = self.inner.write().await;
            inner.shutting_down = false;
        }
        self.start_locked().await
    }

    pub async fn stop(&self) {
        let _guard = self.op_lock.lock().await;
        let base_url = {
            let mut inner = self.inner.write().await;
            inner.shutting_down = true;
            inner.control_base_url.clone()
        };

        // Attempt graceful HTTP shutdown first so Node closes listeners cleanly
        if let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .no_proxy()
            .build()
        {
            let _ = client
                .post(format!("{}/api/v2/internal/shutdown", base_url))
                .header("X-ZXH-Core-Token", &self.rust_control_token)
                .send()
                .await;
        }

        let taken = {
            let mut child_guard = self.child.lock().await;
            child_guard.take()
        };
        if let Some(mut child) = taken {
            if tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            }
        }
        let mut inner = self.inner.write().await;
        inner.running = false;
        inner.pid = None;
    }

    async fn start_locked(self: &Arc<Self>) -> Result<SidecarStatus, String> {
        // Check if already running
        let already_alive = {
            let mut cg = self.child.lock().await;
            match cg.as_mut() {
                Some(c) => matches!(c.try_wait(), Ok(None)),
                None => false,
            }
        };
        if already_alive {
            return Ok(self.status().await);
        }
        let node_bin = locate_node_binary(&self.app_root).ok_or_else(|| {
            "未找到 Node.js 运行时（请安装 Node.js LTS 或将便携 node.exe 放入 runtime/node/）"
                .to_string()
        })?;
        let entry = locate_core_backend_entry(&self.app_root).ok_or_else(|| {
            "未找到 1.x 核心后端入口 packages/core-node/bin/zxh-core-server.js".to_string()
        })?;

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&entry)
            .env("ZXH_CORE_DATA_DIR", &self.data_dir)
            .env("ZXH_CORE_APP_ROOT", &self.app_root)
            .env("ZXH_RUST_CONTROL_URL", &self.rust_control_url)
            .env("ZXH_RUST_VPN_CONTROL_URL", &self.rust_control_url)
            .env("ZXH_RUST_CONTROL_TOKEN", &self.rust_control_token)
            .env("ZXH_CORE_VERSION", "2.0.0")
            .env("ZXH_CORE_HOST_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 1.x Node 核心后端失败: {}", e))?;

        let pid = child.id();
        if let (Some(p), Some(ref job)) = (pid, &self.job_guard) {
            let _ = job.assign_pid(p);
        }

        if let Some(stdout) = child.stdout.take() {
            self.spawn_stream_logger(stdout, "stdout");
        }
        if let Some(stderr) = child.stderr.take() {
            self.spawn_stream_logger(stderr, "stderr");
        }

        {
            let mut cg = self.child.lock().await;
            *cg = Some(child);
        }
        {
            let mut inner = self.inner.write().await;
            inner.pid = pid;
            inner.node_bin = Some(node_bin.to_string_lossy().to_string());
            inner.entry_script = Some(entry.to_string_lossy().to_string());
            inner.last_error = None;
        }

        // Wait up to 10s for backend to announce READY port or pass /api/v2/health
        let deadline = Instant::now() + Duration::from_secs(10);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(800))
            .no_proxy()
            .build()
            .ok();

        while Instant::now() < deadline {
            let url = self.inner.read().await.control_base_url.clone();
            if let Some(ref c) = client {
                if let Ok(resp) = c.get(format!("{}/api/v2/health", url)).send().await {
                    if resp.status().is_success() {
                        {
                            let mut inner = self.inner.write().await;
                            inner.running = true;
                        }
                        return Ok(self.status().await);
                    }
                }
            }
            // Check premature exit
            let exited = {
                let mut cg = self.child.lock().await;
                match cg.as_mut() {
                    Some(c) => matches!(c.try_wait(), Ok(Some(_))),
                    None => true,
                }
            };
            if exited {
                let mut inner = self.inner.write().await;
                inner.running = false;
                inner.pid = None;
                let msg = "1.x 核心后端启动后提前退出，请检查最近日志".to_string();
                inner.last_error = Some(msg.clone());
                return Err(msg);
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        let mut inner = self.inner.write().await;
        inner.running = false;
        let msg = "等待 1.x 核心后端 /api/v2/health 就绪超时".to_string();
        inner.last_error = Some(msg.clone());
        Err(msg)
    }

    fn spawn_stream_logger<R>(self: &Arc<Self>, reader: R, tag: &'static str)
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
    {
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // Parse structured startup banner: `ZXH_CORE_READY {"primaryPort":41900,"controlBaseUrl":"http://127.0.0.1:41900"}`
                if let Some(rest) = trimmed.strip_prefix("ZXH_CORE_READY ") {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(rest) {
                        let mut inner = mgr.inner.write().await;
                        if let Some(p) = v.get("primaryPort").and_then(|x| x.as_u64()) {
                            inner.primary_port = p as u16;
                        }
                        if let Some(u) = v.get("controlBaseUrl").and_then(|x| x.as_str()) {
                            inner.control_base_url = u.to_string();
                        }
                        inner.running = true;
                    }
                }
                let mut inner = mgr.inner.write().await;
                if inner.recent_logs.len() >= 120 {
                    inner.recent_logs.pop_front();
                }
                inner.recent_logs.push_back(format!("[{}] {}", tag, trimmed));
            }
        });
    }
}

pub fn locate_node_binary(app_root: &Path) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("ZXH_NODE_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let mut candidates = vec![
        app_root.join("runtime").join("node").join("node.exe"),
        PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
        PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.insert(0, dir.join("runtime").join("node").join("node.exe"));
            candidates.insert(1, dir.join("resources").join("node").join("node.exe"));
        }
    }
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    // Search PATH
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join("node.exe");
            if cand.is_file() {
                return Some(cand);
            }
            let cand_unix = dir.join("node");
            if cand_unix.is_file() {
                return Some(cand_unix);
            }
        }
    }
    None
}

pub fn locate_core_backend_entry(app_root: &Path) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("ZXH_CORE_BACKEND_ENTRY") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let mut candidates = vec![
        app_root
            .join("packages")
            .join("core-node")
            .join("bin")
            .join("zxh-core-server.js"),
        app_root
            .join("core-node")
            .join("bin")
            .join("zxh-core-server.js"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.insert(
                0,
                dir.join("resources")
                    .join("core-node")
                    .join("bin")
                    .join("zxh-core-server.js"),
            );
            candidates.insert(
                1,
                dir.join("core-node")
                    .join("bin")
                    .join("zxh-core-server.js"),
            );
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}
