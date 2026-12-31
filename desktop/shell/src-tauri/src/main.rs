//! The ghostdev desktop application: a window on the gateway, a tray icon, single
//! instance, the `ghostdev://` scheme and the updater plugin. Thin on purpose: what it
//! starts, watches and stops is decided in the `ghostdev-supervisor` crate, which is
//! tested without a GUI. What has been seen of it on each system: ../../README.md.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use ghostdev_supervisor::i18n::{text, Lang, Text};
use ghostdev_supervisor::window::{Area, Placement, MIN_SIZE};
use ghostdev_supervisor::{
    deeplink, default_state_dir, external, nav, pick, report, reveal, update, Config, Error, Event, Layout, QuitDecision, QuitMode,
    QuitPolicy, Step, Supervisor,
};
use serde_json::json;
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::webview::{Color, NewWindowResponse};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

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
    installUpdate: (version) => invoke('install_update', { version: String(version) }),
  }) });
}
"#;

const POLL_EVERY: Duration = Duration::from_millis(300);

/// The background of the bundled pages (`ui/ui.css`), and of a window that has no page yet:
/// without it a new window is white for a moment.
const BACKGROUND: Color = Color(0x1B, 0x1D, 0x23, 0xFF);

/// Started with Windows (the installer writes it into the Run key): the tray, no window.
const BACKGROUND_FLAG: &str = "--background";

#[derive(Default)]
struct Shell {
    supervisor: Mutex<Option<Supervisor>>,
    /// What the start is waiting for, for the start page.
    step: Mutex<&'static str>,
    /// The error of a start that failed, for "Copy details".
    failure: Mutex<String>,
    /// Where the main window is, saved when it is closed or left.
    placement: Mutex<Option<Placement>>,
    /// Set until the user asks for the window, when the start was not theirs.
    in_background: AtomicBool,
}

impl Shell {
    fn supervisor(&self) -> MutexGuard<'_, Option<Supervisor>> {
        self.supervisor.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn at_step(&self, step: &'static str) {
        *self.step.lock().unwrap_or_else(PoisonError::into_inner) = step;
    }
}

fn state_dir() -> Option<PathBuf> {
    default_state_dir(|name| std::env::var_os(name))
}

fn placement_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("window.json"))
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
        .center()
        .visible(false)
        .background_color(BACKGROUND)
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

/// The main window on the start page, where it was the last time, or in the middle and no
/// larger than the display. It is shown unless the start was Windows' own.
fn main_window(app: &AppHandle) -> tauri::Result<()> {
    let window = local_window(app, MAIN, "index.html", json!({}), (1280.0, 800.0))?;
    window.set_min_size(Some(tauri::LogicalSize::new(MIN_SIZE.0, MIN_SIZE.1)))?;
    let displays: Vec<Area> = (window.available_monitors()?.iter())
        .map(|monitor| {
            let area = monitor.work_area();
            Area { x: area.position.x, y: area.position.y, width: area.size.width, height: area.size.height }
        })
        .collect();
    match placement_file(app).and_then(|file| Placement::load(&file)).and_then(|place| place.on(&displays)) {
        Some(place) => {
            window.set_position(PhysicalPosition::new(place.x, place.y))?;
            window.set_size(PhysicalSize::new(place.width, place.height))?;
            if place.maximized {
                window.maximize()?;
            }
        }
        None => {
            if let Some(monitor) = window.primary_monitor()? {
                let (size, area) = (window.outer_size()?, monitor.work_area().size);
                if size.width > area.width || size.height > area.height {
                    window.maximize()?;
                }
            }
        }
    }
    if !app.state::<Shell>().in_background.load(Ordering::Relaxed) {
        show(app);
    }
    Ok(())
}

/// Keep in mind where the main window is; a maximized one keeps the place it goes back to.
fn note_placement(window: &tauri::Window) {
    let (Ok(maximized), Ok(minimized)) = (window.is_maximized(), window.is_minimized()) else { return };
    if minimized || !window.is_visible().unwrap_or(false) {
        return;
    }
    let state = window.state::<Shell>();
    let mut kept = state.placement.lock().unwrap_or_else(PoisonError::into_inner);
    if let (true, Some(place)) = (maximized, kept.as_mut()) {
        place.maximized = true;
        return;
    }
    if let (Ok(at), Ok(size)) = (window.outer_position(), window.inner_size()) {
        *kept = Some(Placement { x: at.x, y: at.y, width: size.width, height: size.height, maximized });
    }
}

fn save_placement(app: &AppHandle) {
    let place = *app.state::<Shell>().placement.lock().unwrap_or_else(PoisonError::into_inner);
    if let (Some(place), Some(file)) = (place, placement_file(app)) {
        place.save(&file);
    }
}

fn show(app: &AppHandle) {
    app.state::<Shell>().in_background.store(false, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window(MAIN).or_else(|| app.get_webview_window(ERROR)) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Load the gateway in the main window. The address carries the one-time key.
/// The page may call three commands, `reveal`, `pick_folder` and `install_update`: the capability
/// names this port and no other, and is added here because the port is new at every start of the server. One of an earlier port
/// cannot be taken back, so the commands compare the address again.
fn enter(app: &AppHandle, url: &str) {
    let (Some(window), Ok(url)) = (app.get_webview_window(MAIN), Url::parse(url)) else { return };
    let origin = url.origin().ascii_serialization();
    let gateway = CapabilityBuilder::new(format!("gateway-{}", url.port().unwrap_or(0))).local(false).remote(origin).window(MAIN);
    let gateway = gateway.permission("allow-reveal").permission("allow-pick-folder").permission("allow-install-update");
    if let Err(error) = app.add_capability(gateway) {
        eprintln!("[shell] \"Show in folder\", the system's folder dialog and updates will not work: {error}");
    }
    let _ = window.navigate(url);
}

/// Replace the main window by the error page. `cause` is a key of its texts (`report::cause`).
/// It is shown after a start in the background too: nothing else would say that agents are down.
fn fail(app: &AppHandle, cause: &str, message: String) {
    app.state::<Shell>().failure.lock().unwrap_or_else(PoisonError::into_inner).clone_from(&message);
    if app.get_webview_window(ERROR).is_none() {
        let logs = state_dir().map(|dir| dir.join("logs").display().to_string());
        let boot = json!({ "error": message, "cause": cause, "logs": logs });
        if let Ok(window) = local_window(app, ERROR, "index.html", boot, (760.0, 600.0)) {
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(MIN_SIZE.0, MIN_SIZE.1)));
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.destroy();
    }
}

/// The download of the update manifest that would replace this copy (docs/desktop-updates.md).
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
    let state_dir = state_dir().ok_or_else(|| Error::Server("the user has no home directory".into()))?;
    let mut config = Config::new(layout, state_dir);
    config.app_version = Some(app.package_info().version.to_string());
    config.package = package();
    let shell = app.state::<Shell>();
    Supervisor::start_with(config, |step| {
        shell.at_step(match step {
            Step::Host => "host",
            Step::Server => "server",
        });
    })
}

/// Start the stack, show it, and keep it alive. Runs on its own thread for the whole
/// life of the application; it ends when Quit takes the supervisor away, or with the error
/// page, whose "Try again" starts it anew.
fn run_stack(app: AppHandle) {
    let supervisor = match start_supervisor(&app) {
        Ok(supervisor) => supervisor,
        // The single-instance plugin normally gets there first; this is the lock on
        // the state directory saying the same thing.
        Err(Error::AlreadyRunning) => return app.exit(0),
        Err(error) => return fail(&app, report::cause(&error), error.to_string()),
    };
    app.state::<Shell>().at_step("open");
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
                Event::GaveUp { what, error } => {
                    // Everything of this attempt goes, but for a host that still answers: it
                    // has the sessions, and the next attempt finds it.
                    if let Some(supervisor) = app.state::<Shell>().supervisor().take() {
                        supervisor.shutdown(QuitMode::KeepAgents);
                    }
                    return fail(&app, "stopped", format!("{what}: {error}"));
                }
                Event::ServerExited { .. } | Event::HostExited | Event::HostRestarted => {}
            }
        }
    }
}

/// Stop the stack as `mode` says, then leave. An update that waits is installed on the way out
/// when the user chose that (Settings, About): silently, and nothing is started after it.
fn finish(app: &AppHandle, mode: QuitMode) {
    save_placement(app);
    let supervisor = app.state::<Shell>().supervisor().take();
    let server = supervisor.as_ref().and_then(Supervisor::server_pid);
    if let Some(supervisor) = supervisor {
        supervisor.shutdown(mode);
    }
    if let Some((state, ready)) = waiting_update(app).filter(|(_, ready)| ready.on_quit) {
        let version = ready.version.clone();
        update::note_attempt(&state, &version, server, false, None);
        if let Err(failed) = ready.verify(&update::keys()).and_then(|package| install(app, package, false)) {
            update::note_attempt(&state, &version, server, false, Some(&failed));
        }
    }
    app.exit(0);
}

/// The update the server has fetched, for a copy that can replace itself.
fn waiting_update(app: &AppHandle) -> Option<(PathBuf, update::Ready)> {
    if !matches!(package(), "windows-x64" | "linux-x64-appimage") {
        return None; // a .deb or .rpm belongs to the package manager
    }
    let state = state_dir()?;
    let ready = update::ready(&state, &app.package_info().version.to_string())?;
    Some((state, ready))
}

/// Hand a checked package to Tauri's updater, which checks it once more. On Windows it starts the
/// installer and ends this process: it returns only when that failed. On Linux it has put the
/// new AppImage in the place of this one when it returns.
fn install(app: &AppHandle, package: update::Verified, restart: bool) -> Result<(), update::Failure> {
    let failed = |e: tauri_plugin_updater::Error| update::Failure { code: "desktopUpdate.notInstalled", detail: e.to_string() };
    // The builder wants an address to ask. Nothing is ever asked: the manifest is at hand.
    let nowhere = Url::parse("https://updates.invalid/").expect("a constant address");
    let mut builder = app.updater_builder().pubkey(&package.key).endpoints(vec![nowhere]).map_err(failed)?.restart_after_install(restart);
    if !restart {
        builder = builder.installer_arg("/S");
    }
    let update = builder.build().and_then(|updater| updater.restore_update(package.manifest)).map_err(failed)?;
    let nothing = || update::Failure { code: "desktopUpdate.notInstalled", detail: "there is nothing newer in it".into() };
    update.ok_or_else(nothing)?.install(package.bytes).map_err(failed)
}

/// "Update and restart": the window goes back to the start page, which says what is happening,
/// the server stops, the session host and what runs in it stay, and the installer takes over.
/// When it cannot, everything is started again and the interface says why.
fn update_and_restart(app: &AppHandle, state: &std::path::Path, package: update::Verified) {
    let version = package.version.clone();
    let shell = app.state::<Shell>();
    shell.at_step("install");
    save_placement(app);
    let start = if cfg!(windows) { "http://tauri.localhost/index.html" } else { "tauri://localhost/index.html" };
    if let (Some(window), Ok(url)) = (app.get_webview_window(MAIN), Url::parse(start)) {
        let _ = window.navigate(url);
    }
    let supervisor = shell.supervisor().take();
    let server = supervisor.as_ref().and_then(Supervisor::server_pid);
    update::note_attempt(state, &version, server, true, None);
    if let Some(supervisor) = supervisor {
        supervisor.shutdown(QuitMode::KeepAgents);
    }
    match install(app, package, true) {
        Ok(()) => app.restart(),
        Err(failed) => {
            update::note_attempt(state, &version, server, true, Some(&failed));
            // The loop of the stack that just ended has to see that it is gone.
            thread::sleep(POLL_EVERY * 2);
            shell.at_step("");
            run_stack(app.clone());
        }
    }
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
                let _ = local_window(app, QUIT, "quit.html", json!({ "sessions": sessions }), (520.0, 300.0)).and_then(|window| {
                    window.set_resizable(false)?;
                    window.show()?;
                    window.set_focus()
                });
            }
        },
    }
}

/// The three buttons of the Quit question. Only that window, on a bundled page, may
/// call them: the gateway's pages have a capability for three other commands (`enter`), and this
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

/// The start and error pages, not the gateway's page in the same window: `Err` for that.
fn from_start_page(window: &WebviewWindow) -> Result<(), String> {
    let bundled = window.url().is_ok_and(|url| !url.as_str().starts_with("http://127.0.0.1"));
    (matches!(window.label(), MAIN | ERROR) && bundled).then_some(()).ok_or_else(|| "not from the start page".into())
}

/// What the start is waiting for: "" (the files), "host", "server" or "open"; "install" while a
/// new version is put in place.
#[tauri::command]
fn startup_step(window: WebviewWindow) -> Result<&'static str, String> {
    from_start_page(&window)?;
    let step = *window.state::<Shell>().step.lock().unwrap_or_else(PoisonError::into_inner);
    Ok(step)
}

/// "Try again" of the error page: the start page and the whole start once more.
#[tauri::command(async)]
fn startup_retry(window: WebviewWindow) -> Result<(), String> {
    from_start_page(&window)?;
    if window.label() != ERROR {
        return Err("nothing failed".into());
    }
    let app = window.app_handle().clone();
    app.state::<Shell>().at_step("");
    main_window(&app).map_err(|e| e.to_string())?;
    let _ = window.destroy();
    thread::spawn(move || run_stack(app));
    Ok(())
}

/// The text of "Copy details".
#[tauri::command(async)]
fn startup_details(window: WebviewWindow) -> Result<String, String> {
    from_start_page(&window)?;
    let error = window.state::<Shell>().failure.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let version = window.app_handle().package_info().version.to_string();
    Ok(report::details(&version, &error, state_dir().as_deref(), window.path().home_dir().ok().as_deref()))
}

/// Open the folder of the logs in the system's file manager. The page does not say which.
#[tauri::command(async)]
fn startup_logs(window: WebviewWindow) -> Result<(), String> {
    from_start_page(&window)?;
    let folder = state_dir().ok_or("there is no folder")?.join("logs");
    reveal::open_folder(&folder).map_err(|e| e.to_string())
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

/// Install the version the user was shown, if it is still the one that waits. An error is a code
/// the interface has texts for, and nothing has been stopped then. Otherwise this returns and the
/// window leaves the interface.
#[tauri::command(async)]
fn install_update(window: WebviewWindow, version: String) -> Result<(), String> {
    from_interface(&window)?;
    let app = window.app_handle().clone();
    let (state, ready) = waiting_update(&app).filter(|(_, ready)| ready.version == version).ok_or("desktopUpdate.notReady")?;
    let package = ready.verify(&update::keys()).map_err(|failed| {
        update::note_attempt(&state, &version, None, true, Some(&failed));
        failed.code
    })?;
    thread::spawn(move || update_and_restart(&app, &state, package));
    Ok(())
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
        // Never asked to look for anything: ghostdev's server does that, and `install` hands
        // it a package that was already checked. No page may call it.
        .plugin(tauri_plugin_updater::Builder::new().build())
        // For `pick_folder`; no page may call the plugin itself.
        .plugin(tauri_plugin_dialog::init())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![
            quit_keep,
            quit_stop,
            quit_cancel,
            reveal,
            pick_folder,
            install_update,
            startup_step,
            startup_retry,
            startup_details,
            startup_logs
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let args: Vec<String> = std::env::args().collect();
            // Only where the tray is sure to be there to bring the window back.
            // The installer starts the new version with the arguments of the old one: after "Update
            // and restart" the user is waiting for the window, however the old one was started.
            let version = handle.package_info().version.to_string();
            let updated = state_dir().is_some_and(|dir| update::just_installed(&dir, &version));
            let background = cfg!(windows) && !updated && args.iter().any(|arg| arg == BACKGROUND_FLAG);
            handle.state::<Shell>().in_background.store(background, Ordering::Relaxed);
            main_window(&handle)?;
            // Without a tray the window still has everything; on Windows it is the only way to quit.
            match tray(&handle) {
                Err(error) if cfg!(target_os = "linux") => eprintln!("[shell] no tray icon: {error}"),
                result => result?,
            }
            if !background {
                handle_args(&handle, &args);
            }
            thread::spawn(move || run_stack(handle));
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == MAIN {
                match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => note_placement(window),
                    // Leaving it, too: a system that shuts down asks nobody.
                    WindowEvent::Focused(false) | WindowEvent::CloseRequested { .. } => save_placement(window.app_handle()),
                    _ => {}
                }
            }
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
