//! Rolling record of every quota window the app has seen.
//!
//! The usage endpoints only ever describe the window that is live *now*: a
//! percentage, a length, and a reset time. That is enough to place the current
//! window on a timeline, but says nothing about the ones that already closed —
//! so the timeline screen would have nothing to draw behind "now". This module
//! samples each window on every refresh and keeps the result in a small
//! versioned cache, which turns those point readings into history.
//!
//! Nothing is ever back-filled or invented: a window the app never observed
//! stays absent, and the UI draws it hollow rather than pretending it was idle.

use crate::alerts::usage_windows;
use crate::history_cache;
use crate::models::Usage;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

const CACHE_NAME: &str = "windows";
const CACHE_VERSION: u32 = 1;
/// How far back the timeline can look. The two-week range is the longest the
/// UI offers, plus a little slack so the oldest bar doesn't vanish mid-view.
const RETAIN_SECS: i64 = 15 * 24 * 3600;
/// Samples kept per window instance. A 5h window polled every 30s would reach
/// 600; thinning to this keeps the burn curve's shape at a fraction of the size.
const MAX_SAMPLES: usize = 240;
/// An unchanged reading is only worth storing this far apart — enough to keep
/// the burn strip honest about idle stretches without logging every poll.
const SAMPLE_MIN_GAP_SECS: i64 = 15 * 60;
/// Usage falling by more than this between polls means the window rolled, even
/// if the reported reset time barely moved.
const RESET_DROP: f64 = 15.0;

#[derive(Serialize, Deserialize, Clone, Copy, Default, Debug)]
pub struct Sample {
    pub at: i64,
    pub used: f64,
}

/// One occurrence of a window: the 5h session that ran this morning, the weekly
/// limit that resets on Friday. `used` is the last figure observed, which for a
/// closed window is its final spend.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct WindowInstance {
    pub start: i64,
    pub end: i64,
    pub used: f64,
    pub first_seen: i64,
    pub last_seen: i64,
    pub samples: Vec<Sample>,
}

/// Every instance of one window on one account, e.g. Claude · Work · weekly.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct WindowSeries {
    /// `provider|account|window` — stable across restarts and reorderings.
    pub key: String,
    pub provider: String,
    /// Claude account id (its config directory); empty for Codex.
    pub account: String,
    pub account_label: String,
    pub window: String,
    pub label: String,
    pub group: String,
    pub window_minutes: i64,
    pub instances: Vec<WindowInstance>,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct WindowHistory {
    pub series: Vec<WindowSeries>,
    /// First time anything was recorded, so the UI can say how far back it can
    /// speak for instead of implying the gap before it was idle.
    pub recording_since: Option<i64>,
}

/// One window as read from a fresh snapshot, flattened so the merge logic can
/// be tested without a `Usage` tree behind it.
#[derive(Clone, Debug)]
pub struct Observation {
    pub key: String,
    pub provider: String,
    pub account: String,
    pub account_label: String,
    pub window: String,
    pub label: String,
    pub group: String,
    pub window_minutes: i64,
    /// Unix seconds when this window resets.
    pub end: i64,
    pub used: f64,
}

/// The record as this run of the app has it.
struct Store {
    history: WindowHistory,
    /// Whether what earlier runs recorded is in `history`. Until it is, saving
    /// would put these few readings in place of all of those.
    loaded: bool,
    /// Whether there is something in `history` that isn't on disk.
    unsaved: bool,
}

impl Store {
    /// Fetch what earlier runs recorded, and add what this one has so far.
    fn load(&mut self) {
        match history_cache::load_kept::<WindowHistory>(CACHE_NAME, CACHE_VERSION) {
            Ok(earlier) => {
                self.loaded = true;
                if let Some(earlier) = earlier {
                    let since = std::mem::replace(&mut self.history, earlier);
                    add(&mut self.history, &since);
                }
            }
            Err(error) => eprintln!("window history can't be read yet: {error}"),
        }
    }
}

/// The record, loaded on first use, or as soon as it can be if something else
/// had hold of the file then. A poisoned lock is recovered rather than
/// propagated: the record is still coherent, and losing the timeline for the
/// rest of the session would be worse than continuing with it.
fn store() -> MutexGuard<'static, Store> {
    static STORE: Mutex<Store> = Mutex::new(Store {
        history: WindowHistory {
            series: Vec::new(),
            recording_since: None,
        },
        loaded: false,
        unsaved: false,
    });
    let mut store = STORE.lock().unwrap_or_else(|error| error.into_inner());
    if !store.loaded {
        store.load();
    }
    store
}

/// Take the readings in `since` as if they were being made now, after those in
/// `history`, so that a window running all the while stays one window.
fn add(history: &mut WindowHistory, since: &WindowHistory) {
    for series in &since.series {
        for instance in &series.instances {
            for sample in &instance.samples {
                let reading = Observation {
                    key: series.key.clone(),
                    provider: series.provider.clone(),
                    account: series.account.clone(),
                    account_label: series.account_label.clone(),
                    window: series.window.clone(),
                    label: series.label.clone(),
                    group: series.group.clone(),
                    window_minutes: series.window_minutes,
                    end: instance.end,
                    used: sample.used,
                };
                apply(history, &[reading], sample.at);
            }
        }
    }
}

/// Sample every live window in a snapshot. Called from the one place every
/// refresh path funnels through, so the record doesn't depend on which trigger
/// (panel, watcher, or ticker) collected the data.
pub fn record(usage: &Usage) {
    let observations: Vec<Observation> = usage_windows(usage)
        .into_iter()
        .filter_map(|snapshot| {
            // A window with no reported reset time or length can't be placed on
            // a timeline; the gauges still show it, this simply skips it.
            let end = snapshot.gauge.resets_at?;
            let minutes = snapshot.gauge.window_minutes;
            if minutes <= 0 {
                return None;
            }
            Some(Observation {
                key: format!(
                    "{}|{}|{}",
                    snapshot.key.provider.key(),
                    snapshot.key.account,
                    snapshot.key.window
                ),
                provider: snapshot.key.provider.key().to_string(),
                account: snapshot.key.account.clone(),
                account_label: snapshot.account_label.clone(),
                window: snapshot.key.window.clone(),
                label: snapshot.display_label.clone(),
                group: snapshot.group.clone(),
                window_minutes: minutes,
                end,
                used: snapshot.gauge.used_percent,
            })
        })
        .collect();

    if observations.is_empty() {
        return;
    }

    let now = Utc::now().timestamp();
    let mut store = store();
    store.unsaved |= apply(&mut store.history, &observations, now);
    if !store.loaded || !store.unsaved {
        return;
    }
    match history_cache::save(CACHE_NAME, CACHE_VERSION, &store.history) {
        Ok(()) => store.unsaved = false,
        Err(error) => eprintln!("window history save failed: {error}"),
    }
}

/// Fold a round of observations into the record. Returns whether anything
/// changed, so an idle poll doesn't rewrite the cache file.
pub fn apply(history: &mut WindowHistory, observations: &[Observation], now: i64) -> bool {
    let mut changed = false;

    if history.recording_since.is_none() {
        history.recording_since = Some(now);
        changed = true;
    }

    for observation in observations {
        let index = match history.series.iter().position(|s| s.key == observation.key) {
            Some(index) => index,
            None => {
                history.series.push(WindowSeries {
                    key: observation.key.clone(),
                    provider: observation.provider.clone(),
                    account: observation.account.clone(),
                    account_label: observation.account_label.clone(),
                    window: observation.window.clone(),
                    label: observation.label.clone(),
                    group: observation.group.clone(),
                    window_minutes: observation.window_minutes,
                    instances: Vec::new(),
                });
                changed = true;
                history.series.len() - 1
            }
        };
        let series = &mut history.series[index];
        // Labels and lengths follow the provider: a renamed account or a plan
        // change shouldn't leave the timeline captioned with the old value.
        if series.label != observation.label {
            series.label.clone_from(&observation.label);
            changed = true;
        }
        if series.account_label != observation.account_label {
            series.account_label.clone_from(&observation.account_label);
            changed = true;
        }
        if series.window_minutes != observation.window_minutes {
            series.window_minutes = observation.window_minutes;
            changed = true;
        }
        changed |= observe(series, observation, now);
    }

    if changed {
        prune(history, now);
    }
    changed
}

/// Place one reading on its series, either extending the instance it belongs to
/// or starting a new one.
fn observe(series: &mut WindowSeries, observation: &Observation, now: i64) -> bool {
    let span = observation.window_minutes * 60;
    // Rolling windows nudge their reset time every poll, so an exact match on
    // `end` would file each reading as a brand-new window. Anything within half
    // a span, without a usage collapse, is the same window still running.
    let tolerance = (span / 2).max(300);
    let continues = series.instances.last().is_some_and(|last| {
        (observation.end - last.end).abs() <= tolerance && observation.used + RESET_DROP >= last.used
    });

    if !continues {
        series.instances.push(WindowInstance {
            start: observation.end - span,
            end: observation.end,
            used: observation.used,
            first_seen: now,
            last_seen: now,
            samples: vec![Sample {
                at: now,
                used: observation.used,
            }],
        });
        return true;
    }

    let last = series.instances.last_mut().expect("checked above");
    let previous = last.used;
    last.end = observation.end;
    last.start = observation.end - span;
    last.used = observation.used;
    last.last_seen = now;

    // Store a sample when the number moved, or when enough time has passed that
    // a flat stretch is itself worth recording.
    let due = last
        .samples
        .last()
        .is_none_or(|s| now - s.at >= SAMPLE_MIN_GAP_SECS);
    if (observation.used - previous).abs() >= 0.05 || due {
        last.samples.push(Sample {
            at: now,
            used: observation.used,
        });
        thin_samples(last);
        return true;
    }
    // The instance's end/last_seen still moved, but not by enough to be worth a
    // disk write on its own.
    false
}

/// Halve a sample list that has outgrown the cap, keeping the first and last
/// readings so the instance still starts and ends where it really did.
fn thin_samples(instance: &mut WindowInstance) {
    if instance.samples.len() <= MAX_SAMPLES {
        return;
    }
    let last = *instance.samples.last().expect("non-empty");
    let mut kept: Vec<Sample> = instance
        .samples
        .iter()
        .step_by(2)
        .copied()
        .collect();
    if kept.last().map(|s| s.at) != Some(last.at) {
        kept.push(last);
    }
    instance.samples = kept;
}

fn prune(history: &mut WindowHistory, now: i64) {
    let cutoff = now - RETAIN_SECS;
    for series in history.series.iter_mut() {
        series.instances.retain(|instance| instance.end >= cutoff);
    }
    history.series.retain(|series| !series.instances.is_empty());
}

pub fn history() -> WindowHistory {
    store().history.clone()
}

/// Quota spent on one window over a recent stretch, in the same percent-of-
/// allowance scale the gauges use. This is what the meters draw as a band at
/// the fill edge, so both windows read it from here rather than each deriving
/// it from the raw samples — two copies would drift the moment either is
/// tweaked.
#[derive(Serialize, Clone, Default, Debug, PartialEq)]
pub struct RecentBurn {
    pub spent: f64,
    /// How far back the figure really reaches, which the record decides rather
    /// than the range asked for: shorter when the app hasn't been running that
    /// long, longer when a climb straddles the start of the range.
    pub covered_seconds: i64,
    /// Whether that is close enough to the range asked for to be drawn as one.
    pub matched: bool,
}

/// How much further back than the range asked for a figure may reach and still
/// be drawn. A climb recorded either side of a stretch with the app shut lands
/// in a single pair of samples that can span hours; the reading is still
/// honest, but a 20% band under a "15m" setting would be read as 20% in fifteen
/// minutes, so the caller is told not to draw it.
const STRETCH_LIMIT: i64 = 2;

/// Recent spend for every window on record, keyed the same way the series are.
pub fn recent(minutes: i64) -> HashMap<String, RecentBurn> {
    recent_in(&store().history, minutes, Utc::now().timestamp())
}

/// Only rises count, the same reasoning the timeline's burn strip uses: a
/// rolling window's percentage falls as old usage ages out, and that is not
/// quota coming back. Earlier instances are left out — they describe a window
/// that has since reset, so their spend is no longer on the meter.
pub fn recent_in(
    history: &WindowHistory,
    minutes: i64,
    now: i64,
) -> HashMap<String, RecentBurn> {
    let minutes = minutes.max(1);
    let from = now - minutes * 60;
    let mut out = HashMap::new();

    for series in &history.series {
        let Some(instance) = series
            .instances
            .last()
            .filter(|instance| !instance.samples.is_empty())
        else {
            continue;
        };
        let samples = with_window_start(instance, from);

        // The last reading taken at or before the range opened is the baseline;
        // every sample after it is inside the range.
        let mut base = 0;
        while base + 1 < samples.len() && samples[base + 1].at <= from {
            base += 1;
        }

        let mut spent = 0.0;
        let mut anchor = samples[base].at.max(from);
        for i in base + 1..samples.len() {
            let rise = samples[i].used - samples[i - 1].used;
            if rise <= 0.0 {
                continue;
            }
            spent += rise;
            anchor = anchor.min(samples[i - 1].at);
        }

        let covered_seconds = now - anchor;
        out.insert(
            series.key.clone(),
            RecentBurn {
                spent,
                covered_seconds,
                matched: covered_seconds <= minutes * 60 * STRETCH_LIMIT,
            },
        );
    }
    out
}

/// A window that opened inside the range started at 0%, so its start counts as
/// a reading: without it, a fresh window would have no speed until the app had
/// watched it climb for a while, even though everything on its meter was spent
/// since it opened. Only when the start is inside the range (so the figure can
/// never reach further back than asked) and before the first reading (the
/// start is derived from the reset time, which some providers let drift).
fn with_window_start(instance: &WindowInstance, from: i64) -> Vec<Sample> {
    let first = instance.samples[0];
    let mut samples = Vec::with_capacity(instance.samples.len() + 1);
    if instance.start >= from && instance.start < first.at && first.used > 0.0 {
        samples.push(Sample {
            at: instance.start,
            used: 0.0,
        });
    }
    samples.extend_from_slice(&instance.samples);
    samples
}

/// Forget it all. If the file can't be removed, the record stays as it was.
pub fn clear() -> std::io::Result<()> {
    let mut store = store();
    history_cache::clear(CACHE_NAME)?;
    *store = Store {
        history: WindowHistory::default(),
        loaded: true,
        unsaved: false,
    };
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3600;

    fn observation(end: i64, used: f64) -> Observation {
        Observation {
            key: "codex||session".to_string(),
            provider: "codex".to_string(),
            account: String::new(),
            account_label: String::new(),
            window: "session".to_string(),
            label: "Session (5h)".to_string(),
            group: "session".to_string(),
            window_minutes: 300,
            end,
            used,
        }
    }

    #[test]
    fn a_rolled_window_becomes_a_second_instance_and_keeps_the_old_final_figure() {
        let mut history = WindowHistory::default();
        let now = 1_800_000_000;
        apply(&mut history, &[observation(now + HOUR, 82.0)], now);
        // Five hours later the window has rolled: new reset time, usage reset.
        let later = now + 5 * HOUR;
        apply(&mut history, &[observation(later + 5 * HOUR, 4.0)], later);

        let series = &history.series[0];
        assert_eq!(series.instances.len(), 2);
        assert_eq!(series.instances[0].used, 82.0);
        assert_eq!(series.instances[1].used, 4.0);
        // Start is derived from the reported length, not guessed.
        assert_eq!(
            series.instances[1].start,
            series.instances[1].end - 300 * 60
        );
    }

    #[test]
    fn a_drifting_reset_time_stays_one_instance() {
        let mut history = WindowHistory::default();
        let now = 1_800_000_000;
        apply(&mut history, &[observation(now + 2 * HOUR, 30.0)], now);
        // Same window a minute later, reset time nudged the way rolling windows do.
        apply(
            &mut history,
            &[observation(now + 2 * HOUR + 45, 31.0)],
            now + 60,
        );

        assert_eq!(history.series[0].instances.len(), 1);
        assert_eq!(history.series[0].instances[0].used, 31.0);
        assert_eq!(history.series[0].instances[0].samples.len(), 2);
    }

    #[test]
    fn a_usage_collapse_starts_a_new_instance_even_when_the_reset_time_holds() {
        let mut history = WindowHistory::default();
        let now = 1_800_000_000;
        apply(&mut history, &[observation(now + HOUR, 96.0)], now);
        apply(&mut history, &[observation(now + HOUR + 30, 2.0)], now + 120);

        assert_eq!(history.series[0].instances.len(), 2);
    }

    #[test]
    fn an_unchanged_reading_is_not_resampled_until_the_gap_passes() {
        let mut history = WindowHistory::default();
        let now = 1_800_000_000;
        apply(&mut history, &[observation(now + HOUR, 30.0)], now);
        let quiet = apply(&mut history, &[observation(now + HOUR, 30.0)], now + 60);
        assert!(!quiet, "an identical reading a minute later is not news");
        assert_eq!(history.series[0].instances[0].samples.len(), 1);

        let due = apply(
            &mut history,
            &[observation(now + HOUR, 30.0)],
            now + SAMPLE_MIN_GAP_SECS,
        );
        assert!(due);
        assert_eq!(history.series[0].instances[0].samples.len(), 2);
    }

    #[test]
    fn instances_older_than_the_retention_window_are_dropped() {
        let mut history = WindowHistory::default();
        let old = 1_800_000_000;
        apply(&mut history, &[observation(old + HOUR, 50.0)], old);
        let now = old + RETAIN_SECS + 2 * HOUR;
        apply(&mut history, &[observation(now + HOUR, 10.0)], now);

        assert_eq!(history.series[0].instances.len(), 1);
        assert_eq!(history.series[0].instances[0].used, 10.0);
    }

    /// A series whose newest instance carries `samples`, given as
    /// (minutes before `now`, used percent).
    fn series_with(now: i64, samples: &[(i64, f64)]) -> WindowHistory {
        WindowHistory {
            series: vec![WindowSeries {
                key: "codex||session".to_string(),
                instances: vec![WindowInstance {
                    samples: samples
                        .iter()
                        .map(|(ago, used)| Sample {
                            at: now - ago * 60,
                            used: *used,
                        })
                        .collect(),
                    ..Default::default()
                }],
                ..Default::default()
            }],
            recording_since: Some(now),
        }
    }

    fn burn(now: i64, samples: &[(i64, f64)], minutes: i64) -> RecentBurn {
        recent_in(&series_with(now, samples), minutes, now)
            .remove("codex||session")
            .expect("the series is on record")
    }

    #[test]
    fn recent_spend_sums_the_climb_inside_the_range() {
        let now = 1_800_000_000;
        let got = burn(now, &[(70, 5.0), (10, 5.0), (5, 8.0), (0, 12.0)], 60);
        assert_eq!(got.spent, 7.0);
        assert_eq!(got.covered_seconds, 60 * 60);
        assert!(got.matched);
    }

    #[test]
    fn a_rolling_windows_fall_does_not_net_against_the_rises() {
        let now = 1_800_000_000;
        // 20 → 30 → 26 → 31: the dip is usage aging out, not quota returning.
        let got = burn(now, &[(70, 20.0), (40, 30.0), (20, 26.0), (0, 31.0)], 60);
        assert_eq!(got.spent, 15.0);
        // The first climb straddles the start of the range, so the figure has to
        // own up to reaching further back than an hour.
        assert_eq!(got.covered_seconds, 70 * 60);
    }

    #[test]
    fn a_record_shorter_than_the_range_only_speaks_for_what_it_covers() {
        let now = 1_800_000_000;
        let got = burn(now, &[(8, 40.0), (4, 43.0), (0, 45.0)], 60);
        assert_eq!(got.spent, 5.0);
        assert_eq!(got.covered_seconds, 8 * 60);
        assert!(got.matched);
    }

    #[test]
    fn an_idle_window_reads_as_no_usage_over_the_full_range() {
        let now = 1_800_000_000;
        // Flat windows only resample every SAMPLE_MIN_GAP_SECS, so the newest
        // reading can predate the range without anything having happened.
        let got = burn(now, &[(90, 30.0), (14, 30.0)], 10);
        assert_eq!(got.spent, 0.0);
        assert_eq!(got.covered_seconds, 10 * 60);
        assert!(got.matched);
    }

    #[test]
    fn a_climb_across_a_long_gap_is_reported_but_not_drawable() {
        let now = 1_800_000_000;
        // One pair spanning an app restart: honest, but not a fifteen-minute
        // figure however it is labelled.
        let got = burn(now, &[(70, 10.0), (1, 30.0)], 15);
        assert_eq!(got.spent, 20.0);
        assert_eq!(got.covered_seconds, 70 * 60);
        assert!(!got.matched);
    }

    #[test]
    fn a_window_that_only_fell_reads_as_no_usage() {
        let now = 1_800_000_000;
        let got = burn(now, &[(50, 60.0), (20, 52.0), (0, 44.0)], 60);
        assert_eq!(got.spent, 0.0);
        // The record starts 50 minutes in, so that is all it can speak for.
        assert_eq!(got.covered_seconds, 50 * 60);
    }

    /// Like `series_with`, for a window that opened `started` minutes ago.
    fn burn_since(now: i64, started: i64, samples: &[(i64, f64)], minutes: i64) -> RecentBurn {
        let mut history = series_with(now, samples);
        history.series[0].instances[0].start = now - started * 60;
        recent_in(&history, minutes, now)
            .remove("codex||session")
            .expect("the series is on record")
    }

    #[test]
    fn a_window_that_opened_inside_the_range_counts_from_zero_at_its_start() {
        let now = 1_800_000_000;
        // Opened 8 minutes ago; first seen 2 minutes ago, already at 7%.
        let got = burn_since(now, 8, &[(2, 7.0), (0, 9.0)], 60);
        assert_eq!(got.spent, 9.0);
        assert_eq!(got.covered_seconds, 8 * 60);
        assert!(got.matched);
    }

    #[test]
    fn a_window_start_before_the_range_or_after_the_first_reading_is_ignored() {
        let now = 1_800_000_000;
        // Opened before the range: the record speaks for itself as before.
        let got = burn_since(now, 90, &[(8, 40.0), (0, 45.0)], 60);
        assert_eq!(got.spent, 5.0);
        assert_eq!(got.covered_seconds, 8 * 60);
        // A start that drifted past the first reading is not a reading.
        let got = burn_since(now, 3, &[(8, 40.0), (0, 45.0)], 60);
        assert_eq!(got.spent, 5.0);
        assert_eq!(got.covered_seconds, 8 * 60);
    }

    #[test]
    fn a_window_with_no_samples_is_absent_rather_than_zero() {
        let now = 1_800_000_000;
        assert!(recent_in(&series_with(now, &[]), 60, now).is_empty());
        assert!(recent_in(&WindowHistory::default(), 60, now).is_empty());
    }

    #[test]
    fn only_the_live_instance_counts_toward_recent_spend() {
        let now = 1_800_000_000;
        let mut history = series_with(now, &[(10, 4.0), (0, 9.0)]);
        // A window that closed inside the range: its spend is not on the meter
        // any more, so it must not be added to the live one's.
        history.series[0].instances.insert(
            0,
            WindowInstance {
                samples: vec![
                    Sample {
                        at: now - 40 * 60,
                        used: 50.0,
                    },
                    Sample {
                        at: now - 20 * 60,
                        used: 90.0,
                    },
                ],
                ..Default::default()
            },
        );
        let got = recent_in(&history, 60, now).remove("codex||session").unwrap();
        assert_eq!(got.spent, 5.0);
    }

    #[test]
    fn samples_are_thinned_but_keep_the_final_reading() {
        let mut instance = WindowInstance {
            samples: (0..MAX_SAMPLES + 40)
                .map(|i| Sample {
                    at: i as i64,
                    used: i as f64,
                })
                .collect(),
            ..Default::default()
        };
        let last = *instance.samples.last().unwrap();
        thin_samples(&mut instance);

        assert!(instance.samples.len() <= MAX_SAMPLES);
        assert_eq!(instance.samples.first().unwrap().at, 0);
        assert_eq!(instance.samples.last().unwrap().at, last.at);
    }
}

/// What becomes of the saved record when the app starts. It is read once per
/// run, so each of these starts a run of its own: the test binary again, on the
/// same test, with a home folder that has a record in it.
#[cfg(test)]
mod startup {
    use super::*;
    use crate::models::{CodexUsage, Gauge, QuotaWindow};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    const READINGS: usize = 200;

    /// Run `then` as the app, just started, with `saved` as the file it left.
    fn start(test: &str, saved: Option<&[u8]>, then: impl FnOnce(&Path)) {
        const RUN: &str = "AI_USAGE_STARTUP_TEST";
        if std::env::var(RUN).is_ok_and(|name| name == test) {
            return then(&history_cache::cache_path(CACHE_NAME).unwrap());
        }
        let home = std::env::temp_dir().join(format!("ai-usage-start-{}", uuid::Uuid::new_v4()));
        let folder = home.join("AI Usage Tray");
        fs::create_dir_all(&folder).unwrap();
        if let Some(saved) = saved {
            fs::write(folder.join("windows-history-cache.json"), saved).unwrap();
        }
        let run = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--nocapture"])
            .arg(format!("windows_history::startup::{test}"))
            .env("AI_USAGE_HOME", &home)
            .env(RUN, test)
            .output()
            .unwrap();
        let _ = fs::remove_dir_all(home);
        let said = [run.stdout, run.stderr].concat();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&said));
    }

    /// A weekly window read two hundred times, up to 40%, and how it's saved.
    fn earlier() -> Vec<u8> {
        let mut history = WindowHistory::default();
        let now = Utc::now().timestamp();
        for i in 0..READINGS {
            let at = now - (READINGS - i) as i64 * 600;
            let used = 40.0 * (i + 1) as f64 / READINGS as f64;
            apply(&mut history, &[reading(now, used)], at);
        }
        assert_eq!(readings(&history).len(), READINGS);
        history_cache::encode(&history, CACHE_VERSION).unwrap()
    }

    fn reading(now: i64, used: f64) -> Observation {
        Observation {
            key: "codex||weekly".into(),
            provider: "codex".into(),
            account: String::new(),
            account_label: "Codex".into(),
            window: "weekly".into(),
            label: "Weekly".into(),
            group: "weekly".into(),
            window_minutes: 10_080,
            end: now + 86_400,
            used,
        }
    }

    /// A refresh that finds the same window at `used` percent.
    fn refresh(used: f64) {
        let gauge = Gauge {
            used_percent: used,
            window_minutes: 10_080,
            resets_at: Some(Utc::now().timestamp() + 86_400),
            resets_in: None,
        };
        let weekly = QuotaWindow {
            id: "weekly".into(),
            label: "Weekly".into(),
            group: "weekly".into(),
            gauge,
            ..Default::default()
        };
        record(&Usage {
            codex: CodexUsage {
                live: true,
                quotas: vec![weekly],
                ..Default::default()
            },
            claude: Default::default(),
            generated_at: 0,
            error: None,
        });
    }

    fn readings(history: &WindowHistory) -> Vec<f64> {
        let instances = history.series.iter().flat_map(|series| &series.instances);
        let samples = instances.flat_map(|instance| &instance.samples);
        samples.map(|sample| sample.used).collect()
    }

    fn saved(file: &Path) -> Vec<f64> {
        let body = fs::read(file).unwrap();
        readings(&history_cache::decode(&body, CACHE_VERSION).expect("a record that can be read"))
    }

    fn files(file: &Path) -> Vec<PathBuf> {
        let folder = fs::read_dir(file.parent().unwrap()).unwrap();
        folder.map(|entry| entry.unwrap().path()).collect()
    }

    /// Start on a file that can't be made sense of: it is still there afterwards,
    /// byte for byte, and new readings are recorded all the same.
    fn keeps(test: &str, damaged: &[u8]) {
        start(test, Some(damaged), |file| {
            let damaged = fs::read(file).unwrap();
            refresh(50.0);
            refresh(60.0);
            let kept = files(file)
                .iter()
                .any(|path| fs::read(path).unwrap() == damaged);
            assert!(kept, "the damaged record was written over");
            assert_eq!(saved(file), [50.0, 60.0]);
            assert_eq!(files(file).len(), 2, "and is kept once");

            clear().unwrap();
            assert!(files(file).is_empty(), "forgetting it means all of it");
            refresh(70.0);
            assert_eq!(saved(file), [70.0]);
        });
    }

    #[test]
    fn a_record_cut_short_is_kept() {
        let body = earlier();
        keeps("a_record_cut_short_is_kept", &body[..body.len() - 1]);
    }

    #[test]
    fn a_record_full_of_zeros_is_kept() {
        let zeros = vec![0; earlier().len()];
        keeps("a_record_full_of_zeros_is_kept", &zeros);
    }

    /// Say a nightly's, after going back to the release before it.
    #[test]
    fn a_record_from_another_version_is_kept() {
        let body = history_cache::encode(&vec!["who knows"], CACHE_VERSION + 1).unwrap();
        keeps("a_record_from_another_version_is_kept", &body);
    }

    #[test]
    fn a_first_run_starts_a_record() {
        start("a_first_run_starts_a_record", None, |file| {
            assert!(history().series.is_empty());
            refresh(50.0);
            assert_eq!(saved(file), [50.0]);
            assert_eq!(files(file).len(), 1);
        });
    }

    #[test]
    fn a_good_record_is_carried_on() {
        start("a_good_record_is_carried_on", Some(&earlier()), |file| {
            refresh(50.0);
            assert_eq!(saved(file).len(), READINGS + 1);
            assert_eq!(files(file).len(), 1);
        });
    }

    /// Open `file` the way a backup or a virus scanner might, letting others do
    /// only what `share` says.
    #[cfg(windows)]
    fn hold(file: &Path, share: u32) -> fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        let mut options = fs::OpenOptions::new();
        options.read(true).share_mode(share).open(file).unwrap()
    }

    #[test]
    #[cfg(windows)]
    fn a_record_another_program_has_locked_is_carried_on_afterwards() {
        let test = "a_record_another_program_has_locked_is_carried_on_afterwards";
        start(test, Some(&earlier()), |file| {
            let before = fs::read(file).unwrap();
            let held = hold(file, 0);
            refresh(50.0);
            refresh(55.0);
            assert_eq!(readings(&history()), [50.0, 55.0], "what there is so far");
            clear().expect_err("it can't be forgotten either");
            drop(held);
            assert!(fs::read(file).unwrap() == before, "untouched meanwhile");

            refresh(60.0);
            let now = saved(file);
            assert_eq!(now.len(), READINGS + 3, "the earlier readings are gone");
            assert_eq!(now[READINGS - 1..], [40.0, 50.0, 55.0, 60.0]);
            assert_eq!(readings(&history()), now);
            assert_eq!(history().series[0].instances.len(), 1, "still one window");
            assert_eq!(files(file).len(), 1);
        });
    }

    /// What was read while it was locked is saved even if nothing changes after.
    #[test]
    #[cfg(windows)]
    fn readings_from_while_it_was_locked_are_saved() {
        let test = "readings_from_while_it_was_locked_are_saved";
        start(test, Some(&earlier()), |file| {
            let held = hold(file, 0);
            refresh(50.0);
            drop(held);
            assert_eq!(readings(&history()).len(), READINGS + 1);
            refresh(50.0);
            assert_eq!(saved(file).len(), READINGS + 1);
        });
    }

    /// Damaged, and open in a program that lets it be read but not moved.
    #[test]
    #[cfg(windows)]
    fn a_damaged_record_that_cannot_be_moved_is_left_alone() {
        let test = "a_damaged_record_that_cannot_be_moved_is_left_alone";
        let body = earlier();
        start(test, Some(&body[..body.len() / 2]), |file| {
            const READ: u32 = 1;
            let damaged = fs::read(file).unwrap();
            let held = hold(file, READ);
            refresh(50.0);
            assert!(fs::read(file).unwrap() == damaged);
            drop(held);
            refresh(60.0);
            let kept = files(file)
                .iter()
                .any(|path| fs::read(path).unwrap() == damaged);
            assert!(kept, "the damaged record was written over");
            assert_eq!(saved(file), [50.0, 60.0]);
        });
    }
}
