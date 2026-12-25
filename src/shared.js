// Helpers used by both windows. The panel and the taskbar widget draw the same
// gauges, so the pace mark in particular has to be computed by one function —
// two copies would drift the moment either is tweaked.

export const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// The recorder's key for one quota window — `provider|account|window`, exactly
// as windows_history.rs writes it, so a bar on screen can be matched to the
// history recorded for it. Codex has no account discriminator.
export const historyKey = (provider, account, id) => `${provider}|${account}|${id}`;

// The key for whichever window fills a group ("session", "weekly") on one
// account. The recorder keys by quota id when the provider reports a quota
// list, and by a fixed name when it doesn't (see `usage_windows` in alerts.rs);
// both windows have to resolve that the same way or the widget and the panel
// would look up different records for the same bar.
export function groupKey(provider, account, quotas, group, fallbackId) {
  if (!quotas?.length) return historyKey(provider, account, fallbackId);
  const inGroup = quotas.filter((q) => q.group === group);
  // A group can hold more than one window: the weekly group carries both the
  // all-models limit and any model- or surface-scoped one (the Fable weekly).
  // The bar is showing the unscoped window, so that is the one to match.
  const match = inGroup.find((q) => !q.scope_model && !q.scope_surface) || inGroup[0];
  return match ? historyKey(provider, account, match.id) : null;
}

// ---------- Codex Luna Reserve ----------
// The separately metered allowance Codex opens once the regular limit is
// drained. The backend files it under the "reserve" group; everything that
// isn't reserve or another add-on allowance is the main limit.
//
// Returns null when the account has no reserve. `drained` means a main window
// is used up — the moment the reserve is what's being spent — and `primary` is
// the reserve window closest to running out, which is the one worth drawing
// when there's room for only one. The panel and the widget both read this, so
// they can't disagree about whether the reserve is in play.
export function codexReserve(cx) {
  const quotas = cx?.quotas || [];
  const reserve = quotas.filter((q) => q.group === "reserve" && q.gauge);
  if (!reserve.length) return null;
  const main = quotas.filter((q) => q.group !== "reserve" && q.group !== "additional");
  const mainGauges = main.length
    ? main.map((q) => q.gauge)
    : [cx.primary, cx.secondary].filter(Boolean);
  const used = (g) => Number(g?.used_percent) || 0;
  const primary = reserve.reduce((a, b) => (used(b.gauge) > used(a.gauge) ? b : a));
  return {
    quotas: reserve,
    primary,
    drained: mainGauges.some((g) => used(g) >= 100),
    spent: used(primary.gauge) >= 100,
  };
}

// How far through its window a gauge is, 0..100. Null when the provider didn't
// report a window length, which is also what a cap with no clock behind it
// (usage credits) gets — there is no "through the window" to show.
export function elapsedPercent(g, nowMs = Date.now()) {
  if (!g || typeof g.resets_at !== "number") return null;
  const span = (Number(g.window_minutes) || 0) * 60000;
  if (span <= 0) return null;
  const end = g.resets_at * 1000;
  return clamp(((nowMs - (end - span)) / span) * 100, 0, 100);
}

// ---------- forecast ----------
// Whether a window will run out before it resets, and how worried a meter
// should look. Mirrors forecast.rs, which drives the tray icon and the
// notifications from the same rule — the panel calling a window "fine" while
// the tray icon calls it critical would be worse than either alone.
export const LOW_PERCENT = 80;
export const CRIT_PERCENT = 95;
// A fast first hour on an empty window is normal; "out by 2 pm" at 20% used
// would be noise.
export const FORECAST_FLOOR = 50;
const MIN_ELAPSED_FRACTION = 0.1;
const MIN_ELAPSED_SECS = 10 * 60;
const SLACK_SECS = 120;

// Unix seconds when the window reaches 100% at its average pace so far, when
// that comes before it resets; otherwise null.
export function runsOutAt(g, nowMs = Date.now()) {
  const used = Number(g?.used_percent) || 0;
  if (used < FORECAST_FLOOR || used >= 100) return null;
  if (typeof g.resets_at !== "number") return null;
  const now = Math.floor(nowMs / 1000);
  const span = (Number(g.window_minutes) || 0) * 60;
  if (span <= 0 || g.resets_at <= now) return null;
  const elapsed = span - (g.resets_at - now);
  if (elapsed < MIN_ELAPSED_SECS || elapsed < span * MIN_ELAPSED_FRACTION) return null;
  const at = now + Math.round((100 - used) / (used / elapsed));
  return at < g.resets_at - SLACK_SECS ? at : null;
}

// "ok" | "low" | "crit" | "out", calm to worst.
export const TIERS = ["ok", "low", "crit", "out"];
export function meterTier(g, nowMs = Date.now()) {
  const used = Number(g?.used_percent) || 0;
  if (used >= 100) return "out";
  if (used >= CRIT_PERCENT || runsOutAt(g, nowMs) !== null) return "crit";
  if (used >= LOW_PERCENT) return "low";
  return "ok";
}

// `limits` ({ gauge, … }) with the one to worry about first at the front: the
// worst tier; among windows heading for empty, the one that gets there soonest
// (a session out in 40 minutes beats a weekly out on Thursday, whatever their
// percentages); then the least left, then the soonest reset. tray.rs ranks the
// same way.
export function byUrgency(limits, nowMs = Date.now()) {
  const rank = (limit) => {
    const tier = meterTier(limit.gauge, nowMs);
    const runsOut = tier === "crit" ? runsOutAt(limit.gauge, nowMs) ?? nowMs / 1000 : null;
    return [
      TIERS.indexOf(tier),
      runsOut === null ? 0 : -runsOut,
      Number(limit.gauge.used_percent) || 0,
      -(limit.gauge.resets_at ?? Number.MAX_SAFE_INTEGER),
    ];
  };
  return limits
    .filter((limit) => limit?.gauge)
    .map((limit) => ({ limit, rank: rank(limit) }))
    .sort((a, b) => {
      // Lexicographic: the first field that differs decides.
      const i = a.rank.findIndex((field, at) => field !== b.rank[at]);
      return i < 0 ? 0 : b.rank[i] - a.rank[i];
    })
    .map(({ limit }) => limit);
}

// The one at the front, or null for an empty list.
export const tightestLimit = (limits, nowMs = Date.now()) => byUrgency(limits, nowMs)[0] ?? null;

// ---------- account visibility ----------
// The key an account is shown or hidden by, on both surfaces. Claude accounts
// are identified everywhere else by their config directory, so that is what
// this keys on; Codex is a single login with no directory behind it and gets a
// fixed id. Prefixed so the two providers can never collide on a bare path.
export const CODEX_ACCOUNT = "codex";
export const claudeAccount = (id) => `claude:${id}`;

// Whether one account is drawn on one surface ("panel" | "widget"). The stored
// list is of *hidden* ids, so anything the file has never heard of — a folder
// added since it was written — shows by default.
export function accountShown(visibility, surface, id) {
  return !(visibility?.[`${surface}_hidden`] || []).includes(id);
}

// ---------- widget layout ----------
// Split the widget's accounts into its rows. Lives here because the panel
// draws a preview of the same arrangement in Settings — two copies of this rule
// would drift the moment either was tweaked, and the preview would then be
// quietly lying about where things land.
//
// The widget has room for two rows and shares each row's width equally between
// the accounts on it, so an account alone on a row spans the whole widget.
// `pinned` (account id → "top" | "bottom") is therefore the entire layout
// vocabulary: pinning one account to one row and the rest to the other is how
// you give the full width to an account that isn't the one the balanced split
// happens to leave over.
//
// Anything unpinned keeps the flow the widget has always used — ceil(n/2) on
// top — filling in around whatever was pinned. An empty row is dropped rather
// than drawn, so pinning everything to one row is also how you ask for a
// single row of full-height bars.
export function widgetRows(list, pinned = {}) {
  if (list.length <= 1) return [list];
  const rowOf = (a) => pinned?.[a.id];
  const top = new Set(list.filter((a) => rowOf(a) === "top"));
  const bottom = new Set(list.filter((a) => rowOf(a) === "bottom"));
  // Never fewer than what is already pinned there: the pin is the instruction,
  // and the balanced split is only the fallback for everything else.
  const wanted = Math.max(top.size, Math.ceil(list.length / 2));
  for (const a of list) {
    if (rowOf(a)) continue;
    (top.size < wanted ? top : bottom).add(a);
  }
  // Membership is decided above; position inside a row is not. A pin says which
  // row an account belongs on, so Codex-then-Claude reading order still holds
  // within each one rather than pinned accounts jumping to the front.
  return [list.filter((a) => top.has(a)), list.filter((a) => bottom.has(a))].filter(
    (row) => row.length
  );
}

// ---------- burn rate ----------
// How fast one window is being spent, read from what the recorder measured over
// the recent reach (see `recent_in` in windows_history.rs), and whether that
// speed outruns the window: the allowance left divided by the time left until
// it resets is the fastest rate that still lasts, so `ratio` above 1 means the
// meter empties before the window refills it.
//
// Null when there is nothing honest to say: no gauge, no record, a record that
// stretches too far past the reach to stand for it (`matched`), or one that
// covers too short a stretch for the providers' whole-percent readings to
// resolve a speed from.
export const BURN_MIN_SECONDS = 5 * 60;

export function burnRate(g, recent, now = Date.now()) {
  if (!g || !recent?.matched) return null;
  const covered = Number(recent.covered_seconds) || 0;
  if (covered < BURN_MIN_SECONDS) return null;
  const perHour = Math.max(0, Number(recent.spent) || 0) / (covered / 3600);
  const used = clamp(Number(g.used_percent) || 0, 0, 100);
  const left = 100 - used;
  const hoursLeft =
    typeof g.resets_at === "number" ? Math.max(0, (g.resets_at * 1000 - now) / 3600000) : null;
  // Hours until empty at this speed; Infinity while nothing is being spent.
  const emptyIn = perHour > 0 ? left / perHour : Infinity;
  // How much more would go before the reset, capped at what is left.
  const projected = hoursLeft === null ? null : Math.min(left, perHour * hoursLeft);
  let ratio = null;
  if (hoursLeft !== null && hoursLeft > 0) {
    const sustainable = left / hoursLeft;
    ratio = sustainable > 0 ? perHour / sustainable : perHour > 0 ? Infinity : 0;
  }
  let level;
  if (perHour < 0.05) level = "idle";
  else if (ratio === null || ratio < 0.75) level = "calm";
  else if (ratio < 1) level = "tight";
  else level = "over";
  return { perHour, emptyIn, hoursLeft, projected, ratio, level };
}

// "14%/h", "0.6%/h" — whole percents once the figure is big enough that the
// decimal is noise.
export function rateText(perHour) {
  return `${perHour >= 10 ? perHour.toFixed(0) : perHour.toFixed(1)}%/h`;
}

// ---------- which snapshot is newer ----------
// By Rust's own count. The time in one is no guide: a round's first numbers and
// its last can be from the same second.
export const isNewer = (snapshot, shown) =>
  !!snapshot && (!shown || snapshot.revision > shown.revision);

// ---------- live motion ----------
// Where a meter has probably got to since it was last read, carrying on at its
// recent speed. Never past 100%, and never past the reset: after that the
// window starts over and the next refresh says where it really is.
export function estimateUsed(used, perHour, sinceMs, untilResetMs = Infinity) {
  const hours = Math.max(0, Math.min(sinceMs, untilResetMs)) / 3600000;
  return clamp(used + Math.max(0, perHour) * hours, 0, 100);
}

// How long one sweep of the glow takes, in seconds: quicker the harder the
// window is being spent, so speed can be read at a glance even though the bar
// itself barely moves. Sub-linear so a heavy burn doesn't turn into a strobe.
export function flowSeconds(perHour) {
  if (!(perHour > 0)) return null;
  return clamp(16 / Math.pow(perHour, 0.6), 0.9, 8);
}
