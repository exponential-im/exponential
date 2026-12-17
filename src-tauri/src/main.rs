// Prevents an extra console window on Windows in release builds. The shell is
// macOS-only today, but the attribute is free and keeps the door open.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The local agent starts this binary again to serve the wiki to a session.
    // That mode must not reach Tauri: it has no window, and the single-instance
    // plugin would hand it to the running app.
    if let Some(code) = exponential_beta_lib::run_wiki_server_if_asked() {
        std::process::exit(code);
    }
    exponential_beta_lib::run()
}
