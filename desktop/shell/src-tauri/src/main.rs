//! The ghostdev desktop application: a window on the gateway, a tray icon, single
//! instance, the `ghostdev://` scheme and the updater plugin. Thin on purpose: what it
//! starts, watches and stops is decided in the `ghostdev-supervisor` crate, which is
//! tested without a GUI. What has been seen of it on each system: ../../README.md.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use ghostdev_supervisor::i18n::{text, Lang, Text};
use ghostdev_supervisor::{
    deeplink, default_state_dir, external, nav, pick, reveal, Config, Error, Event, Layout, QuitDecision, QuitMode, QuitPolicy, Supervisor,
};
use serde_json::json;
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

/// The main window: first the bundled start page, then the gateway.
const MAIN: &str = "main";
/// The start page again, with the reason the stack did not start.
const ERROR: &str = "error";
/// The Quit question (owner decision P1).
const QUIT: &str = "quit";

/// What the interface finds as `window.ghostdevShell` (web/js/core/external.js), on the
/// gateway's pages only, and not in a frame: on Windows the scripts of a window run there too.
const BRIDGE: &str = r#"
if (window.top === window && location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  Object.defineProperty(window, 'ghostdevShell', { value: Object.freeze({
    reveal: (ticket) => invoke('reveal', { ticket }),
    pickFolder: (start) => invoke('pick_folder', { start: String(start || '') }),
  }) });
}
"#;

const POLL_EVERY: Duration = Duration::from_millis(300);

#[derive(Default)]
struct Shell {
    supervisor: Mutex<Option<Supervisor>>,
}

impl Shell {
    fn supervisor(&self) -> MutexGuard<'_, Option<Supervisor>> {
        self.supervisor.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A window on a bundled page. `boot` is what the page finds in
/// `window.__GHOSTDEV_SHELL__`. It may only navigate to the bundled pages and to the
/// gateway on loopback; a link to anywhere else opens in the system browser.
fn local_window(app: &AppHandle, label: &str, page: &str, boot: serde_json::Value, size: (f64, f64)) -> tauri::Result<WebviewWindow> {
    let bridge = if label == MAIN { BRIDGE } else { "" };
    let script = format!("window.__GHOSTDEV_SHELL__ = {boot};{bridge}");
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title("ghostdev")
        .inner_size(size.0, size.1)
        .initialization_script(&script)
        // Files are dropped on the page (web/js/drop): on Windows the handler of the shell would
        // take them, and the page would see no drag at all.
        .disable_drag_drop_handler()
        .on_navigation(|url| nav::allowed(url.as_str(), None))
        // Links open with window.open (web/js/core/external.js). No window of ours is made for
        // them: the address goes to the user's browser, or nowhere when it is not a web address.
        .on_new_window(|url, _features| {
            let _ = external::open(url.as_str());
            NewWindowResponse::Deny
        })
        .build()
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN).or_else(|| app.get_webview_window(ERROR)) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Load the gateway in the main window. The address carries the one-time key.
/// The page may call two commands, `reveal` and `pick_folder`: the capability names this port and no other, and
/// is added here because the port is new at every start of the server. One of an earlier port
/// cannot be taken back, so the commands compare the address again.
fn enter(app: &AppHandle, url: &str) {
    let (Some(window), Ok(url)) = (app.get_webview_window(MAIN), Url::parse(url)) else { return };
    let origin = url.origin().ascii_serialization();
    let gateway = CapabilityBuilder::new(format!("gateway-{}", url.port().unwrap_or(0))).local(false).remote(origin).window(MAIN);
    if let Err(error) = app.add_capability(gateway.permission("allow-reveal").permission("allow-pick-folder")) {
        eprintln!("[shell] \"Show in folder\" and the system's folder dialog will not work: {error}");
    }
    let _ = window.navigate(url);
}

/// Replace the main window by the error page.
fn fail(app: &AppHandle, message: String) {
    if app.get_webview_window(ERROR).is_none() {
        let _ = local_window(app, ERROR, "index.html", json!({ "error": message }), (720.0, 480.0));
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.destroy();
    }
}

/// The download of the update manifest that would replace this copy (docs/desktop-plan.md).
/// A build that was not packaged has none, and is sent to the manifest's page.
fn package() -> &'static str {
    match bundle_type() {
        Some(BundleType::Nsis | BundleType::Msi) => "windows-x64",
        Some(BundleType::AppImage) => "linux-x64-appimage",
        Some(BundleType::Deb) => "linux-x64-deb",
        Some(BundleType::Rpm) => "linux-x64-rpm",
        _ => "",
    }
}

fn start_supervisor(app: &AppHandle) -> Result<Supervisor, Error> {
    let exe = std::env::current_exe().map_err(|e| Error::Io { context: "cannot find the application's own path".into(), source: e })?;
    let exe_dir = exe.parent().unwrap_or(&exe).to_path_buf();
    let resource_dir = app.path().resource_dir().unwrap_or_else(|_| exe_dir.clone());
    let layout = Layout::resolve(&exe_dir, &resource_dir, std::env::var_os("PATH").as_deref())?;
    let state_dir =
        default_state_dir(|name| std::env::var_os(name)).ok_or_else(|| Error::Server("the user has no home directory".into()))?;
    let mut config = Config::new(layout, state_dir);
    config.app_version = Some(app.package_info().version.to_string());
    config.package = package();
    Supervisor::start(config)
}

/// Start the stack, show it, and keep it alive. Runs on its own thread for the whole
/// life of the application; it ends when Quit takes the supervisor away.
fn run_stack(app: AppHandle) {
    let supervisor = match start_supervisor(&app) {
        Ok(supervisor) => supervisor,
        // The single-instance plugin normally gets there first; this is the lock on
        // the state directory saying the same thing.
        Err(Error::AlreadyRunning) => return app.exit(0),
        Err(error) => return fail(&app, error.to_string()),
    };
    enter(&app, &supervisor.url());
    *app.state::<Shell>().supervisor() = Some(supervisor);
    loop {
        thread::sleep(POLL_EVERY);
        let events = match app.state::<Shell>().supervisor().as_mut() {
            Some(supervisor) => supervisor.poll(),
            None => return,
        };
        for event in events {
            match event {
                // The new server process does not know the old access cookie.
                Event::ServerRestarted { url } => enter(&app, &url),
                Event::GaveUp { what, error } => fail(&app, format!("{what}: {error}")),
                Event::ServerExited { .. } | Event::HostExited | Event::HostRestarted => {}
            }
        }
    }
}

/// Stop the stack as `mode` says, then leave.
fn finish(app: &AppHandle, mode: QuitMode) {
    let supervisor = app.state::<Shell>().supervisor().take();
    if let Some(supervisor) = supervisor {
        supervisor.shutdown(mode);
    }
    app.exit(0);
}

/// Quit from the tray, and on Linux from the window's close button. P1 is open, so the
/// policy is the default, `Ask`: with a live session the user chooses between keeping the
/// agents and stopping everything.
/// When the owner decides, this is the one line to change (or to read from settings).
fn request_quit(app: &AppHandle) {
    let policy = QuitPolicy::default();
    let sessions = app.state::<Shell>().supervisor().as_ref().and_then(|supervisor| supervisor.live_sessions().ok()).unwrap_or(0);
    match policy.decide(sessions) {
        QuitDecision::Proceed(mode) => finish(app, mode),
        QuitDecision::AskUser { sessions } => match app.get_webview_window(QUIT) {
            Some(window) => {
                let _ = window.set_focus();
            }
            None => {
                let _ = local_window(app, QUIT, "quit.html", json!({ "sessions": sessions }), (460.0, 220.0));
            }
        },
    }
}

/// The three buttons of the Quit question. Only that window, on a bundled page, may
/// call them: the gateway's pages have a capability for `reveal` and `pick_folder` alone, and this
/// check does not rely on that alone.
fn from_quit_window(window: &WebviewWindow) -> bool {
    window.label() == QUIT && window.url().is_ok_and(|url| !url.as_str().starts_with("http://127.0.0.1"))
}

fn answer_quit(window: WebviewWindow, mode: Option<QuitMode>) {
    if !from_quit_window(&window) {
        return;
    }
    let app = window.app_handle().clone();
    // Off the main thread: stopping the children can take seconds.
    thread::spawn(move || match mode {
        Some(mode) => finish(&app, mode),
        None => {
            let _ = window.close();
        }
    });
}

#[tauri::command]
fn quit_keep(window: WebviewWindow) {
    answer_quit(window, Some(QuitMode::KeepAgents));
}

#[tauri::command]
fn quit_stop(window: WebviewWindow) {
    answer_quit(window, Some(QuitMode::StopAll));
}

#[tauri::command]
fn quit_cancel(window: WebviewWindow) {
    answer_quit(window, None);
}

/// The server's port, when the window that calls is the main one and shows the interface.
fn from_interface(window: &WebviewWindow) -> Result<u16, String> {
    let port = window.state::<Shell>().supervisor().as_ref().map(Supervisor::port);
    let ours = |port: &u16| window.label() == MAIN && window.url().is_ok_and(|url| nav::gateway(url.as_str(), *port));
    port.filter(ours).ok_or_else(|| "not from the interface".into())
}

/// Show a file in the system's file manager: the one `ticket` stands for, which the server
/// gave to the page after checking the path (`ghostdev_supervisor::reveal`). `async` keeps it
/// off the main thread: it waits for the server.
#[tauri::command(async)]
fn reveal(window: WebviewWindow, ticket: String) -> Result<(), String> {
    let port = from_interface(&window)?;
    reveal::path_of(port, &ticket).and_then(|path| reveal::show(&path)).map_err(|e| e.to_string())
}

/// The system's dialog for choosing a folder; `None` when it is cancelled. The page learns the
/// path of what the user chose and nothing more: the server still decides whether it may be
/// used. `async` keeps it off the main thread, which the dialog needs while this waits.
#[tauri::command(async)]
fn pick_folder(window: WebviewWindow, start: String) -> Result<Option<String>, String> {
    from_interface(&window)?;
    let lang = Lang::from_tag(&sys_locale::get_locale().unwrap_or_default());
    let mut dialog = window.dialog().file().set_parent(&window).set_title(text(lang, Text::PickFolder));
    if let Some(folder) = pick::start_folder(&start) {
        dialog = dialog.set_directory(folder);
    }
    let Some(chosen) = dialog.blocking_pick_folder() else { return Ok(None) };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    path.into_os_string().into_string().map(Some).map_err(|_| "the path is not text".into())
}

/// A `ghostdev://open?...` link among the arguments of a start. For now it brings the
/// window forward; handing the workspace and session to the interface needs the
/// bridge (`window.ghostdevShell.onOpen`, T4.3 and T4.5 of docs/desktop-plan.md).
fn handle_args(app: &AppHandle, args: &[String]) {
    let _target = deeplink::from_args(args);
    show(app);
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    let lang = Lang::from_tag(&sys_locale::get_locale().unwrap_or_default());
    let open = MenuItem::with_id(app, "open", text(lang, Text::TrayOpen), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", text(lang, Text::TrayQuit), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id("ghostdev").tooltip(text(lang, Text::TrayTooltip)).menu(&menu).on_menu_event(|app, event| {
        let app = app.clone();
        match event.id().as_ref() {
            "open" => show(&app),
            // Off the main thread: it asks the host, and may open a window.
            "quit" => drop(thread::spawn(move || request_quit(&app))),
            _ => {}
        }
    });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // First, as its documentation asks: a second start ends here and its
        // arguments (a deep link, on Windows) arrive in the first instance.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| handle_args(app, &args)))
        // Registers the scheme of tauri.conf.json (the NSIS installer writes it to the
        // registry); the link itself comes in as an argument, handled above.
        .plugin(tauri_plugin_deep_link::init())
        // Configured, never asked to check: the public key in tauri.conf.json is a
        // placeholder until owner decision P2 (who holds the signing key).
        .plugin(tauri_plugin_updater::Builder::new().build())
        // For `pick_folder`; no page may call the plugin itself.
        .plugin(tauri_plugin_dialog::init())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![quit_keep, quit_stop, quit_cancel, reveal, pick_folder])
        .setup(|app| {
            let handle = app.handle().clone();
            local_window(&handle, MAIN, "index.html", json!({}), (1280.0, 800.0))?;
            // Without a tray the window still has everything; on Windows it is the only way to quit.
            match tray(&handle) {
                Err(error) if cfg!(target_os = "linux") => eprintln!("[shell] no tray icon: {error}"),
                result => result?,
            }
            handle_args(&handle, &std::env::args().collect::<Vec<_>>());
            thread::spawn(move || run_stack(handle));
            Ok(())
        })
        .on_window_event(|window, event| {
            let (label, WindowEvent::CloseRequested { api, .. }) = (window.label(), event) else { return };
            if cfg!(target_os = "linux") {
                // Many Linux desktops (GNOME) show no tray icon, and nothing tells us: a hidden
                // window could not be brought back or quit. Closing it is Quit, which asks when
                // sessions are alive; "keep them running" leaves them to the session host.
                if matches!(label, MAIN | ERROR) {
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    drop(thread::spawn(move || request_quit(&app)));
                }
            } else if label == MAIN {
                // Closing the main window hides it: the agents and the tray stay.
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("cannot build the ghostdev application")
        .run(|_app, event| {
            // No window left is not a reason to exit; only Quit (`app.exit`) is.
            if let RunEvent::ExitRequested { api, code: None, .. } = event {
                api.prevent_exit();
            }
        });
}
