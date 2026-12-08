pub mod ipc;
pub mod models;
pub mod runner;
pub mod security;
pub mod storage;

use ipc::AppState;
use runner::ProcessRunner;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex as StdMutex;
use std::time::{SystemTime, UNIX_EPOCH};
use storage::AtomicJsonStore;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const LAUNCHER_LOGICAL_WIDTH: f64 = 680.0;
const LAUNCHER_BLUR_DEBOUNCE_MS: u64 = 150;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Trims idle working-set RAM pages when OmniCommand hides to the Windows
/// system tray, keeping WebView2 warm for instant (<20 ms) reopen while
/// dropping background memory footprint to a minimal level.
#[cfg(target_os = "windows")]
fn trim_process_working_set() {
    use windows::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows::Win32::System::Threading::{GetCurrentProcess, SetProcessWorkingSetSize};

    unsafe {
        let process = GetCurrentProcess();
        let _ = K32EmptyWorkingSet(process);
        let _ = SetProcessWorkingSetSize(process, usize::MAX, usize::MAX);
    }
}

#[cfg(not(target_os = "windows"))]
fn trim_process_working_set() {}

/// Restores the single existing `"main"` window to the foreground (`unminimize -> show -> set_focus`).
/// Only recreates `"main"` if `unloadWebviewOnClose` explicitly destroyed it, using `visible(false)`
/// so React finishes hydrating session state before revealing with zero white flash.
pub fn restore_main_window(app: &AppHandle, open_launcher: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if open_launcher {
            let _ = window.emit("omnicommand:open-launcher", ());
        }
        return;
    }

    if let Some(state) = app.try_state::<AppState>() {
        state
            .pending_open_launcher
            .store(open_launcher, Ordering::SeqCst);
    }

    let _ = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("OmniCommand")
        .inner_size(1320.0, 840.0)
        .min_inner_size(960.0, 620.0)
        .center()
        .visible(false)
        .build();
}

/// Positions the standalone `"launcher"` window horizontally centered in the
/// upper-third of whichever monitor currently contains the mouse cursor.
fn position_launcher_on_active_monitor(app: &AppHandle, launcher: &WebviewWindow) {
    let cursor = app.cursor_position().ok();
    let monitors = app.available_monitors().unwrap_or_default();

    let active_monitor = cursor
        .and_then(|pos| {
            monitors.iter().find(|m| {
                let m_pos = m.position();
                let m_size = m.size();
                pos.x >= m_pos.x as f64
                    && pos.x <= (m_pos.x + m_size.width as i32) as f64
                    && pos.y >= m_pos.y as f64
                    && pos.y <= (m_pos.y + m_size.height as i32) as f64
            })
        })
        .cloned()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.into_iter().next());

    if let Some(monitor) = active_monitor {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let scale = monitor.scale_factor().max(0.5);
        let phys_w = (LAUNCHER_LOGICAL_WIDTH * scale).round() as i32;
        let x = m_pos.x + ((m_size.width as i32 - phys_w) / 2).max(0);
        let y = m_pos.y + ((m_size.height as f64) * 0.18).round() as i32;
        let _ = launcher.set_position(PhysicalPosition::new(x, y));
    } else {
        let _ = launcher.center();
    }
}

fn ensure_launcher_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(existing) = app.get_webview_window("launcher") {
        return Some(existing);
    }

    WebviewWindowBuilder::new(
        app,
        "launcher",
        WebviewUrl::App("index.html?window=launcher".into()),
    )
    .title("OmniCommand Launcher")
    .inner_size(LAUNCHER_LOGICAL_WIDTH, 200.0)
    .decorations(false)
    .transparent(true)
    .shadow(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .build()
    .ok()
}

/// Toggles ONLY the dedicated borderless `"launcher"` window without ever
/// showing or unminimizing the `"main"` studio window.
pub fn toggle_launcher_window(app: &AppHandle) {
    let Some(launcher) = ensure_launcher_window(app) else {
        return;
    };

    if launcher.is_visible().unwrap_or(false) {
        hide_launcher_window(app);
        return;
    }

    if let Some(state) = app.try_state::<AppState>() {
        state
            .launcher_shown_at_ms
            .store(now_epoch_ms(), Ordering::SeqCst);
    }

    position_launcher_on_active_monitor(app, &launcher);
    let _ = launcher.show();
    let _ = launcher.set_focus();
    let _ = launcher.emit("omnicommand:launcher-shown", ());
}

pub fn hide_launcher_window(app: &AppHandle) {
    if let Some(launcher) = app.get_webview_window("launcher") {
        let _ = launcher.hide();
    }
    sync_global_shortcut_for_focus(app);
}

fn any_omni_window_focused(app: &AppHandle) -> bool {
    let main_focused = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    let launcher_focused = app
        .get_webview_window("launcher")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    main_focused || launcher_focused
}

/// Registers the OS-level Quick Launcher shortcut (default `Shift+Space`).
/// When any OmniCommand window gains focus, we pause the OS hook so typing fast
/// inside AI chat or console stdin is never hijacked.
fn register_global_shortcut(app: &AppHandle, shortcut: &str) {
    let trimmed = shortcut.trim();
    if trimmed.is_empty() {
        return;
    }
    let _ = app.global_shortcut().unregister_all();
    let app_handle = app.clone();
    let _ = app
        .global_shortcut()
        .on_shortcut(trimmed, move |_app, _sc, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if any_omni_window_focused(&app_handle) {
                return;
            }
            toggle_launcher_window(&app_handle);
        });
}

fn pause_global_shortcut(app: &AppHandle) {
    let _ = app.global_shortcut().unregister_all();
}

fn sync_global_shortcut_for_focus(app: &AppHandle) {
    if any_omni_window_focused(app) {
        pause_global_shortcut(app);
    } else if let Some(state) = app.try_state::<AppState>() {
        let settings = state.store.load_settings();
        register_global_shortcut(app, &settings.launcher_shortcut);
    }
}

/// Called from `ipc::save_settings` when the user changes their launcher shortcut.
pub fn rebind_global_shortcut(app: &AppHandle, shortcut: &str) {
    if any_omni_window_focused(app) {
        pause_global_shortcut(app);
    } else {
        register_global_shortcut(app, shortcut);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let store = AtomicJsonStore::new().expect("Failed to initialize OmniCommand local store");
    let runner = ProcessRunner::new(store.clone());
    let initial_settings = store.load_settings();

    let mut builder = tauri::Builder::default()
        // CRITICAL: Register single-instance plugin FIRST so clicking the app icon
        // while hidden in the tray always focuses the existing window with zero duplicates.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window(app, false);
        }))
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .manage(AppState {
            store: store.clone(),
            runner,
            pending_open_launcher: AtomicBool::new(false),
            is_picking_folder: AtomicBool::new(false),
            launcher_shown_at_ms: AtomicU64::new(0),
            pending_studio_focus: StdMutex::new(None),
        })
        .setup(move |app| {
            // System Tray context menu
            let show_item =
                MenuItem::with_id(app, "show", "Open OmniCommand", true, None::<&str>)?;
            let launcher_item = MenuItem::with_id(
                app,
                "launcher",
                "Quick Launcher (Shift+Space)",
                true,
                None::<&str>,
            )?;
            let quit_item =
                MenuItem::with_id(app, "quit", "Quit OmniCommand", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &launcher_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("OmniCommand")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => restore_main_window(app, false),
                    "launcher" => toggle_launcher_window(app),
                    "quit" => {
                        // Flush active session & wait for any atomic JSON writes before exiting cleanly
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.emit("omnicommand:before-unload", ());
                        }
                        if let Some(state) = app.try_state::<AppState>() {
                            state.store.flush_checkpoint_sync();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        restore_main_window(tray.app_handle(), false);
                    }
                    _ => {}
                });

            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
                .ok()
                .or_else(|| app.default_window_icon().cloned());
            if let Some(icon) = tray_icon {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            // Register global Shift+Space shortcut (paused automatically whenever any OmniCommand window has focus)
            register_global_shortcut(app.handle(), &initial_settings.launcher_shortcut);

            Ok(())
        })
        .on_window_event(move |window, event| {
            let label = window.label();
            let app = window.app_handle();

            if label == "launcher" {
                match event {
                    WindowEvent::Focused(focused) => {
                        if *focused {
                            pause_global_shortcut(app);
                        } else {
                            let should_keep_open = app
                                .try_state::<AppState>()
                                .map(|state| {
                                    if state.is_picking_folder.load(Ordering::SeqCst) {
                                        return true;
                                    }
                                    let shown_at =
                                        state.launcher_shown_at_ms.load(Ordering::SeqCst);
                                    now_epoch_ms().saturating_sub(shown_at)
                                        < LAUNCHER_BLUR_DEBOUNCE_MS
                                })
                                .unwrap_or(false);

                            if !should_keep_open {
                                let _ = window.hide();
                            }
                            sync_global_shortcut_for_focus(app);
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        // Never destroy the warm launcher window on Alt+F4 — hide it instead
                        api.prevent_close();
                        let _ = window.hide();
                        sync_global_shortcut_for_focus(app);
                    }
                    _ => {}
                }
                return;
            }

            if label != "main" {
                return;
            }

            match event {
                WindowEvent::Focused(focused) => {
                    if *focused {
                        pause_global_shortcut(app);
                    } else {
                        sync_global_shortcut_for_focus(app);
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    let settings = store.load_settings();
                    if settings.close_to_tray {
                        if settings.unload_webview_on_close {
                            // Optional Ultra-Low RAM mode: flush session before destroying WebView2
                            let _ = window.emit("omnicommand:before-unload", ());
                            register_global_shortcut(app, &settings.launcher_shortcut);
                            trim_process_working_set();
                        } else {
                            // Default: keep WebView2 warm for instant (<20 ms) reopen and trim idle RAM pages
                            api.prevent_close();
                            let _ = window.hide();
                            register_global_shortcut(app, &settings.launcher_shortcut);
                            trim_process_working_set();
                        }
                    }
                }
                WindowEvent::Destroyed => {
                    let settings = store.load_settings();
                    if settings.close_to_tray {
                        register_global_shortcut(app, &settings.launcher_shortcut);
                        trim_process_working_set();
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            ipc::reveal_main_window,
            ipc::consume_pending_studio_focus,
            ipc::toggle_launcher_window,
            ipc::hide_launcher_window,
            ipc::set_launcher_height,
            ipc::set_picking_folder,
            ipc::open_main_studio,
            ipc::get_projects,
            ipc::save_projects,
            ipc::upsert_projects,
            ipc::get_commands,
            ipc::save_commands,
            ipc::upsert_commands_batch,
            ipc::get_settings,
            ipc::save_settings,
            ipc::set_provider_api_key,
            ipc::get_provider_decrypted_key,
            ipc::get_executions,
            ipc::get_execution_log,
            ipc::get_session_state,
            ipc::save_session_state,
            ipc::get_chat_sessions,
            ipc::upsert_chat_session,
            ipc::delete_chat_session,
            ipc::set_active_chat_session,
            ipc::run_command,
            ipc::stop_execution,
            ipc::send_execution_stdin,
            ipc::validate_path,
            ipc::check_guardrails,
            ipc::list_available_engines,
            ipc::get_storage_root,
            ipc::inspect_workspace_files,
        ])
        .build(tauri::generate_context!())
        .expect("error while building OmniCommand")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        if state.store.load_settings().close_to_tray {
                            api.prevent_exit();
                        }
                    }
                }
            }
        });
}
