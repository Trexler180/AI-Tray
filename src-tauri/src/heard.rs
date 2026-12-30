//! What the file watcher said about the logs since they were last looked at,
//! and whether it can be relied on to have said everything.
//!
//! Looking at just the logs it names is only right while nothing goes missing.
//! So whatever puts that in doubt has the next pass look at every log: a report
//! that changes were lost, an error, or a folder that isn't being watched.

use notify::event::{EventKind, ModifyKind};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// With more paths than this waiting, looking at everything is as cheap.
const MAX_PATHS: usize = 4096;

/// The one the app's watcher reports to.
pub static HEARD: Heard = Heard::new();

pub struct Heard(Mutex<Report>);

struct Report {
    /// Named, and not looked at yet.
    paths: BTreeSet<PathBuf>,
    /// What is being watched, and whether all of its changes can be expected to
    /// be heard of.
    watched: BTreeMap<PathBuf, bool>,
    /// How often something was lost.
    lost: u64,
}

impl Heard {
    pub const fn new() -> Self {
        Self(Mutex::new(Report {
            paths: BTreeSet::new(),
            watched: BTreeMap::new(),
            lost: 0,
        }))
    }

    fn report(&self) -> MutexGuard<'_, Report> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Have the next pass look at `path`, and at everything in it if it's a
    /// folder.
    pub fn look_at(&self, path: PathBuf) {
        let mut report = self.report();
        if report.paths.len() >= MAX_PATHS {
            report.paths.clear();
            report.lost += 1;
        }
        report.paths.insert(path);
    }

    /// Pick out what matters from what the watcher reports. That is anything
    /// about a log, and whatever came or went: a folder that is moved is one
    /// event at either end, with nothing said of the logs in it.
    pub fn note(&self, report: &notify::Result<notify::Event>) {
        let event = match report {
            Ok(event) if !event.need_rescan() => event,
            Ok(_) => {
                self.report().lost += 1;
                return;
            }
            Err(_) => {
                // Which watch it was isn't always said, and it may be over. All
                // of them are set again, and nothing is relied on until then.
                let mut report = self.report();
                report.lost += 1;
                report.watched.clear();
                return;
            }
        };
        let gone = matches!(event.kind, EventKind::Remove(_));
        let named = matches!(
            event.kind,
            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_))
        );
        for path in &event.paths {
            if gone && self.forget(path) {
                self.report().lost += 1;
            }
            let log = path
                .extension()
                .is_some_and(|extension| extension == "jsonl");
            if named || gone || log {
                self.look_at(path.clone());
            }
        }
    }

    /// Whether `path` has a watch on it.
    pub fn is_watched(&self, path: &Path) -> bool {
        self.report().watched.contains_key(path)
    }

    /// `path` has a watch on it from here on.
    pub fn watching(&self, path: &Path) {
        self.trust(path, is_local(path));
    }

    pub fn trust(&self, path: &Path, trusted: bool) {
        self.report().watched.insert(path.to_path_buf(), trusted);
    }

    /// `path` no longer has a watch on it. Whether it had one.
    pub fn forget(&self, path: &Path) -> bool {
        self.report().watched.remove(path).is_some()
    }

    /// Take the paths that were named inside `folders`, leaving the rest to whom
    /// they concern. Nothing at all if there may be more to it than those.
    /// `lost` is how often something had been lost when this was last asked.
    pub fn take<'a>(
        &self,
        folders: impl Iterator<Item = &'a Path>,
        lost: &mut u64,
    ) -> Option<BTreeSet<PathBuf>> {
        let folders: Vec<_> = folders.collect();
        let mut report = self.report();
        let (ours, rest): (BTreeSet<_>, BTreeSet<_>) = std::mem::take(&mut report.paths)
            .into_iter()
            .partition(|path| folders.iter().any(|folder| path.starts_with(folder)));
        report.paths = rest;
        let missed = std::mem::replace(lost, report.lost) != report.lost;
        // One that isn't there has nothing to say, and would otherwise count
        // against the others for as long as it isn't.
        let relied_on = |folder: &&Path| {
            let watched = report.watched.get(*folder);
            watched.copied().unwrap_or_else(|| !folder.exists())
        };
        (!missed && folders.iter().all(relied_on)).then_some(ours)
    }
}

/// Whether `path` is on a disk of this machine. Changes made to a network drive
/// from elsewhere may or may not be passed on, depending on what serves it.
#[cfg(windows)]
fn is_local(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    const DRIVE_FIXED: u32 = 3;
    // To where it really is, past links and mapped letters.
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let (Prefix::VerbatimDisk(letter) | Prefix::Disk(letter)) = prefix.kind() else {
        return false;
    };
    let drive = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
    // SAFETY: a string that ends in a zero and outlives the call.
    unsafe { GetDriveTypeW(drive.as_ptr()) == DRIVE_FIXED }
}

#[cfg(not(windows))]
fn is_local(_: &Path) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, Flag, RemoveKind, RenameMode};
    use notify::{Error, Event};

    fn folder() -> PathBuf {
        std::env::temp_dir()
    }

    /// What a pass over that folder would be told now.
    fn take(heard: &Heard, lost: &mut u64) -> Option<Vec<PathBuf>> {
        let taken = heard.take([folder().as_path()].into_iter(), lost)?;
        Some(taken.into_iter().collect())
    }

    fn event(kind: EventKind, name: &str) -> notify::Result<Event> {
        Ok(Event::new(kind).add_path(folder().join(name)))
    }

    #[test]
    fn logs_and_whatever_came_or_went_are_worth_a_look() {
        let (heard, mut lost) = (Heard::new(), 0);
        heard.trust(&folder(), true);
        let written = EventKind::Modify(ModifyKind::Data(DataChange::Any));
        let renamed = EventKind::Modify(ModifyKind::Name(RenameMode::To));
        heard.note(&event(written, "a.jsonl"));
        heard.note(&event(written, "a"));
        heard.note(&event(EventKind::Create(CreateKind::Any), "b"));
        heard.note(&event(renamed, "c"));
        heard.note(&event(EventKind::Remove(RemoveKind::Any), "d"));
        heard.look_at(PathBuf::from("elsewhere"));
        let expected = ["a.jsonl", "b", "c", "d"].map(|name| folder().join(name));
        assert_eq!(take(&heard, &mut lost).unwrap(), expected);
        assert!(take(&heard, &mut lost).unwrap().is_empty(), "taken once");
    }

    #[test]
    fn a_report_that_changes_were_lost_puts_one_pass_in_doubt() {
        let (heard, mut lost) = (Heard::new(), 0);
        heard.trust(&folder(), true);
        heard.note(&Ok(Event::new(EventKind::Other).set_flag(Flag::Rescan)));
        assert_eq!(take(&heard, &mut lost), None);
        assert!(take(&heard, &mut lost).is_some());
    }

    #[test]
    fn after_an_error_nothing_is_relied_on_until_it_is_watched_again() {
        let (heard, mut lost) = (Heard::new(), 0);
        heard.trust(&folder(), true);
        heard.note(&Err(Error::generic("the network is gone")));
        assert!(!heard.is_watched(&folder()));
        assert_eq!(take(&heard, &mut lost), None);
        assert_eq!(take(&heard, &mut lost), None);
        heard.trust(&folder(), true);
        assert!(take(&heard, &mut lost).is_some());
    }

    #[test]
    fn a_folder_without_a_watch_it_can_rely_on_is_in_doubt() {
        let (heard, mut lost) = (Heard::new(), 0);
        assert_eq!(take(&heard, &mut lost), None, "never watched");
        heard.trust(&folder(), false);
        assert_eq!(take(&heard, &mut lost), None, "watched, but far away");
        assert!(heard.is_watched(&folder()), "and not to be watched again");

        let missing = folder().join("not-there");
        let mut ask = || heard.take([missing.as_path()].into_iter(), &mut lost);
        assert!(ask().is_some(), "nothing there to miss");
        heard.trust(&missing, true);
        heard.note(&event(EventKind::Remove(RemoveKind::Folder), "not-there"));
        assert!(!heard.is_watched(&missing));
        assert_eq!(ask(), None, "deleted while it was watched");
    }

    #[test]
    fn too_many_paths_to_keep_puts_the_pass_in_doubt() {
        let (heard, mut lost) = (Heard::new(), 0);
        heard.trust(&folder(), true);
        for i in 0..=MAX_PATHS {
            heard.look_at(folder().join(i.to_string()));
        }
        assert_eq!(take(&heard, &mut lost), None);
        assert!(take(&heard, &mut lost).unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn a_network_drive_is_not_local() {
        assert!(!is_local(Path::new(r"\\localhost\C$\Windows")));
        assert!(!is_local(Path::new(r"\\wsl.localhost\nothing\here")));
    }
}
