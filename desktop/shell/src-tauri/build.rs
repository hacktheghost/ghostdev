fn main() {
    // Naming the commands makes each one need a permission (`allow-<command>`), also on the
    // bundled pages: capabilities/ says which window has which.
    let commands = tauri_build::AppManifest::new().commands(&[
        "quit_keep",
        "quit_stop",
        "quit_cancel",
        "reveal",
        "pick_folder",
        "install_update",
        "startup_step",
        "startup_retry",
        "startup_details",
        "startup_logs",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands)).expect("cannot prepare the ghostdev application");
}
