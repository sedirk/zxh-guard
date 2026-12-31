use crate::sysproxy::ProxyMode;
use crate::vpn::UnifiedVpnManager;
use serde_json::json;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub type ShowWindowCallback = Arc<dyn Fn() + Send + Sync>;

/// Lightweight localhost-only HTTP control server embedded in the Rust core.
/// Serves:
/// - `GET /proxy.pac` (resilient browser PAC even while Node sidecar restarts)
/// - `GET /internal/health`
/// - `GET /internal/vpn/status`
/// - `POST /internal/vpn/ensure` (used by Node 1.x gateway so only 1 zju-connect ever runs)
/// - `POST /internal/vpn/start` / `stop` / `restart` / `probe` / `touch` / `proxy-mode`
/// - `POST /internal/window/show` (used by PI-Desktop bridge plugin to bring core window to front)
pub async fn start_rust_control_server(
    vpn: Arc<UnifiedVpnManager>,
    token: String,
    on_show_window: ShowWindowCallback,
) -> Result<(u16, String), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind rust control server failed: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {}", e))?
        .port();
    let base_url = format!("http://127.0.0.1:{}", port);

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let vpn_c = Arc::clone(&vpn);
                    let token_c = token.clone();
                    let show_c = Arc::clone(&on_show_window);
                    tokio::spawn(async move {
                        let _ = handle_conn(stream, vpn_c, token_c, show_c).await;
                    });
                }
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    });

    Ok((port, base_url))
}

async fn handle_conn(
    mut stream: TcpStream,
    vpn: Arc<UnifiedVpnManager>,
    token: String,
    on_show_window: ShowWindowCallback,
) -> Result<(), ()> {
    let _ = stream.set_nodelay(true);
    let mut buf = vec![0u8; 32 * 1024];
    let n = stream.read(&mut buf).await.map_err(|_| ())?;
    if n == 0 {
        return Ok(());
    }
    let req_str = String::from_utf8_lossy(&buf[..n]);
    let mut sections = req_str.splitn(2, "\r\n\r\n");
    let head = sections.next().unwrap_or("");
    let body = sections.next().unwrap_or("").trim();

    let mut lines = head.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let raw_path = parts.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    let mut header_token = String::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("x-zxh-core-token") {
                header_token = v.trim().to_string();
            }
        }
    }

    if method == "OPTIONS" {
        write_response(
            &mut stream,
            204,
            "text/plain; charset=utf-8",
            "",
        )
        .await;
        return Ok(());
    }

    // Public loopback PAC & health endpoints (no token needed for browser PAC / health)
    if method == "GET" && path == "/proxy.pac" {
        let pac_body = vpn.generate_pac().await;
        write_response(
            &mut stream,
            200,
            "application/x-ns-proxy-autoconfig; charset=utf-8",
            &pac_body,
        )
        .await;
        return Ok(());
    }

    if method == "GET" && path == "/internal/health" {
        let snap = vpn.snapshot().await;
        let payload = json!({
            "ok": true,
            "service": "zxh-nuaa-connect-rust-core",
            "version": "2.0.1",
            "pid": std::process::id(),
            "vpnState": snap.state.as_str(),
            "vpnReady": snap.ready
        });
        write_json(&mut stream, 200, &payload).await;
        return Ok(());
    }

    // Window focus endpoint can be triggered by trusted loopback bridge or with token
    if method == "POST" && path == "/internal/window/show" {
        on_show_window();
        write_json(
            &mut stream,
            200,
            &json!({ "ok": true, "shown": true, "pid": std::process::id() }),
        )
        .await;
        return Ok(());
    }
    // Mutating / internal VPN control routes require core token
    if !token.is_empty() && header_token != token {
        write_json(
            &mut stream,
            401,
            &json!({ "ok": false, "error": "unauthorized_internal_control" }),
        )
        .await;
        return Ok(());
    }

    let parsed_body: serde_json::Value =
        serde_json::from_str(body).unwrap_or_else(|_| json!({}));

    match (method, path) {
        ("GET", "/internal/vpn/status") => {
            let snap = vpn.snapshot().await;
            write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
        }
        ("POST", "/internal/vpn/touch") => {
            vpn.touch().await;
            write_json(&mut stream, 200, &json!({ "ok": true })).await;
        }
        ("POST", "/internal/vpn/reload-config") => {
            vpn.reload_config().await;
            let snap = vpn.snapshot().await;
            write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
        }
        ("POST", "/internal/vpn/ensure") => {
            let pinned = parsed_body
                .get("pinned")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let force_restart = parsed_body
                .get("forceRestart")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            match vpn.ensure_ready(pinned, force_restart).await {
                Ok(snap) => {
                    write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
                }
                Err(err) => {
                    let snap = vpn.snapshot().await;
                    write_json(
                        &mut stream,
                        502,
                        &json!({ "ok": false, "error": err, "vpn": snap }),
                    )
                    .await;
                }
            }
        }
        ("POST", "/internal/vpn/start") => {
            let pinned = parsed_body
                .get("pinned")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            match vpn.ensure_ready(pinned, false).await {
                Ok(snap) => {
                    write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
                }
                Err(err) => {
                    let snap = vpn.snapshot().await;
                    write_json(
                        &mut stream,
                        502,
                        &json!({ "ok": false, "error": err, "vpn": snap }),
                    )
                    .await;
                }
            }
        }
        ("POST", "/internal/vpn/restart") => {
            let pinned = parsed_body
                .get("pinned")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            match vpn.restart(pinned).await {
                Ok(snap) => {
                    write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
                }
                Err(err) => {
                    let snap = vpn.snapshot().await;
                    write_json(
                        &mut stream,
                        502,
                        &json!({ "ok": false, "error": err, "vpn": snap }),
                    )
                    .await;
                }
            }
        }
        ("POST", "/internal/vpn/stop") => match vpn.stop().await {
            Ok(snap) => {
                write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
            }
            Err(err) => {
                write_json(&mut stream, 500, &json!({ "ok": false, "error": err })).await;
            }
        },
        ("POST", "/internal/vpn/probe") => {
            let outcome = vpn.probe_live().await;
            let snap = vpn.snapshot().await;
            write_json(
                &mut stream,
                200,
                &json!({ "ok": outcome.ok, "probe": outcome, "vpn": snap }),
            )
            .await;
        }
        ("POST", "/internal/vpn/proxy-mode") => {
            let mode_str = parsed_body
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("direct");
            let mode = ProxyMode::from_str_lossy(mode_str);
            match vpn.set_system_proxy_mode(mode).await {
                Ok(snap) => {
                    write_json(&mut stream, 200, &json!({ "ok": true, "vpn": snap })).await;
                }
                Err(err) => {
                    write_json(&mut stream, 400, &json!({ "ok": false, "error": err })).await;
                }
            }
        }
        _ => {
            write_json(
                &mut stream,
                404,
                &json!({ "ok": false, "error": "not_found" }),
            )
            .await;
        }
    }

    Ok(())
}

async fn write_json(stream: &mut TcpStream, status: u16, value: &serde_json::Value) {
    let body = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    write_response(stream, status, "application/json; charset=utf-8", &body).await;
}

async fn write_response(stream: &mut TcpStream, status: u16, content_type: &str, body: &str) {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "OK",
    };
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Content-Type, X-ZXH-Core-Token\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n{}",
        status,
        reason,
        content_type,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes()).await;
}
