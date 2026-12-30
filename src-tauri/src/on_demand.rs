//! Making a window when it's wanted instead of at login.
//!
//! A window here is a web view, and each one is another process holding tens of
//! megabytes. The widget is off until it's asked for, so its window is
//! `"create": false` in tauri.conf.json, which still says what it looks like.

use tauri::{AppHandle, WebviewWindow, WebviewWindowBuilder};

/// Make the window tauri.conf.json calls `label`, still hidden, then carry on
/// with it on the main thread. `None` means it couldn't be made.
///
/// Building goes through a thread of its own because on Windows it deadlocks
/// inside an event handler or a command (see `WebviewWindowBuilder::new`). The
/// thread only asks for the window. The event loop makes it, and has `then`
/// next in line, so `then` runs before the page can ask for anything.
pub fn make<F>(app: &AppHandle, label: &'static str, then: F)
where
    F: FnOnce(&AppHandle, Option<WebviewWindow>) + Send + 'static,
{
    let app = app.clone();
    std::thread::spawn(move || {
        let window = build(&app, label);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            // One that failed in the event loop still has a handle, but nothing
            // that answers behind it.
            let window = window.and_then(|w| w.outer_size().map(|_| w));
            if let Err(error) = &window {
                eprintln!("the {label} window could not be made: {error}");
            }
            then(&handle, window.ok());
        });
    });
}

fn build(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    let windows = &app.config().app.windows;
    let config = windows
        .iter()
        .find(|window| window.label == label)
        .ok_or(tauri::Error::WindowNotFound)?;
    WebviewWindowBuilder::from_config(app, config)?.build()
}
