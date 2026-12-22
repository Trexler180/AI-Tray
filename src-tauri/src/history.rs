//! What the CLIs' own logs say was used, kept as an index of small events.
//!
//! Claude Code and Codex append a line of JSON for everything that happens, so
//! their logs run to gigabytes while the part that matters here is a few numbers
//! per message. Each file is read once, its numbers stay in memory, and from
//! then on only what was added to it is read. `claude.rs` and `codex.rs` say
//! which files there are and what a line means; `value.rs` adds it all up.
//!
//! The index is saved as well, so that a restart doesn't read everything again.
//! That is all the saved copy is for: an old one only costs reading what was
//! logged since, so it is written now and then rather than after every message.

use crate::history_cache;
use crate::models::{DataHealth, DataSource};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// A file untouched for longer than this holds nothing inside the month that is
/// shown. A day of slack covers something logged just before its last write.
const MAX_FILE_AGE: Duration = Duration::from_secs(31 * 86_400);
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
    /// `key` is what the index knows the file by. Nothing comes back for a file
    /// that is gone, or too old to matter.
    ///
    /// The size and time are asked of the file itself, not taken from the folder
    /// listing it was found in. Windows only brings a listing up to date when a
    /// file is closed or asked about, and Codex keeps its log open for as long
    /// as the session runs, so going by the listing misses everything so far.
    pub fn stat(path: PathBuf, key: String, root: usize) -> Option<Self> {
        let metadata = fs::metadata(&path).ok()?;
        let modified = metadata.modified().ok()?;
        if !metadata.is_file() || modified < SystemTime::now() - MAX_FILE_AGE {
            return None;
        }
        let modified_ms = modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        Some(Self {
            path,
            key,
            root,
            size: metadata.len(),
            modified_ms,
        })
    }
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
        }
    }

    #[cfg(test)]
    pub fn in_memory() -> Self {
        Self {
            loaded: true,
            kept: false,
            ..Self::new()
        }
    }

    pub fn records(&self) -> impl Iterator<Item = &Record<L::State>> {
        self.records.values()
    }

    /// Bring the index in line with `files`, which is everything there is, and
    /// drop what happened before `since`.
    pub fn scan(&mut self, files: Vec<LogFile>, since: i64) -> Stats {
        self.load();
        let mut stats = Stats::default();
        let mut here = HashSet::with_capacity(files.len());
        let mut jobs = Vec::new();
        for file in files {
            here.insert(file.key.clone());
            match self.records.get_mut(&file.key) {
                Some(record)
                    if (record.size, record.modified_ms) == (file.size, file.modified_ms) =>
                {
                    record.root = file.root;
                    stats.unchanged += 1;
                }
                // Longer than it was, so only the end is new. The same length at
                // another time means it was rewritten.
                Some(record) if file.size > record.size && file.size >= record.offset => {
                    jobs.push(Job::rest(file, record));
                }
                _ => jobs.push(Job::whole(file)),
            }
        }
        let known = self.records.len();
        self.records.retain(|key, _| here.contains(key));
        self.changed |= self.records.len() != known;

        let asked = jobs.len() as u64;
        for job in read_all::<L>(jobs) {
            stats.read += 1;
            self.unsaved += job.bytes;
            self.merge(job);
        }
        // Whatever couldn't be read keeps its record, and is tried again next
        // time because its size and time still don't match.
        stats.failed = asked - stats.read;

        for record in self.records.values_mut() {
            let before = record.events.len();
            record.events.retain(|event| event.ts >= since);
            self.changed |= record.events.len() != before;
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
        events.extend(page.events);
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
    use std::io::Write;
    use std::path::Path;

    /// A log of `ts id input` lines, remembering how many it has read.
    struct Plain;

    impl Log for Plain {
        const NAME: &'static str = "plain";
        const VERSION: u32 = 1;
        type State = u32;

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
                .filter_map(|path| LogFile::stat(path.clone(), key(&path), 0))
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
