mod accounts;
mod alerts;
mod auth;
mod claude;
mod codex;
mod forecast;
mod history;
mod history_cache;
mod http;
mod live;
mod models;
mod on_demand;
mod pricing;
mod resets;
mod startup;
mod tray;
mod updates;
mod util;
mod value;
mod visibility;
mod widget;
mod windows_history;

use alerts::{AlertOptions, AlertState, NotificationSettings};
use updates::{UpdateSettings, UpdateSnapshot, UpdateState};
use models::{ClaudeAccountUsage, DataSource, Usage};
use on_demand::{Ask, Click, Destination, Opening};
use windows_history::{RecentBurn, WindowHistory};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, PhysicalPosition, WindowEvent,
};

/// Timestamp of the last auto-hide caused by losing focus. Used to tell
/// "tray click while the panel was open" (the click steals focus, the panel
/// hides, and the click should NOT immediately re-show it) from a normal open.
struct HideGuard(Mutex<Option<Instant>>);

/// Whether the native acrylic effect was applied, so the frontend knows to use
/// a translucent background (true) or its solid fallback (false).
struct Glass(AtomicBool);

/// Set when the user picks Quit, so the run loop lets that exit through instead
/// of preventing it the way it does for an ordinary window close (which keeps
/// the app alive in the tray).
struct Quitting(AtomicBool);

/// How the panel is laid out right now.
struct Panel(Mutex<Layout>);

struct Layout {
    /// As tall as what is in it last asked to be, in logical pixels.
    height: f64,
    /// While the timeline has the panel wide: where the popover's left edge was,
    /// to go back to. Being wide also suspends hiding when the focus leaves.
    wide_from: Option<i32>,
}

/// The panel's window, which is only there around the times it's looked at.
struct PanelOpening(Mutex<Opening>);

/// Whether the panel has been made since the app started. See `make_panel`.
struct MadeBefore(AtomicBool);

/// Whether the pointer is on the tray icon.
struct OverIcon(AtomicBool);

/// How long the panel's page gets to say it's ready before it is shown as it is.
const PAGE_PATIENCE: Duration = Duration::from_secs(5);
/// How often a hidden panel's time is looked at.
const KEEPER_TICK: Duration = Duration::from_secs(10);
/// How long the pointer has to stay on the tray icon to look like a click
/// coming. Crossing it on the way to the clock is quicker than this.
const HOVER: Duration = Duration::from_millis(100);

impl Panel {
    /// Never held across a call to the window, which may have to wait for a
    /// thread that is waiting for this.
    fn layout(&self) -> std::sync::MutexGuard<'_, Layout> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn is_wide(&self) -> bool {
        self.layout().wide_from.is_some()
    }
}

#[tauri::command]
fn glass_enabled(state: tauri::State<'_, Glass>) -> bool {
    state.0.load(Ordering::Relaxed)
}

/// The popover's width, and the timeline's when it is opened out. Heights follow
/// the content between these limits. All in logical pixels, and all given way to
/// on a screen without the room.
const WIDTH: f64 = 380.0;
const WIDE_WIDTH: f64 = 940.0;
const MIN_HEIGHT: f64 = 300.0;
const MAX_HEIGHT: f64 = 760.0;
/// Air between the panel and the taskbar or the edges of the screen, which is
/// what Windows' own flyouts leave.
const MARGIN: f64 = 12.0;

/// A window's place in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Place {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// The part of a screen the panel may cover: the work area less the margin.
#[derive(Clone, Copy)]
struct Room {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    scale: f64,
}

impl Room {
    fn on(monitor: &tauri::Monitor) -> Self {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let margin = (MARGIN * scale).round() as i32;
        Self {
            left: area.position.x + margin,
            top: area.position.y + margin,
            right: area.position.x + area.size.width as i32 - margin,
            bottom: area.position.y + area.size.height as i32 - margin,
            scale,
        }
    }

    /// A logical size in pixels, or as much of it as there is room for.
    fn size(&self, width: f64, height: f64) -> (i32, i32) {
        let height = height.clamp(MIN_HEIGHT, MAX_HEIGHT);
        (
            ((width * self.scale).round() as i32).min(self.right - self.left),
            ((height * self.scale).round() as i32).min(self.bottom - self.top),
        )
    }

    /// The nearest place that lies wholly inside.
    fn hold(&self, place: Place) -> Place {
        Place {
            x: place.x.min(self.right - place.width).max(self.left),
            y: place.y.min(self.bottom - place.height).max(self.top),
            ..place
        }
    }

    /// Over a click on the taskbar, or in the corner by the clock without one.
    fn open_at(&self, click: Option<(i32, i32)>, (width, height): (i32, i32)) -> Place {
        let (x, y) = click.map_or((self.right, self.bottom), |(x, y)| (x - width / 2, y - height));
        self.hold(Place { x, y, width, height })
    }

    /// The same panel at another size. The edge it sits against holds still, so
    /// over a taskbar at the bottom it grows upwards, and under one at the top
    /// it grows down.
    fn resized(&self, from: Place, (width, height): (i32, i32), x: i32) -> Place {
        let below = self.bottom - (from.y + from.height);
        let hangs = from.y - self.top < below;
        let y = if hangs { from.y } else { from.y + from.height - height };
        self.hold(Place { x, y, width, height })
    }
}

fn place_of(window: &tauri::WebviewWindow) -> Option<Place> {
    let (at, size) = (window.outer_position().ok()?, window.outer_size().ok()?);
    Some(Place {
        x: at.x,
        y: at.y,
        width: size.width as i32,
        height: size.height as i32,
    })
}

/// Move and size a window in one go. As two steps, both are seen: the panel
/// grows down over the taskbar and then jumps up.
fn put(window: &tauri::WebviewWindow, place: Place) {
    if place_of(window) == Some(place) {
        return;
    }
    let Place { x, y, width, height } = place;
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER,
        };
        let flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER;
        unsafe {
            SetWindowPos(hwnd.0 as _, std::ptr::null_mut(), x, y, width, height, flags);
        }
        return;
    }
    let _ = window.set_size(tauri::PhysicalSize::new(width as u32, height as u32));
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Give the panel this width and its content's height, where it is.
fn relayout(window: &tauri::WebviewWindow, width: f64, x: impl Fn(Place, i32) -> i32) {
    let height = window.state::<Panel>().layout().height;
    let (Some(from), Ok(Some(monitor))) = (place_of(window), window.current_monitor()) else {
        return;
    };
    let room = Room::on(&monitor);
    let size = room.size(width, height);
    put(window, room.resized(from, size, x(from, size.0)));
}

/// The page asks for this whenever what it shows changes height.
#[tauri::command]
fn fit_window_height(window: tauri::WebviewWindow, panel: tauri::State<'_, Panel>, height: f64) {
    if !height.is_finite() {
        return;
    }
    panel.layout().height = height;
    let width = if panel.is_wide() { WIDE_WIDTH } else { WIDTH };
    relayout(&window, width, |from, _| from.x);
}

/// Open the panel out for the timeline's wide layout, or put it back where it
/// was. The page follows up with the height it turns out to need.
#[tauri::command]
fn set_panel_expanded(window: tauri::WebviewWindow, panel: tauri::State<'_, Panel>, expanded: bool) {
    if panel.is_wide() == expanded {
        return;
    }
    let from = place_of(&window).map_or(0, |place| place.x);
    let back = std::mem::replace(&mut panel.layout().wide_from, expanded.then_some(from));
    if expanded {
        // It is usually by the right edge of the screen, so that side stays.
        relayout(&window, WIDE_WIDTH, |from, width| from.x + from.width - width);
    } else {
        relayout(&window, WIDTH, |from, _| back.unwrap_or(from.x));
    }
}

/// Drop the wide layout when the panel goes away, so the next click on the tray
/// opens the familiar popover rather than a full-width window.
fn collapse_panel(app: &tauri::AppHandle) {
    if app.state::<Panel>().layout().wide_from.take().is_none() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        relayout(&window, WIDTH, |from, _| from.x);
        let _ = window.emit("collapse", ());
    }
}

/// Show or hide a window together with the page in it.
///
/// Nothing tells a page that its window was hidden. Left at that, it carries on
/// as if someone were looking: drawing its animations, and fetching new numbers
/// every minute. It is hiding the web view itself that sets `document.hidden`.
pub(crate) fn set_shown(window: &tauri::WebviewWindow, shown: bool) {
    let page: &tauri::Webview = window.as_ref();
    if shown {
        let _ = page.show();
        let _ = window.show();
    } else {
        let _ = window.hide();
        let _ = page.hide();
    }
}

/// Windows 11 rounds decorated windows automatically but leaves undecorated
/// ones square, so the acrylic backdrop would poke out past the panel's CSS
/// corner radius. Ask DWM to round the native window too. No-op on Windows 10.
#[cfg(windows)]
fn round_native_corners(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };
    if let Ok(hwnd) = window.hwnd() {
        let pref = DWMWCP_ROUND;
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                &pref as *const _ as *const core::ffi::c_void,
                std::mem::size_of_val(&pref) as u32,
            );
        }
    }
}

#[cfg(not(windows))]
fn round_native_corners(_window: &tauri::WebviewWindow) {}

/// Acrylic behind the panel, tinted to match its light or dark theme so the
/// translucent CSS on top reads the same either way. Reports whether the OS
/// accepted it.
fn apply_glass(window: &tauri::WebviewWindow, theme: Option<tauri::Theme>) -> bool {
    let tint = match theme {
        Some(tauri::Theme::Light) => tauri::window::Color(243, 245, 248, 150),
        _ => tauri::window::Color(16, 19, 26, 120),
    };
    window
        .set_effects(
            tauri::window::EffectsBuilder::new()
                .effect(tauri::window::Effect::Acrylic)
                .color(tint)
                .build(),
        )
        .is_ok()
}

/// Toast notifications on Windows require the sender's AppUserModelID to be
/// registered. The installer normally does this via a Start Menu shortcut,
/// but a portable or dev-built exe has no such registration, so every toast
/// would be silently dropped. Registering the AUMID under
/// HKCU\Software\Classes\AppUserModelId is the documented installer-free way.
#[cfg(windows)]
fn register_notification_aumid(identifier: &str, display_name: &str) {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let key_path = wide(&format!("Software\\Classes\\AppUserModelId\\{identifier}"));
    let value_name = wide("DisplayName");
    let value = wide(display_name);
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        if RegCreateKeyW(HKEY_CURRENT_USER, key_path.as_ptr(), &mut key) == 0 {
            RegSetValueExW(
                key,
                value_name.as_ptr(),
                0,
                REG_SZ,
                value.as_ptr() as *const u8,
                (value.len() * 2) as u32,
            );
            RegCloseKey(key);
        }
    }
}

#[cfg(not(windows))]
fn register_notification_aumid(_identifier: &str, _display_name: &str) {}

/// Gather all usage data. Heavy file IO and the network calls run off the UI
/// thread, and independently of each other so one slow source can't stall the
/// rest.
pub(crate) fn collect_usage_sync() -> Usage {
    let (mut codex, mut claude, codex_live, claude_accounts, codex_resets) =
        std::thread::scope(|s| {
            let a = s.spawn(codex::collect);
            let b = s.spawn(claude::collect);
            let c = s.spawn(live::codex_live);
            let d = s.spawn(live::claude_live_accounts);
            let e = s.spawn(resets::codex_resets);
            (
                a.join().unwrap_or_default(),
                b.join().unwrap_or_default(),
                c.join().unwrap_or_default(),
                d.join().unwrap_or_default(),
                e.join().ok().flatten(),
            )
        });

    // Live gauges come straight from the official usage endpoints and
    // override the log-based estimates when reachable.
    let (codex_live, codex_live_health) = codex_live;
    codex.health = codex_live_health;
    if let Some(l) = codex_live {
        codex.available = true;
        codex.live = true;
        if l.plan_type.is_some() {
            codex.plan_type = l.plan_type;
        }
        // Replaced wholesale, gaps included: which windows Codex enforces
        // changes over time, and a log-derived window the endpoint no longer
        // reports is a limit that no longer exists.
        codex.primary = l.primary;
        codex.secondary = l.secondary;
        codex.quotas = l.quotas;
    } else if !codex.quotas.is_empty() {
        // There are numbers on show after all: the last ones the logs saw.
        codex.health.source = DataSource::LocalLogs;
    }
    // Reset credits come from a separate live endpoint. Having reachable credit
    // data also means a Codex session exists, so surface the tab even if the
    // log scan and usage call both came up empty.
    if let Some(r) = codex_resets {
        if r.available {
            codex.available = true;
        }
        codex.resets = Some(r);
    }
    // Live Claude gauges are per-account. The active account also fills the
    // top-level gauges, so the alert windows and any single-account view keep
    // reading `claude.five_hour`/`seven_day` unchanged. The token history on
    // `claude` covers every account at once, split by the folder it was in.
    if !claude_accounts.is_empty() {
        // Having any configured account makes the Claude tab (and its folder
        // management UI) available even before a live fetch succeeds.
        claude.available = true;
        if claude_accounts.iter().any(|a| a.live) {
            claude.live = true;
        }
        if let Some(active) = claude_accounts.iter().find(|a| a.active) {
            claude.health = active.health.clone();
        }
        if let Some(active) = claude_accounts.iter().find(|a| a.active && a.live) {
            claude.five_hour = active.five_hour.clone();
            claude.seven_day = active.seven_day.clone();
            claude.seven_day_model = active.seven_day_model.clone();
            claude.quotas = active.quotas.clone();
        }
        claude.accounts = claude_accounts
            .into_iter()
            .map(|a| ClaudeAccountUsage {
                id: a.id,
                label: a.label,
                subscription_type: a.subscription_type,
                active: a.active,
                removable: a.removable,
                live: a.live,
                five_hour: a.five_hour,
                seven_day: a.seven_day,
                seven_day_model: a.seven_day_model,
                quotas: a.quotas,
                extra_usage: a.extra_usage,
                resets: a.resets,
                health: a.health,
            })
            .collect();
    }

    Usage {
        codex,
        claude,
        generated_at: chrono::Utc::now().timestamp(),
        error: None,
    }
}

#[tauri::command]
async fn get_usage(
    app: tauri::AppHandle,
    alerts: tauri::State<'_, AlertState>,
) -> Result<Usage, String> {
    let generation = alerts.next_generation();
    let usage = tauri::async_runtime::spawn_blocking(collect_usage_sync)
        .await
        .map_err(|e| e.to_string())?;
    alerts.note_collection();
    alerts.observe_usage(&app, &usage, generation);
    // The taskbar widget repaints from the cached snapshot this just replaced;
    // without the nudge it would show the older numbers until the next poll.
    let _ = app.emit("usage-updated", ());
    Ok(usage)
}

/// Last snapshot collected by any prior refresh (watcher, ticker, or panel).
/// Returns instantly so the UI can paint while a fresh collection runs.
#[tauri::command]
fn get_cached_usage(alerts: tauri::State<'_, AlertState>) -> Option<Usage> {
    alerts.latest_usage()
}

#[tauri::command]
fn get_notification_settings(alerts: tauri::State<'_, AlertState>) -> NotificationSettings {
    alerts.settings()
}

#[tauri::command]
fn set_notification_enabled(
    app: tauri::AppHandle,
    alerts: tauri::State<'_, AlertState>,
    provider: String,
    enabled: bool,
) -> Result<NotificationSettings, String> {
    let settings = alerts.set_provider(&provider, enabled)?;
    after_notification_change(&app, enabled);
    Ok(settings)
}

/// Warning levels, the used-up and forecast alerts, and quiet hours.
#[tauri::command]
fn set_notification_options(
    alerts: tauri::State<'_, AlertState>,
    options: AlertOptions,
) -> Result<NotificationSettings, String> {
    alerts.set_options(options)
}

/// A provider's alerts were switched. Turning one on reads the newest snapshot
/// straight away, so a limit already past a warn level isn't held until the
/// next collection; either way the tray's check item follows.
fn after_notification_change(app: &tauri::AppHandle, enabled: bool) {
    let alerts = app.state::<AlertState>();
    if enabled {
        if let Some(usage) = alerts.latest_usage() {
            let generation = alerts.next_generation();
            alerts.observe_usage(app, &usage, generation);
        } else {
            alerts::refresh_for_alerts(app.clone());
        }
    }
    tray::refresh(app);
}

/// The tray menu's "Limit alerts": one switch for both providers' limit
/// warnings. Any on means it reads as on, so the click turns everything off.
fn toggle_limit_alerts(app: &tauri::AppHandle) {
    let alerts = app.state::<AlertState>();
    let current = alerts.settings();
    let enabled = !(current.codex || current.claude);
    let mut latest = None;
    for provider in ["codex", "claude"] {
        if let Ok(settings) = alerts.set_provider(provider, enabled) {
            latest = Some(settings);
        }
    }
    if let Some(settings) = latest {
        let _ = app.emit("notification-settings", settings);
    }
    after_notification_change(app, enabled);
}

/// Consume (redeem) a Codex reset credit. This spends the credit, so it is only
/// invoked from an explicit user action in the panel. The panel refreshes
/// itself afterwards, so the spent credit disappears without a second
/// collection started from here.
#[tauri::command]
async fn consume_codex_reset(app: tauri::AppHandle, credit_id: String) -> Result<(), String> {
    let _spending = Spending::new(app);
    tauri::async_runtime::spawn_blocking(move || resets::consume_codex_reset(&credit_id))
        .await
        .map_err(|e| e.to_string())?
}

/// Claim a banked Claude reset for one account. Like the Codex command this
/// spends the reset, so it only runs from an explicit user action. Returns the
/// outcome (`reset`, `nothingToReset`, `alreadyRedeemed`, `noCredit`) for the
/// panel to report; the panel refreshes afterwards.
#[tauri::command]
async fn consume_claude_reset(
    app: tauri::AppHandle,
    account_id: String,
    credit_id: String,
) -> Result<String, String> {
    let _spending = Spending::new(app);
    tauri::async_runtime::spawn_blocking(move || {
        resets::consume_claude_reset(&account_id, &credit_id).map(str::to_string)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Rename a Claude account. An empty label clears back to the derived default.
#[tauri::command]
fn set_claude_account_label(id: String, label: String) -> Result<(), String> {
    accounts::set_label(&id, &label)
}

/// Register an extra Claude config directory (a folder holding its own
/// `.credentials.json`) so it shows up as its own account.
#[tauri::command]
fn add_claude_directory(path: String) -> Result<(), String> {
    accounts::add_dir(&path)
}

/// Stop tracking a user-added Claude directory. The built-in `~/.claude` can't
/// be removed.
#[tauri::command]
fn remove_claude_directory(id: String) -> Result<(), String> {
    accounts::remove_dir(&id)
}

/// Current updater status, app version, and the two update toggles.
#[tauri::command]
fn get_update_state(app: tauri::AppHandle, state: tauri::State<'_, UpdateState>) -> UpdateSnapshot {
    state.snapshot(app.package_info().version.to_string())
}

#[tauri::command]
fn set_update_setting(
    state: tauri::State<'_, UpdateState>,
    key: String,
    enabled: bool,
) -> Result<UpdateSettings, String> {
    state.set_flag(&key, enabled)
}

/// Switch between the stable and nightly update channels, then check the new
/// one straight away so the About section shows its answer.
#[tauri::command]
fn set_update_channel(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdateState>,
    channel: updates::Channel,
) -> Result<UpdateSnapshot, String> {
    state.set_channel(channel)?;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        updates::check(&handle, true).await;
    });
    Ok(state.snapshot(app.package_info().version.to_string()))
}

/// User-initiated check. Reports "up to date" explicitly, unlike the silent
/// background poll.
#[tauri::command]
async fn check_for_updates_now(app: tauri::AppHandle) {
    updates::check(&app, true).await;
}

#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    updates::install(&app).await
}

/// Clear only the derived history indexes. Source logs and credentials are
/// untouched; the next refresh rebuilds both indexes from local history.
#[tauri::command]
fn clear_history_cache() -> Result<(), String> {
    codex::clear_history_cache().map_err(|error| error.to_string())?;
    claude::clear_history_cache().map_err(|error| error.to_string())
}

/// Every quota window the app has recorded, for the timeline screen.
#[tauri::command]
fn get_window_history() -> WindowHistory {
    windows_history::history()
}

/// Quota spent on each window over the last `minutes`, for the meters' recent
/// band. Both the panel and the taskbar widget ask for this rather than reading
/// the samples themselves: the widget would otherwise need the whole record
/// shipped to it every refresh just to derive one number per bar.
#[tauri::command]
fn get_recent_burn(minutes: i64) -> std::collections::HashMap<String, RecentBurn> {
    windows_history::recent(minutes)
}

/// Forget the recorded windows. Unlike the log indexes this can't be rebuilt —
/// the providers only report the window that is live now — so the timeline
/// starts over from this moment.
#[tauri::command]
fn clear_window_history() -> Result<(), String> {
    windows_history::clear().map_err(|error| error.to_string())
}

/// Place the popover over the click that opened it, or in the corner by the
/// clock when there was none. It is always kept inside the work area, so a click
/// on the taskbar rests it just above the bar, and a bar along the top or a side
/// needs nothing of its own.
fn position_window(window: &tauri::WebviewWindow, click: Click) {
    let monitor = click
        .and_then(|p| window.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let room = Room::on(&monitor);
    // Crossing to a screen with another scale resizes the window by itself, so
    // that has to be over with before it is given its size.
    if window.scale_factor().is_ok_and(|scale| scale != room.scale) {
        let _ = window.set_position(PhysicalPosition::new(room.left, room.top));
    }
    let height = window.state::<Panel>().layout().height;
    let click = click.map(|p| (p.x as i32, p.y as i32));
    put(window, room.open_at(click, room.size(WIDTH, height)));
}

fn opening(app: &tauri::AppHandle) -> std::sync::MutexGuard<'_, Opening> {
    let state = app.state::<PanelOpening>().inner();
    state.0.lock().unwrap_or_else(|error| error.into_inner())
}

/// The panel's window, if there is one to use. If there isn't, the panel opens by
/// itself, over `click`, as soon as there is and its page is ready.
fn panel_window(app: &tauri::AppHandle, click: Click) -> Option<tauri::WebviewWindow> {
    let ask = opening(app).ask(click);
    match ask {
        Ask::Ready => return app.get_webview_window("main"),
        Ask::Make => make_panel(app),
        Ask::Wait => {}
    }
    None
}

/// The page goes back to where it was, unless the app has only just started.
/// Being dropped while hidden is not something the user did, or should notice.
fn make_panel(app: &tauri::AppHandle) {
    let before = app.state::<MadeBefore>().0.swap(true, Ordering::Relaxed);
    on_demand::make(app, "main", before.then_some("index.html#again"), panel_made);
}

/// The pointer has come to rest on the tray icon, and a click usually follows.
/// Starting now takes some of the wait out of it. Without a click the panel is
/// dropped again shortly after.
fn expect_click(app: &tauri::AppHandle) {
    app.state::<OverIcon>().0.store(true, Ordering::Relaxed);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(HOVER);
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if app.state::<OverIcon>().0.load(Ordering::Relaxed) && opening(&app).expect() {
                make_panel(&app);
            }
        });
    });
}

/// Hide the panel, which also starts its time running out.
fn put_away(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    set_shown(window, false);
    opening(app).hidden(Instant::now());
}

/// Drops the panel's window once it has been hidden for long enough. It comes
/// back on the next click, for the wait of a first one.
fn start_panel_keeper(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(KEEPER_TICK);
        if !opening(&app).has_outstayed(Instant::now()) {
            continue;
        }
        // Settled on the main thread, where clicks arrive too: whichever is
        // first, the other finds it done.
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || drop_panel(&handle));
    });
}

fn drop_panel(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let in_use = window.is_visible().unwrap_or(true)
        || app.state::<Panel>().is_wide()
        || app.state::<UpdateState>().is_busy();
    if in_use || !opening(app).has_outstayed(Instant::now()) {
        return;
    }
    if window.destroy().is_ok() {
        opening(app).closing();
    }
}

/// The panel's window has been destroyed, by `drop_panel` or with Alt+F4.
fn panel_gone(app: &tauri::AppHandle) {
    // The next one starts out in the usual layout.
    app.state::<Panel>().layout().wide_from = None;
    let again = opening(app).gone();
    if again {
        make_panel(app);
    }
}

/// Kept while a reset is being spent, so that the panel is there to say how it
/// went.
struct Spending(tauri::AppHandle);

impl Spending {
    fn new(app: tauri::AppHandle) -> Self {
        opening(&app).hold();
        Self(app)
    }
}

impl Drop for Spending {
    fn drop(&mut self) {
        opening(&self.0).release(Instant::now());
    }
}

/// The panel's window exists, hidden and with its page still to load.
fn panel_made(app: &tauri::AppHandle, window: Option<tauri::WebviewWindow>) {
    let Some(window) = window else {
        opening(app).gone();
        return;
    };
    // The window starts out hidden, and its page should know.
    put_away(app, &window);
    // Glassy backdrop: acrylic blur tinted to the theme. If the OS refuses, the
    // frontend keeps its solid background instead.
    let glassy = apply_glass(&window, window.theme().ok());
    app.state::<Glass>().0.store(glassy, Ordering::Relaxed);
    if glassy {
        round_native_corners(&window);
    }

    let w = window.clone();
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        // The panel's CSS follows the theme by itself; the native tint under it
        // has to be told.
        WindowEvent::ThemeChanged(theme) => {
            if handle.state::<Glass>().0.load(Ordering::Relaxed) {
                apply_glass(&w, Some(*theme));
            }
        }
        // Hide when the popover loses focus, like a native menu-bar panel. The
        // wide timeline is meant to be read alongside other windows, so it
        // stays put until it's closed.
        WindowEvent::Focused(false) if !handle.state::<Panel>().is_wide() => {
            *handle.state::<HideGuard>().0.lock().unwrap() = Some(Instant::now());
            put_away(&handle, &w);
        }
        _ => {}
    });

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PAGE_PATIENCE);
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let click = opening(&app).overdue();
            open_as_asked(&app, click);
        });
    });
}

/// The panel's page has drawn what there is to see and is listening.
///
/// Async only to be off the main thread, so that what follows is queued there
/// and doesn't show and focus a web view from inside its own message.
#[tauri::command]
async fn panel_ready(app: tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let click = opening(&handle).listening();
        open_as_asked(&handle, click);
        send_to_destination(&handle);
    });
}

fn open_as_asked(app: &tauri::AppHandle, asked: Option<Click>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    match asked {
        Some(click) => reveal_panel(app, &window, click),
        // On screen already, from before its page could hear that it was. That
        // is what sets it to fetching.
        None if window.is_visible().unwrap_or(false) => {
            let _ = window.emit("refresh", ());
        }
        None => {}
    }
}

fn send_to_destination(app: &tauri::AppHandle) {
    let destination = opening(app).destination();
    if let (Some((event, what)), Some(window)) = (destination, app.get_webview_window("main")) {
        let _ = window.emit(event, what);
    }
}

fn toggle_window(app: &tauri::AppHandle, click: Click) {
    let Some(window) = panel_window(app, click) else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        put_away(app, &window);
        collapse_panel(app);
        return;
    }
    // If this same click just blurred (and therefore hid) the panel, the user
    // meant "close" — don't flip it straight back open.
    if let Some(t) = *app.state::<HideGuard>().0.lock().unwrap() {
        if t.elapsed() < Duration::from_millis(300) {
            return;
        }
    }
    reveal_panel(app, &window, click);
}

/// Open the panel and leave it open, for the tray menu's items: unlike a click
/// on the icon, picking "Settings…" while the panel is up must not close it.
fn show_panel(app: &tauri::AppHandle, destination: Option<Destination>) {
    opening(app).head_for(destination);
    if let Some(window) = panel_window(app, None) {
        if !window.is_visible().unwrap_or(false) {
            reveal_panel(app, &window, None);
        } else {
            let _ = window.set_focus();
        }
        send_to_destination(app);
    }
}

fn reveal_panel(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    click: Click,
) {
    opening(app).shown();
    position_window(window, click);
    set_shown(window, true);
    let _ = window.set_focus();
    // Fresh numbers every time the panel opens.
    let _ = window.emit("refresh", ());
    // Whatever the tray badge was pointing at is on screen now.
    tray::mark_seen(app);
}

/// Toggle the popover from the taskbar widget — the same behaviour as clicking
/// the tray icon, including the `HideGuard` check.
///
/// That guard matters here even though the widget carries `WS_EX_NOACTIVATE`:
/// the widget hosts a WebView2, whose child window can take focus on click. If
/// it does, the panel blurs and hides itself first, and without the guard this
/// would immediately show it again — leaving a panel that can't be closed by
/// clicking the widget.
#[tauri::command]
fn open_panel(app: tauri::AppHandle) {
    // Over the widget, as it would be over the tray icon.
    let widget = app.get_webview_window("widget").as_ref().and_then(place_of);
    let click = widget.map(|w| PhysicalPosition::new((w.x + w.width / 2) as f64, w.y as f64));
    toggle_window(&app, click);
}

/// Close the panel from inside, for Esc. It has no title bar to do it from.
#[tauri::command]
fn hide_panel(app: tauri::AppHandle, window: tauri::WebviewWindow) {
    put_away(&app, &window);
    collapse_panel(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    match util::sandbox() {
        // The pages keep things too, and two apps must not share them.
        Some(home) => std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", home.join("webview")),
        None => {
            builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
                // A second launch just pops the existing panel.
                toggle_window(app, None);
            }));
        }
    }
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(AlertState::load())
        .manage(UpdateState::load())
        .manage(HideGuard(Mutex::new(None)))
        .manage(Glass(AtomicBool::new(false)))
        .manage(Quitting(AtomicBool::new(false)))
        .manage(Panel(Mutex::new(Layout {
            height: MAX_HEIGHT,
            wide_from: None,
        })))
        .manage(PanelOpening(Mutex::new(Opening::default())))
        .manage(MadeBefore(AtomicBool::new(false)))
        .manage(OverIcon(AtomicBool::new(false)))
        .manage(widget::WidgetState::load())
        .manage(visibility::VisibilityState::load())
        .manage(tray::TrayState::load())
        .invoke_handler(tauri::generate_handler![
            get_usage,
            get_cached_usage,
            fit_window_height,
            glass_enabled,
            get_notification_settings,
            set_notification_enabled,
            set_notification_options,
            set_claude_account_label,
            add_claude_directory,
            remove_claude_directory,
            consume_codex_reset,
            consume_claude_reset,
            clear_history_cache,
            get_window_history,
            get_recent_burn,
            clear_window_history,
            set_panel_expanded,
            get_update_state,
            set_update_setting,
            set_update_channel,
            check_for_updates_now,
            install_update,
            open_panel,
            hide_panel,
            panel_ready,
            startup::get_start_on_login,
            startup::set_start_on_login,
            tray::get_tray_settings,
            tray::set_tray_icon_mode,
            visibility::get_account_visibility,
            visibility::set_account_hidden,
            widget::get_widget_settings,
            widget::get_widget_placement,
            widget::get_widget_edges,
            widget::list_widget_monitors,
            widget::set_widget_monitor,
            widget::set_widget_enabled,
            widget::set_widget_width,
            widget::set_widget_gap,
            widget::set_widget_option,
            widget::set_widget_account_row,
            widget::set_recent_minutes,
            widget::reset_widget_position
        ])
        .setup(|app| {
            // Registered here rather than in the builder chain because the
            // updater is desktop-only and this keeps the cfg to one line.
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            // What leaves a mark on the machine itself is for the installed app.
            if util::sandbox().is_none() {
                register_notification_aumid(
                    &app.config().identifier,
                    app.config()
                        .product_name
                        .as_deref()
                        .unwrap_or("AI Usage Tray"),
                );

                // Start on login, per the user's choice. While on, this keeps
                // the registry entry pointed at wherever the app currently
                // lives.
                startup::apply_on_launch(app.handle());
                updates::start_update_ticker(app.handle().clone());
            }

            let handle = app.handle().clone();
            let _ = alerts::start_usage_watcher(&handle);
            alerts::start_alert_ticker(handle.clone());
            alerts::refresh_for_alerts(handle);

            // The icon, tooltip and menu start plain and are redrawn by
            // `tray::update` from every snapshot the app collects.
            TrayIconBuilder::with_id(tray::TRAY_ID)
                .icon(app.default_window_icon().cloned().unwrap())
                .tooltip("AI Usage")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        app.state::<Quitting>().0.store(true, Ordering::Relaxed);
                        app.exit(0);
                    }
                    // Not "refresh": that one also means "just shown", and
                    // replays the panel's opening animation.
                    "refresh" => {
                        let listening = opening(app).is_listening();
                        match app.get_webview_window("main").filter(|_| listening) {
                            Some(w) => {
                                let _ = w.emit("refresh-now", ());
                            }
                            // No page to do it, but the icon, its menu and the
                            // widget show the numbers too.
                            None => alerts::refresh_for_alerts(app.clone()),
                        }
                    }
                    "check_updates" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            updates::check(&handle, true).await;
                        });
                    }
                    "open" => show_panel(app, None),
                    "settings" => show_panel(app, Some(("goto", "settings".into()))),
                    // Spending a reset stays a two-step choice made in the
                    // panel: this only takes you to the confirm.
                    "use_reset" => {
                        let key = app.state::<tray::TrayState>().pending_reset();
                        show_panel(app, key.map(|key| ("use-reset", key)));
                    }
                    "toggle_widget" => {
                        let on = app.state::<widget::WidgetState>().enabled();
                        let _ = widget::set_enabled(app, !on);
                    }
                    "toggle_alerts" => toggle_limit_alerts(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        position,
                        ..
                    } => toggle_window(tray.app_handle(), Some(position)),
                    TrayIconEvent::Enter { .. } => expect_click(tray.app_handle()),
                    TrayIconEvent::Leave { .. } => {
                        tray.app_handle().state::<OverIcon>().0.store(false, Ordering::Relaxed);
                    }
                    _ => {}
                })
                .build(app)?;
            tray::refresh(app.handle());
            start_panel_keeper(app.handle().clone());

            // The taskbar widget: made and shown only if the user switched it
            // on, and kept on the strip by its own ticker.
            widget::apply(app.handle());
            // Installed on the main thread: the hook is out-of-context, so its
            // callback arrives through this thread's message queue.
            widget::install_foreground_hook();
            widget::start_ticker(app.handle().clone());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // Keep running in the tray when the window is closed, but let an
            // explicit Quit (which sets this flag) actually exit.
            match event {
                // Heard here and not from the window itself, because only by now
                // is its name free for the next one.
                tauri::RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. }
                    if !app.state::<Quitting>().0.load(Ordering::Relaxed) =>
                {
                    match label.as_str() {
                        "main" => panel_gone(app),
                        "widget" => widget::window_gone(app),
                        _ => {}
                    }
                }
                tauri::RunEvent::ExitRequested { api, .. } => {
                    if !app.state::<Quitting>().0.load(Ordering::Relaxed) {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => {
                    // Hand the system-wide foreground hook back before going
                    // away.
                    widget::uninstall_foreground_hook();
                    // So the next start picks up where this one ends.
                    codex::save_history_cache();
                    claude::save_history_cache();
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 1920x1080 screen with a 48 pixel taskbar along the bottom.
    const ROOM: Room = Room { left: 12, top: 12, right: 1908, bottom: 1020, scale: 1.0 };
    const SIZE: (i32, i32) = (380, 600);

    #[test]
    fn the_panel_opens_over_the_click_and_clear_of_the_taskbar() {
        let place = ROOM.open_at(Some((1500, 1056)), SIZE);
        assert_eq!(place, Place { x: 1310, y: 420, width: 380, height: 600 });
        // Too near the edge to be centred, and no click at all.
        assert_eq!(ROOM.open_at(Some((1890, 1056)), SIZE).x, 1528);
        assert_eq!(ROOM.open_at(None, SIZE), Place { x: 1528, ..place });
        // A taskbar along the top: it hangs below instead.
        let below = Room { top: 60, bottom: 1068, ..ROOM };
        assert_eq!(below.open_at(Some((1500, 24)), SIZE).y, 60);
    }

    #[test]
    fn a_change_of_height_leaves_the_edge_by_the_taskbar_alone() {
        let place = ROOM.open_at(Some((1500, 1056)), SIZE);
        for height in [400, 700] {
            let next = ROOM.resized(place, (380, height), place.x);
            assert_eq!((next.x, next.y + next.height), (1310, 1020));
        }
        let below = Room { top: 60, bottom: 1068, ..ROOM };
        let place = below.open_at(Some((1500, 24)), SIZE);
        assert_eq!(below.resized(place, (380, 700), place.x).y, 60);
    }

    #[test]
    fn opening_out_keeps_to_the_screen() {
        let place = ROOM.open_at(Some((1500, 1056)), SIZE);
        // Wider by its left side, and all of it still on screen.
        let wide = ROOM.resized(place, (940, 600), place.x + place.width - 940);
        assert_eq!((wide.x, wide.x + wide.width), (750, 1690));
        assert_eq!(ROOM.resized(place, (940, 600), -200).x, 12);
    }

    #[test]
    fn sizes_are_limited_by_the_design_and_then_by_the_screen() {
        assert_eq!(ROOM.size(WIDTH, 100.0), (380, 300));
        assert_eq!(ROOM.size(WIDTH, 5000.0), (380, 760));
        let laptop = Room { right: 1354, bottom: 708, scale: 1.25, ..ROOM };
        assert_eq!(laptop.size(WIDTH, 760.0), (475, 696));
        assert_eq!(laptop.size(WIDE_WIDTH, 400.0), (1175, 500));
    }
}
