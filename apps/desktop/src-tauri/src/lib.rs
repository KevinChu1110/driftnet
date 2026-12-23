use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartExt};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const DEFAULT_PORT: u16 = 8787;
const FALLBACK_PORT_SPAN: u16 = 20;
const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "driftnet-tray";

struct DesktopState {
    sidecar: Mutex<Option<CommandChild>>,
    active_port: AtomicU16,
    ready: AtomicBool,
}

#[derive(Debug, PartialEq, Eq)]
enum PortPlan {
    Reuse(u16),
    Spawn {
        port: u16,
        fallback_from: Option<u16>,
    },
}

fn server_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn home_dir() -> Option<PathBuf> {
    if let Ok(home) = std::env::var("DRIFTNET_HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("USERPROFILE");
    #[cfg(not(target_os = "windows"))]
    let base = std::env::var_os("HOME");
    base.map(|h| PathBuf::from(h).join(".driftnet"))
}

fn parse_env_port(content: &str) -> Option<u16> {
    let mut found = None;
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "PORT" {
            continue;
        }
        let value = value.trim();
        let unquoted = if (value.starts_with('"') && value.ends_with('"') && value.len() >= 2)
            || (value.starts_with('\'') && value.ends_with('\'') && value.len() >= 2)
        {
            &value[1..value.len() - 1]
        } else {
            value
        };
        if let Ok(port) = unquoted.trim().parse::<u16>() {
            if port > 0 {
                found = Some(port);
            }
        }
    }
    found
}

fn resolve_preferred_port() -> u16 {
    if let Ok(val) = std::env::var("PORT") {
        if let Ok(port) = val.trim().parse::<u16>() {
            if port > 0 {
                return port;
            }
        }
    }
    if let Some(dir) = home_dir() {
        if let Ok(content) = fs::read_to_string(dir.join(".env")) {
            if let Some(port) = parse_env_port(&content) {
                return port;
            }
        }
    }
    DEFAULT_PORT
}

fn port_is_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn is_driftnet_manifest(response: &str) -> bool {
    let parts = response
        .split_once("\r\n\r\n")
        .or_else(|| response.split_once("\n\n"));
    let Some((headers, body)) = parts else {
        return false;
    };
    let status_line = headers.lines().next().unwrap_or_default();
    if !status_line.starts_with("HTTP/1.") || status_line.split_whitespace().nth(1) != Some("200") {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(body.trim())
        .ok()
        .and_then(|v| v.get("name").and_then(|n| n.as_str()).map(|s| s == "driftnet"))
        .unwrap_or(false)
}

fn is_driftnet_server(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let req = format!(
        "GET /manifest.webmanifest HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity(1024);
    let _ = stream.take(4096).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    is_driftnet_manifest(&text)
}

fn decide_port(preferred: u16) -> PortPlan {
    if is_driftnet_server(preferred) {
        return PortPlan::Reuse(preferred);
    }
    if port_is_free(preferred) {
        return PortPlan::Spawn {
            port: preferred,
            fallback_from: None,
        };
    }
    for offset in 1..=FALLBACK_PORT_SPAN {
        let Some(candidate) = preferred.checked_add(offset) else {
            break;
        };
        if port_is_free(candidate) {
            return PortPlan::Spawn {
                port: candidate,
                fallback_from: Some(preferred),
            };
        }
    }
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", 0)) {
        if let Ok(addr) = listener.local_addr() {
            return PortPlan::Spawn {
                port: addr.port(),
                fallback_from: Some(preferred),
            };
        }
    }
    PortPlan::Spawn {
        port: preferred,
        fallback_from: None,
    }
}

fn is_local_app_url(url: &Url, active_port: u16) -> bool {
    match url.scheme() {
        "tauri" | "about" | "blob" | "data" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            Some("127.0.0.1") | Some("localhost") => {
                url.port_or_known_default() == Some(active_port)
            }
            _ => false,
        },
        _ => false,
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn set_window_status(app: &AppHandle, title: &str, detail: &str, is_error: bool) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let title_js = serde_json::to_string(title).unwrap_or_else(|_| "\"\"".into());
    let detail_js = serde_json::to_string(detail).unwrap_or_else(|_| "\"\"".into());
    let script = format!(
        "(function(){{\
          function apply(){{\
            var t=document.getElementById('status-title');\
            var d=document.getElementById('status-detail');\
            var s=document.getElementById('spinner');\
            if(t) t.textContent={title_js};\
            if(d) d.textContent={detail_js};\
            if(s) s.hidden={is_error};\
            document.body.classList.toggle('error',{is_error});\
          }}\
          if(document.readyState==='loading'){{document.addEventListener('DOMContentLoaded',apply);}}else{{apply();}}\
        }})();"
    );
    let _ = window.eval(&script);
}

fn navigate_to_server(app: &AppHandle, port: u16) {
    let state = app.state::<DesktopState>();
    state.active_port.store(port, Ordering::SeqCst);
    state.ready.store(true, Ordering::SeqCst);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if port == DEFAULT_PORT {
            "driftnet".to_string()
        } else {
            format!("driftnet (127.0.0.1:{port})")
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Ok(url) = Url::parse(&server_url(port)) {
            let _ = window.navigate(url);
        }
    }
}

/// Minimal local HTTP POST to /api/ingest for "Save link from clipboard" without extra crates.
fn ingest_local_url(port: u16, url: &str) {
    let body = serde_json::json!({ "url": url, "platform": "desktop", "chat": "clipboard" }).to_string();
    let req = format!(
        "POST /api/ingest HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    if let Ok(mut stream) = TcpStream::connect(format!("127.0.0.1:{port}")) {
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
        let _ = stream.write_all(req.as_bytes());
        let mut buf = [0u8; 256];
        let _ = stream.read(&mut buf);
    }
}

fn start_server(app: &AppHandle, preferred_port: u16) {
    let handle = app.clone();
    std::thread::spawn(move || {
        let plan = decide_port(preferred_port);
        match plan {
            PortPlan::Reuse(port) => {
                navigate_to_server(&handle, port);
            }
            PortPlan::Spawn {
                port,
                fallback_from,
            } => {
                handle
                    .state::<DesktopState>()
                    .active_port
                    .store(port, Ordering::SeqCst);
                if let Some(orig) = fallback_from {
                    set_window_status(
                        &handle,
                        "Starting driftnet…",
                        &format!("Port {orig} is in use by another app. Using port {port} instead."),
                        false,
                    );
                }
                spawn_sidecar(&handle, port);
            }
        }
    });
}

fn spawn_sidecar(app: &AppHandle, port: u16) {
    let public_dir = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("resources").join("public"));

    let mut cmd = match app.shell().sidecar("driftnet-server") {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("Could not locate driftnet-server: {e}");
            eprintln!("[driftnet-desktop] {msg}");
            set_window_status(app, "Could not start driftnet", &msg, true);
            return;
        }
    };
    cmd = cmd
        .args(["start"])
        .env("DRIFTNET_OPEN", "0")
        .env("PORT", port.to_string());
    if let Some(dir) = public_dir {
        if dir.exists() {
            cmd = cmd.env("DRIFTNET_PUBLIC_DIR", dir.to_string_lossy().to_string());
        }
    }

    match cmd.spawn() {
        Ok((mut rx, child)) => {
            if let Ok(mut slot) = app.state::<DesktopState>().sidecar.lock() {
                *slot = Some(child);
            }
            let exited = Arc::new(AtomicBool::new(false));
            let last_stderr = Arc::new(Mutex::new(VecDeque::<String>::new()));

            let exited_rx = Arc::clone(&exited);
            let stderr_rx = Arc::clone(&last_stderr);
            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stderr(bytes) => {
                            let line = String::from_utf8_lossy(&bytes).trim().to_string();
                            if !line.is_empty() {
                                eprintln!("[driftnet-server] {line}");
                                if let Ok(mut lines) = stderr_rx.lock() {
                                    if lines.len() >= 6 {
                                        lines.pop_front();
                                    }
                                    lines.push_back(line);
                                }
                            }
                        }
                        CommandEvent::Error(err) => {
                            eprintln!("[driftnet-server] {err}");
                            if let Ok(mut lines) = stderr_rx.lock() {
                                if lines.len() >= 6 {
                                    lines.pop_front();
                                }
                                lines.push_back(err);
                            }
                        }
                        CommandEvent::Terminated(payload) => {
                            if let Some(code) = payload.code {
                                if code != 0 {
                                    if let Ok(mut lines) = stderr_rx.lock() {
                                        lines.push_back(format!("Server exited with code {code}."));
                                    }
                                }
                            }
                            exited_rx.store(true, Ordering::SeqCst);
                            break;
                        }
                        _ => {}
                    }
                }
            });

            let handle = app.clone();
            std::thread::spawn(move || {
                for _ in 0..60 {
                    if is_driftnet_server(port) {
                        navigate_to_server(&handle, port);
                        return;
                    }
                    if exited.load(Ordering::SeqCst) {
                        let detail = last_stderr
                            .lock()
                            .ok()
                            .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join("\n"))
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| {
                                format!("The local server stopped before answering on port {port}.")
                            });
                        set_window_status(&handle, "Could not start driftnet", &detail, true);
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                let detail = last_stderr
                    .lock()
                    .ok()
                    .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join("\n"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        format!("Timed out waiting for driftnet on http://127.0.0.1:{port}.")
                    });
                set_window_status(&handle, "Could not start driftnet", &detail, true);
            });
        }
        Err(e) => {
            let msg = format!("Failed to launch driftnet-server: {e}");
            eprintln!("[driftnet-desktop] {msg}");
            set_window_status(app, "Could not start driftnet", &msg, true);
        }
    }
}

fn stop_sidecar(app: &AppHandle) {
    if let Ok(mut slot) = app.state::<DesktopState>().sidecar.lock() {
        if let Some(child) = slot.take() {
            let _ = child.kill();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let preferred_port = resolve_preferred_port();

    tauri::Builder::default()
        .manage(DesktopState {
            sidecar: Mutex::new(None),
            active_port: AtomicU16::new(preferred_port),
            ready: AtomicBool::new(false),
        })
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .setup(move |app| {
            let nav_handle = app.handle().clone();
            let new_win_handle = app.handle().clone();

            let window = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title("driftnet")
            .inner_size(1280.0, 820.0)
            .min_inner_size(900.0, 600.0)
            .center()
            .on_navigation(move |url| {
                let port = nav_handle.state::<DesktopState>().active_port.load(Ordering::SeqCst);
                if is_local_app_url(url, port) {
                    true
                } else {
                    if matches!(url.scheme(), "http" | "https" | "mailto") {
                        let _ = nav_handle.opener().open_url(url.as_str(), None::<&str>);
                    }
                    false
                }
            })
            .on_new_window(move |url, _features| {
                let port = new_win_handle
                    .state::<DesktopState>()
                    .active_port
                    .load(Ordering::SeqCst);
                if is_local_app_url(&url, port) {
                    NewWindowResponse::Allow
                } else {
                    if matches!(url.scheme(), "http" | "https" | "mailto") {
                        let _ = new_win_handle.opener().open_url(url.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                }
            })
            .build()?;

            window.on_window_event({
                let win = window.clone();
                move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win.hide();
                    }
                }
            });

            let open_item = MenuItem::with_id(app, "open", "Open driftnet", true, None::<&str>)?;
            let browser_item =
                MenuItem::with_id(app, "open_browser", "Open in browser", true, None::<&str>)?;
            let clip_item = MenuItem::with_id(
                app,
                "save_clipboard",
                "Save link from clipboard",
                true,
                None::<&str>,
            )?;
            let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart_item = CheckMenuItem::with_id(
                app,
                "autostart",
                "Launch at login",
                true,
                autostart_enabled,
                None::<&str>,
            )?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit driftnet", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &open_item,
                    &browser_item,
                    &clip_item,
                    &sep,
                    &autostart_item,
                    &quit_item,
                ],
            )?;

            let mut tray = TrayIconBuilder::with_id(TRAY_ID)
                .menu(&menu)
                .tooltip("driftnet")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => {
                        show_main_window(app);
                    }
                    "open_browser" => {
                        let port = app.state::<DesktopState>().active_port.load(Ordering::SeqCst);
                        let _ = app.opener().open_url(server_url(port), None::<&str>);
                    }
                    "save_clipboard" => {
                        let state = app.state::<DesktopState>();
                        if !state.ready.load(Ordering::SeqCst) {
                            return;
                        }
                        let port = state.active_port.load(Ordering::SeqCst);
                        if let Ok(text) = app.clipboard().read_text() {
                            if let Some(link) = text
                                .split_whitespace()
                                .find(|w| w.starts_with("http://") || w.starts_with("https://"))
                                .map(|s| s.to_string())
                            {
                                std::thread::spawn(move || ingest_local_url(port, &link));
                            }
                        }
                    }
                    "autostart" => {
                        let mgr = app.autolaunch();
                        if mgr.is_enabled().unwrap_or(false) {
                            let _ = mgr.disable();
                        } else {
                            let _ = mgr.enable();
                        }
                    }
                    "quit" => {
                        stop_sidecar(app);
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            start_server(app.handle(), preferred_port);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building driftnet desktop")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                show_main_window(app);
            }
            RunEvent::Exit => {
                stop_sidecar(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spawn_mock_http(response: &'static str) -> (u16, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                if let Ok(mut s) = stream {
                    let mut buf = [0u8; 512];
                    let _ = s.read(&mut buf);
                    let _ = s.write_all(response.as_bytes());
                }
            }
        });
        (port, handle)
    }

    #[test]
    fn parses_port_from_dotenv() {
        let env = "# comment\nDRIFTNET_LANGUAGE=zh-TW\nexport PORT=\"8799\"\n";
        assert_eq!(parse_env_port(env), Some(8799));
        assert_eq!(parse_env_port("PORT=8788\n"), Some(8788));
        assert_eq!(parse_env_port("PORT='8790'"), Some(8790));
        assert_eq!(parse_env_port("PORT=notanumber"), None);
        assert_eq!(parse_env_port("PORT=0"), None);
    }

    #[test]
    fn distinguishes_driftnet_from_other_servers() {
        let ok = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"name\":\"driftnet\"}";
        let other_404 = "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\r\n{\"error\":\"not found\"}";
        let other_200 = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"name\":\"openllm\"}";
        assert!(is_driftnet_manifest(ok));
        assert!(!is_driftnet_manifest(other_404));
        assert!(!is_driftnet_manifest(other_200));
    }

    #[test]
    fn decides_reuse_or_fallback_port() {
        let (other_port, _h1) = spawn_mock_http(
            "HTTP/1.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{\"error\":\"not found\"}",
        );
        match decide_port(other_port) {
            PortPlan::Spawn {
                port,
                fallback_from,
            } => {
                assert_ne!(port, other_port);
                assert_eq!(fallback_from, Some(other_port));
            }
            PortPlan::Reuse(p) => panic!("expected fallback spawn, got reuse of {p}"),
        }

        let (dn_port, _h2) = spawn_mock_http(
            "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"name\":\"driftnet\"}",
        );
        assert_eq!(decide_port(dn_port), PortPlan::Reuse(dn_port));
    }

    #[test]
    fn allows_only_local_app_navigation() {
        assert!(is_local_app_url(&Url::parse("http://127.0.0.1:8788/").unwrap(), 8788));
        assert!(is_local_app_url(&Url::parse("http://localhost:8788/?card=1").unwrap(), 8788));
        assert!(is_local_app_url(&Url::parse("tauri://localhost/index.html").unwrap(), 8788));
        assert!(!is_local_app_url(&Url::parse("http://127.0.0.1:8787/").unwrap(), 8788));
        assert!(!is_local_app_url(&Url::parse("https://github.com/KevinChu1110/driftnet").unwrap(), 8788));
    }
}
