//! What the CLIs' own logs say was used, kept as an index of small events.
//!
//! Claude Code and Codex append a line of JSON for everything that happens, so
//! their logs run to gigabytes while the part that matters here is a few numbers
//! per message. Each file is read once, its numbers stay in memory, and from
//! then on only what was added to it is read. `claude.rs` and `codex.rs` say
//! which files there are and what a line means; `value.rs` adds it all up.
//!
//! Finding out *what* was added is the dear part: it takes opening every log
//! there is, and a year of them is tens of thousands. So where a kind of log
//! allows it, most passes are quick ones, which ask only after the logs written
//! to in the last day and those the file watcher named. If the watcher may have
//! missed something, and every few minutes regardless, a full pass asks after
//! them all. See `Index::update` and `heard.rs`.
//!
//! The index is saved as well, so that a restart doesn't read everything again.
//! That is all the saved copy is for: an old one only costs reading what was
//! logged since, so it is written now and then rather than after every message.

use crate::alerts::Provider;
use crate::heard::{Heard, HEARD};
use crate::history_cache;
use crate::models::{DataHealth, DataSource, History};
use crate::value::{self, Calendar};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf, MAIN_SEPARATOR};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

/// A file untouched for longer than this holds nothing inside the month that is
/// shown. A day of slack covers something logged just before its last write.
const MAX_FILE_AGE: Duration = Duration::from_secs(31 * 86_400);
/// A log written to within this long is asked after on every pass, whether or
/// not the watcher mentions it.
const ACTIVE_FOR: Duration = Duration::from_secs(86_400);
/// How long quick passes will do before a full one is due. Together with the
/// half minute or so between passes, this is the longest that a change can go
/// unnoticed that the watcher should have named and didn't, without a word about
/// having lost anything. Short of the background poll's five minutes, so with
/// nothing going on each poll is a full pass.
const FULL_EVERY: Duration = Duration::from_secs(270);
/// How long a changed index can go unsaved...
const SAVE_EVERY: Duration = Duration::from_secs(15 * 60);
/// ...unless this much was read since, which would be a nuisance to repeat.
const SAVE_AFTER: u64 = 64 << 20;
/// With this much to read at once, it is shared between a few threads.
const SHARE_FROM: u64 = 32 << 20;
const MAX_READERS: usize = 4;

/// Tokens by what they are billed as. The kinds don't overlap: `input` is only
/// the part of a prompt that had nothing to do with a cache.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Tokens {
    pub input: u64,
    /// Written to the short-lived cache.
    pub cache_write: u64,
    /// Written to the lasting one, which costs more.
    pub cache_write_long: u64,
    pub cache_read: u64,
    pub output: u64,
}

impl Tokens {
    /// Everything that was sent, cached or not.
    pub fn prompt(&self) -> u64 {
        self.input + self.cache_write + self.cache_write_long + self.cache_read
    }

    pub fn total(&self) -> u64 {
        self.prompt() + self.output
    }
}

/// One request to a model.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(from = "Row", into = "Row")]
pub struct Event {
    /// Unix seconds.
    pub ts: i64,
    /// Which message this is, for formats that log one more than once, and in
    /// more than one file. Zero when there is no telling.
    pub id: u64,
    /// Its place in the record's `models`.
    pub model: u16,
    pub tokens: Tokens,
}

/// An event as it is saved: there are thousands, so without the field names.
type Row = (i64, u64, u16, u64, u64, u64, u64, u64);

impl From<Row> for Event {
    fn from(
        (ts, id, model, input, cache_write, cache_write_long, cache_read, output): Row,
    ) -> Self {
        let tokens = Tokens {
            input,
            cache_write,
            cache_write_long,
            cache_read,
            output,
        };
        Event {
            ts,
            id,
            model,
            tokens,
        }
    }
}

impl From<Event> for Row {
    fn from(e: Event) -> Self {
        let t = e.tokens;
        (
            e.ts,
            e.id,
            e.model,
            t.input,
            t.cache_write,
            t.cache_write_long,
            t.cache_read,
            t.output,
        )
    }
}

/// Stands in for an identifier too long to keep one of per event. FNV-1a, since
/// it is saved and so has to come out the same in every build.
pub fn id_of(parts: &[&str]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for part in parts {
        // The zero keeps ("ab", "c") and ("a", "bc") apart.
        for byte in part.bytes().chain([0]) {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
        }
    }
    hash.max(1)
}

/// A kind of log: what it is saved as and how to read a line of it.
pub trait Log {
    /// What the index is saved as; see `history_cache`.
    const NAME: &'static str;
    /// Raised whenever an index saved before would mean something else now. A
    /// saved index of any other version is ignored and built again.
    const VERSION: u32;
    /// What has to be remembered from one line to the next.
    type State: Clone + Default + Serialize + DeserializeOwned + Send;

    /// Take what matters from one complete line. Nothing about the line is
    /// certain: it may not be JSON, or not of a kind that says anything.
    fn read_line(line: &[u8], page: &mut Page<Self::State>);

    /// Whether whoever writes the log keeps it open all the while. The watcher
    /// says nothing of what is added then, however long it takes, so every log
    /// of the kind is asked after on every pass.
    const HELD_OPEN: bool;

    fn is_log(path: &Path) -> bool;

    /// What the index knows the log at `path` by. Unless the kind is held open,
    /// that is the path in some form, so that the logs in a folder are those
    /// whose key begins with the folder's.
    fn key(path: &Path) -> String;
}

/// A folder that logs are kept in, however deep, and the number of its root.
pub type Folder = (PathBuf, usize);

/// A log by where it is, not looked at yet.
#[derive(Clone)]
struct Place {
    path: PathBuf,
    key: String,
    root: usize,
}

impl Place {
    fn of<L: Log>(path: PathBuf, root: usize) -> Self {
        let key = L::key(&path);
        Self { path, key, root }
    }
}

/// Every log that `walk` comes across.
fn places<L: Log>(walk: WalkDir, root: usize) -> impl Iterator<Item = Place> {
    walk.into_iter()
        .filter_map(Result::ok)
        .filter(|entry| L::is_log(entry.path()))
        .map(move |entry| Place::of::<L>(entry.into_path(), root))
}

/// What reading a file fills in.
#[derive(Default)]
pub struct Page<S> {
    /// The folder the session ran in.
    pub cwd: Option<String>,
    pub state: S,
    models: Vec<String>,
    events: Vec<Event>,
    seen: HashSet<u64>,
}

impl<S> Page<S> {
    /// Note a request, unless it came to nothing or this file already has it.
    pub fn add(&mut self, ts: i64, id: u64, model: &str, tokens: Tokens) {
        if tokens.total() == 0 || (id != 0 && !self.seen.insert(id)) {
            return;
        }
        let known = self.models.iter().position(|name| name == model);
        let model = known.unwrap_or_else(|| {
            self.models.push(model.to_string());
            self.models.len() - 1
        });
        self.events.push(Event {
            ts,
            id,
            model: model as u16,
            tokens,
        });
    }
}

/// What is known about one file.
#[derive(Deserialize, Serialize)]
pub struct Record<S> {
    size: u64,
    pub modified_ms: u64,
    /// Just past the last complete line that was read.
    offset: u64,
    /// Where the file was found, as numbered by its scanner. Set on every pass
    /// rather than saved, because the folders can change between runs.
    #[serde(skip)]
    pub root: usize,
    pub cwd: Option<String>,
    pub models: Vec<String>,
    pub events: Vec<Event>,
    pub state: S,
}

/// A log file as it is on disk right now.
pub struct LogFile {
    path: PathBuf,
    key: String,
    root: usize,
    size: u64,
    modified_ms: u64,
}

impl LogFile {
    /// Nothing comes back for a file that is gone, or too old to matter.
    ///
    /// The size and time are asked of the file itself, not taken from the folder
    /// listing it was found in. Windows only brings a listing up to date when a
    /// file is closed or asked about, and Codex keeps its log open for as long
    /// as the session runs, so going by the listing misses everything so far.
    fn stat(place: Place) -> Option<Self> {
        let Place { path, key, root } = place;
        let metadata = fs::metadata(&path).ok()?;
        let modified = metadata.modified().ok()?;
        if !metadata.is_file() || modified < SystemTime::now() - MAX_FILE_AGE {
            return None;
        }
        let modified_ms = unix_ms(modified);
        Some(Self {
            path,
            key,
            root,
            size: metadata.len(),
            modified_ms,
        })
    }
}

fn unix_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// How a pass went.
#[derive(Default)]
pub struct Stats {
    read: u64,
    unchanged: u64,
    failed: u64,
}

/// A file to read, and then what came of reading it.
struct Job<S> {
    file: LogFile,
    /// Where to start; after reading, where the last complete line ended.
    offset: u64,
    /// Whether `page` holds everything in the file or only what was added.
    whole: bool,
    page: Page<S>,
    bytes: u64,
}

impl<S: Clone + Default> Job<S> {
    fn whole(file: LogFile) -> Self {
        Self {
            file,
            offset: 0,
            whole: true,
            page: Page::default(),
            bytes: 0,
        }
    }

    /// Carry on from where `record` stops.
    fn rest(file: LogFile, record: &Record<S>) -> Self {
        let page = Page {
            cwd: record.cwd.clone(),
            state: record.state.clone(),
            models: record.models.clone(),
            events: Vec::new(),
            seen: record.events.iter().map(|event| event.id).collect(),
        };
        Self {
            file,
            offset: record.offset,
            whole: false,
            page,
            bytes: 0,
        }
    }

    fn expected(&self) -> u64 {
        self.file.size.saturating_sub(self.offset)
    }

    fn run<L: Log<State = S>>(&mut self, line: &mut Vec<u8>) -> io::Result<()> {
        let mut file = File::open(&self.file.path)?;
        if self.offset > 0 {
            // A line ended here before. If none does now, the file wasn't added
            // to but written anew, and what was read of it no longer counts.
            let mut end = [0];
            file.seek(SeekFrom::Start(self.offset - 1))?;
            if file.read(&mut end)? != 1 || end[0] != b'\n' {
                (self.offset, self.whole, self.page) = (0, true, Page::default());
                file.rewind()?;
            }
        }
        let mut reader = BufReader::with_capacity(128 << 10, file);
        loop {
            line.clear();
            let length = reader.read_until(b'\n', line)? as u64;
            // The last line may still be being written. It is left for the next
            // pass, which starts where the lines before it ended.
            if line.last() != Some(&b'\n') {
                return Ok(());
            }
            self.offset += length;
            self.bytes += length;
            L::read_line(line, &mut self.page);
        }
    }
}

/// Every log file of one kind, and what each of them says was used.
pub struct Index<L: Log> {
    records: BTreeMap<String, Record<L::State>>,
    /// Whether the saved copy has been read, which waits until it's wanted.
    loaded: bool,
    /// Whether there is a saved copy at all. Tests do without.
    kept: bool,
    changed: bool,
    /// Bytes read from the logs since the index was last saved.
    unsaved: u64,
    saved_at: Option<Instant>,
    save_error: Option<String>,
    /// Where the last full pass looked, and when it began.
    folders: Vec<Folder>,
    full_at: Option<Instant>,
    /// The logs written to lately, as of the last pass.
    active: Vec<Place>,
    /// Nothing in `records` is from before this.
    since: i64,
    heard: &'static Heard,
    /// How often the watcher had lost something as of the last pass.
    lost: u64,
    /// What `records` came to when last added up, until one of them changes.
    summed: Option<Summed>,
}

struct Summed {
    calendar: Calendar,
    accounts: Vec<String>,
    history: History,
}

impl<L: Log> Index<L> {
    pub const fn new() -> Self {
        Self {
            records: BTreeMap::new(),
            loaded: false,
            kept: true,
            changed: false,
            unsaved: 0,
            saved_at: None,
            save_error: None,
            folders: Vec::new(),
            full_at: None,
            active: Vec::new(),
            since: i64::MIN,
            heard: &HEARD,
            lost: 0,
            summed: None,
        }
    }

    #[cfg(test)]
    pub fn in_memory() -> Self {
        Self {
            loaded: true,
            kept: false,
            // Its own, so that tests don't hear of each other's logs.
            heard: Box::leak(Box::new(Heard::new())),
            ..Self::new()
        }
    }

    pub fn records(&self) -> impl Iterator<Item = &Record<L::State>> {
        self.records.values()
    }

    /// What the records come to, added up again only if something changed: a
    /// record, the day, or the accounts they are split by.
    pub fn history(
        &mut self,
        provider: Provider,
        accounts: Vec<String>,
        calendar: Calendar,
    ) -> History {
        if let Some(summed) = &self.summed {
            if summed.calendar == calendar && summed.accounts == accounts {
                return summed.history.clone();
            }
        }
        let history = value::add_up(provider, self.records(), &accounts, &calendar);
        self.summed = Some(Summed {
            calendar,
            accounts,
            history: history.clone(),
        });
        history
    }

    /// Bring the index in line with the logs in `folders`, and drop what
    /// happened before `since`.
    ///
    /// This is a quick pass unless the kind of log rules that out, `everything`
    /// is asked for, the folders are not the ones looked in before, the watcher
    /// may have missed something, a log went missing, or the last full pass was
    /// a while ago.
    pub fn update(&mut self, folders: &[Folder], since: i64, everything: bool) -> Stats {
        self.load();
        // Taken before looking, so that whatever changes meanwhile is heard of
        // again and looked at next time.
        let watched = folders.iter().map(|(folder, _)| folder.as_path());
        let changed = self.heard.take(watched, &mut self.lost);
        let quick = !L::HELD_OPEN
            && !everything
            && self.folders == folders
            && self.full_at.is_some_and(|at| at.elapsed() < FULL_EVERY);
        if let Some(files) = changed.filter(|_| quick).and_then(|it| self.lately(it)) {
            return self.read(files, since);
        }
        self.folders = folders.to_vec();
        self.full_at = Some(Instant::now());
        let files = folders
            .iter()
            .flat_map(|(folder, root)| places::<L>(WalkDir::new(folder), *root))
            .filter_map(LogFile::stat)
            .collect();
        self.scan(files, since)
    }

    /// The logs that a quick pass looks at: those being written to, and what
    /// the watcher `changed`. None at all if one that is known has gone. It may
    /// only have moved, and just a full pass can tell where to.
    fn lately(&self, changed: BTreeSet<PathBuf>) -> Option<Vec<LogFile>> {
        let mut wanted: BTreeMap<_, _> = self
            .active
            .iter()
            .map(|place| (place.key.clone(), place.clone()))
            .collect();
        for path in changed {
            for (folder, root) in &self.folders {
                let Ok(rest) = path.strip_prefix(folder) else {
                    continue;
                };
                // Put together the way walking there does it, whichever slashes
                // the watcher uses, for the key has to come out the same.
                let mut path = folder.clone();
                path.extend(rest);
                if L::is_log(&path) {
                    // Not walked to, since one that has gone has to count.
                    let place = Place::of::<L>(path, *root);
                    wanted.insert(place.key.clone(), place);
                    continue;
                }
                // A full pass follows no links but the folder itself.
                let walk = WalkDir::new(&path).follow_root_links(path == *folder);
                let found = places::<L>(walk, *root);
                wanted.extend(found.map(|place| (place.key.clone(), place)));
                let inside = format!("{}{MAIN_SEPARATOR}", L::key(&path));
                let mut known = self
                    .records
                    .range(inside.clone()..)
                    .take_while(|(key, _)| key.starts_with(&inside));
                if known.any(|(key, _)| !wanted.contains_key(key)) {
                    return None;
                }
            }
        }
        let mut files = Vec::with_capacity(wanted.len());
        for (key, place) in wanted {
            match LogFile::stat(place) {
                Some(file) => files.push(file),
                None if self.records.contains_key(&key) => return None,
                None => {}
            }
        }
        Some(files)
    }

    /// Bring the index in line with `files`, which is everything there is.
    fn scan(&mut self, files: Vec<LogFile>, since: i64) -> Stats {
        let here: HashSet<&str> = files.iter().map(|file| file.key.as_str()).collect();
        let known = self.records.len();
        let old = unix_ms(SystemTime::now() - MAX_FILE_AGE);
        let mut lost = false;
        self.records.retain(|key, record| {
            let found = here.contains(key.as_str());
            lost |= !found && record.modified_ms >= old;
            found
        });
        if self.records.len() != known {
            self.changed = true;
            self.summed = None;
        }
        if lost {
            // Deleted, or its folder couldn't be listed just now. In case it's
            // back in a moment, the next pass looks everywhere again.
            self.full_at = None;
        }
        self.read(files, since)
    }

    /// Read what is new in `files`, and take the other records as they are.
    fn read(&mut self, files: Vec<LogFile>, since: i64) -> Stats {
        let lately = unix_ms(SystemTime::now() - ACTIVE_FOR);
        self.active = files
            .iter()
            .filter(|file| file.modified_ms >= lately)
            .map(|file| Place {
                path: file.path.clone(),
                key: file.key.clone(),
                root: file.root,
            })
            .collect();
        if since != self.since {
            for record in self.records.values_mut() {
                let before = record.events.len();
                record.events.retain(|event| event.ts >= since);
                self.changed |= record.events.len() != before;
            }
            self.since = since;
        }

        let mut stats = Stats::default();
        let mut behind = 0;
        let mut jobs = Vec::new();
        for file in files {
            match self.records.get_mut(&file.key) {
                Some(record)
                    if (record.size, record.modified_ms) == (file.size, file.modified_ms) =>
                {
                    if record.root != file.root {
                        record.root = file.root;
                        self.summed = None;
                    }
                }
                // Longer than it was, so only the end is new. The same length at
                // another time means it was rewritten.
                Some(record) if file.size > record.size && file.size >= record.offset => {
                    behind += 1;
                    jobs.push(Job::rest(file, record));
                }
                known => {
                    behind += u64::from(known.is_some());
                    jobs.push(Job::whole(file));
                }
            }
        }
        stats.unchanged = (self.records.len() as u64).saturating_sub(behind);

        let mut unread: HashSet<_> = jobs.iter().map(|job| job.file.path.clone()).collect();
        for job in read_all::<L>(jobs) {
            stats.read += 1;
            self.unsaved += job.bytes;
            unread.remove(&job.file.path);
            self.merge(job);
        }
        // Whatever couldn't be read keeps its record, and is tried again next
        // time because its size and time still don't match.
        stats.failed = unread.len() as u64;
        for path in unread {
            self.heard.look_at(path);
        }

        let waited = self.saved_at.is_none_or(|at| at.elapsed() >= SAVE_EVERY);
        if waited || self.unsaved >= SAVE_AFTER {
            self.save();
        }
        stats
    }

    fn merge(&mut self, job: Job<L::State>) {
        let Job {
            file,
            offset,
            whole,
            page,
            ..
        } = job;
        let mut events = match self.records.remove(&file.key) {
            Some(record) if !whole => record.events,
            _ => Vec::new(),
        };
        let since = self.since;
        events.extend(page.events.into_iter().filter(|event| event.ts >= since));
        self.records.insert(
            file.key,
            Record {
                size: file.size,
                modified_ms: file.modified_ms,
                offset,
                root: file.root,
                cwd: page.cwd,
                models: page.models,
                events,
                state: page.state,
            },
        );
        self.changed = true;
        self.summed = None;
    }

    /// How the last pass went, for Settings → Advanced.
    pub fn health(&self, stats: &Stats) -> DataHealth {
        let now = chrono::Utc::now().timestamp();
        DataHealth {
            source: DataSource::LocalLogs,
            fetched_at: Some(now),
            attempted_at: Some(now),
            files_scanned: stats.read,
            files_cached: stats.unchanged,
            files_skipped: stats.failed,
            error_kind: self.save_error.as_ref().map(|_| "cache_write".to_string()),
            error_message: self
                .save_error
                .as_ref()
                .map(|error| format!("Could not save scan cache: {error}")),
            ..Default::default()
        }
    }

    fn load(&mut self) {
        if !std::mem::replace(&mut self.loaded, true) {
            self.records = history_cache::load(L::NAME, L::VERSION);
            // Counting from here, so that starting the app isn't a reason to
            // write.
            self.saved_at = Some(Instant::now());
        }
    }

    /// Save the index if it changed. Also called as the app closes.
    pub fn save(&mut self) {
        if !self.changed || !self.kept {
            return;
        }
        let written = history_cache::save(L::NAME, L::VERSION, &self.records);
        // Win or lose, not again for a while: a disk that is full now will be
        // full in thirty seconds too.
        self.saved_at = Some(Instant::now());
        self.unsaved = 0;
        self.changed = written.is_err();
        self.save_error = written.err().map(|error| error.to_string());
    }

    /// Forget everything, saved copy included. The next scan builds it anew.
    pub fn clear(&mut self) -> io::Result<()> {
        *self = Self {
            loaded: true,
            kept: self.kept,
            heard: self.heard,
            ..Self::new()
        };
        if self.kept {
            history_cache::clear(L::NAME)?;
        }
        Ok(())
    }
}

/// Read what has to be read, giving back only what could be.
fn read_all<L: Log>(mut jobs: Vec<Job<L::State>>) -> Vec<Job<L::State>> {
    let bytes: u64 = jobs.iter().map(Job::expected).sum();
    // Half the processors at most. This runs unasked, behind whatever the
    // person is doing, and the first scan of a busy month is gigabytes.
    let spare = std::thread::available_parallelism().map_or(1, |n| n.get() / 2);
    let readers = if bytes < SHARE_FROM {
        1
    } else {
        spare.clamp(1, MAX_READERS)
    };

    // Taken from the end, so the biggest goes first and none is left to last.
    jobs.sort_by_key(Job::expected);
    let queue = Mutex::new(jobs);
    let work = || {
        let mut done = Vec::new();
        let mut line = Vec::new();
        loop {
            let next = queue
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .pop();
            let Some(mut job) = next else { break };
            if job.run::<L>(&mut line).is_ok() {
                done.push(job);
            }
        }
        done
    };
    if readers < 2 {
        return work();
    }
    std::thread::scope(|scope| {
        let readers: Vec<_> = (0..readers).map(|_| scope.spawn(work)).collect();
        readers
            .into_iter()
            .flat_map(|reader| reader.join().unwrap_or_default())
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{NaiveDate, TimeZone, Utc};
    use notify::event::{EventKind, Flag};
    use notify::{Event as Change, RecursiveMode, Watcher};
    use std::io::Write;

    /// A log of `ts id input` lines, remembering how many it has read.
    struct Plain;

    impl Log for Plain {
        const NAME: &'static str = "plain";
        const VERSION: u32 = 1;
        type State = u32;

        const HELD_OPEN: bool = false;

        fn is_log(path: &Path) -> bool {
            path.extension()
                .is_some_and(|extension| extension == "jsonl")
        }

        fn key(path: &Path) -> String {
            path.to_string_lossy().into_owned()
        }

        fn read_line(line: &[u8], page: &mut Page<u32>) {
            page.state += 1;
            let numbers: Vec<u64> = String::from_utf8_lossy(line)
                .split_whitespace()
                .filter_map(|word| word.parse().ok())
                .collect();
            if let [ts, id, input] = numbers[..] {
                page.add(
                    ts as i64,
                    id,
                    "model",
                    Tokens {
                        input,
                        ..Default::default()
                    },
                );
            }
        }
    }

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("ai-usage-history-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }

        fn write(&self, name: &str, body: &str) {
            fs::write(self.path(name), body).unwrap();
        }

        fn append(&self, name: &str, body: &str) {
            let mut file = fs::OpenOptions::new()
                .append(true)
                .open(self.path(name))
                .unwrap();
            file.write_all(body.as_bytes()).unwrap();
        }

        fn files(&self) -> Vec<LogFile> {
            let mut paths: Vec<_> = fs::read_dir(&self.0)
                .unwrap()
                .map(|e| e.unwrap().path())
                .collect();
            paths.sort();
            let key = |path: &Path| path.file_name().unwrap().to_string_lossy().into_owned();
            paths
                .into_iter()
                .filter_map(|path| {
                    let (key, root) = (key(&path), 0);
                    LogFile::stat(Place { path, key, root })
                })
                .collect()
        }

        /// Make it so that `name` was last written to `days` ago.
        fn age(&self, name: &str, days: u64) {
            let file = File::options().write(true).open(self.path(name)).unwrap();
            let then = SystemTime::now() - Duration::from_secs(days * 86_400);
            file.set_modified(then).unwrap();
        }

        /// Tell of a change to `name`, as the watcher would.
        fn tell(&self, index: &Index<Plain>, name: &str) {
            index.heard.look_at(self.path(name));
        }

        /// A pass with the watcher in good health.
        fn update(&self, index: &mut Index<Plain>) -> Stats {
            index.heard.trust(&self.0, true);
            index.update(&[(self.0.clone(), 0)], 0, false)
        }

        /// What an index that never saw these logs before makes of them.
        fn afresh(&self) -> Vec<u64> {
            let mut index = Index::<Plain>::in_memory();
            index.scan(self.found(), 0);
            inputs(&index)
        }

        fn found(&self) -> Vec<LogFile> {
            places::<Plain>(WalkDir::new(&self.0), 0)
                .filter_map(LogFile::stat)
                .collect()
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn inputs(index: &Index<Plain>) -> Vec<u64> {
        index
            .records()
            .flat_map(|r| r.events.iter().map(|e| e.tokens.input))
            .collect()
    }

    /// Let the time pass until a full pass is due.
    fn wait_for_full(index: &mut Index<Plain>) {
        let at = Instant::now().checked_sub(FULL_EVERY);
        index.full_at = Some(at.expect("a machine that has been on for minutes"));
    }

    fn lines_read(index: &Index<Plain>, key: &str) -> u32 {
        index.records[key].state
    }

    #[test]
    fn a_file_is_read_once_and_then_only_where_it_grew() {
        let logs = Folder::new();
        logs.write("a", "100 0 1\n100 0 2\n");
        logs.write("b", "100 0 10\n");
        let mut index = Index::<Plain>::in_memory();
        let stats = index.scan(logs.files(), 0);
        assert_eq!((stats.read, stats.unchanged), (2, 0));

        let stats = index.scan(logs.files(), 0);
        assert_eq!((stats.read, stats.unchanged), (0, 2));

        logs.append("a", "100 0 3\n");
        let stats = index.scan(logs.files(), 0);
        assert_eq!((stats.read, stats.unchanged), (1, 1));
        assert_eq!(inputs(&index), [1, 2, 3, 10]);
        // Three lines in all, not the first two over again.
        assert_eq!(lines_read(&index, "a"), 3);
    }

    #[test]
    fn a_line_still_being_written_waits_for_its_end() {
        let logs = Folder::new();
        logs.write("a", "100 0 1\n100 0 2");
        let mut index = Index::<Plain>::in_memory();
        index.scan(logs.files(), 0);
        assert_eq!(inputs(&index), [1]);

        logs.append("a", "5\n");
        index.scan(logs.files(), 0);
        assert_eq!(inputs(&index), [1, 25]);
    }

    /// Longer than before, but not the same file with more at the end.
    #[test]
    fn a_rewritten_file_replaces_what_was_known_of_it() {
        let logs = Folder::new();
        logs.write("a", "100 0 1\n100 0 2\n");
        let mut index = Index::<Plain>::in_memory();
        index.scan(logs.files(), 0);

        logs.write("a", "a longer first line than there was\n100 0 7\n");
        index.scan(logs.files(), 0);
        assert_eq!(inputs(&index), [7]);

        logs.write("a", "100 0 8\n");
        index.scan(logs.files(), 0);
        assert_eq!(inputs(&index), [8]);
    }

    #[test]
    fn a_message_logged_twice_in_a_file_counts_once() {
        let logs = Folder::new();
        logs.write("a", "100 5 1\n100 5 1\n100 0 2\n100 0 2\n");
        let mut index = Index::<Plain>::in_memory();
        index.scan(logs.files(), 0);
        // Zero is no id, so those two are different messages.
        assert_eq!(inputs(&index), [1, 2, 2]);

        logs.append("a", "100 5 1\n100 6 9\n");
        index.scan(logs.files(), 0);
        assert_eq!(inputs(&index), [1, 2, 2, 9]);
    }

    #[test]
    fn what_is_gone_or_too_old_is_dropped() {
        let logs = Folder::new();
        logs.write("a", "100 0 1\n300 0 3\n");
        logs.write("b", "300 0 10\n");
        let mut index = Index::<Plain>::in_memory();
        index.scan(logs.files(), 200);
        assert_eq!(inputs(&index), [3, 10]);

        fs::remove_file(logs.path("b")).unwrap();
        index.scan(logs.files(), 200);
        assert_eq!(inputs(&index), [3]);
    }

    #[test]
    fn a_file_that_cannot_be_read_keeps_its_record() {
        let logs = Folder::new();
        logs.write("a", "100 0 1\n");
        let mut index = Index::<Plain>::in_memory();
        index.scan(logs.files(), 0);

        logs.append("a", "100 0 2\n");
        let files = logs.files();
        fs::rename(logs.path("a"), logs.path("elsewhere")).unwrap();
        let stats = index.scan(files, 0);
        assert_eq!(stats.failed, 1);
        assert_eq!(inputs(&index), [1]);
    }

    /// The first scan of a big month: enough bytes to be shared out, across
    /// files of very different sizes.
    #[test]
    fn a_big_scan_is_shared_and_loses_nothing() {
        let logs = Folder::new();
        let padding = "x".repeat(1 << 20);
        for i in 0..12 {
            let filler = format!("{padding}\n").repeat(if i == 0 { 24 } else { 1 });
            logs.write(
                &format!("{i:02}"),
                &format!("100 0 {}\n{filler}100 0 {}\n", i + 1, i + 100),
            );
        }
        let mut index = Index::<Plain>::in_memory();
        let files = logs.files();
        assert!(files.iter().map(|file| file.size).sum::<u64>() > SHARE_FROM);
        assert_eq!(index.scan(files, 0).read, 12);
        let expected: Vec<u64> = (0..12).flat_map(|i| [i + 1, i + 100]).collect();
        assert_eq!(inputs(&index), expected);
    }

    /// What Codex does: the session's log stays open, and Windows leaves the
    /// folder listing as it was when the file was created.
    #[test]
    fn a_log_its_writer_still_has_open_is_up_to_date() {
        let logs = Folder::new();
        let mut open = File::create(logs.path("a")).unwrap();
        let mut index = Index::<Plain>::in_memory();
        for (i, expected) in [vec![1], vec![1, 2], vec![1, 2, 3]].into_iter().enumerate() {
            writeln!(open, "100 0 {}", i + 1).unwrap();
            index.scan(logs.files(), 0);
            assert_eq!(inputs(&index), expected);
        }
    }

    /// The point of a quick pass: what it costs goes by what is being written,
    /// not by how much there is.
    #[test]
    fn a_quick_pass_asks_only_after_what_can_have_changed() {
        let logs = Folder::new();
        for i in 0..200 {
            let name = format!("old{i}.jsonl");
            logs.write(&name, "100 0 1\n");
            logs.age(&name, if i < 20 { 5 } else { 60 });
        }
        logs.write("now.jsonl", "100 0 2\n");
        let mut index = Index::<Plain>::in_memory();
        assert_eq!(logs.update(&mut index).read, 21, "not those from long ago");

        assert_eq!(index.lately(BTreeSet::new()).unwrap().len(), 1);
        let heard = BTreeSet::from([logs.path("old3.jsonl"), logs.path("old100.jsonl")]);
        assert_eq!(index.lately(heard).unwrap().len(), 2, "one is too old");
        index.heard.trust(&logs.0, true);

        let stats = logs.update(&mut index);
        assert_eq!((stats.read, stats.unchanged, stats.failed), (0, 21, 0));
    }

    #[test]
    fn a_quick_pass_follows_an_active_log_without_being_told() {
        let logs = Folder::new();
        logs.write("a.jsonl", "100 0 1\n");
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        for i in 2..5 {
            logs.append("a.jsonl", &format!("100 0 {i}\n"));
            assert_eq!(logs.update(&mut index).read, 1);
            assert_eq!(inputs(&index), logs.afresh());
        }
        logs.write("a.jsonl", "100 0 9\n");
        logs.update(&mut index);
        assert_eq!(inputs(&index), [9], "cut short and written anew");
        fs::remove_file(logs.path("a.jsonl")).unwrap();
        logs.update(&mut index);
        assert!(inputs(&index).is_empty());
    }

    #[test]
    fn a_quick_pass_sees_whatever_the_watcher_names() {
        let logs = Folder::new();
        for name in ["a", "b", "c", "d"] {
            let name = format!("{name}.jsonl");
            logs.write(&name, "100 0 1\n100 0 2\n");
            logs.age(&name, 5);
        }
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        let mut check = |told: &[&str], what: &str| {
            told.iter().for_each(|name| logs.tell(&index, name));
            logs.update(&mut index);
            assert!(index.full_at.is_none_or(|at| at.elapsed() < FULL_EVERY));
            assert_eq!(inputs(&index), logs.afresh(), "{what}");
        };

        logs.append("a.jsonl", "100 0 3\n");
        check(&["a.jsonl"], "an old log grew");
        logs.write("b.jsonl", "100 0 7\n");
        check(&["b.jsonl"], "an old log was written anew, and is shorter");
        logs.write("e.jsonl", "100 0 5\n");
        check(&["e.jsonl"], "a new log");
        fs::remove_file(logs.path("c.jsonl")).unwrap();
        check(&["c.jsonl"], "an old log was deleted");
        fs::rename(logs.path("d.jsonl"), logs.path("f.jsonl")).unwrap();
        check(&["d.jsonl", "f.jsonl"], "an old log has another name");

        // One event for the folder is all there is.
        let elsewhere = Folder::new();
        fs::create_dir_all(elsewhere.path("in/deep")).unwrap();
        elsewhere.write("in/deep/g.jsonl", "100 0 8\n");
        elsewhere.age("in/deep/g.jsonl", 3);
        fs::rename(elsewhere.path("in"), logs.path("moved")).unwrap();
        check(&["moved"], "a folder was moved here with a log in it");
        fs::rename(logs.path("moved"), logs.path("again")).unwrap();
        check(&["moved", "again"], "a folder has another name");
        fs::rename(logs.path("again"), elsewhere.path("in")).unwrap();
        check(&["again"], "a folder was moved away");
    }

    /// Whatever the watcher misses has to turn up all the same, in time.
    #[test]
    fn what_nobody_told_of_waits_for_a_full_pass() {
        let logs = Folder::new();
        logs.write("a.jsonl", "100 0 1\n");
        logs.age("a.jsonl", 5);
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);

        logs.append("a.jsonl", "100 0 2\n");
        logs.write("b.jsonl", "100 0 3\n");
        logs.update(&mut index);
        assert_eq!(inputs(&index), [1]);
        wait_for_full(&mut index);
        logs.update(&mut index);
        assert_eq!(inputs(&index), [1, 2, 3]);

        logs.write("c.jsonl", "100 0 4\n");
        index.update(&[(logs.0.clone(), 0)], 0, true);
        assert_eq!(inputs(&index), [1, 2, 3, 4], "asked for everything");
    }

    /// A session from weeks ago, taken up again by a CLI that keeps its log
    /// open. Neither the folder listing nor the watcher has to say a thing.
    #[test]
    fn an_old_log_held_open_is_found_by_a_full_pass_and_then_followed() {
        let logs = Folder::new();
        logs.write("a.jsonl", "100 0 1\n");
        logs.age("a.jsonl", 40);
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        assert!(inputs(&index).is_empty());

        let mut open = File::options()
            .append(true)
            .open(logs.path("a.jsonl"))
            .unwrap();
        writeln!(open, "100 0 2").unwrap();
        wait_for_full(&mut index);
        logs.update(&mut index);
        assert_eq!(inputs(&index), [1, 2]);
        for i in 3..6 {
            writeln!(open, "100 0 {i}").unwrap();
            assert_eq!(logs.update(&mut index).read, 1);
        }
        assert_eq!(inputs(&index), [1, 2, 3, 4, 5]);
    }

    #[test]
    fn a_new_log_held_open_is_followed_from_the_start() {
        let logs = Folder::new();
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        let mut open = File::create(logs.path("a.jsonl")).unwrap();
        logs.tell(&index, "a.jsonl");
        for i in 1..4 {
            writeln!(open, "100 0 {i}").unwrap();
            logs.update(&mut index);
            assert_eq!(inputs(&index), (1..=i).collect::<Vec<_>>());
        }
    }

    #[test]
    fn an_account_folder_that_comes_or_goes_is_noticed_at_once() {
        let (one, two) = (Folder::new(), Folder::new());
        one.write("a.jsonl", "100 0 1\n");
        two.write("b.jsonl", "100 0 2\n");
        two.age("b.jsonl", 5);
        let mut index = Index::<Plain>::in_memory();
        one.update(&mut index);
        assert_eq!(inputs(&index), [1]);

        index.heard.trust(&two.0, true);
        index.update(&[(two.0.clone(), 0), (one.0.clone(), 1)], 0, false);
        let roots = index.records().map(|r| (r.events[0].tokens.input, r.root));
        let roots: BTreeMap<_, _> = roots.collect();
        assert_eq!(roots, BTreeMap::from([(1, 1), (2, 0)]), "all move up");
        one.update(&mut index);
        assert_eq!(inputs(&index), [1]);
    }

    /// Say a network drive that dropped out for a moment.
    #[test]
    fn a_folder_that_was_away_is_looked_for_on_the_next_pass() {
        let logs = Folder::new();
        fs::create_dir(logs.path("in")).unwrap();
        logs.write("in/a.jsonl", "100 0 1\n");
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);

        let elsewhere = Folder::new();
        fs::rename(logs.path("in"), elsewhere.path("in")).unwrap();
        logs.update(&mut index);
        assert!(inputs(&index).is_empty());
        fs::rename(elsewhere.path("in"), logs.path("in")).unwrap();
        logs.update(&mut index);
        assert_eq!(inputs(&index), [1]);
    }

    /// At midnight every total changes while the logs do not.
    #[test]
    fn a_new_day_adds_up_again_and_drops_what_left_the_month() {
        let day = |n: u32| NaiveDate::from_ymd_opt(2026, 3, n).unwrap();
        let start = |day: NaiveDate| {
            let midnight = day.and_hms_opt(0, 0, 0).unwrap();
            Utc.from_utc_datetime(&midnight).timestamp()
        };
        let logs = Folder::new();
        let first = Calendar::ending(day(30), start).start();
        let late = start(day(30)) + 86_399;
        logs.write("a.jsonl", &format!("{first} 0 1\n{late} 0 2\n"));
        let folders = [(logs.0.clone(), 0)];
        let mut index = Index::<Plain>::in_memory();
        index.heard.trust(&logs.0, true);
        let mut totals = |today: u32| {
            let calendar = Calendar::ending(day(today), start);
            index.update(&folders, calendar.start(), false);
            let history = index.history(Provider::Claude, Vec::new(), calendar);
            (history.today.tokens, history.month.tokens, inputs(&index))
        };
        assert_eq!(totals(30), (2, 3, vec![1, 2]));
        assert_eq!(totals(30), (2, 3, vec![1, 2]));
        assert_eq!(totals(31), (0, 2, vec![2]));
    }

    #[test]
    fn totals_are_added_up_again_only_when_something_changed() {
        let logs = Folder::new();
        logs.write("a.jsonl", "100 0 1\n");
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        index.history(Provider::Claude, Vec::new(), Calendar::now());
        logs.update(&mut index);
        assert!(index.summed.is_some());
        logs.append("a.jsonl", "100 0 2\n");
        logs.update(&mut index);
        assert!(index.summed.is_none(), "a log grew");
        index.history(Provider::Claude, Vec::new(), Calendar::now());
        fs::remove_file(logs.path("a.jsonl")).unwrap();
        logs.update(&mut index);
        assert!(index.summed.is_none(), "a log went");
    }

    /// Give the watcher's thread time to say what the tests wait for.
    fn eventually(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The real watcher, as far as the next pass. The folder is written the way
    /// someone might type it, which the paths it names then take after.
    #[test]
    fn what_the_watcher_sees_reaches_the_next_pass() {
        let logs = Folder::new();
        let typed = Folder(PathBuf::from(logs.0.to_string_lossy().replace('\\', "/")));
        logs.write("a.jsonl", "100 0 1\n");
        logs.age("a.jsonl", 5);
        let mut index = Index::<Plain>::in_memory();
        typed.update(&mut index);
        let heard = index.heard;
        let mut watcher = notify::recommended_watcher(|event| heard.note(&event)).unwrap();
        watcher.watch(&typed.0, RecursiveMode::Recursive).unwrap();
        let full_at = index.full_at;

        logs.append("a.jsonl", "100 0 2\n");
        fs::create_dir(logs.path("in")).unwrap();
        logs.write("in/b.jsonl", "100 0 3\n");
        eventually("both are heard of", || {
            typed.update(&mut index);
            inputs(&index) == [1, 2, 3]
        });
        assert_eq!(index.full_at, full_at, "by quick passes");
        assert_eq!(index.records.len(), 2, "each known once");
    }

    /// Too much at once for the buffer Windows keeps changes in, so that it
    /// throws them away.
    #[cfg(windows)]
    #[test]
    fn changes_the_watcher_lost_are_found_by_the_next_pass() {
        let logs = Folder::new();
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        let heard = index.heard;
        let (busy, wait) = std::sync::mpsc::channel::<()>();
        let mut watcher = notify::recommended_watcher(move |event| {
            // Busy until there is no sender left.
            let _ = wait.recv();
            heard.note(&event);
        })
        .unwrap();
        watcher.watch(&logs.0, RecursiveMode::Recursive).unwrap();
        for i in 0..600 {
            logs.write(&format!("{i:0100}.jsonl"), "100 0 1\n");
        }
        drop(busy);
        eventually("it says that it lost some", || {
            let folder = [logs.0.as_path()].into_iter();
            heard.take(folder, &mut 0).is_none()
        });
        logs.update(&mut index);
        assert_eq!(inputs(&index).len(), 600);
    }

    #[cfg(windows)]
    #[test]
    fn a_watched_folder_that_was_deleted_needs_a_new_watch() {
        let logs = Folder::new();
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        let heard = index.heard;
        let mut watcher = notify::recommended_watcher(|event| heard.note(&event)).unwrap();
        watcher.watch(&logs.0, RecursiveMode::Recursive).unwrap();
        fs::remove_dir_all(&logs.0).unwrap();
        eventually("it says so", || !heard.is_watched(&logs.0));

        fs::create_dir_all(&logs.0).unwrap();
        logs.write("a.jsonl", "100 0 1\n");
        let folders = [(logs.0.clone(), 0)];
        index.update(&folders, 0, false);
        assert_eq!(inputs(&index), [1]);
        logs.write("b.jsonl", "100 0 2\n");
        index.update(&folders, 0, false);
        assert_eq!(inputs(&index), [1, 2], "until then each pass is a full one");

        watcher.watch(&logs.0, RecursiveMode::Recursive).unwrap();
        logs.update(&mut index);
        logs.write("c.jsonl", "100 0 3\n");
        eventually("the new watch works", || {
            logs.update(&mut index);
            inputs(&index) == [1, 2, 3]
        });
    }

    /// Being scanned for viruses, say. It is an old log, so nothing else would
    /// have a quick pass look at it again.
    #[cfg(windows)]
    #[test]
    fn a_log_that_was_locked_is_tried_again_on_the_next_pass() {
        use std::os::windows::fs::OpenOptionsExt;
        let logs = Folder::new();
        logs.write("a.jsonl", "100 0 1\n");
        logs.age("a.jsonl", 5);
        let mut index = Index::<Plain>::in_memory();
        logs.update(&mut index);
        logs.append("a.jsonl", "100 0 2\n");
        logs.age("a.jsonl", 4);
        logs.tell(&index, "a.jsonl");
        let lock = File::options()
            .read(true)
            .share_mode(0)
            .open(logs.path("a.jsonl"))
            .unwrap();
        logs.update(&mut index);
        assert_eq!(inputs(&index), [1]);
        drop(lock);
        logs.update(&mut index);
        assert_eq!(inputs(&index), [1, 2]);
    }

    /// As `Plain`, but like Codex: open all the while, known by name, and put
    /// in another folder when done with.
    struct Held;

    impl Log for Held {
        const NAME: &'static str = "held";
        const VERSION: u32 = 1;
        type State = u32;
        const HELD_OPEN: bool = true;

        fn is_log(path: &Path) -> bool {
            Plain::is_log(path)
        }

        fn key(path: &Path) -> String {
            path.file_name().unwrap().to_string_lossy().into_owned()
        }

        fn read_line(line: &[u8], page: &mut Page<u32>) {
            Plain::read_line(line, page);
        }
    }

    /// Nobody says a word, and no time passes.
    #[test]
    fn a_kind_that_is_held_open_is_asked_after_on_every_pass() {
        let logs = Folder::new();
        logs.write("a.jsonl", "100 0 1\n");
        logs.age("a.jsonl", 40);
        let folders = [(logs.0.clone(), 0)];
        let mut index = Index::<Held>::in_memory();
        index.heard.trust(&logs.0, true);
        index.update(&folders, 0, false);
        assert_eq!(index.records.len(), 0);
        let mut open = File::options()
            .append(true)
            .open(logs.path("a.jsonl"))
            .unwrap();
        for i in 2..5 {
            writeln!(open, "100 0 {i}").unwrap();
            assert_eq!(index.update(&folders, 0, false).read, 1);
        }
    }

    /// Numbers that are the same on every run.
    struct Dice(u64);

    impl Dice {
        fn roll(&mut self, sides: u64) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut n = self.0;
            n = (n ^ (n >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            n = (n ^ (n >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            (n ^ (n >> 31)) % sides
        }
    }

    /// Some account folders that all sorts of things happen to.
    struct World {
        dice: Dice,
        home: Folder,
        /// The folders logs are looked for in, in order.
        accounts: Vec<PathBuf>,
        logs: Vec<PathBuf>,
        /// Counts up, for names never used before and times all different.
        n: u64,
        /// Logs rewritten without a word to the index. Growing next, they would
        /// look as if that was all that happened to them: true of any two passes
        /// with both in between, so not what is in question here.
        settled: HashSet<PathBuf>,
        today: i64,
    }

    impl World {
        fn new(seed: u64) -> Self {
            let mut world = Self {
                dice: Dice(seed),
                home: Folder::new(),
                accounts: Vec::new(),
                logs: Vec::new(),
                n: 0,
                settled: HashSet::new(),
                today: 40,
            };
            world.open_account();
            for _ in 0..12 {
                world.start_log();
            }
            world
        }

        fn next(&mut self) -> u64 {
            self.n += 1;
            self.n
        }

        fn open_account(&mut self) -> PathBuf {
            let number = self.next();
            let account = self.home.path(&format!("account{number}"));
            fs::create_dir_all(account.join("p")).unwrap();
            let at = self.dice.roll(self.accounts.len() as u64 + 1) as usize;
            self.accounts.insert(at, account.clone());
            account
        }

        /// A message is the same wherever it is copied to; one in five has no id.
        fn line(&mut self) -> String {
            let id = self.dice.roll(400);
            let day = id % 45;
            let id = if self.dice.roll(5) == 0 { 0 } else { id + 1 };
            format!("{} {id:03} {:04}\n", day * 86_400 + 60, 1000 + day)
        }

        fn lines(&mut self) -> String {
            (0..=self.dice.roll(4)).map(|_| self.line()).collect()
        }

        /// Last written to `days` ago, at a time no other log has.
        fn stamp(&mut self, log: &Path, days: u64) {
            let file = File::options().write(true).open(log).unwrap();
            let ago = Duration::from_secs(days * 86_400 + 3_600);
            let then = SystemTime::now() - ago + Duration::from_millis(self.next() * 20);
            file.set_modified(then).unwrap();
        }

        fn some_log(&mut self) -> Option<PathBuf> {
            let i = self.dice.roll(self.logs.len().max(1) as u64) as usize;
            self.logs.get(i).cloned()
        }

        fn some_account(&mut self) -> PathBuf {
            let i = self.dice.roll(self.accounts.len() as u64) as usize;
            self.accounts[i].clone()
        }

        fn start_log(&mut self) -> Vec<PathBuf> {
            let folder = format!("p{}", self.dice.roll(4));
            let folder = self.some_account().join(folder);
            let new = !folder.exists();
            fs::create_dir_all(&folder).unwrap();
            let log = folder.join(format!("{}.jsonl", self.next()));
            let body = self.lines();
            fs::write(&log, body).unwrap();
            let days = [0, 0, 3, 20, 29, 45][self.dice.roll(6) as usize];
            self.stamp(&log, days);
            self.logs.push(log.clone());
            let mut said = vec![log];
            said.extend(new.then_some(folder));
            said
        }

        fn moved(&mut self, from: &Path, to: &Path) {
            for log in &mut self.logs {
                if let Ok(rest) = log.strip_prefix(from) {
                    let whole = rest.as_os_str().is_empty();
                    *log = if whole { to.into() } else { to.join(rest) };
                }
            }
        }

        /// Let something happen, and say what the watcher would name. `told` is
        /// whether it will get to.
        fn happen(&mut self, told: bool) -> Vec<PathBuf> {
            let what = self.dice.roll(20);
            let Some(log) = self.some_log() else {
                return self.start_log();
            };
            let settled = self.settled.contains(&log);
            match what {
                0..=5 if !settled => {
                    let more = self.lines();
                    let mut file = File::options().append(true).open(&log).unwrap();
                    file.write_all(more.as_bytes()).unwrap();
                    drop(file);
                    self.stamp(&log, 0);
                    vec![log]
                }
                // Cut short, or as long as before and different.
                6..=9 if !settled => {
                    let body = fs::read_to_string(&log).unwrap();
                    let mut lines: Vec<_> = body.lines().map(|l| format!("{l}\n")).collect();
                    if what < 8 {
                        lines.pop();
                    } else if let Some(line) = lines.last_mut() {
                        let day = line.split(' ').next().unwrap().to_string();
                        *line = format!("{day} 000 {}\n", 2000 + self.dice.roll(7000));
                    }
                    fs::write(&log, lines.concat()).unwrap();
                    let days = self.dice.roll(2) * 6;
                    self.stamp(&log, days);
                    if !told {
                        self.settled.insert(log.clone());
                    }
                    vec![log]
                }
                10 => {
                    let to = log.with_file_name(format!("{}.jsonl", self.next()));
                    fs::rename(&log, &to).unwrap();
                    self.moved(&log, &to);
                    vec![log, to]
                }
                11 => {
                    fs::remove_file(&log).unwrap();
                    self.logs.retain(|other| *other != log);
                    vec![log]
                }
                // The folder it is in, to another account or just another name.
                12 | 13 => {
                    let from = log.parent().unwrap().to_path_buf();
                    let to = self.some_account().join(format!("q{}", self.next()));
                    fs::rename(&from, &to).unwrap();
                    self.moved(&from, &to);
                    vec![from, to]
                }
                14 => {
                    let folder = log.parent().unwrap().to_path_buf();
                    let (gone, left) = self.logs.drain(..).partition(|l| l.starts_with(&folder));
                    self.logs = left;
                    fs::remove_dir_all(&folder).unwrap();
                    let mut said: Vec<_> = gone;
                    said.push(folder);
                    said
                }
                15 => {
                    self.today += 1;
                    Vec::new()
                }
                16 if self.accounts.len() < 3 => {
                    self.open_account();
                    self.start_log()
                }
                17 if self.accounts.len() > 1 => {
                    let account = self.some_account();
                    self.accounts.retain(|other| *other != account);
                    self.logs.retain(|log| !log.starts_with(&account));
                    Vec::new()
                }
                _ => self.start_log(),
            }
        }

        fn calendar(&self) -> Calendar {
            let first = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
            Calendar::ending(first + chrono::Duration::days(self.today), |day| {
                (day - first).num_days() * 86_400
            })
        }

        fn folders(&self) -> Vec<super::Folder> {
            self.accounts.iter().cloned().zip(0..).collect()
        }

        /// What `index` makes of it all, after a pass of its own or, for the
        /// way it used to be, after looking at every log and adding up afresh.
        fn totals<L: Log>(&self, index: &mut Index<L>, as_before: bool) -> String {
            let calendar = self.calendar();
            let names: Vec<_> = (0..self.accounts.len()).map(|i| i.to_string()).collect();
            let history = if as_before {
                let files = self
                    .folders()
                    .iter()
                    .flat_map(|(folder, root)| places::<L>(WalkDir::new(folder), *root))
                    .filter_map(LogFile::stat)
                    .collect();
                index.scan(files, calendar.start());
                value::add_up(Provider::Claude, index.records(), &names, &calendar)
            } else {
                index.update(&self.folders(), calendar.start(), false);
                index.history(Provider::Claude, names, calendar)
            };
            serde_json::to_string(&history).unwrap()
        }
    }

    /// The whole point: whatever happens to the logs, the numbers are those of
    /// looking at every one of them every time. If the watcher lost something
    /// without saying so, then as of the next full pass; otherwise always.
    #[test]
    fn quick_passes_come_to_the_same_as_looking_at_everything() {
        let (mut quick, mut full, mut behind_for_a_while) = (0, 0, 0);
        for seed in 0..8 {
            let mut world = World::new(seed);
            let mut index = Index::<Plain>::in_memory();
            let mut before = Index::<Plain>::in_memory();
            let heard = index.heard;
            let mut behind = false;
            for round in 0..60 {
                for _ in 0..=world.dice.roll(2) {
                    let luck = world.dice.roll(20);
                    let told = luck > 1;
                    let said = world.happen(told);
                    match luck {
                        // Lost, and it doesn't know.
                        0 => behind = true,
                        // Lost, and it says so.
                        1 => heard.note(&Ok(Change::new(EventKind::Other).set_flag(Flag::Rescan))),
                        _ => said.into_iter().for_each(|path| heard.look_at(path)),
                    }
                }
                // Now and then a folder has no watch for a while.
                for account in &world.accounts {
                    if world.dice.roll(30) == 0 {
                        heard.forget(account);
                    } else if !heard.is_watched(account) && world.dice.roll(2) == 0 {
                        heard.trust(account, true);
                        heard.look_at(account.clone());
                    }
                }
                if world.dice.roll(12) == 0 {
                    wait_for_full(&mut index);
                }
                let last = index.full_at;
                let ours = world.totals(&mut index, false);
                if index.full_at != last || index.full_at.is_none() {
                    world.settled.clear();
                    behind = false;
                    full += 1;
                } else if !behind {
                    quick += 1;
                }
                let expected = world.totals(&mut before, true);
                if behind {
                    behind_for_a_while += u32::from(ours != expected);
                    continue;
                }
                assert_eq!(ours, expected, "seed {seed}, round {round}");
                assert_eq!(index.records.len(), before.records.len());
            }
        }
        // Not much of a test if it was always one or the other.
        assert!(quick > 100, "{quick} quick passes");
        assert!(full > 60, "{full} full ones");
        assert!(behind_for_a_while > 0, "losing something never mattered");
    }

    /// And for the kind that is held open always, with nothing ever said.
    #[test]
    fn a_kind_that_is_held_open_is_never_behind() {
        for seed in 100..104 {
            let mut world = World::new(seed);
            let mut index = Index::<Held>::in_memory();
            let mut before = Index::<Held>::in_memory();
            for round in 0..50 {
                for _ in 0..=world.dice.roll(2) {
                    world.happen(true);
                }
                let ours = world.totals(&mut index, false);
                let expected = world.totals(&mut before, true);
                assert_eq!(ours, expected, "seed {seed}, round {round}");
            }
        }
    }

    #[test]
    fn a_saved_index_picks_up_where_it_left_off() {
        let logs = Folder::new();
        logs.write("a", "100 18446744073709551615 1\n100 0 2\n");
        let mut index = Index::<Plain>::in_memory();
        index.scan(logs.files(), 0);
        let body = history_cache::encode(&index.records, 1).unwrap();

        let mut restored = Index::<Plain>::in_memory();
        restored.records = history_cache::decode(&body, 1).unwrap();
        assert_eq!(inputs(&restored), [1, 2]);
        assert_eq!(restored.records["a"].events, index.records["a"].events);
        // Nothing to read again, and carrying on works as if never stopped.
        assert_eq!(restored.scan(logs.files(), 0).unchanged, 1);
        logs.append("a", "100 18446744073709551615 1\n100 0 3\n");
        restored.scan(logs.files(), 0);
        assert_eq!(inputs(&restored), [1, 2, 3]);
    }

    #[test]
    fn ids_depend_on_where_the_parts_meet() {
        assert_eq!(id_of(&["msg", "req"]), id_of(&["msg", "req"]));
        assert_ne!(id_of(&["ab", "c"]), id_of(&["a", "bc"]));
        assert_ne!(id_of(&["", ""]), 0);
    }
}
