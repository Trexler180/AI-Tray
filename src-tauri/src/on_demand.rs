//! Making the app's two windows when they're wanted, and dropping them again.
//!
//! A window here is a web view, and a web view is several processes and well
//! over a hundred megabytes. The panel is only looked at after a click and the
//! widget is off until it's asked for, so neither is made at login: both are
//! `"create": false` in tauri.conf.json, which still says what they look like.
//! The panel's goes again once nobody has looked at it for a while, and the
//! widget's when it's switched off.

use std::time::{Duration, Instant};
use tauri::{AppHandle, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Make the window tauri.conf.json calls `label`, still hidden, then carry on
/// with it on the main thread. `None` means it couldn't be made. `url` is for
/// loading something other than the page it names.
///
/// Building goes through a thread of its own because on Windows it deadlocks
/// inside an event handler or a command (see `WebviewWindowBuilder::new`). The
/// thread only asks for the window. The event loop makes it, and has `then`
/// next in line, so `then` runs before the page can ask for anything.
pub fn make<F>(app: &AppHandle, label: &'static str, url: Option<&'static str>, then: F)
where
    F: FnOnce(&AppHandle, Option<WebviewWindow>) + Send + 'static,
{
    let app = app.clone();
    std::thread::spawn(move || {
        let window = build(&app, label, url);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            // One that failed in the event loop still has a handle, but nothing
            // that answers behind it.
            let window = window.and_then(|w| w.outer_size().map(|_| w));
            if let Err(error) = &window {
                eprintln!("the {label} window could not be made: {error}");
                // Trying again gets no further: its name stays taken.
                crate::alerts::send_notification(
                    &handle,
                    "AI Usage Tray couldn't open its window",
                    "Quit it from the tray icon and start it again.",
                );
            }
            then(&handle, window.ok());
        });
    });
}

fn build(app: &AppHandle, label: &str, url: Option<&str>) -> tauri::Result<WebviewWindow> {
    let windows = &app.config().app.windows;
    let mut config = windows
        .iter()
        .find(|window| window.label == label)
        .cloned()
        .ok_or(tauri::Error::WindowNotFound)?;
    if let Some(url) = url {
        config.url = WebviewUrl::App(url.into());
    }
    WebviewWindowBuilder::from_config(app, &config)?.build()
}

/// The click that asked for the panel, if it was one.
pub type Click = Option<PhysicalPosition<f64>>;

/// Somewhere to take the panel once it's open: an event its page listens for,
/// and what goes with it.
pub type Destination = (&'static str, String);

/// How long the panel is kept after it was hidden, so that opening it again is
/// instant. A second look comes within a minute or two, to see whether
/// something moved, or else much later. Five minutes covers the first kind and
/// is still short beside the hours it would otherwise sit there.
pub const KEPT_HIDDEN: Duration = Duration::from_secs(5 * 60);
/// The same for one made because the pointer was on the tray icon, when no
/// click followed. That was somebody passing by.
pub const KEPT_UNOPENED: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Stage {
    #[default]
    Unmade,
    /// Being made, or made with its page still starting.
    Making,
    /// Fit to be shown, though the page hasn't said it is listening.
    Showable,
    /// The page has drawn what it has and hears what is sent to it.
    Listening,
    /// Being destroyed. Its name is taken until that is done.
    Closing,
}

/// What to do about being asked for the panel.
#[derive(Debug, PartialEq)]
pub enum Ask {
    /// There is none, so make it.
    Make,
    /// It's on its way and will open by itself.
    Wait,
    /// It's there to be used.
    Ready,
}

/// The life of the panel's window, and what has been asked of it while there
/// was none to show. Changed on the main thread only, along with the window, so
/// a click and the end of its time can't cross.
#[derive(Default)]
pub struct Opening {
    stage: Stage,
    wanted: Option<Click>,
    destination: Option<Destination>,
    /// Since when nobody has been able to see it. None while it's on screen.
    hidden: Option<Instant>,
    /// It has been on screen since it was made.
    seen: bool,
    /// Things under way that it should stay for.
    holds: usize,
}

impl Opening {
    /// A second click while it's on its way is taken for impatience and not for
    /// a change of mind. Were it to call the panel off, a double click would
    /// open nothing at all.
    pub fn ask(&mut self, click: Click) -> Ask {
        if matches!(self.stage, Stage::Showable | Stage::Listening) {
            return Ask::Ready;
        }
        self.wanted = Some(click);
        if self.expect() {
            Ask::Make
        } else {
            Ask::Wait
        }
    }

    /// Have it ready without opening it. True if it has to be made for that.
    pub fn expect(&mut self) -> bool {
        let unmade = self.stage == Stage::Unmade;
        if unmade {
            self.stage = Stage::Making;
        }
        unmade
    }

    pub fn is_listening(&self) -> bool {
        self.stage == Stage::Listening
    }

    /// The page is ready. Says where to open the panel, if that's still to do.
    pub fn listening(&mut self) -> Option<Click> {
        if !matches!(self.stage, Stage::Making | Stage::Showable) {
            return None;
        }
        self.stage = Stage::Listening;
        self.wanted.take()
    }

    /// It has taken too long. Better shown unfinished than not at all.
    pub fn overdue(&mut self) -> Option<Click> {
        if self.stage != Stage::Making {
            return None;
        }
        self.stage = Stage::Showable;
        self.wanted.take()
    }

    /// The last place asked for is the one that counts, and none counts too.
    pub fn head_for(&mut self, destination: Option<Destination>) {
        self.destination = destination;
    }

    /// Where to send the page, held back until it can hear it.
    pub fn destination(&mut self) -> Option<Destination> {
        self.is_listening().then(|| self.destination.take()).flatten()
    }

    pub fn shown(&mut self) {
        self.hidden = None;
        self.seen = true;
    }

    pub fn hidden(&mut self, now: Instant) {
        self.hidden = Some(now);
    }

    /// Something has begun whose outcome the panel should be there to show.
    pub fn hold(&mut self) {
        self.holds += 1;
    }

    /// It's over, and there is as long to come and look as after hiding it.
    pub fn release(&mut self, now: Instant) {
        self.holds = self.holds.saturating_sub(1);
        if self.hidden.is_some() {
            self.hidden = Some(now);
        }
    }

    pub fn has_outstayed(&self, now: Instant) -> bool {
        let kept = if self.seen { KEPT_HIDDEN } else { KEPT_UNOPENED };
        matches!(self.stage, Stage::Showable | Stage::Listening)
            && self.holds == 0
            && self.hidden.is_some_and(|since| now.saturating_duration_since(since) >= kept)
    }

    /// The window is about to be destroyed. From here on it is nobody's to show,
    /// and a click waits for the next one.
    pub fn closing(&mut self) {
        self.stage = Stage::Closing;
    }

    /// The window is gone, or never came to be. True if there was a click since,
    /// and so another to be made.
    pub fn gone(&mut self) -> bool {
        // Only a drop leaves a click waiting for the next window. While one was
        // being made, the click was for the one that failed.
        let wanted = self.wanted.take().filter(|_| self.stage == Stage::Closing);
        *self = Opening {
            destination: self.destination.take().filter(|_| wanted.is_some()),
            holds: self.holds,
            ..Opening::default()
        };
        match wanted {
            Some(click) => self.ask(click) == Ask::Make,
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: Click = Some(PhysicalPosition::new(1500.0, 1056.0));
    const SECOND: Click = Some(PhysicalPosition::new(1504.0, 1058.0));

    /// A panel that was opened and then hidden, and when.
    fn looked_at() -> (Opening, Instant) {
        let (mut panel, now) = (Opening::default(), Instant::now());
        panel.ask(FIRST);
        panel.hidden(now);
        panel.listening();
        panel.shown();
        panel.hidden(now);
        (panel, now)
    }

    #[test]
    fn a_double_click_makes_one_panel_and_opens_it_once() {
        let mut panel = Opening::default();
        assert_eq!(panel.ask(FIRST), Ask::Make);
        assert_eq!(panel.ask(SECOND), Ask::Wait);
        assert_eq!(panel.listening(), Some(SECOND));
        // Open now, so the next click is an ordinary one, and nothing is left
        // over to open it again after that.
        assert_eq!(panel.ask(FIRST), Ask::Ready);
        assert_eq!(panel.listening(), None);
        assert_eq!(panel.overdue(), None);
    }

    #[test]
    fn a_destination_waits_for_the_page_to_listen() {
        let mut panel = Opening::default();
        panel.head_for(Some(("goto", "settings".into())));
        assert_eq!(panel.ask(None), Ask::Make);
        assert_eq!(panel.destination(), None);
        // Being on screen isn't enough: the page would never hear it.
        assert_eq!(panel.overdue(), Some(None));
        assert_eq!(panel.destination(), None);
        panel.listening();
        assert_eq!(panel.destination(), Some(("goto", "settings".into())));
        assert_eq!(panel.destination(), None);
    }

    #[test]
    fn a_page_that_never_reports_is_shown_anyway() {
        let mut panel = Opening::default();
        panel.ask(FIRST);
        assert_eq!(panel.overdue(), Some(FIRST));
        assert_eq!(panel.ask(SECOND), Ask::Ready);
        // Reporting late must not open it a second time.
        assert_eq!(panel.listening(), None);
        assert!(panel.is_listening());
        // Nor can a page on time be taken for a late one.
        assert_eq!(panel.overdue(), None);
        assert!(panel.is_listening());
    }

    #[test]
    fn a_hidden_panel_is_kept_a_while_and_then_dropped() {
        let (panel, now) = looked_at();
        assert!(!panel.has_outstayed(now + KEPT_HIDDEN - Duration::from_secs(1)));
        assert!(panel.has_outstayed(now + KEPT_HIDDEN));
    }

    #[test]
    fn opening_it_again_calls_off_the_drop() {
        let (mut panel, now) = looked_at();
        assert_eq!(panel.ask(SECOND), Ask::Ready);
        panel.shown();
        let later = now + KEPT_HIDDEN * 3;
        assert!(!panel.has_outstayed(later));
        // And the wait starts over when it is next hidden.
        panel.hidden(later);
        assert!(!panel.has_outstayed(later + KEPT_HIDDEN / 2));
    }

    #[test]
    fn it_is_not_dropped_while_being_made_or_while_something_is_under_way() {
        let (mut panel, now) = (Opening::default(), Instant::now());
        let later = now + KEPT_HIDDEN * 3;
        panel.ask(FIRST);
        panel.hidden(now);
        assert!(!panel.has_outstayed(later));

        let (mut panel, now) = looked_at();
        panel.hold();
        assert!(!panel.has_outstayed(later));
        // How it went stays there to be seen for as long as anything else.
        panel.release(later);
        assert!(!panel.has_outstayed(later + KEPT_HIDDEN / 2));
        assert!(panel.has_outstayed(later + KEPT_HIDDEN));
        assert!(later > now);
    }

    #[test]
    fn a_click_while_it_is_being_dropped_opens_the_next_one() {
        let (mut panel, _) = looked_at();
        panel.closing();
        panel.head_for(Some(("goto", "settings".into())));
        assert_eq!(panel.ask(SECOND), Ask::Wait);
        // The old page can still have something to say. It isn't the one.
        assert_eq!(panel.listening(), None);
        assert!(panel.gone());
        assert_eq!(panel.listening(), Some(SECOND));
        assert_eq!(panel.destination(), Some(("goto", "settings".into())));
    }

    #[test]
    fn one_that_is_gone_is_made_again_only_when_asked_for() {
        let (mut panel, _) = looked_at();
        panel.closing();
        assert!(!panel.gone());
        assert_eq!(panel.overdue(), None);
        assert_eq!(panel.ask(FIRST), Ask::Make);
        // Failing to be made must not go round in circles.
        assert!(!panel.gone());
        assert_eq!(panel.ask(FIRST), Ask::Make);
    }

    #[test]
    fn one_made_for_a_passing_pointer_soon_goes() {
        let (mut panel, now) = (Opening::default(), Instant::now());
        assert!(panel.expect());
        assert!(!panel.expect());
        panel.hidden(now);
        // Nobody clicked, so there is nowhere to open it.
        assert_eq!(panel.listening(), None);
        assert!(panel.has_outstayed(now + KEPT_UNOPENED));
        // A click makes it a panel like any other.
        assert_eq!(panel.ask(FIRST), Ask::Ready);
        panel.shown();
        panel.hidden(now);
        assert!(!panel.has_outstayed(now + KEPT_UNOPENED));
    }
}
