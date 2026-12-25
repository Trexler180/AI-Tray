//! One round of collecting: two local log scans and three network sources, put
//! together into the snapshot everything is drawn from.
//!
//! The logs are usually read in about a tenth of a second, but a provider can
//! take half a minute not to answer. So can the logs, the first time each file is
//! opened and scanned for viruses. So a round shows what it has as it goes, over
//! what was already on show. Such a snapshot is marked `partial` and is only ever
//! looked at. Alerts, the recorded windows and the tray wait for the complete one
//! (see `AlertState::show_partial`).

use crate::alerts::AlertState;
use crate::live::{self, CodexLive};
use crate::models::{
    ClaudeAccountUsage, ClaudeUsage, CodexResets, CodexUsage, DataHealth, DataSource, History, Usage,
};
use crate::{claude, codex, resets};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// How long to wait for the other sources before showing one that landed. They
/// usually come in together, and one repaint is enough for the lot.
const SETTLE: Duration = Duration::from_millis(250);

/// What a round has brought back so far. `None` is a source still out.
#[derive(Clone, Default)]
pub(crate) struct Collected {
    pub codex_logs: Option<CodexUsage>,
    pub claude_logs: Option<ClaudeUsage>,
    pub codex_live: Option<(Option<CodexLive>, DataHealth)>,
    pub claude_live: Option<Vec<ClaudeAccountUsage>>,
    pub codex_resets: Option<Option<CodexResets>>,
    /// The accounts there are, for as long as `claude_live` is still out.
    pub claude_waiting: Vec<ClaudeAccountUsage>,
}

enum Landed {
    CodexLogs(CodexUsage),
    ClaudeLogs(ClaudeUsage),
    CodexLive((Option<CodexLive>, DataHealth)),
    ClaudeLive(Vec<ClaudeAccountUsage>),
    CodexResets(Option<CodexResets>),
}

impl Collected {
    fn take(&mut self, landed: Landed) {
        match landed {
            Landed::CodexLogs(value) => self.codex_logs = Some(value),
            Landed::ClaudeLogs(value) => self.claude_logs = Some(value),
            Landed::CodexLive(value) => self.codex_live = Some(value),
            Landed::ClaudeLive(value) => self.claude_live = Some(value),
            Landed::CodexResets(value) => self.codex_resets = Some(value),
        }
    }

    fn has_logs(&self) -> bool {
        self.codex_logs.is_some() && self.claude_logs.is_some()
    }

    fn has_answers(&self) -> bool {
        self.codex_live.is_some() && self.claude_live.is_some() && self.codex_resets.is_some()
    }

    fn is_complete(&self) -> bool {
        self.has_logs() && self.has_answers()
    }

    /// Everything as one snapshot. A source that is still out keeps what it has
    /// in `shown`, the snapshot on show now, down to its health: nothing is known
    /// to be wrong with it. With nothing on show it says it is loading.
    pub(crate) fn into_usage(self, shown: Option<&Usage>) -> Usage {
        let partial = !self.is_complete();
        let answered = self.has_answers();
        // Without live gauges Codex falls back on the ones in its logs, so until
        // those are read "no answer" is only half of one.
        let settled = self.codex_logs.is_some();
        let (codex_live, codex_health) = self
            .codex_live
            .filter(|(live, _)| live.is_some() || settled)
            .unwrap_or_else(|| match shown {
                Some(shown) => (gauges_on_show(&shown.codex), shown.codex.health.clone()),
                None => (None, DataHealth::loading()),
            });
        let mut codex = self.codex_logs.unwrap_or_else(|| match shown {
            Some(shown) => shown.codex.clone(),
            None => CodexUsage { history: History::loading(), ..Default::default() },
        });
        let mut claude = self.claude_logs.unwrap_or_else(|| ClaudeUsage {
            available: shown.is_some_and(|shown| shown.claude.available),
            history: shown.map_or_else(History::loading, |shown| shown.claude.history.clone()),
            ..Default::default()
        });
        let codex_resets = self
            .codex_resets
            .unwrap_or_else(|| shown.and_then(|shown| shown.codex.resets.clone()));
        let claude_accounts = self.claude_live.unwrap_or_else(|| {
            let on_show = shown.map_or(&[][..], |shown| &shown.claude.accounts);
            accounts_on_show(self.claude_waiting, on_show)
        });

        // Live gauges come straight from the official usage endpoints and
        // override the log-based estimates when reachable.
        codex.health = codex_health;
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
        } else if !codex.quotas.is_empty() && codex.health.source != DataSource::Loading {
            // There are numbers on show after all: the last ones the logs saw.
            codex.health.source = DataSource::LocalLogs;
        }
        // Reset credits come from a separate live endpoint. Having reachable
        // credit data also means a Codex session exists, so surface the tab even
        // if the log scan and usage call both came up empty.
        if codex_resets.as_ref().is_some_and(|r| r.available) {
            codex.available = true;
        }
        codex.resets = codex_resets;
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
            claude.accounts = claude_accounts;
        }

        Usage {
            codex,
            claude,
            // When the gauges are from, which is what this is read as. The ones
            // carried over are no newer for the logs having been read again.
            generated_at: if answered {
                chrono::Utc::now().timestamp()
            } else {
                shown.map_or(0, |shown| shown.generated_at)
            },
            partial,
            revision: 0,
            error: None,
        }
    }
}

fn gauges_on_show(codex: &CodexUsage) -> Option<CodexLive> {
    codex.live.then(|| CodexLive {
        plan_type: codex.plan_type.clone(),
        primary: codex.primary.clone(),
        secondary: codex.secondary.clone(),
        quotas: codex.quotas.clone(),
    })
}

/// The accounts there are now, each with what is on show for it. Who they are
/// comes from `waiting`, so one just renamed, added or removed is right already.
fn accounts_on_show(
    waiting: Vec<ClaudeAccountUsage>,
    on_show: &[ClaudeAccountUsage],
) -> Vec<ClaudeAccountUsage> {
    waiting
        .into_iter()
        .map(|account| match on_show.iter().find(|shown| shown.id == account.id) {
            Some(shown) => ClaudeAccountUsage {
                id: account.id,
                label: account.label,
                subscription_type: account.subscription_type,
                active: account.active,
                removable: account.removable,
                ..shown.clone()
            },
            None => account,
        })
        .collect()
}

type Source = Box<dyn FnOnce() -> Landed + Send>;

/// A source to run on its own thread. One that crashes counts as empty-handed.
fn source<T: Default + 'static>(
    collect: impl FnOnce() -> T + Send + 'static,
    landed: fn(T) -> Landed,
) -> Source {
    Box::new(move || landed(catch_unwind(AssertUnwindSafe(collect)).unwrap_or_default()))
}

/// Run every source at once and return when all are in. Until then `show` is
/// handed what there is: at once when the logs have been read, and otherwise
/// whenever something has landed and nothing has followed it for `settle`.
fn gather(sources: Vec<Source>, settle: Duration, mut show: impl FnMut(Collected)) -> Collected {
    std::thread::scope(|scope| {
        let (sender, receiver) = channel();
        for source in sources {
            let sender = sender.clone();
            scope.spawn(move || {
                let _ = sender.send(source());
            });
        }
        // So that waiting ends when the last of them does.
        drop(sender);

        let mut so_far = Collected::default();
        let mut news = false;
        let mut logs_shown = false;
        while !so_far.is_complete() {
            let next = if !news {
                receiver.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else if so_far.has_logs() && !logs_shown {
                receiver.recv_timeout(Duration::ZERO)
            } else {
                receiver.recv_timeout(settle)
            };
            match next {
                Ok(landed) => {
                    so_far.take(landed);
                    news = true;
                }
                Err(RecvTimeoutError::Timeout) => {
                    show(so_far.clone());
                    news = false;
                    logs_shown = so_far.has_logs();
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        so_far
    })
}

/// Gather all usage data, showing it as it comes in. Heavy file IO and the
/// network calls each run on a thread of their own, so call this off the UI
/// thread. `generation` is the round's place in line, from `next_generation`.
pub(crate) fn collect(app: &AppHandle, generation: u64) -> Usage {
    collect_into(&app.state::<AlertState>(), generation, || {
        let _ = app.emit("usage-updated", ());
    })
}

fn collect_into(alerts: &AlertState, generation: u64, mut shown: impl FnMut()) -> Usage {
    let sources = vec![
        source(codex::collect, Landed::CodexLogs),
        source(claude::collect, Landed::ClaudeLogs),
        source(live::codex_live, Landed::CodexLive),
        source(live::claude_live_accounts, Landed::ClaudeLive),
        source(resets::codex_resets, Landed::CodexResets),
    ];
    gather(sources, SETTLE, |mut so_far| {
        if so_far.claude_live.is_none() {
            so_far.claude_waiting = live::claude_accounts_waiting();
        }
        if alerts.show_partial(so_far, generation) {
            shown();
        }
    })
    .into_usage(None)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::models::{Gauge, QuotaWindow};
    use std::sync::mpsc::Receiver;

    fn gauge(used_percent: f64) -> Option<Gauge> {
        Some(Gauge { used_percent, window_minutes: 300, resets_at: Some(4_000_000_000), resets_in: None })
    }

    fn health(source: DataSource) -> DataHealth {
        DataHealth { source, ..Default::default() }
    }

    fn account(id: &str, used: Option<f64>) -> ClaudeAccountUsage {
        ClaudeAccountUsage {
            id: id.to_string(),
            label: id.to_string(),
            active: id == "home",
            live: used.is_some(),
            five_hour: used.and_then(gauge),
            health: if used.is_some() { health(DataSource::LiveApi) } else { DataHealth::loading() },
            ..Default::default()
        }
    }

    fn codex_answer(used: f64) -> (Option<CodexLive>, DataHealth) {
        let live = CodexLive {
            plan_type: Some("plus".to_string()),
            primary: gauge(used),
            secondary: None,
            quotas: vec![QuotaWindow {
                id: "session".to_string(),
                group: "session".to_string(),
                gauge: gauge(used).unwrap(),
                ..Default::default()
            }],
        };
        (Some(live), health(DataSource::LiveApi))
    }

    fn banked() -> CodexResets {
        CodexResets { available: true, available_count: 1, credits: Vec::new() }
    }

    /// The logs, costing `cost` today, with every provider still out.
    pub(crate) fn logs(cost: f64, accounts: &[&str]) -> Collected {
        let mut codex = CodexUsage { available: true, ..Default::default() };
        codex.history.today.cost = cost;
        let mut claude = ClaudeUsage::default();
        claude.history.today.cost = cost;
        Collected {
            codex_logs: Some(codex),
            claude_logs: Some(claude),
            claude_waiting: accounts.iter().map(|id| account(id, None)).collect(),
            ..Default::default()
        }
    }

    /// The same with every provider in: Codex and each account at `used`.
    pub(crate) fn everything(cost: f64, accounts: &[&str], used: f64) -> Collected {
        Collected {
            codex_live: Some(codex_answer(used)),
            claude_live: Some(accounts.iter().map(|id| account(id, Some(used))).collect()),
            codex_resets: Some(Some(banked())),
            ..logs(cost, accounts)
        }
    }

    fn used(account: &ClaudeAccountUsage) -> Option<f64> {
        account.five_hour.as_ref().map(|gauge| gauge.used_percent)
    }

    #[test]
    fn a_partial_snapshot_has_the_new_logs_and_the_old_gauges() {
        let accounts: Vec<String> = (0..10).map(|n| if n == 0 { "home".into() } else { format!("work-{n}") }).collect();
        for count in [1, 3, 10] {
            let ids: Vec<&str> = accounts[..count].iter().map(String::as_str).collect();
            let mut before = everything(1.0, &ids, 40.0).into_usage(None);
            before.generated_at = 1_000;
            let now = logs(2.0, &ids).into_usage(Some(&before));

            assert!(now.partial && !before.partial);
            assert_eq!((now.codex.history.today.cost, now.claude.history.today.cost), (2.0, 2.0));
            assert!(now.codex.live && now.claude.live && now.claude.available);
            assert_eq!(now.codex.primary.as_ref().unwrap().used_percent, 40.0);
            assert_eq!(now.codex.quotas.len(), 1);
            assert_eq!(now.codex.plan_type.as_deref(), Some("plus"));
            assert!(now.codex.resets.is_some_and(|resets| resets.available));
            assert_eq!(now.codex.health.source, DataSource::LiveApi);
            assert_eq!(now.claude.accounts.len(), count);
            assert!(now.claude.accounts.iter().all(|a| a.live && used(a) == Some(40.0)));
            assert!(now.claude.accounts.iter().all(|a| a.health.source == DataSource::LiveApi));
            assert_eq!(now.claude.five_hour.unwrap().used_percent, 40.0);
            // The gauges are no newer than they were.
            assert_eq!(now.generated_at, 1_000);
        }
    }

    #[test]
    fn a_source_that_was_failing_goes_on_saying_so_until_it_answers() {
        let mut round = everything(1.0, &["home", "work"], 40.0);
        round.codex_live = Some((None, health(DataSource::Unavailable)));
        let cached = &mut round.claude_live.as_mut().unwrap()[0];
        cached.health = DataHealth { stale_age_seconds: Some(90), ..health(DataSource::MemoryCache) };
        round.claude_live.as_mut().unwrap()[1] =
            ClaudeAccountUsage { health: health(DataSource::Unavailable), ..account("work", None) };
        let before = round.into_usage(None);
        let now = logs(2.0, &["home", "work"]).into_usage(Some(&before));
        assert_eq!(now.codex.health.source, DataSource::Unavailable);
        assert_eq!(now.claude.accounts[0].health.source, DataSource::MemoryCache);
        assert_eq!(now.claude.accounts[0].health.stale_age_seconds, Some(90));
        assert_eq!(now.claude.accounts[1].health.source, DataSource::Unavailable);
    }

    #[test]
    fn with_nothing_on_show_yet_every_provider_is_loading() {
        let mut round = logs(2.0, &["home", "work"]);
        // The logs hold some old Codex gauges, which are worth showing.
        round.codex_logs.as_mut().unwrap().quotas = codex_answer(10.0).0.unwrap().quotas;
        let now = round.into_usage(None);
        assert_eq!(now.codex.health.source, DataSource::Loading);
        assert!(!now.codex.live && now.codex.quotas.len() == 1);
        assert!(now.claude.available && !now.claude.live);
        assert_eq!(now.claude.accounts.len(), 2);
        assert!(now.claude.accounts.iter().all(|a| a.health.source == DataSource::Loading));
        assert_eq!(now.generated_at, 0);
    }

    #[test]
    fn a_provider_that_answered_is_new_beside_one_that_has_not() {
        let before = everything(1.0, &["home"], 40.0).into_usage(None);
        let round = Collected { claude_live: Some(vec![account("home", Some(55.0))]), ..logs(2.0, &[]) };
        let now = round.clone().into_usage(Some(&before));
        assert!(now.partial);
        assert_eq!(used(&now.claude.accounts[0]), Some(55.0));
        assert_eq!(now.codex.primary.unwrap().used_percent, 40.0);
        // And on a first launch, the other is loading.
        let first = round.into_usage(None);
        assert_eq!(first.claude.accounts[0].health.source, DataSource::LiveApi);
        assert_eq!(first.codex.health.source, DataSource::Loading);
    }

    #[test]
    fn an_answer_of_nothing_is_not_covered_up_by_the_old_gauges() {
        let before = everything(1.0, &["home"], 40.0).into_usage(None);
        let round = Collected {
            codex_live: Some((None, health(DataSource::Unavailable))),
            claude_live: Some(vec![ClaudeAccountUsage { health: health(DataSource::Unavailable), ..account("home", None) }]),
            codex_resets: Some(None),
            ..logs(2.0, &[])
        };
        let now = round.into_usage(Some(&before));
        assert!(!now.partial && !now.codex.live && !now.claude.live);
        assert!(now.codex.primary.is_none() && now.codex.resets.is_none());
        assert_eq!(used(&now.claude.accounts[0]), None);
    }

    #[test]
    fn accounts_renamed_added_or_removed_are_right_before_the_providers_answer() {
        let before = everything(1.0, &["home", "gone"], 40.0).into_usage(None);
        let mut round = logs(2.0, &["home", "added"]);
        round.claude_waiting[0].label = "Personal".to_string();
        let now = round.into_usage(Some(&before));
        let [home, added] = &now.claude.accounts[..] else { panic!("two accounts") };
        assert_eq!((home.label.as_str(), used(home)), ("Personal", Some(40.0)));
        assert_eq!((added.id.as_str(), added.health.source.clone()), ("added", DataSource::Loading));
    }

    /// The two scans of `everything` still out, the providers in.
    fn answers(accounts: &[&str], used: f64) -> Collected {
        Collected { codex_logs: None, claude_logs: None, ..everything(0.0, accounts, used) }
    }

    #[test]
    fn limits_that_beat_the_logs_do_not_call_the_usage_zero() {
        let first = answers(&["home"], 40.0).into_usage(None);
        assert!(first.partial && first.codex.live && first.claude.live && first.codex.available);
        assert_eq!(first.codex.history.history_health.source, DataSource::Loading);
        assert_eq!(first.claude.history.history_health.source, DataSource::Loading);
        // Every gauge in it has just been read, which is what the time is of.
        assert!(first.generated_at > 0);

        // Codex's logs are in and Claude's are not: each speaks for itself.
        let codex_logs = logs(3.0, &[]).codex_logs;
        let half = Collected { codex_logs, ..answers(&["home"], 40.0) }.into_usage(Some(&first));
        assert_eq!(half.codex.history.today.cost, 3.0);
        assert_eq!(half.codex.history.history_health.source, DataSource::Unavailable);
        assert_eq!(half.claude.history.history_health.source, DataSource::Loading);
    }

    #[test]
    fn a_scan_still_running_keeps_the_usage_that_is_on_show() {
        let before = everything(7.0, &["home"], 40.0).into_usage(None);
        let now = answers(&["home"], 55.0).into_usage(Some(&before));
        assert!(now.partial);
        assert_eq!((now.codex.history.today.cost, now.claude.history.today.cost), (7.0, 7.0));
        assert_eq!(now.claude.history.history_health.source, before.claude.history.history_health.source);
        assert_eq!(now.codex.primary.unwrap().used_percent, 55.0);
        assert_eq!(used(&now.claude.accounts[0]), Some(55.0));
        // What the providers no longer report is gone, old snapshot or not.
        let mut round = answers(&["home"], 55.0);
        round.codex_resets = Some(None);
        round.claude_live.as_mut().unwrap()[0] =
            ClaudeAccountUsage { health: health(DataSource::Unavailable), ..account("home", None) };
        let now = round.into_usage(Some(&before));
        assert!(now.codex.resets.is_none() && !now.claude.live && now.claude.five_hour.is_none());
    }

    #[test]
    fn codex_is_not_given_up_on_before_its_logs_have_been_read() {
        let failed = || Collected {
            codex_live: Some((None, health(DataSource::Unavailable))),
            codex_resets: Some(None),
            ..answers(&["home"], 40.0)
        };
        assert_eq!(failed().into_usage(None).codex.health.source, DataSource::Loading);
        let before = everything(7.0, &["home"], 40.0).into_usage(None);
        let now = failed().into_usage(Some(&before));
        assert!(now.codex.live && now.codex.health.source == DataSource::LiveApi);
        // With them it is what the logs say, or nothing.
        let round = Collected { codex_logs: logs(1.0, &[]).codex_logs, ..failed() };
        let now = round.into_usage(Some(&before));
        assert!(!now.codex.live && now.codex.primary.is_none());
        assert_eq!(now.codex.health.source, DataSource::Unavailable);
    }

    #[test]
    fn every_order_of_arrival_ends_in_the_same_snapshot() {
        let land = |n: usize| {
            let all = everything(2.0, &["home", "work"], 55.0);
            match n {
                0 => Landed::CodexLogs(all.codex_logs.unwrap()),
                1 => Landed::ClaudeLogs(all.claude_logs.unwrap()),
                2 => Landed::CodexLive(all.codex_live.unwrap()),
                3 => Landed::ClaudeLive(all.claude_live.unwrap()),
                _ => Landed::CodexResets(all.codex_resets.unwrap()),
            }
        };
        let text = |usage: Usage| serde_json::to_string(&Usage { generated_at: 0, ..usage }).unwrap();
        let want = text(everything(2.0, &["home", "work"], 55.0).into_usage(None));
        let before = everything(1.0, &["home", "work"], 40.0).into_usage(None);
        let mut orders = 0;
        for code in 0..5usize.pow(5) {
            let order: Vec<usize> = (0..5).map(|place| code / 5usize.pow(place) % 5).collect();
            if (0..5).any(|n| !order.contains(&n)) {
                continue;
            }
            orders += 1;
            for start in [None, Some(before.clone())] {
                let (known, mut on_show) = (start.is_some(), start);
                let mut so_far = logs(0.0, &["home", "work"]);
                (so_far.codex_logs, so_far.claude_logs) = (None, None);
                for n in &order {
                    so_far.take(land(*n));
                    let now = so_far.clone().into_usage(on_show.as_ref());
                    for history in [&now.codex.history, &now.claude.history] {
                        // Never a zero that isn't owned up to.
                        assert!(history.today.cost > 0.0 || history.history_health.source == DataSource::Loading);
                        assert!(!known || history.today.cost > 0.0);
                    }
                    assert!(!known || (now.codex.live && now.claude.accounts.iter().all(|a| a.live)));
                    assert!(now.claude.available && now.claude.accounts.len() == 2);
                    on_show = Some(now);
                }
                assert_eq!(text(on_show.unwrap()), want, "{order:?}");
            }
        }
        assert_eq!(orders, 120);
    }

    /// Five sources, the live ones each held until its channel is dropped.
    fn held(codex: Receiver<()>, claude: Receiver<()>, resets: Receiver<()>) -> Vec<Source> {
        vec![
            source(CodexUsage::default, Landed::CodexLogs),
            source(ClaudeUsage::default, Landed::ClaudeLogs),
            source(move || { let _ = codex.recv(); codex_answer(1.0) }, Landed::CodexLive),
            source(move || { let _ = claude.recv(); vec![account("home", Some(1.0))] }, Landed::ClaudeLive),
            source(move || { let _ = resets.recv(); Some(banked()) }, Landed::CodexResets),
        ]
    }

    #[test]
    fn the_logs_are_shown_first_and_each_provider_as_it_answers() {
        let ((codex, a), (claude, b), (resets, c)) = (channel(), channel(), channel());
        let mut held_back = vec![codex, claude, resets];
        let mut seen = Vec::new();
        // Each showing lets the next source go, so only this order can finish.
        let all = gather(held(a, b, c), Duration::from_millis(20), |so_far| {
            seen.push((so_far.has_logs(), so_far.codex_resets.is_some(), so_far.claude_live.is_some()));
            held_back.pop();
        });
        assert_eq!(seen, [(true, false, false), (true, true, false), (true, true, true)]);
        assert!(all.is_complete());
    }

    #[test]
    fn whatever_beats_a_slow_scan_is_shown_without_it() {
        // Claude's logs and one provider are slow. Codex's logs and the other
        // provider are shown without them, and then each as it lands.
        let ((logs, a), (codex, b)) = (channel::<()>(), channel::<()>());
        let mut held_back = vec![codex, logs];
        let sources = vec![
            source(CodexUsage::default, Landed::CodexLogs),
            source(move || { let _ = a.recv(); ClaudeUsage::default() }, Landed::ClaudeLogs),
            source(move || { let _ = b.recv(); codex_answer(1.0) }, Landed::CodexLive),
            source(|| vec![account("home", Some(1.0))], Landed::ClaudeLive),
            source(|| Some(banked()), Landed::CodexResets),
        ];
        let mut last = (false, false);
        let all = gather(sources, Duration::from_millis(20), |so_far| {
            assert!(!so_far.is_complete());
            last = (so_far.codex_live.is_some(), so_far.claude_logs.is_some());
            if so_far.codex_logs.is_some() && so_far.claude_live.is_some() && so_far.codex_resets.is_some() {
                held_back.pop();
            }
        });
        assert!(last == (false, true) || last == (true, false));
        assert!(all.is_complete() && !all.into_usage(None).partial);
    }

    #[test]
    fn a_round_that_comes_in_together_is_shown_once() {
        // However the threads fall, nothing goes quiet for long enough to be
        // worth a drawing of its own. Only the logs are, if they come first.
        let ((go, wait), mut shown) = (channel::<()>(), 0);
        let sources = vec![
            source(move || { let _ = wait.recv(); CodexUsage::default() }, Landed::CodexLogs),
            source(ClaudeUsage::default, Landed::ClaudeLogs),
            source(|| codex_answer(1.0), Landed::CodexLive),
            source(Vec::new, Landed::ClaudeLive),
            source(move || { drop(go); None }, Landed::CodexResets),
        ];
        gather(sources, Duration::from_secs(60), |so_far| {
            assert!(so_far.has_logs());
            shown += 1;
        });
        assert!(shown <= 1);
    }

    #[test]
    fn a_source_that_crashes_still_ends_the_round() {
        let sources = vec![
            source(CodexUsage::default, Landed::CodexLogs),
            source(ClaudeUsage::default, Landed::ClaudeLogs),
            source(|| -> (Option<CodexLive>, DataHealth) { panic!("on purpose") }, Landed::CodexLive),
            source(Vec::new, Landed::ClaudeLive),
            source(|| None, Landed::CodexResets),
        ];
        let usage = gather(sources, SETTLE, |_| {}).into_usage(None);
        assert!(!usage.partial && !usage.codex.live);
        assert_eq!(usage.codex.health.source, DataSource::Unavailable);
    }
}
