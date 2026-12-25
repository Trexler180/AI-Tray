use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum DataSource {
    LiveApi,
    MemoryCache,
    LocalLogs,
    /// Asked for the first time, and no answer yet.
    Loading,
    #[default]
    Unavailable,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct DataHealth {
    pub source: DataSource,
    pub fetched_at: Option<i64>,
    pub attempted_at: Option<i64>,
    pub stale_age_seconds: Option<i64>,
    pub error_kind: Option<String>,
    pub error_message: Option<String>,
    pub files_scanned: u64,
    pub files_cached: u64,
    pub files_skipped: u64,
}

impl DataHealth {
    pub fn loading() -> Self {
        Self {
            source: DataSource::Loading,
            ..Default::default()
        }
    }
}

#[derive(Serialize, Clone, Copy, Debug, Default, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub enum EstimateConfidence {
    #[default]
    High,
    Medium,
    Low,
}

#[derive(Serialize, Clone, Default)]
pub struct EstimateMetadata {
    pub confidence: EstimateConfidence,
    pub catalog_version: String,
    pub pricing_reviewed_at: String,
    pub pricing_stale: bool,
    pub unknown_models: Vec<String>,
}

/// What the local logs say one CLI used, and what that would have cost at API
/// prices.
#[derive(Serialize, Clone, Default)]
pub struct History {
    /// The last thirty days, oldest first, idle ones included.
    pub daily: Vec<DayBucket>,
    /// Each of these is the last so many days of `daily`, broken down.
    pub today: Period,
    pub week: Period,
    pub month: Period,
    pub estimate: EstimateMetadata,
    pub history_health: DataHealth,
}

impl History {
    /// Before the logs have been read. Its zeroes are not a finding.
    pub fn loading() -> Self {
        Self {
            history_health: DataHealth::loading(),
            ..Default::default()
        }
    }
}

/// What some number of days came to and where it went. Rows are dearest first,
/// and only there if anything was used.
#[derive(Serialize, Clone, Default)]
pub struct Period {
    pub cost: f64,
    pub tokens: u64,
    pub kinds: TokenKinds,
    pub models: Vec<ModelUsage>,
    pub projects: Vec<ProjectUsage>,
    /// By Claude account. Codex has only the one.
    pub accounts: Vec<AccountUsage>,
}

/// Tokens by what they are billed as. The kinds don't overlap, so they add up to
/// the period's total for either provider.
#[derive(Serialize, Clone, Copy, Default)]
pub struct TokenKinds {
    pub input: KindUsage,
    pub cache_write: KindUsage,
    pub cache_read: KindUsage,
    pub output: KindUsage,
}

#[derive(Serialize, Clone, Copy, Default)]
pub struct KindUsage {
    pub tokens: u64,
    pub cost: f64,
}

#[derive(Serialize, Clone, Default)]
pub struct ModelUsage {
    pub model: String,
    pub tokens: u64,
    pub cost: f64,
    pub confidence: EstimateConfidence,
}

#[derive(Serialize, Clone, Default)]
pub struct AccountUsage {
    /// The account's config directory, which is its id everywhere else too.
    pub id: String,
    pub tokens: u64,
    pub cost: f64,
}

/// A single rate-limit gauge (e.g. the rolling 5h window or the weekly window).
#[derive(Serialize, Clone, Default)]
pub struct Gauge {
    pub used_percent: f64,
    pub window_minutes: i64,
    /// Unix seconds when this window resets, if known.
    pub resets_at: Option<i64>,
    /// Human string like "36m" or "2d 18h".
    pub resets_in: Option<String>,
}

/// A model-scoped weekly window (e.g. the Fable-only weekly limit) reported
/// alongside the all-models weekly gauge.
#[derive(Serialize, Clone, Default)]
pub struct ModelGauge {
    /// Model display name straight from the API, e.g. "Fable".
    pub model: String,
    pub gauge: Gauge,
}

/// A provider-reported quota window. Stable IDs keep display preferences and
/// alert state independent of response ordering.
#[derive(Serialize, Clone, Default)]
pub struct QuotaWindow {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub group: String,
    pub scope_model: Option<String>,
    pub scope_surface: Option<String>,
    pub gauge: Gauge,
}

/// One working directory's part, read from the `cwd` the CLIs log with every
/// session. Sessions whose directory wasn't logged share an empty `path`.
#[derive(Serialize, Clone, Default)]
pub struct ProjectUsage {
    /// The directory's last component, for display.
    pub name: String,
    pub path: String,
    pub tokens: u64,
    pub cost: f64,
}

/// One local calendar day.
#[derive(Serialize, Clone)]
pub struct DayBucket {
    pub date: String, // YYYY-MM-DD
    pub tokens: u64,
    pub cost: f64,
}

/// One Codex "free rate-limit reset" credit, as exposed by the
/// wham/rate-limit-reset-credits endpoint. Date fields are flattened from the
/// backend's RFC3339 strings to unix seconds; `expires_in` is a human
/// countdown derived from `expires_at`.
#[derive(Serialize, Clone, Default)]
pub struct ResetCredit {
    pub id: String,
    pub status: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub granted_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub expires_in: Option<String>,
    pub redeem_started_at: Option<i64>,
    pub redeemed_at: Option<i64>,
}

/// Snapshot of Codex reset credits. `available` is true only when the live
/// fetch succeeded, so the UI and the alert pipeline can distinguish "no
/// credits" from "couldn't reach the endpoint".
#[derive(Serialize, Clone, Default)]
pub struct CodexResets {
    pub available: bool,
    pub available_count: u64,
    pub credits: Vec<ResetCredit>,
}

#[derive(Serialize, Clone, Default)]
pub struct CodexUsage {
    pub available: bool,
    /// True when the live wham/usage call succeeded.
    pub live: bool,
    pub plan_type: Option<String>,
    pub primary: Option<Gauge>,   // 5h session window
    pub secondary: Option<Gauge>, // weekly window
    pub quotas: Vec<QuotaWindow>,
    pub credits: Option<f64>,
    pub updated_at: Option<i64>,
    #[serde(flatten)]
    pub history: History,
    pub health: DataHealth,
    /// Reset credits, when the live endpoint was reachable.
    pub resets: Option<CodexResets>,
}

/// Usage-credit ("extra usage") state for one Claude account, reported by the
/// same oauth usage endpoint as the rate-limit windows. The API sends amounts
/// in cents; they are converted to dollars before they reach the UI.
#[derive(Serialize, Clone, Default)]
pub struct ExtraUsage {
    /// Whether "use credits past plan limits" is switched on for the account.
    /// Read-only here — the switch itself lives in claude.ai billing settings.
    pub is_enabled: bool,
    /// Monthly spend cap in dollars, when one is set.
    pub monthly_limit: Option<f64>,
    /// Credits spent so far this month, in dollars.
    pub used_credits: Option<f64>,
    /// Percent of the monthly cap spent, straight from the API.
    pub utilization: Option<f64>,
    pub currency: Option<String>,
}

/// Banked Claude usage-limit resets (the CLI's `cedar_ember` program), reported
/// by the oauth usage endpoint. Shaped like T3 Code's contract: a count plus the
/// one grant the server says to claim next. Only grants that are claimable now
/// count — paused or expired ones are left out.
#[derive(Serialize, Clone, Default)]
pub struct ClaudeResets {
    pub available_count: u64,
    /// The grant a claim spends, when there's anything to claim.
    pub next_credit_id: Option<String>,
    /// Unix seconds when that grant stops being usable, if it has a deadline.
    pub next_expires_at: Option<i64>,
    pub next_expires_in: Option<String>,
}

/// Live rate-limit windows for one Claude account. What the logs say was used is
/// on `ClaudeUsage`, for all accounts together and split between them.
#[derive(Serialize, Clone, Default)]
pub struct ClaudeAccountUsage {
    /// Stable account identity and key: its config directory path.
    pub id: String,
    /// Display name (user-set, or derived from plan + the folder name).
    pub label: String,
    pub subscription_type: Option<String>,
    /// True for the built-in `~/.claude` account.
    pub active: bool,
    /// True for user-added directories (which can be removed); false for the
    /// built-in `~/.claude`.
    pub removable: bool,
    /// True when this account's live gauges were fetched successfully.
    pub live: bool,
    pub five_hour: Option<Gauge>,
    pub seven_day: Option<Gauge>,
    /// Model-scoped weekly window (e.g. Fable-only), when the plan has one.
    pub seven_day_model: Option<ModelGauge>,
    pub quotas: Vec<QuotaWindow>,
    /// Usage-credit state, when the endpoint reported it.
    pub extra_usage: Option<ExtraUsage>,
    /// Banked resets, when the account is eligible for them.
    pub resets: Option<ClaudeResets>,
    pub health: DataHealth,
}

#[derive(Serialize, Clone, Default)]
pub struct ClaudeUsage {
    pub available: bool,
    /// True when at least one account's live /api/oauth/usage call succeeded.
    pub live: bool,
    pub five_hour: Option<Gauge>, // active account's live 5h window
    pub seven_day: Option<Gauge>, // active account's live weekly window
    /// Active account's model-scoped weekly window (e.g. Fable-only).
    pub seven_day_model: Option<ModelGauge>,
    pub quotas: Vec<QuotaWindow>,
    /// Per-account live gauges. One entry per known account; empty for a
    /// single-account, logs-only state.
    pub accounts: Vec<ClaudeAccountUsage>,
    #[serde(flatten)]
    pub history: History,
    pub health: DataHealth,
}

#[derive(Serialize, Clone, Default)]
pub struct Usage {
    pub codex: CodexUsage,
    pub claude: ClaudeUsage,
    /// When the live gauges are from, or 0 while none have been read.
    pub generated_at: i64,
    /// Put together before every provider had answered. Only for looking at.
    pub partial: bool,
    /// Counts up with every snapshot shown. Two can share a `generated_at`.
    pub revision: u64,
    pub error: Option<String>,
}
