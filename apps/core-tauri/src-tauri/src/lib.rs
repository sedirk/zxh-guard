pub mod control_server;
pub mod job_guard;
pub mod pac;
pub mod runtime_state;
pub mod sidecar;
pub mod sysproxy;
pub mod vpn;

use crate::runtime_state::{
    clear_runtime_discovery_if_owned, migrate_legacy_plugin_config_if_needed,
    read_runtime_discovery, resolve_data_dir, resolve_discovery_path, write_runtime_discovery,
    CoreRuntimeDiscovery, MigrationReport,
};
use crate::sidecar::{NodeSidecarManager, SidecarStatus};
use crate::sysproxy::ProxyMode;
use crate::vpn::{ProbeOutcome, UnifiedVpnManager, VpnSnapshot};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent};

pub struct CoreAppState {
    pub version: String,
    pub data_dir: PathBuf,
    pub app_root: PathBuf,
    pub discovery_path: PathBuf,
    pub rust_control_url: String,
    pub pac_url: String,
    pub core_token: String,
    pub started_at: String,
    pub migration: MigrationReport,
    pub vpn: Arc<UnifiedVpnManager>,
    pub sidecar: Arc<NodeSidecarManager>,
    pub quitting: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreBootstrapPayload {
    pub version: String,
    pub pid: u32,
    pub data_dir: String,
    pub app_root: String,
    pub discovery_path: String,
    pub rust_control_url: String,
    pub pac_url: String,
    pub node_control_base_url: String,
    pub migration: MigrationReport,
    pub vpn: VpnSnapshot,
    pub sidecar: SidecarStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeCommandResult {
    pub probe: ProbeOutcome,
    pub vpn: VpnSnapshot,
}

fn generate_session_token() -> String {
    let mut hasher = Sha256::new();
    let now_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    hasher.update(now_nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let stack_marker = 0u64;
    let addr = (&stack_marker as *const u64) as usize;
    hasher.update(addr.to_le_bytes());
    hasher.update(b"zxh-nuaa-connect-v2-core-token");
    let digest = hex::encode(hasher.finalize());
    digest[..32].to_string()
}

pub fn resolve_app_root() -> PathBuf {
    if let Ok(explicit) = std::env::var("ZXH_CORE_APP_ROOT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let mut seeds = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            seeds.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        seeds.push(cwd);
    }

    for seed in seeds {
        let mut cursor = Some(seed.as_path());
        for _ in 0..8 {
            let Some(dir) = cursor else { break };
            if dir
                .join("packages")
                .join("core-node")
                .join("bin")
                .join("zxh-core-server.js")
                .is_file()
                || dir.join("lib").join("gateway.js").is_file()
                || dir
                    .join("resources")
                    .join("core-node")
                    .join("bin")
                    .join("zxh-core-server.js")
                    .is_file()
            {
                return dir.to_path_buf();
            }
            cursor = dir.parent();
        }
    }

    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[cfg(windows)]
fn force_foreground_hwnd(hwnd_raw: *mut core::ffi::c_void) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId,
        IsIconic, SetForegroundWindow, SetWindowPos, ShowWindow, ASFW_ANY, HWND_NOTOPMOST,
        HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
    };

    let hwnd = hwnd_raw as HWND;
    if hwnd.is_null() {
        return;
    }
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else {
            ShowWindow(hwnd, SW_SHOW);
        }

        let fg = GetForegroundWindow();
        let fg_tid = if !fg.is_null() {
            GetWindowThreadProcessId(fg, std::ptr::null_mut())
        } else {
            0
        };
        let cur_tid = GetCurrentThreadId();
        let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(fg_tid, cur_tid, 1) != 0;

        // Pulse TOPMOST -> NOTOPMOST so Windows reliably raises the window above
        // another active foreground process (e.g. PI-Desktop) even under foreground lock.
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);

        if attached {
            AttachThreadInput(fg_tid, cur_tid, 0);
        }
    }
}

fn show_and_focus_main_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            #[cfg(windows)]
            {
                if let Ok(hwnd) = window.hwnd() {
                    force_foreground_hwnd(hwnd.0 as *mut core::ffi::c_void);
                }
            }
            #[cfg(not(windows))]
            {
                let _ = window.set_always_on_top(true);
                let _ = window.set_always_on_top(false);
            }
            let _ = window.set_focus();
        }
    });
}

fn try_wake_existing_instance() -> bool {
    let Some(existing) = read_runtime_discovery() else {
        return false;
    };
    if existing.pid == std::process::id() || existing.rust_control_url.trim().is_empty() {
        return false;
    }
    let base = existing.rust_control_url.trim_end_matches('/').to_string();
    let health_url = format!("{}/internal/health", base);
    let show_url = format!("{}/internal/window/show", base);

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(_) => return false,
    };

    rt.block_on(async move {
        let client = match reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_millis(900))
            .build()
        {
            Ok(c) => c,
            Err(_) => return false,
        };
        let Ok(resp) = client.get(&health_url).send().await else {
            return false;
        };
        if !resp.status().is_success() {
            return false;
        }
        let _ = client.post(&show_url).body("{}").send().await;
        true
    })
}
fn build_discovery_record(
    state: &CoreAppState,
    control_base_url: String,
    primary_port: u16,
) -> CoreRuntimeDiscovery {
    CoreRuntimeDiscovery {
        schema_version: 2,
        product: "zxh-nuaa-connect".to_string(),
        version: state.version.clone(),
        pid: std::process::id(),
        control_base_url,
        rust_control_url: state.rust_control_url.clone(),
        primary_port,
        pac_url: state.pac_url.clone(),
        data_dir: state.data_dir.to_string_lossy().to_string(),
        exe_path: std::env::current_exe()
            .ok()
            .map(|p| p.to_string_lossy().to_string()),
        started_at: state.started_at.clone(),
        updated_at: chrono::Utc::now().to_rfc3339(),
    }
}

async fn perform_clean_shutdown(
    vpn: Arc<UnifiedVpnManager>,
    sidecar: Arc<NodeSidecarManager>,
) {
    let _ = vpn.stop().await;
    sidecar.stop().await;
    clear_runtime_discovery_if_owned(std::process::id());
}

fn trigger_app_quit(app: AppHandle) {
    let state = app.state::<Arc<CoreAppState>>();
    if state.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let vpn = Arc::clone(&state.vpn);
    let sidecar = Arc::clone(&state.sidecar);
    tauri::async_runtime::spawn(async move {
        perform_clean_shutdown(vpn, sidecar).await;
        app.exit(0);
    });
}

#[tauri::command]
async fn get_core_bootstrap(
    state: State<'_, Arc<CoreAppState>>,
) -> Result<CoreBootstrapPayload, String> {
    let vpn = state.vpn.snapshot().await;
    let sidecar = state.sidecar.status().await;
    Ok(CoreBootstrapPayload {
        version: state.version.clone(),
        pid: std::process::id(),
        data_dir: state.data_dir.to_string_lossy().to_string(),
        app_root: state.app_root.to_string_lossy().to_string(),
        discovery_path: state.discovery_path.to_string_lossy().to_string(),
        rust_control_url: state.rust_control_url.clone(),
        pac_url: state.pac_url.clone(),
        node_control_base_url: sidecar.control_base_url.clone(),
        migration: state.migration.clone(),
        vpn,
        sidecar,
    })
}

#[tauri::command]
async fn get_vpn_status(state: State<'_, Arc<CoreAppState>>) -> Result<VpnSnapshot, String> {
    Ok(state.vpn.snapshot().await)
}

#[tauri::command]
async fn vpn_start(
    state: State<'_, Arc<CoreAppState>>,
    pinned: Option<bool>,
) -> Result<VpnSnapshot, String> {
    state.vpn.ensure_ready(pinned.unwrap_or(true), false).await
}

#[tauri::command]
async fn vpn_restart(
    state: State<'_, Arc<CoreAppState>>,
    pinned: Option<bool>,
) -> Result<VpnSnapshot, String> {
    state.vpn.restart(pinned.unwrap_or(true)).await
}

#[tauri::command]
async fn vpn_stop(state: State<'_, Arc<CoreAppState>>) -> Result<VpnSnapshot, String> {
    state.vpn.stop().await
}

#[tauri::command]
async fn vpn_probe(state: State<'_, Arc<CoreAppState>>) -> Result<ProbeCommandResult, String> {
    let probe = state.vpn.probe_live().await;
    let vpn = state.vpn.snapshot().await;
    Ok(ProbeCommandResult { probe, vpn })
}

#[tauri::command]
async fn vpn_reload_config(state: State<'_, Arc<CoreAppState>>) -> Result<VpnSnapshot, String> {
    state.vpn.reload_config().await;
    Ok(state.vpn.snapshot().await)
}

#[tauri::command]
async fn set_proxy_mode(
    state: State<'_, Arc<CoreAppState>>,
    mode: String,
) -> Result<VpnSnapshot, String> {
    let parsed = ProxyMode::from_str_lossy(&mode);
    state.vpn.set_system_proxy_mode(parsed).await
}

#[tauri::command]
async fn get_pac_script(state: State<'_, Arc<CoreAppState>>) -> Result<String, String> {
    Ok(state.vpn.generate_pac().await)
}

#[tauri::command]
async fn get_sidecar_status(state: State<'_, Arc<CoreAppState>>) -> Result<SidecarStatus, String> {
    Ok(state.sidecar.status().await)
}

#[tauri::command]
async fn sidecar_restart(state: State<'_, Arc<CoreAppState>>) -> Result<SidecarStatus, String> {
    state.sidecar.stop().await;
    let status = state.sidecar.start().await?;
    let record = build_discovery_record(
        &state,
        status.control_base_url.clone(),
        status.primary_port,
    );
    let _ = write_runtime_discovery(&record);
    Ok(status)
}

#[tauri::command]
async fn quit_app(app: AppHandle) -> Result<(), String> {
    trigger_app_quit(app);
    Ok(())
}

fn setup_system_tray(app: &AppHandle, state: Arc<CoreAppState>) -> tauri::Result<()> {
    let item_show = MenuItemBuilder::with_id("show", "打开 zxh-nuaa-connect 主面板").build(app)?;
    let item_vpn_start = MenuItemBuilder::with_id("vpn_start", "启动校园 VPN").build(app)?;
    let item_vpn_restart =
        MenuItemBuilder::with_id("vpn_restart", "重启校园 VPN（修复断联）").build(app)?;
    let item_vpn_stop = MenuItemBuilder::with_id("vpn_stop", "停止校园 VPN").build(app)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let item_proxy_direct =
        MenuItemBuilder::with_id("proxy_direct", "系统代理：直连 (Direct)").build(app)?;
    let item_proxy_pac =
        MenuItemBuilder::with_id("proxy_pac", "系统代理：校园网分流 (PAC)").build(app)?;
    let item_proxy_global =
        MenuItemBuilder::with_id("proxy_global", "系统代理：全局校园网 (Global)").build(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let item_probe = MenuItemBuilder::with_id("vpn_probe", "立即执行 VPN 实通探活").build(app)?;
    let item_sidecar_restart =
        MenuItemBuilder::with_id("sidecar_restart", "重启 AI 网关后端").build(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let item_quit =
        MenuItemBuilder::with_id("quit", "退出主核（恢复代理并清理进程）").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &item_show,
            &item_vpn_start,
            &item_vpn_restart,
            &item_vpn_stop,
            &sep1,
            &item_proxy_direct,
            &item_proxy_pac,
            &item_proxy_global,
            &sep2,
            &item_probe,
            &item_sidecar_restart,
            &sep3,
            &item_quit,
        ])
        .build()?;

    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .or_else(|_| {
            app.default_window_icon()
                .cloned()
                .ok_or_else(|| tauri::Error::AssetNotFound("tray icon".into()))
        })?;

    let state_menu = Arc::clone(&state);
    TrayIconBuilder::with_id("zxh-nuaa-connect-tray")
        .icon(icon)
        .tooltip("zxh-nuaa-connect v2.0.1 · 智小航 AI 网关 & 校园 VPN 主核")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_main_window(tray.app_handle());
            }
        })
        .on_menu_event(move |app_handle, event| {
            let st = Arc::clone(&state_menu);
            match event.id().as_ref() {
                "show" => show_and_focus_main_window(app_handle),
                "vpn_start" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.ensure_ready(true, false).await;
                    });
                }
                "vpn_restart" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.restart(true).await;
                    });
                }
                "vpn_stop" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.stop().await;
                    });
                }
                "proxy_direct" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.set_system_proxy_mode(ProxyMode::Direct).await;
                    });
                }
                "proxy_pac" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.set_system_proxy_mode(ProxyMode::Pac).await;
                    });
                }
                "proxy_global" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.set_system_proxy_mode(ProxyMode::Global).await;
                    });
                }
                "vpn_probe" => {
                    tauri::async_runtime::spawn(async move {
                        let _ = st.vpn.probe_live().await;
                    });
                }
                "sidecar_restart" => {
                    tauri::async_runtime::spawn(async move {
                        st.sidecar.stop().await;
                        if let Ok(status) = st.sidecar.start().await {
                            let record = build_discovery_record(
                                &st,
                                status.control_base_url.clone(),
                                status.primary_port,
                            );
                            let _ = write_runtime_discovery(&record);
                        }
                    });
                }
                "quit" => trigger_app_quit(app_handle.clone()),
                _ => {}
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if try_wake_existing_instance() {
        return;
    }
    let app_root = resolve_app_root();
    let data_dir = resolve_data_dir();
    let crash_dir = data_dir.clone();
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::fs::create_dir_all(&crash_dir);
        let log_path = crash_dir.join("crash.log");
        let bt = std::backtrace::Backtrace::force_capture();
        let entry = format!(
            "[{}] PANIC: {}\n{}\n\n",
            chrono::Local::now().to_rfc3339(),
            info,
            bt
        );
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, entry.as_bytes()));
        prev_hook(info);
    }));
    let discovery_path = resolve_discovery_path();
    let migration = migrate_legacy_plugin_config_if_needed(&data_dir);
    let core_token = generate_session_token();
    let started_at = chrono::Utc::now().to_rfc3339();
    let quitting = Arc::new(AtomicBool::new(false));

    let app = tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            let vpn = UnifiedVpnManager::new(data_dir.clone(), app_root.clone(), String::new());
            let show_handle = handle.clone();
            let show_cb: control_server::ShowWindowCallback = Arc::new(move || {
                show_and_focus_main_window(&show_handle);
            });

            let (_rust_port, rust_control_url) = tauri::async_runtime::block_on(
                control_server::start_rust_control_server(
                    Arc::clone(&vpn),
                    core_token.clone(),
                    show_cb,
                ),
            )
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            let pac_url = format!("{}/proxy.pac", rust_control_url);
            tauri::async_runtime::block_on(vpn.set_pac_url(pac_url.clone()));

            // Spawn unified VPN watchdog (active probe + zombie recovery + kicked-state guard)
            vpn.spawn_watchdog();

            let sidecar = NodeSidecarManager::new(
                data_dir.clone(),
                app_root.clone(),
                rust_control_url.clone(),
                core_token.clone(),
            );

            let core_state = Arc::new(CoreAppState {
                version: "2.0.1".to_string(),
                data_dir: data_dir.clone(),
                app_root: app_root.clone(),
                discovery_path: discovery_path.clone(),
                rust_control_url: rust_control_url.clone(),
                pac_url: pac_url.clone(),
                core_token: core_token.clone(),
                started_at: started_at.clone(),
                migration: migration.clone(),
                vpn: Arc::clone(&vpn),
                sidecar: Arc::clone(&sidecar),
                quitting: Arc::clone(&quitting),
            });

            // Write initial discovery manifest immediately so bridge plugin / CLI can discover core
            let initial_record =
                build_discovery_record(&core_state, "http://127.0.0.1:41900".to_string(), 41900);
            let _ = write_runtime_discovery(&initial_record);

            app.manage(Arc::clone(&core_state));
            setup_system_tray(&handle, Arc::clone(&core_state))?;

            // Start Node 1.x core backend sidecar asynchronously & refresh runtime discovery
            let boot_state = Arc::clone(&core_state);
            tauri::async_runtime::spawn(async move {
                if let Ok(status) = boot_state.sidecar.start().await {
                    let record = build_discovery_record(
                        &boot_state,
                        status.control_base_url.clone(),
                        status.primary_port,
                    );
                    let _ = write_runtime_discovery(&record);
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if let Some(state) = window.try_state::<Arc<CoreAppState>>() {
                    if !state.quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_core_bootstrap,
            get_vpn_status,
            vpn_start,
            vpn_restart,
            vpn_stop,
            vpn_probe,
            vpn_reload_config,
            set_proxy_mode,
            get_pac_script,
            get_sidecar_status,
            sidecar_restart,
            quit_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building zxh-nuaa-connect Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if let Some(state) = app_handle.try_state::<Arc<CoreAppState>>() {
                if !state.quitting.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
        }
    });
}
