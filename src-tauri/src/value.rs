//! What the indexed tokens come to at API prices: for today, the last seven days
//! and the last thirty, by day and by where it went.
//!
//! All of it is counted in the user's own calendar days. A period is a number of
//! the days in the chart and nothing else, so each total is exactly the bars it
//! stands for.

use crate::alerts::Provider;
use crate::history::{Event, Record};
use crate::models::{
    AccountUsage, DayBucket, EstimateConfidence, History, KindUsage, ModelUsage, Period,
    ProjectUsage, TokenKinds,
};
use crate::pricing::{self, Cost, Price};
use chrono::{Duration, Local, NaiveDate, TimeZone};
use std::collections::{HashMap, HashSet};
use std::ops::AddAssign;

const MONTH: usize = 30;
const WEEK: usize = 7;

/// How much of a month has to rest on guessed prices before the whole of it is
/// called a guess. A stray unknown model behind one part in a hundred leaves the
/// total about as good as it was.
const MATERIAL: f64 = 0.05;

/// The local days being shown, oldest first.
#[derive(PartialEq)]
pub struct Calendar {
    days: Vec<NaiveDate>,
    /// When each of them starts, in unix seconds.
    starts: Vec<i64>,
}

impl Calendar {
    pub fn now() -> Self {
        Self::ending(Local::now().date_naive(), |day| {
            // Clocks that go forward at midnight skip it, and the day starts at
            // the first hour there is.
            (0..24)
                .filter_map(|hour| day.and_hms_opt(hour, 0, 0))
                .find_map(|time| Local.from_local_datetime(&time).earliest())
                .map_or(0, |time| time.timestamp())
        })
    }

    pub(crate) fn ending(today: NaiveDate, start: impl Fn(NaiveDate) -> i64) -> Self {
        let days: Vec<_> = (0..MONTH as i64)
            .rev()
            .map(|ago| today - Duration::days(ago))
            .collect();
        let starts = days.iter().map(|day| start(*day)).collect();
        Self { days, starts }
    }

    /// The moment the month begins. Anything earlier is never looked at.
    pub fn start(&self) -> i64 {
        self.starts[0]
    }

    /// Which day `ts` falls on. The last one has no end: a clock that was put
    /// back leaves events in the future, and they are today's as far as anyone
    /// can tell.
    fn day(&self, ts: i64) -> Option<usize> {
        self.starts
            .partition_point(|start| *start <= ts)
            .checked_sub(1)
    }
}

#[derive(Clone, Copy, Default)]
struct Sum {
    tokens: u64,
    cost: f64,
}

impl AddAssign for Sum {
    fn add_assign(&mut self, other: Self) {
        self.tokens += other.tokens;
        self.cost += other.cost;
    }
}

/// Sums by the number of the row they belong to, growing as rows turn up.
#[derive(Default)]
struct Rows(Vec<Sum>);

impl Rows {
    fn add(&mut self, row: usize, sum: Sum) {
        if self.0.len() <= row {
            self.0.resize(row + 1, Sum::default());
        }
        self.0[row] += sum;
    }

    /// The rows anything was used in, dearest first.
    fn ranked<T>(self, of: impl Fn(usize, Sum) -> T) -> Vec<T> {
        let mut rows: Vec<_> = self
            .0
            .into_iter()
            .enumerate()
            .filter(|(_, sum)| sum.tokens > 0)
            .collect();
        rows.sort_by(|(_, a), (_, b)| b.cost.total_cmp(&a.cost).then(b.tokens.cmp(&a.tokens)));
        rows.into_iter().map(|(row, sum)| of(row, sum)).collect()
    }
}

/// One period, being added up.
#[derive(Default)]
struct Tally {
    all: Sum,
    kinds: TokenKinds,
    models: Rows,
    projects: Rows,
    accounts: Rows,
}

impl Tally {
    fn add(&mut self, event: &Event, cost: &Cost, model: usize, project: usize, account: usize) {
        let sum = Sum {
            tokens: event.tokens.total(),
            cost: cost.total(),
        };
        self.all += sum;
        self.models.add(model, sum);
        self.projects.add(project, sum);
        self.accounts.add(account, sum);
        let kinds = &mut self.kinds;
        for (kind, tokens, cost) in [
            (&mut kinds.input, event.tokens.input, cost.input),
            (
                &mut kinds.cache_write,
                event.tokens.cache_write + event.tokens.cache_write_long,
                cost.cache_write,
            ),
            (
                &mut kinds.cache_read,
                event.tokens.cache_read,
                cost.cache_read,
            ),
            (&mut kinds.output, event.tokens.output, cost.output),
        ] {
            *kind = KindUsage {
                tokens: kind.tokens + tokens,
                cost: kind.cost + cost,
            };
        }
    }
}

/// The folders sessions ran in, numbered as they turn up.
#[derive(Default)]
struct Projects {
    paths: Vec<String>,
    numbers: HashMap<String, usize>,
}

impl Projects {
    fn number(&mut self, cwd: Option<&str>) -> usize {
        let path = cwd.unwrap_or_default().trim_end_matches(['/', '\\']);
        // Windows paths name the same folder whatever their case or slashes.
        let key = if cfg!(windows) {
            path.replace('/', "\\").to_lowercase()
        } else {
            path.to_string()
        };
        *self.numbers.entry(key).or_insert_with(|| {
            self.paths.push(path.to_string());
            self.paths.len() - 1
        })
    }
}

/// A folder's own name, which is what a project goes by.
fn project_name(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).find(|part| !part.is_empty());
    name.unwrap_or("Unknown folder").to_string()
}

/// Add up `records`. `accounts` names the roots their files were found under.
pub fn add_up<'a, S: 'a>(
    provider: Provider,
    records: impl Iterator<Item = &'a Record<S>>,
    accounts: &[String],
    calendar: &Calendar,
) -> History {
    let mut models: Vec<(&str, Price)> = Vec::new();
    let mut projects = Projects::default();
    let mut seen = HashSet::new();
    let mut days = [Sum::default(); MONTH];
    // Today, the week and the month. Each lies inside the next.
    let mut tallies: [Tally; 3] = Default::default();

    // A resumed session starts with a copy of the messages before it, and may be
    // resumed in another folder or by another account. The copy is the newer
    // file, so going by age leaves each message with the session it was sent in.
    let mut records: Vec<_> = records.filter(|record| !record.events.is_empty()).collect();
    records.sort_by_key(|record| record.modified_ms);
    for record in records {
        let project = projects.number(record.cwd.as_deref());
        // The record numbers its own models; this is where each stands in ours.
        let ours: Vec<usize> = record
            .models
            .iter()
            .map(|name| {
                let known = models.iter().position(|(model, _)| model == name);
                known.unwrap_or_else(|| {
                    models.push((name, pricing::price(provider, name)));
                    models.len() - 1
                })
            })
            .collect();
        for event in &record.events {
            let (Some(day), Some(&model)) =
                (calendar.day(event.ts), ours.get(usize::from(event.model)))
            else {
                continue;
            };
            if event.id != 0 && !seen.insert(event.id) {
                continue;
            }
            let cost = models[model].1.of(&event.tokens);
            days[day] += Sum {
                tokens: event.tokens.total(),
                cost: cost.total(),
            };
            let narrowest = match MONTH - day {
                1 => 0,
                2..=WEEK => 1,
                _ => 2,
            };
            for tally in &mut tallies[narrowest..] {
                tally.add(event, &cost, model, project, record.root);
            }
        }
    }

    let period = |tally: Tally| Period {
        cost: tally.all.cost,
        tokens: tally.all.tokens,
        kinds: tally.kinds,
        models: tally.models.ranked(|row, sum| ModelUsage {
            model: models[row].0.to_string(),
            tokens: sum.tokens,
            cost: sum.cost,
            confidence: pricing::reported_confidence(models[row].1.confidence),
        }),
        projects: tally.projects.ranked(|row, sum| ProjectUsage {
            name: project_name(&projects.paths[row]),
            path: projects.paths[row].clone(),
            tokens: sum.tokens,
            cost: sum.cost,
        }),
        accounts: tally.accounts.ranked(|row, sum| AccountUsage {
            id: accounts.get(row).cloned().unwrap_or_default(),
            tokens: sum.tokens,
            cost: sum.cost,
        }),
    };
    let [today, week, month] = tallies.map(period);

    let sure = |name: &str| {
        models
            .iter()
            .find(|(model, _)| *model == name)
            .map(|(_, price)| price.confidence)
    };
    let mut unknown: Vec<String> = month
        .models
        .iter()
        .filter(|row| sure(&row.model) == Some(EstimateConfidence::Low))
        .map(|row| row.model.clone())
        .collect();
    unknown.sort();
    let confidence = overall(
        month
            .models
            .iter()
            .filter_map(|row| Some((sure(&row.model)?, row.cost, row.tokens))),
    );
    History {
        daily: calendar
            .days
            .iter()
            .zip(days)
            .map(|(day, sum)| DayBucket {
                date: day.format("%Y-%m-%d").to_string(),
                tokens: sum.tokens,
                cost: sum.cost,
            })
            .collect(),
        today,
        week,
        month,
        estimate: pricing::metadata(confidence, unknown),
        ..Default::default()
    }
}

/// How sure a total is, given how sure each part of it is.
///
/// A part is as big as its share of the cost or of the tokens, whichever is
/// more: the cost of a model priced by guesswork is itself a guess, and could be
/// hiding how much of it there was.
fn overall(parts: impl Iterator<Item = (EstimateConfidence, f64, u64)>) -> EstimateConfidence {
    let parts: Vec<_> = parts.collect();
    let share = |least: EstimateConfidence| {
        let (mut cost, mut tokens, mut all_cost, mut all_tokens) = (0.0, 0.0, 0.0, 0.0);
        for (confidence, part_cost, part_tokens) in &parts {
            all_cost += part_cost;
            all_tokens += *part_tokens as f64;
            if *confidence >= least {
                cost += part_cost;
                tokens += *part_tokens as f64;
            }
        }
        // Nothing over nothing is no share at all, rather than NaN.
        f64::max(
            cost / f64::max(all_cost, f64::MIN_POSITIVE),
            tokens / f64::max(all_tokens, 1.0),
        )
    };
    if share(EstimateConfidence::Low) > MATERIAL {
        EstimateConfidence::Low
    } else if share(EstimateConfidence::Medium) > MATERIAL {
        EstimateConfidence::Medium
    } else {
        EstimateConfidence::High
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::{Index, Log, Page, Tokens};
    use std::path::Path;
    use EstimateConfidence::{High, Low, Medium};

    /// `cwd <folder>`, or `<day> <id> <model> <input> <output>`. Days are
    /// numbered like the calendar's, and each event falls at its noon.
    struct Plain;

    impl Log for Plain {
        const NAME: &'static str = "plain";
        const VERSION: u32 = 1;
        type State = ();

        const HELD_OPEN: bool = false;

        fn is_log(path: &Path) -> bool {
            path.extension().is_some_and(|extension| extension == "log")
        }

        fn key(path: &Path) -> String {
            path.to_string_lossy().into_owned()
        }

        fn read_line(line: &[u8], page: &mut Page<()>) {
            let line = std::str::from_utf8(line).unwrap().trim_end();
            if let Some(folder) = line.strip_prefix("cwd ") {
                page.cwd = Some(folder.to_string());
                return;
            }
            let words: Vec<_> = line.split(' ').collect();
            let number = |i: usize| words[i].parse::<i64>().unwrap();
            let tokens = Tokens {
                input: number(3) as u64,
                output: number(4) as u64,
                ..Default::default()
            };
            page.add(
                number(0) * 86_400 + 43_200,
                number(1) as u64,
                words[2],
                tokens,
            );
        }
    }

    /// Thirty days of exactly 86,400 seconds, the first starting at zero.
    fn calendar() -> Calendar {
        let first = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        Calendar::ending(first + Duration::days(29), |day| {
            (day - first).num_days() * 86_400
        })
    }

    /// Add up some made-up logs, each a root and what is in the file.
    fn history(provider: Provider, logs: &[(usize, &str)]) -> History {
        let folder = std::env::temp_dir().join(format!("ai-usage-value-{}", uuid::Uuid::new_v4()));
        let folders = logs.iter().enumerate().map(|(i, (root, body))| {
            let path = folder.join(format!("{i:02}"));
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("a.log"), body).unwrap();
            (path, *root)
        });
        let mut index = Index::<Plain>::in_memory();
        index.update(&folders.collect::<Vec<_>>(), i64::MIN, true);
        let accounts = ["home", "work"].map(str::to_string);
        let history = add_up(provider, index.records(), &accounts, &calendar());
        let _ = std::fs::remove_dir_all(folder);
        history
    }

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn each_period_is_the_sum_of_its_days() {
        let mut log = String::new();
        for day in 0..30 {
            // A dollar of Opus 5 output is 40,000 tokens.
            log.push_str(&format!("{day} 0 claude-opus-5 0 {}\n", 40_000 * (day + 1)));
        }
        let history = history(Provider::Claude, &[(0, &log)]);
        assert_eq!(history.daily.len(), 30);
        assert_eq!(history.daily[0].date, "2026-01-01");
        assert_eq!(history.daily[29].date, "2026-01-30");
        let last = |n: usize| {
            history.daily[30 - n..]
                .iter()
                .map(|day| day.cost)
                .sum::<f64>()
        };
        assert!(near(history.today.cost, 30.0) && near(last(1), 30.0));
        assert!(near(
            history.week.cost,
            24.0 + 25.0 + 26.0 + 27.0 + 28.0 + 29.0 + 30.0
        ));
        assert!(near(history.week.cost, last(7)));
        assert!(near(history.month.cost, 465.0) && near(history.month.cost, last(30)));
        assert_eq!(
            history.month.tokens,
            history.daily.iter().map(|day| day.tokens).sum::<u64>()
        );
    }

    #[test]
    fn what_is_before_the_month_is_left_out_and_what_is_ahead_is_today() {
        let history = history(
            Provider::Claude,
            &[(
                0,
                "-1 0 claude-opus-5 0 1\n0 0 claude-opus-5 0 10\n31 0 claude-opus-5 0 100\n",
            )],
        );
        assert_eq!(history.month.tokens, 110);
        assert_eq!(history.today.tokens, 100);
    }

    #[test]
    fn a_message_in_several_files_counts_once() {
        let history = history(
            Provider::Claude,
            &[
                (0, "cwd /code/one\n29 7 claude-opus-5 0 100\n"),
                (
                    1,
                    "cwd /code/two\n29 7 claude-opus-5 0 100\n29 8 claude-opus-5 0 5\n",
                ),
            ],
        );
        assert_eq!(history.today.tokens, 105);
        assert_eq!(history.today.projects[0].name, "one");
        assert_eq!(history.today.projects[1].tokens, 5);
    }

    #[test]
    fn rows_are_ranked_by_cost_and_only_where_something_was_used() {
        let history = history(
            Provider::Claude,
            &[
                (0, "cwd /code/cheap\n29 0 claude-haiku-4-5 1000 0\n"),
                (1, "cwd /code/dear\n29 0 claude-opus-5 1000 0\n"),
                (0, "cwd /code/old\n3 0 claude-sonnet-5 1000 0\n"),
            ],
        );
        let names = |period: &Period| {
            period
                .projects
                .iter()
                .map(|p| p.name.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(names(&history.today), ["dear", "cheap"]);
        assert_eq!(names(&history.week), ["dear", "cheap"]);
        assert_eq!(names(&history.month), ["dear", "old", "cheap"]);
        assert_eq!(history.today.models[0].model, "claude-opus-5");
        assert_eq!(history.today.accounts[0].id, "work");
        assert_eq!(history.month.accounts[1].id, "home");
        assert_eq!(history.month.accounts[1].tokens, 2000);
        assert_eq!(history.today.kinds.input.tokens, 2000);
        assert!(near(history.today.kinds.input.cost, history.today.cost));
    }

    #[test]
    fn a_folder_is_one_project_however_it_was_written() {
        let mut projects = Projects::default();
        let one = projects.number(Some(r"C:\Code\App\"));
        assert_eq!(projects.number(Some(r"C:\Code\App")), one);
        assert_eq!(projects.number(Some("c:/code/app")) == one, cfg!(windows));
        assert_ne!(projects.number(Some(r"C:\Code\App2")), one);
        assert_ne!(projects.number(None), one);
        assert_eq!(projects.paths[one], r"C:\Code\App");
        assert_eq!(project_name(r"C:\Code\App"), "App");
        assert_eq!(project_name("/home/me/web"), "web");
        assert_eq!(project_name(""), "Unknown folder");
    }

    #[test]
    fn a_total_is_as_sure_as_what_most_of_it_rests_on() {
        let of = |parts: &[(EstimateConfidence, f64, u64)]| overall(parts.iter().copied());
        assert_eq!(of(&[]), High);
        assert_eq!(of(&[(High, 97.0, 970), (Low, 3.0, 30)]), High);
        assert_eq!(of(&[(High, 90.0, 900), (Low, 10.0, 100)]), Low);
        assert_eq!(of(&[(High, 90.0, 900), (Medium, 10.0, 100)]), Medium);
        // Guesses add up, and a cheap guess can still be most of the tokens.
        assert_eq!(
            of(&[(High, 93.0, 930), (Medium, 3.0, 30), (Low, 4.0, 40)]),
            Medium
        );
        assert_eq!(of(&[(High, 99.0, 500), (Low, 1.0, 500)]), Low);
    }

    #[test]
    fn unknown_models_are_named_even_when_they_hardly_matter() {
        let history = history(
            Provider::Codex,
            &[(
                0,
                "29 0 gpt-6.3-astra 100000 0\n29 0 codex-auto-review 1000 0\n",
            )],
        );
        assert_eq!(history.estimate.unknown_models, ["codex-auto-review"]);
        // The guess keeps its own mark, unless the catalogue as a whole is past
        // its date and everything has it.
        assert_eq!(history.month.models[1].confidence, Low);
    }

    /// The real calendar, on this machine's clock: thirty days in order, each
    /// about a day long, with now inside the last.
    #[test]
    fn the_calendar_ends_today() {
        let calendar = Calendar::now();
        assert_eq!(calendar.starts.len(), 30);
        for pair in calendar.starts.windows(2) {
            let hours = (pair[1] - pair[0]) / 3600;
            assert!((22..=26).contains(&hours), "{hours} hours");
        }
        assert_eq!(calendar.day(chrono::Utc::now().timestamp()), Some(29));
        assert_eq!(calendar.day(calendar.start()), Some(0));
        assert_eq!(calendar.day(calendar.start() - 1), None);
    }
}
