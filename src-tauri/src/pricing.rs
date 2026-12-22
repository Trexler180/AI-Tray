//! What tokens would have cost at API list prices.
//!
//! The rates are bundled in `pricing_catalog.json` and reviewed by hand, never
//! downloaded, so a figure can't change unless the app does. The price of that
//! is that models come out faster than reviews do. An id the catalogue doesn't
//! have is therefore priced as its closest relative and marked as a guess,
//! rather than as whatever its name happens to start with.

use crate::alerts::Provider;
use crate::history::Tokens;
use crate::models::{EstimateConfidence, EstimateMetadata};
use chrono::{NaiveDate, Utc};
use serde::Deserialize;
use std::sync::OnceLock;

/// What fast mode costs on a model whose entry doesn't say it has one.
const USUAL_FAST: f64 = 2.0;

/// One model's rates, in dollars per million tokens.
#[derive(Clone, Deserialize)]
struct Entry {
    model: String,
    input: f64,
    /// Models without a price for cache writes bill them as ordinary input.
    cache_write: Option<f64>,
    cache_write_long: Option<f64>,
    cache_read: f64,
    output: f64,
    long: Option<LongPrompt>,
    fast: Option<f64>,
}

/// Past a certain prompt size some models charge more, for all of the request
/// and not only the part beyond it.
#[derive(Clone, Copy, Debug, Deserialize)]
struct LongPrompt {
    /// The size, counting everything sent: cached or not.
    over: u64,
    input: f64,
    output: f64,
}

#[derive(Deserialize)]
struct Card {
    fallback: String,
    models: Vec<Entry>,
}

#[derive(Deserialize)]
struct Catalog {
    catalog_version: String,
    reviewed_at: String,
    review_after: String,
    claude: Card,
    codex: Card,
}

fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("pricing_catalog.json"))
            .expect("bundled pricing catalog must be valid")
    })
}

/// The rates for one model, looked up once and applied to each of its events.
#[derive(Clone, Copy, Debug)]
pub struct Price {
    input: f64,
    cache_write: f64,
    cache_write_long: f64,
    cache_read: f64,
    output: f64,
    long: Option<LongPrompt>,
    /// High for a model the catalogue lists, medium for one priced as a
    /// relative, low for one it had nothing to go on for.
    pub confidence: EstimateConfidence,
}

/// A cost by what it was for.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Cost {
    pub input: f64,
    pub cache_write: f64,
    pub cache_read: f64,
    pub output: f64,
}

impl Cost {
    pub fn total(&self) -> f64 {
        self.input + self.cache_write + self.cache_read + self.output
    }
}

impl Price {
    /// What one request comes to. The prompt size that decides the rate is a
    /// single request's, so this can't be given several added together.
    pub fn of(&self, tokens: &Tokens) -> Cost {
        let (read, wrote) = match self.long {
            Some(long) if tokens.prompt() > long.over => (long.input, long.output),
            _ => (1.0, 1.0),
        };
        let dollars = |count: u64, rate: f64| count as f64 * rate / 1_000_000.0;
        Cost {
            input: dollars(tokens.input, self.input * read),
            cache_write: dollars(tokens.cache_write, self.cache_write * read)
                + dollars(tokens.cache_write_long, self.cache_write_long * read),
            cache_read: dollars(tokens.cache_read, self.cache_read * read),
            output: dollars(tokens.output, self.output * wrote),
        }
    }
}

/// The id a model answers to in fast mode, which is billed as a model of its
/// own. The spelling is the one Claude in Microsoft Foundry uses.
pub fn fast_id(model: &str) -> String {
    format!("{model}-fast")
}

pub fn price(provider: Provider, model: &str) -> Price {
    let card = match provider {
        Provider::Claude => &catalog().claude,
        Provider::Codex => &catalog().codex,
    };
    let id = model.to_ascii_lowercase();
    let (id, fast) = match id.strip_suffix("-fast") {
        Some(id) => (id, true),
        None => (id.as_str(), false),
    };
    let (entry, mut confidence) = find(&card.models, id).unwrap_or_else(|| {
        let fallback = card
            .models
            .iter()
            .find(|entry| entry.model == card.fallback);
        let entry = fallback.expect("the fallback is one of the card's models");
        (entry, EstimateConfidence::Low)
    });
    let times = match (fast, entry.fast) {
        (false, _) => 1.0,
        (true, Some(times)) => times,
        (true, None) => {
            confidence = confidence.max(EstimateConfidence::Medium);
            USUAL_FAST
        }
    };
    Price {
        input: entry.input * times,
        cache_write: entry.cache_write.unwrap_or(entry.input) * times,
        cache_write_long: entry.cache_write_long.unwrap_or(entry.input) * times,
        cache_read: entry.cache_read * times,
        output: entry.output * times,
        long: entry.long,
        confidence,
    }
}

/// The entry to price `id` by, from the surest match to the loosest.
fn find<'a>(models: &'a [Entry], id: &str) -> Option<(&'a Entry, EstimateConfidence)> {
    let id = undated(id);
    if let Some(entry) = models.iter().find(|entry| entry.model == id) {
        return Some((entry, EstimateConfidence::High));
    }
    // A variant of a listed model, like `gpt-5.5-codex`.
    let variant = models
        .iter()
        .filter(|entry| {
            let rest = id.strip_prefix(entry.model.as_str());
            let word = rest.and_then(|rest| rest.strip_prefix('-'));
            word.is_some_and(|word| word.starts_with(|c: char| c.is_ascii_alphabetic()))
        })
        .max_by_key(|entry| entry.model.len());
    // Otherwise another version of one: the newest that isn't newer than it, or
    // failing that the oldest there is.
    let relative = || {
        let (family, version) = lineage(id)?;
        let mut kin: Vec<_> = models
            .iter()
            .filter_map(|entry| Some((lineage(&entry.model)?, entry)))
            .filter(|((name, _), _)| *name == family)
            .map(|((_, version), entry)| (version, entry))
            .collect();
        kin.sort_by_key(|(version, _)| *version);
        let older = kin.iter().rev().find(|(v, _)| *v <= version);
        older.or(kin.first()).map(|(_, entry)| *entry)
    };
    variant
        .or_else(relative)
        .map(|entry| (entry, EstimateConfidence::Medium))
}

/// An id without the date that marks a snapshot of a model, as in
/// `claude-opus-4-5-20251101` or `gpt-5.5-2026-04-23`.
fn undated(id: &str) -> &str {
    let digits = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_digit());
    let mut parts = id.rsplitn(4, '-');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(day), Some(month), Some(year), Some(rest))
            if digits(day, 2) && digits(month, 2) && digits(year, 4) =>
        {
            rest
        }
        (Some(date), Some(_), ..) if digits(date, 8) => &id[..id.len() - 9],
        _ => id,
    }
}

/// The line a model belongs to and where it stands in it: `claude-opus-5-6` is
/// opus at 5.6, `gpt-6.3-astra` is astra at 6.3.
fn lineage(id: &str) -> Option<(&str, (u32, u32))> {
    if let Some(rest) = id.strip_prefix("gpt-") {
        let (version, family) = rest.split_once('-').unwrap_or((rest, ""));
        let (major, minor) = version.split_once('.').unwrap_or((version, "0"));
        return Some((family, (major.parse().ok()?, minor.parse().ok()?)));
    }
    let mut family = None;
    let mut version = Vec::new();
    for part in id.strip_prefix("claude-")?.split('-') {
        match part.parse::<u32>() {
            Ok(number) => version.push(number),
            Err(_) if family.is_none() => family = Some(part),
            Err(_) => return None,
        }
    }
    let version = match version[..] {
        [major] => (major, 0),
        [major, minor] => (major, minor),
        _ => return None,
    };
    Some((family?, version))
}

/// Past its review date on `today`, or with a review date that doesn't parse,
/// which can't be shown not to have passed.
fn stale_on(review_after: &str, today: NaiveDate) -> bool {
    NaiveDate::parse_from_str(review_after, "%Y-%m-%d").map_or(true, |date| today > date)
}

fn catalog_stale() -> bool {
    stale_on(&catalog().review_after, Utc::now().date_naive())
}

/// A confidence as it should be reported. A catalogue past its review date can't
/// vouch for any of its rates, however exactly the model matched, so every
/// figure drops to low until it is reviewed again.
pub fn reported_confidence(confidence: EstimateConfidence) -> EstimateConfidence {
    if catalog_stale() {
        EstimateConfidence::Low
    } else {
        confidence
    }
}

/// What to say about an estimate, given how sure its rates are and which of its
/// models the catalogue had nothing for.
pub fn metadata(confidence: EstimateConfidence, unknown_models: Vec<String>) -> EstimateMetadata {
    let catalog = catalog();
    EstimateMetadata {
        confidence: reported_confidence(confidence),
        catalog_version: catalog.catalog_version.clone(),
        pricing_reviewed_at: catalog.reviewed_at.clone(),
        pricing_stale: catalog_stale(),
        unknown_models,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use EstimateConfidence::{High, Low, Medium};

    fn claude(model: &str) -> Price {
        price(Provider::Claude, model)
    }

    fn codex(model: &str) -> Price {
        price(Provider::Codex, model)
    }

    fn cost(price: Price, tokens: Tokens) -> f64 {
        price.of(&tokens).total()
    }

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn each_kind_of_token_pays_its_own_rate() {
        let cost = claude("claude-opus-5-6").of(&Tokens {
            input: 1_000_000,
            cache_write: 1_000_000,
            cache_write_long: 1_000_000,
            cache_read: 1_000_000,
            output: 1_000_000,
        });
        assert!(near(cost.input, 4.0));
        // Five minutes at $5, an hour at $8.
        assert!(near(cost.cache_write, 13.0));
        assert!(near(cost.cache_read, 0.2));
        assert!(near(cost.output, 20.0));
        assert!(near(cost.total(), 37.2));
    }

    #[test]
    fn a_model_without_a_write_price_bills_writes_as_input() {
        let writes = Tokens {
            cache_write: 100_000,
            ..Default::default()
        };
        assert!(near(cost(codex("gpt-5.4-mini"), writes), 0.075));
        assert!(near(cost(codex("gpt-6-luna"), writes), 0.0125));
    }

    /// The size that counts is everything sent, cached parts included, and going
    /// over it raises the price of the whole request.
    #[test]
    fn long_prompts_cost_more_from_the_first_token() {
        let at = |cache_read| Tokens {
            input: 20_000,
            cache_read,
            output: 1_000,
            ..Default::default()
        };
        // $0.10, $0.01 and $0.50 per million up to 100,000 tokens.
        assert!(near(cost(claude("claude-haiku-5-5"), at(80_000)), 0.0033));
        // Five times that past it.
        assert!(near(
            cost(claude("claude-haiku-5-5"), at(80_001)),
            0.016500_05
        ));

        // OpenAI's doubles what is read and adds half to what is written.
        let long = Tokens {
            input: 300_000,
            output: 10_000,
            ..Default::default()
        };
        assert!(near(
            cost(codex("gpt-6.3-astra"), long),
            300_000.0 * 16e-6 + 10_000.0 * 60e-6
        ));
        // Not every model has a second price.
        assert!(near(
            cost(codex("gpt-5.2"), long),
            300_000.0 * 1.75e-6 + 10_000.0 * 14e-6
        ));
        assert!(near(
            cost(claude("claude-opus-5-6"), long),
            300_000.0 * 4e-6 + 10_000.0 * 20e-6
        ));
    }

    #[test]
    fn fast_mode_multiplies_every_rate() {
        let tokens = Tokens {
            input: 1_000_000,
            cache_read: 1_000_000,
            output: 1_000_000,
            ..Default::default()
        };
        let fast = claude(&fast_id("claude-opus-5-5"));
        assert!(near(cost(fast, tokens), 8.0 + 0.4 + 40.0));
        assert_eq!(fast.confidence, High);
        // Not a mode Sonnet has, as far as the catalogue knows.
        assert_eq!(claude(&fast_id("claude-sonnet-5-6")).confidence, Medium);
    }

    #[test]
    fn a_listed_model_and_its_dated_snapshots_are_certain() {
        for model in [
            "claude-opus-5-6",
            "claude-haiku-4-5-20251001",
            "claude-opus-4-20250514",
            "CLAUDE-SONNET-5-6",
        ] {
            assert_eq!(claude(model).confidence, High, "{model}");
        }
        for model in ["gpt-6.3-astra", "gpt-5.5-2026-04-23", "gpt-5.4-mini"] {
            assert_eq!(codex(model).confidence, High, "{model}");
        }
    }

    /// Ids share their beginnings: `claude-opus-5-6` starts with
    /// `claude-opus-5`, which costs more, and `claude-opus-4-1` with
    /// `claude-opus-4`. Each has to find its own entry.
    #[test]
    fn a_model_is_never_priced_as_the_one_its_name_starts_with() {
        assert_eq!(claude("claude-opus-5-6").output, 20.0);
        assert_eq!(claude("claude-opus-5").output, 25.0);
        assert_eq!(claude("claude-opus-4-7").output, 25.0);
        assert_eq!(claude("claude-opus-4-1-20250805").output, 75.0);
        assert_eq!(claude("claude-fable-5-2").cache_read, 0.2);
        assert_eq!(claude("claude-fable-5-1").cache_read, 0.25);
        assert_eq!(claude("claude-fable-5").cache_read, 1.0);
        assert_eq!(codex("gpt-5.4-nano").output, 1.25);
    }

    /// Models come out faster than the catalogue is reviewed. The next one in a
    /// line is far likelier to cost what the last one does than what the line
    /// started at.
    #[test]
    fn an_unlisted_version_is_priced_as_the_one_before_it() {
        for (model, like) in [
            ("claude-opus-5-9", "claude-opus-5-6"),
            ("claude-sonnet-7-20271001", "claude-sonnet-5-6"),
            ("claude-haiku-4-9", "claude-haiku-4-5"),
            // Older than anything listed: the oldest there is.
            ("claude-3-5-haiku-20241022", "claude-haiku-4-5"),
        ] {
            assert_eq!(claude(model).output, claude(like).output, "{model}");
            assert_eq!(claude(model).confidence, Medium, "{model}");
        }
        for (model, like) in [
            ("gpt-6.9-astra", "gpt-6.3-astra"),
            ("gpt-6.1-luna", "gpt-6-luna"),
            ("gpt-5.5-codex", "gpt-5.5"),
        ] {
            assert_eq!(codex(model).output, codex(like).output, "{model}");
            assert_eq!(codex(model).confidence, Medium, "{model}");
        }
    }

    #[test]
    fn a_model_with_no_relatives_is_a_guess_and_says_so() {
        for model in ["codex-auto-review", "gpt-oss", "o9", ""] {
            assert_eq!(codex(model).confidence, Low, "{model}");
            assert_eq!(codex(model).output, codex("gpt-6.2-sol").output, "{model}");
        }
        assert_eq!(claude("claude-future").confidence, Low);
    }

    #[test]
    fn only_dates_mark_a_snapshot() {
        assert_eq!(undated("claude-opus-4-5-20251101"), "claude-opus-4-5");
        assert_eq!(undated("gpt-5.5-2026-04-23"), "gpt-5.5");
        for id in [
            "claude-opus-4-1",
            "gpt-5.5-codex",
            "claude-opus-4-2025110",
            "20251101",
            "",
        ] {
            assert_eq!(undated(id), id);
        }
    }

    /// Entries are edited by hand, so a slip here should be a failing test
    /// rather than a wrong figure.
    #[test]
    fn the_bundled_catalogue_is_sound() {
        let catalog = catalog();
        let date = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        assert!(date(&catalog.review_after) > date(&catalog.reviewed_at));
        for card in [&catalog.claude, &catalog.codex] {
            assert!(card.models.iter().any(|entry| entry.model == card.fallback));
            for entry in &card.models {
                let name = &entry.model;
                assert_eq!(
                    card.models.iter().filter(|e| e.model == *name).count(),
                    1,
                    "{name}"
                );
                assert!(lineage(name).is_some(), "{name}");
                assert!(
                    entry.cache_read < entry.input && entry.input < entry.output,
                    "{name}"
                );
                assert!(
                    entry.cache_write.is_none_or(|rate| rate > entry.input),
                    "{name}"
                );
                assert!(entry.cache_write_long >= entry.cache_write, "{name}");
            }
        }
    }

    /// Fixed dates, so this keeps passing after the bundled catalogue's own
    /// review date goes by.
    #[test]
    fn a_catalogue_past_its_review_date_is_stale() {
        let day = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        assert!(!stale_on("2026-11-30", day("2026-11-30")));
        assert!(stale_on("2026-11-30", day("2026-12-01")));
        assert!(stale_on("not a date", day("2026-01-01")));
    }
}
