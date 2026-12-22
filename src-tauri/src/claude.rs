//! What Claude Code's session logs say was used, across every account folder.

use crate::alerts::Provider;
use crate::history::{id_of, Index, Log, LogFile, Page, Tokens};
use crate::models::ClaudeUsage;
use crate::util::{json_count, json_text, unix_time};
use crate::{accounts, pricing, value};
use memchr::memmem;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use walkdir::WalkDir;

static INDEX: Mutex<Index<Sessions>> = Mutex::new(Index::new());

/// Tolerant of poisoning: one scan that panicked must not take the history down
/// for as long as the app runs.
fn index() -> MutexGuard<'static, Index<Sessions>> {
    INDEX.lock().unwrap_or_else(|error| error.into_inner())
}

pub fn clear_history_cache() -> std::io::Result<()> {
    index().clear()
}

pub fn save_history_cache() {
    index().save();
}

struct Sessions;

impl Log for Sessions {
    const NAME: &'static str = "claude";
    /// 2: records carry the session's working directory, for value per project.
    /// 3: the shared index of `history.rs`, with hour-long cache writes apart.
    const VERSION: u32 = 3;
    type State = ();

    fn read_line(line: &[u8], page: &mut Page<()>) {
        // Most of a log is what was said and what tools returned. Text that
        // merely mentions usage has its quotes escaped, so this doesn't stop
        // for it.
        if memmem::find(line, b"\"usage\"").is_none() {
            return;
        }
        let Ok(entry) = serde_json::from_slice::<Entry>(line) else {
            return;
        };
        if page.cwd.is_none() {
            page.cwd = entry.cwd;
        }
        if entry.kind.as_deref() != Some("assistant") {
            return;
        }
        let Some(message) = entry.message else { return };
        let (Some(usage), Some(model)) = (message.usage, message.model) else {
            return;
        };
        let Some(ts) = entry.timestamp.as_deref().and_then(unix_time) else {
            return;
        };
        // Written by Claude Code itself, for errors and interruptions.
        if model.is_empty() || model == "<synthetic>" {
            return;
        }
        let model = if usage.speed.as_deref() == Some("fast") {
            pricing::fast_id(&model)
        } else {
            model
        };
        // One reply is logged once per part of it, each time with the usage of
        // the whole, and again in full wherever the session is resumed.
        let id = match (
            message.id.unwrap_or_default(),
            entry.request_id.unwrap_or_default(),
        ) {
            (id, request) if id.is_empty() && request.is_empty() => 0,
            (id, request) => id_of(&[&id, &request]),
        };
        let long = usage
            .cache_creation
            .map_or(0, |written| written.hour)
            .min(usage.cache_write);
        page.add(
            ts,
            id,
            &model,
            Tokens {
                input: usage.input,
                cache_write: usage.cache_write - long,
                cache_write_long: long,
                cache_read: usage.cache_read,
                output: usage.output,
            },
        );
    }
}

#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "type", default, deserialize_with = "json_text")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "json_text")]
    timestamp: Option<String>,
    #[serde(default, deserialize_with = "json_text")]
    cwd: Option<String>,
    #[serde(rename = "requestId", default, deserialize_with = "json_text")]
    request_id: Option<String>,
    message: Option<Message>,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default, deserialize_with = "json_text")]
    id: Option<String>,
    #[serde(default, deserialize_with = "json_text")]
    model: Option<String>,
    usage: Option<Used>,
}

#[derive(Deserialize)]
struct Used {
    #[serde(rename = "input_tokens", default, deserialize_with = "json_count")]
    input: u64,
    #[serde(rename = "output_tokens", default, deserialize_with = "json_count")]
    output: u64,
    /// All of them, however long they last.
    #[serde(
        rename = "cache_creation_input_tokens",
        default,
        deserialize_with = "json_count"
    )]
    cache_write: u64,
    #[serde(
        rename = "cache_read_input_tokens",
        default,
        deserialize_with = "json_count"
    )]
    cache_read: u64,
    cache_creation: Option<Written>,
    #[serde(default, deserialize_with = "json_text")]
    speed: Option<String>,
}

#[derive(Deserialize)]
struct Written {
    #[serde(
        rename = "ephemeral_1h_input_tokens",
        default,
        deserialize_with = "json_count"
    )]
    hour: u64,
}

/// Every log under the `projects` folder of each of `roots`, however deep:
/// subagents write theirs in folders of their own.
fn logs(roots: &[PathBuf]) -> Vec<LogFile> {
    let mut files = Vec::new();
    for (root, dir) in roots.iter().enumerate() {
        for entry in WalkDir::new(dir.join("projects"))
            .into_iter()
            .filter_map(Result::ok)
        {
            if entry
                .path()
                .extension()
                .is_some_and(|extension| extension == "jsonl")
            {
                let path = entry.into_path();
                let key = path.to_string_lossy().to_ascii_lowercase();
                files.extend(LogFile::stat(path, key, root));
            }
        }
    }
    files
}

pub fn collect() -> ClaudeUsage {
    collect_from(&accounts::account_dirs(), &mut index())
}

fn collect_from(roots: &[PathBuf], index: &mut Index<Sessions>) -> ClaudeUsage {
    let calendar = value::Calendar::now();
    let stats = index.scan(logs(roots), calendar.start());
    let ids: Vec<_> = roots.iter().map(|dir| accounts::id_of(dir)).collect();
    let mut history = value::add_up(Provider::Claude, index.records(), &ids, &calendar);
    history.history_health = index.health(&stats);
    ClaudeUsage {
        available: history.month.tokens > 0,
        history,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::{copy_fixture_dated, days_ago_utc};
    use std::fs;
    use std::path::Path;

    /// A stand-in for some account folders, gone when the test is.
    struct Home(PathBuf);

    impl Home {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("ai-usage-claude-{}", uuid::Uuid::new_v4())))
        }

        fn log(&self, account: &str, name: &str) -> PathBuf {
            let path = self.0.join(account).join("projects").join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            path
        }

        fn collect(&self, accounts: &[&str]) -> ClaudeUsage {
            let roots: Vec<_> = accounts.iter().map(|name| self.0.join(name)).collect();
            collect_from(&roots, &mut Index::in_memory())
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn reply(id: &str, usage: &str) -> String {
        let day = days_ago_utc(0);
        format!(
            r#"{{"type":"assistant","timestamp":"{day}T00:00:01Z","cwd":"C:\\code\\app","requestId":"req","message":{{"id":"{id}","model":"claude-opus-5-5","usage":{usage}}}}}"#
        ) + "\n"
    }

    #[test]
    fn a_log_is_read_with_its_kinds_of_tokens_apart() {
        let home = Home::new();
        // Re-dated on the way in: only the last thirty days are counted, so the
        // fixture's own date has to stay among them.
        copy_fixture_dated(
            Path::new(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/claude_assistant.jsonl"
            )),
            &home.log(".claude", "session/subagents/fixture.jsonl"),
            &[("2026-07-15", 1)],
        );
        let usage = home.collect(&[".claude"]);
        assert!(usage.available);
        assert_eq!(usage.history.month.tokens, 1_000);
        assert_eq!(usage.history.month.kinds.cache_write.tokens, 200);
        assert_eq!(usage.history.month.kinds.cache_read.tokens, 300);
        assert_eq!(usage.history.history_health.files_scanned, 1);
    }

    /// Claude Code keeps most of what it caches for an hour, at 1.6 times what
    /// five minutes costs.
    #[test]
    fn cache_writes_are_priced_by_how_long_they_last() {
        let home = Home::new();
        let used = r#"{"cache_creation_input_tokens":1000000,"cache_creation":{"ephemeral_5m_input_tokens":250000,"ephemeral_1h_input_tokens":750000}}"#;
        fs::write(home.log(".claude", "a.jsonl"), reply("one", used)).unwrap();
        let usage = home.collect(&[".claude"]);
        let wrote = usage.history.month.kinds.cache_write;
        assert_eq!(wrote.tokens, 1_000_000);
        assert!((wrote.cost - (0.25 * 5.0 + 0.75 * 8.0)).abs() < 1e-9);
    }

    /// One reply is logged once per part of it, and the whole session again when
    /// it is resumed, sometimes from another account's folder.
    #[test]
    fn a_reply_counts_once_and_under_the_account_it_was_made_with() {
        let home = Home::new();
        let used = r#"{"input_tokens":10,"output_tokens":5}"#;
        let twice = reply("one", used) + &reply("one", used);
        let first = home.log(".claude", "a.jsonl");
        fs::write(&first, &twice).unwrap();
        let earlier = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(first)
            .unwrap()
            .set_modified(earlier)
            .unwrap();
        fs::write(
            home.log(".claude-work", "b.jsonl"),
            twice + &reply("two", used),
        )
        .unwrap();
        let usage = home.collect(&[".claude", ".claude-work"]);
        assert_eq!(usage.history.month.tokens, 30);
        let split: Vec<_> = usage
            .history
            .month
            .accounts
            .iter()
            .map(|a| (a.id.as_str(), a.tokens))
            .collect();
        let id = |name: &str| accounts::id_of(&home.0.join(name));
        assert_eq!(split, [(&*id(".claude"), 15), (&*id(".claude-work"), 15)]);
        assert_eq!(usage.history.month.projects[0].name, "app");
    }

    #[test]
    fn fast_replies_are_a_model_of_their_own() {
        let home = Home::new();
        let body = reply("one", r#"{"output_tokens":1000000,"speed":"standard"}"#)
            + &reply("two", r#"{"output_tokens":1000000,"speed":"fast"}"#);
        fs::write(home.log(".claude", "a.jsonl"), body).unwrap();
        let models = home.collect(&[".claude"]).history.month.models;
        let costs: Vec<_> = models.iter().map(|m| (m.model.as_str(), m.cost)).collect();
        assert_eq!(
            costs,
            [("claude-opus-5-5-fast", 40.0), ("claude-opus-5-5", 20.0)]
        );
    }

    /// The format is Claude Code's own and changes without notice. A line that
    /// makes no sense costs that line, never the ones after it.
    #[test]
    fn odd_lines_are_passed_over() {
        let home = Home::new();
        let mut body = b"not json, \"usage\"\n\xff\xfe \"usage\"\n".to_vec();
        for line in [
            r#"{"type":"assistant","message":"usage","usage":{}}"#,
            r#"{"type":"user","message":{"usage":{"input_tokens":7}},"timestamp":"2026-07-15T00:00:01Z"}"#,
            r#"{"type":"assistant","message":{"model":"claude-opus-5-5","usage":{"input_tokens":7}},"timestamp":5}"#,
        ] {
            body.extend(line.bytes().chain(*b"\n"));
        }
        body.extend(
            reply(
                "one",
                r#"{"input_tokens":null,"output_tokens":5,"speed":3}"#,
            )
            .bytes(),
        );
        fs::write(home.log(".claude", "a.jsonl"), body).unwrap();
        assert_eq!(home.collect(&[".claude"]).history.month.tokens, 5);
    }

    #[test]
    fn nothing_to_read_is_nothing_to_show() {
        let usage = Home::new().collect(&[".claude"]);
        assert!(!usage.available);
        assert_eq!(usage.history.daily.len(), 30);
    }
}
