//! What the Codex CLI's session logs say was used, and what they last said about
//! its limits, for when the live endpoint can't be reached.

use crate::alerts::Provider;
use crate::history::{Folder, Index, Log, Page, Tokens};
use crate::models::{CodexUsage, Gauge, QuotaWindow};
use crate::util::{
    codex_window_meta, codex_window_meta_by_slot, human_until, json_count, json_text, unix_time,
};
use crate::value;
use memchr::memmem;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

static INDEX: Mutex<Index<Rollouts>> = Mutex::new(Index::new());

/// Tolerant of poisoning: one scan that panicked must not take Codex down for as
/// long as the app runs.
fn index() -> MutexGuard<'static, Index<Rollouts>> {
    INDEX.lock().unwrap_or_else(|error| error.into_inner())
}

pub fn clear_history_cache() -> std::io::Result<()> {
    index().clear()
}

pub fn save_history_cache() {
    index().save();
}

struct Rollouts;

/// What a session has said so far that later lines depend on.
#[derive(Clone, Default, Deserialize, Serialize)]
struct Session {
    model: Option<String>,
    /// The running total as of the last event that gave one.
    total: Counts,
    /// The main allowance's last rate-limit snapshot (`limit_id` "codex").
    rate_limits: Option<Value>,
    /// Every other allowance's last snapshot, keyed by its `limit_id`: the
    /// separately metered buckets such as Luna Reserve.
    additional_limits: BTreeMap<String, Value>,
    plan_type: Option<String>,
    last_ts: Option<i64>,
}

/// Tokens as Codex counts them, where `cached` and `written` are parts of
/// `input` and not on top of it.
#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
struct Counts {
    #[serde(rename = "input_tokens", default, deserialize_with = "json_count")]
    input: u64,
    #[serde(
        rename = "cached_input_tokens",
        default,
        deserialize_with = "json_count"
    )]
    cached: u64,
    #[serde(
        rename = "cache_write_input_tokens",
        default,
        deserialize_with = "json_count"
    )]
    written: u64,
    #[serde(rename = "output_tokens", default, deserialize_with = "json_count")]
    output: u64,
}

impl Counts {
    fn since(self, earlier: Self) -> Self {
        Self {
            input: self.input.saturating_sub(earlier.input),
            cached: self.cached.saturating_sub(earlier.cached),
            written: self.written.saturating_sub(earlier.written),
            output: self.output.saturating_sub(earlier.output),
        }
    }

    fn is_empty(self) -> bool {
        self == Self::default()
    }

    fn tokens(self) -> Tokens {
        let cache_read = self.cached.min(self.input);
        let cache_write = self.written.min(self.input - cache_read);
        Tokens {
            input: self.input - cache_read - cache_write,
            cache_write,
            cache_read,
            output: self.output,
            ..Default::default()
        }
    }
}

#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "type", default, deserialize_with = "json_text")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "json_text")]
    timestamp: Option<String>,
    payload: Option<Payload>,
}

#[derive(Deserialize)]
struct Payload {
    #[serde(rename = "type", default, deserialize_with = "json_text")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "json_text")]
    cwd: Option<String>,
    #[serde(default, deserialize_with = "json_text")]
    model: Option<String>,
    info: Option<Info>,
    rate_limits: Option<Value>,
}

#[derive(Deserialize)]
struct Info {
    #[serde(default)]
    total_token_usage: Option<Counts>,
    #[serde(default)]
    last_token_usage: Option<Counts>,
}

impl Log for Rollouts {
    const NAME: &'static str = "codex";
    /// 2: repeated `token_count` events are no longer counted twice.
    /// 3: records carry the session's working directory, for value per project.
    /// 4: the shared index of `history.rs`.
    const VERSION: u32 = 4;
    type State = Session;

    const HELD_OPEN: bool = true;

    fn is_log(path: &Path) -> bool {
        let name = path.file_name().and_then(|name| name.to_str());
        name.is_some_and(|name| name.starts_with("rollout-") && name.ends_with(".jsonl"))
    }

    /// Known by its name alone, which it keeps when it is archived.
    fn key(path: &Path) -> String {
        let name = path.file_name().unwrap_or_default();
        name.to_string_lossy().into_owned()
    }

    fn read_line(line: &[u8], page: &mut Page<Session>) {
        let named = |kind: &str| memmem::find(line, kind.as_bytes()).is_some();
        if !named("\"token_count\"") && !named("\"turn_context\"") && !named("\"session_meta\"") {
            return;
        }
        let Ok(Entry {
            kind,
            timestamp,
            payload: Some(payload),
        }) = serde_json::from_slice(line)
        else {
            return;
        };
        match (kind.as_deref(), payload.kind.as_deref()) {
            (Some("session_meta" | "turn_context"), _) => {
                page.cwd = payload.cwd.or(page.cwd.take());
                page.state.model = payload.model.or(page.state.model.take());
            }
            (_, Some("token_count")) => {
                let ts = timestamp.as_deref().and_then(unix_time);
                page.state.last_ts = ts.or(page.state.last_ts);
                if let Some(limits) = payload.rate_limits {
                    note_limits(&mut page.state, limits);
                }
                if let Some(used) = payload
                    .info
                    .and_then(|info| newly_used(&mut page.state, info))
                {
                    if let Some(ts) = ts {
                        let model = page
                            .state
                            .model
                            .clone()
                            .unwrap_or_else(|| "unknown".to_string());
                        page.add(ts, 0, &model, used.tokens());
                    }
                }
            }
            _ => {}
        }
    }
}

/// Each event reports one allowance, tagged by `limit_id`: "codex" is the main
/// limit, anything else a separate meter. Filing them apart is what stops a
/// bucket with no windows (the "premium" one) from overwriting the main limit's
/// gauges.
fn note_limits(session: &mut Session, limits: Value) {
    if let Some(plan) = limits["plan_type"].as_str() {
        session.plan_type = Some(plan.to_string());
    }
    match limits["limit_id"].as_str().filter(|id| *id != "codex") {
        Some(id) => {
            session.additional_limits.insert(id.to_string(), limits);
        }
        None => session.rate_limits = Some(limits),
    }
}

/// What an event adds to what the session had used before it, if anything.
fn newly_used(session: &mut Session, info: Info) -> Option<Counts> {
    let last = info.last_token_usage.unwrap_or_default();
    let total = info.total_token_usage.unwrap_or_default();
    if total.is_empty() {
        return Some(last).filter(|last| !last.is_empty());
    }
    let before = std::mem::replace(&mut session.total, total);
    // Codex sometimes logs the same usage twice: a second event with the running
    // total unchanged, still carrying the previous turn's `last_token_usage`. An
    // unchanged total means nothing new was used, so counting `last` again would
    // double it.
    if total == before {
        return None;
    }
    let used = if last.is_empty() {
        total.since(before)
    } else {
        last
    };
    Some(used).filter(|used| !used.is_empty())
}

fn folders(root: &Path) -> Vec<Folder> {
    ["sessions", "archived_sessions"]
        .map(|folder| (root.join(folder), 0))
        .to_vec()
}

/// `everything` looks at every log there is; see `Index::update`.
pub fn collect(everything: bool) -> CodexUsage {
    match crate::util::codex_home() {
        Some(root) => collect_from(&root, &mut index(), everything),
        None => CodexUsage::default(),
    }
}

fn collect_from(root: &Path, index: &mut Index<Rollouts>, everything: bool) -> CodexUsage {
    let calendar = value::Calendar::now();
    let stats = index.update(&folders(root), calendar.start(), everything);
    let mut history = index.history(Provider::Codex, Vec::new(), calendar);
    history.history_health = index.health(&stats);
    let mut usage = CodexUsage {
        history,
        ..Default::default()
    };

    // Only a month of logs is kept. Beyond that the tab still appears if the
    // live endpoint answers, which is decided in `collect_usage_sync`.
    let Some(latest) = index.records().max_by_key(|record| record.modified_ms) else {
        return usage;
    };
    usage.available = true;
    let session = &latest.state;
    usage.plan_type = session.plan_type.clone();
    usage.updated_at = session.last_ts;
    if let Some(limits) = &session.rate_limits {
        usage.quotas = quotas_from_limits(limits);
        usage.primary = gauge_for_group(&usage.quotas, "session");
        usage.secondary = gauge_for_group(&usage.quotas, "weekly");
        usage.credits = limits["credits"].as_f64();
    }
    for (limit_id, limits) in &session.additional_limits {
        let windows = log_windows(limits);
        if !windows.is_empty() {
            let name = limits["limit_name"].as_str().unwrap_or("");
            usage.quotas.extend(crate::util::codex_additional_quotas(
                name, limit_id, windows,
            ));
        }
    }
    usage
}

fn gauge_from(window: &Value) -> Option<Gauge> {
    let used_percent = window["used_percent"].as_f64()?;
    let resets_at = window["resets_at"].as_i64();
    Some(Gauge {
        used_percent,
        window_minutes: window["window_minutes"].as_i64().unwrap_or(0),
        resets_at,
        resets_in: resets_at.map(human_until),
    })
}

/// The window gauges inside one logged rate-limit block, keyed by slot.
fn log_windows(limits: &Value) -> Vec<(String, Gauge)> {
    let Some(entries) = limits.as_object() else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|(slot, node)| Some((slot.clone(), gauge_from(node)?)))
        .collect()
}

/// The `rate_limits` block a session log carries, turned into named windows.
/// Same duration-first naming as the live endpoint, so an offline tab labels
/// the bars exactly as an online one does.
fn quotas_from_limits(limits: &Value) -> Vec<QuotaWindow> {
    let mut quotas = Vec::new();
    let mut used_ids = HashSet::new();
    for (slot, gauge) in log_windows(limits) {
        let (mut id, label, group) = codex_window_meta(gauge.window_minutes)
            .unwrap_or_else(|| codex_window_meta_by_slot(&slot));
        if !used_ids.insert(id.clone()) {
            id = format!("{id}:{slot}");
            used_ids.insert(id.clone());
        }
        quotas.push(QuotaWindow {
            id,
            label,
            kind: slot,
            group: group.to_string(),
            gauge,
            ..Default::default()
        });
    }
    quotas
}

fn gauge_for_group(quotas: &[QuotaWindow], group: &str) -> Option<Gauge> {
    quotas
        .iter()
        .find(|quota| quota.group == group)
        .map(|quota| quota.gauge.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::{copy_fixture_dated, days_ago_utc};
    use std::fs;
    use std::path::PathBuf;

    const FIXTURE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/codex_token_count.jsonl"
    );

    /// A stand-in for `~/.codex`, gone when the test is.
    struct Home(PathBuf);

    impl Home {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("ai-usage-codex-{}", uuid::Uuid::new_v4())))
        }

        fn log(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            path
        }

        fn collect(&self) -> CodexUsage {
            collect_from(&self.0, &mut Index::in_memory(), false)
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// One `token_count` line from today, with these `info` and `rate_limits`.
    fn event(info: &str, limits: &str) -> String {
        let day = days_ago_utc(0);
        format!(
            r#"{{"timestamp":"{day}T00:00:00Z","type":"event_msg","payload":{{"type":"token_count","info":{info},"rate_limits":{limits}}}}}"#
        ) + "\n"
    }

    fn used(total: u64, last: u64) -> String {
        event(
            &format!(
                r#"{{"total_token_usage":{{"input_tokens":{total}}},"last_token_usage":{{"input_tokens":{last}}}}}"#
            ),
            "null",
        )
    }

    #[test]
    fn events_count_on_their_own_day_and_cached_input_once() {
        let home = Home::new();
        // The fixture's two events must land on two different days inside the
        // month. The dated folder is only realism: the scanner walks `sessions`
        // whatever the layout underneath.
        let day = days_ago_utc(3).replace('-', "/");
        copy_fixture_dated(
            Path::new(FIXTURE),
            &home.log(&format!("sessions/{day}/rollout-fixture.jsonl")),
            &[("2026-07-14", 3), ("2026-07-15", 2)],
        );
        let usage = home.collect();
        let month = &usage.history.month;
        assert_eq!(month.tokens, 1_800);
        assert_eq!(month.kinds.input.tokens, 600);
        assert_eq!(month.kinds.cache_read.tokens, 900);
        assert_eq!(month.kinds.output.tokens, 300);
        assert_eq!(month.models[0].model, "gpt-5.5");
        assert_eq!(month.projects[0].name, "fixture");
        assert!(month.accounts.iter().all(|account| account.id.is_empty()));
        assert_eq!(usage.history.history_health.files_scanned, 1);
        let days: Vec<_> = usage
            .history
            .daily
            .iter()
            .filter(|day| day.tokens > 0)
            .collect();
        assert_eq!(days.len(), 2);
        assert_eq!(usage.plan_type.as_deref(), Some("pro"));
        assert_eq!(usage.primary.unwrap().used_percent, 11.0);
    }

    /// OpenAI counts what it writes to a cache as part of the input too.
    #[test]
    fn cache_writes_are_a_part_of_input() {
        let counts = Counts {
            input: 1_000,
            cached: 600,
            written: 150,
            output: 20,
        };
        let tokens = counts.tokens();
        assert_eq!(
            (tokens.input, tokens.cache_read, tokens.cache_write),
            (250, 600, 150)
        );
        assert_eq!(tokens.total(), 1_020);
        // Parts that add up to more than the whole are cut down to it.
        let odd = Counts {
            input: 100,
            cached: 80,
            written: 50,
            output: 0,
        }
        .tokens();
        assert_eq!(odd.total(), 100);
    }

    /// The offline path names its windows by duration too, so the tab reads
    /// the same whether or not the live endpoint answered.
    #[test]
    fn log_rate_limits_are_named_by_duration() {
        let limits = serde_json::json!({
            "primary": {"used_percent": 10.0, "window_minutes": 300, "resets_at": 1_784_077_200i64},
            "secondary": {"used_percent": 20.0, "window_minutes": 10_080, "resets_at": 1_784_592_000i64},
            "plan_type": "pro",
        });
        let quotas = quotas_from_limits(&limits);
        assert_eq!(quotas.len(), 2, "plan_type is not a window");
        assert_eq!(
            gauge_for_group(&quotas, "session").unwrap().used_percent,
            10.0
        );
        assert_eq!(
            gauge_for_group(&quotas, "weekly").unwrap().used_percent,
            20.0
        );

        // 5h limit off: the weekly window sits in the primary slot alone.
        let limits = serde_json::json!({
            "primary": {"used_percent": 61.0, "window_minutes": 10_080, "resets_at": 1_784_592_000i64},
        });
        let quotas = quotas_from_limits(&limits);
        assert_eq!(quotas.len(), 1);
        assert_eq!(quotas[0].label, "Weekly");
        assert!(gauge_for_group(&quotas, "session").is_none());
    }

    /// Each logged event reports one allowance, tagged by `limit_id`. The main
    /// "codex" limit must survive a later event for another bucket (the
    /// "premium" one arrives with no windows at all and used to blank the
    /// offline gauges), and a reserve bucket must come out as its own window.
    #[test]
    fn limit_buckets_are_kept_apart_in_the_logs() {
        let home = Home::new();
        // Shapes as they appear in real session logs.
        let body = [
            r#"{"limit_id":"codex","limit_name":null,"primary":{"used_percent":100.0,"window_minutes":300,"resets_at":1790415395},"secondary":{"used_percent":69.0,"window_minutes":10080,"resets_at":1790454283},"credits":{"has_credits":false,"unlimited":false,"balance":"0"},"plan_type":"plus"}"#,
            r#"{"limit_id":"premium","limit_name":null,"primary":null,"secondary":null,"credits":{"has_credits":false,"unlimited":false,"balance":"0"},"plan_type":null}"#,
            r#"{"limit_id":"codex_reserve","limit_name":"Luna Reserve","primary":{"used_percent":20.0,"window_minutes":10080,"resets_at":1790454283},"secondary":null,"plan_type":"plus"}"#,
        ]
        .map(|limits| event("null", limits))
        .concat();
        fs::write(home.log("sessions/rollout-buckets.jsonl"), body).unwrap();

        let usage = home.collect();
        assert!(usage.available);
        assert_eq!(usage.plan_type.as_deref(), Some("plus"));
        assert_eq!(usage.primary.as_ref().unwrap().used_percent, 100.0);
        assert_eq!(usage.secondary.as_ref().unwrap().used_percent, 69.0);
        let reserve: Vec<_> = usage
            .quotas
            .iter()
            .filter(|q| q.group == "reserve")
            .collect();
        assert_eq!(reserve.len(), 1);
        assert_eq!(reserve[0].label, "Luna Reserve");
        assert_eq!(reserve[0].gauge.used_percent, 20.0);
        // The window-less premium bucket adds nothing.
        assert_eq!(usage.quotas.len(), 3);
    }

    /// Codex sometimes logs a token_count a second time with the running total
    /// unchanged, still carrying the previous turn's `last_token_usage`: 70
    /// times in one real month of logs. Counting it would double that turn. The
    /// repeat has to be caught whether it lands in the same read as the original
    /// or in a later one, and across an event in between that only has limits.
    #[test]
    fn a_repeated_token_count_is_not_counted_twice() {
        let home = Home::new();
        let path = home.log("sessions/rollout-repeat.jsonl");
        let mut body = used(100, 100)
            + &used(100, 100)
            + &event("null", "{}")
            + &used(100, 100)
            + &used(150, 50);
        fs::write(&path, &body).unwrap();
        let mut index = Index::in_memory();
        assert_eq!(
            collect_from(&home.0, &mut index, false)
                .history
                .month
                .tokens,
            150
        );

        body += &used(150, 50);
        fs::write(&path, &body).unwrap();
        assert_eq!(
            collect_from(&home.0, &mut index, false)
                .history
                .month
                .tokens,
            150
        );
        body += &used(175, 25);
        fs::write(&path, &body).unwrap();
        assert_eq!(
            collect_from(&home.0, &mut index, false)
                .history
                .month
                .tokens,
            175
        );
    }

    /// Without `last_token_usage` the difference between two totals says it.
    #[test]
    fn a_turn_without_its_own_count_is_the_change_in_the_total() {
        let home = Home::new();
        let total = |n: u64| {
            event(
                &format!(r#"{{"total_token_usage":{{"input_tokens":{n}}}}}"#),
                "null",
            )
        };
        fs::write(
            home.log("sessions/rollout-a.jsonl"),
            total(100) + &total(100) + &total(140),
        )
        .unwrap();
        assert_eq!(home.collect().history.month.tokens, 140);
    }

    #[test]
    fn a_session_keeps_its_record_when_it_is_archived() {
        let home = Home::new();
        fs::write(home.log("sessions/rollout-one.jsonl"), used(100, 100)).unwrap();
        fs::write(home.log("sessions/notes.jsonl"), used(9, 9)).unwrap();
        let mut index = Index::in_memory();
        assert_eq!(
            collect_from(&home.0, &mut index, false)
                .history
                .month
                .tokens,
            100
        );

        let archived = home.log("archived_sessions/rollout-one.jsonl");
        fs::rename(home.0.join("sessions/rollout-one.jsonl"), archived).unwrap();
        fs::write(home.log("sessions/rollout-two.jsonl"), used(5, 5)).unwrap();
        let usage = collect_from(&home.0, &mut index, false);
        assert_eq!(usage.history.month.tokens, 105);
        assert_eq!(usage.history.history_health.files_cached, 1);
        assert_eq!(usage.history.history_health.files_scanned, 1);
    }

    #[test]
    fn no_codex_is_nothing_to_show() {
        assert!(!Home::new().collect().available);
    }
}
