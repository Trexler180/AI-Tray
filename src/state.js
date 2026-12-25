// What the panel knows and how it has been set up. Every screen reads from here;
// only main.js and the actions it owns write to it.

import { accountShown, claudeAccount, CODEX_ACCOUNT, codexReserve, historyKey } from "./shared.js";
import { MINUTE } from "./format.js";

// ---------- choices kept on this machine ----------
// Read once at startup and written when they change. localStorage can refuse
// (private mode, a full disk); a choice then simply lasts until the app closes.
function stored(name) {
  try {
    return localStorage.getItem(name);
  } catch (_) {
    return null;
  }
}
function store(name, value) {
  try {
    localStorage.setItem(name, typeof value === "boolean" ? (value ? "1" : "0") : value);
  } catch (_) {}
}
const storedSwitch = (name, byDefault) => {
  const value = stored(name);
  return value === null ? byDefault : value === "1";
};

const showBurnRate = storedSwitch("showBurnRate", false);
export const prefs = {
  // Meter direction: off drains a full bar as the allowance is spent, on fills
  // an empty one instead.
  meterFillsUp: storedSwitch("meterFillsUp", false),
  // A notch marking how far through the window the clock is, so a level can be
  // read as a pace.
  meterPaceLine: storedSwitch("meterPaceLine", true),
  // A band at the end of the level for what went over the last while. Off by
  // default: it can only speak for time the app was running, which is worth
  // opting into rather than appearing unannounced. The widget has its own
  // switch, but the reach is shared (`recent_minutes` in widget.rs).
  showRecentBurn: storedSwitch("showRecentBurn", false),
  // The speed each window is going at. Unlike the run-out forecast, which goes
  // by the average since the window opened, this reacts when you speed up or
  // stop. Same source and reach as the band.
  showBurnRate,
  // How much more goes before the reset at that speed. Until it has been set it
  // follows the burn rate, which used to include it.
  showBurnProjection: storedSwitch("showBurnProjection", showBurnRate),
  // Bars carry on at their speed between refreshes, with a glow along them.
  meterMotion: storedSwitch("meterMotion", false),
  // The limits scoped to one model or surface, such as the Fable weekly.
  showModelWeekly: storedSwitch("showModelWeekly", true),

  welcomeDismissed: storedSwitch("welcomeDismissed", false),
  // One row per account on the Overview: "auto" turns it on once full cards
  // would stop fitting without a scroll.
  compactOverview: stored("compactOverview") || "auto",
  settingsSection: stored("settingsSection") || "alerts",
  windowRange: stored("windowRange") || "day",
  // The value card's days and breakdown. Shut until asked for: the limits are
  // what a tab is opened to see, and with both the panel is as tall as it goes.
  valueOpen: storedSwitch("valueOpen", false),
  valueScope: stored("valueScope") || "today",
  valueBy: stored("valueBy") || "projects",
};
export function setPref(name, value) {
  prefs[name] = value;
  store(name, value);
}

// ---------- everything else ----------
export const state = {
  data: null, // the last snapshot from Rust
  loadError: null, // why there isn't one yet, if the first try failed
  refreshFailed: false, // the numbers on screen are older than they should be
  spinning: false, // the refresh button is turning

  tab: "overview",
  creditsOpen: false, // the Credits screen, layered over any tab
  openMeter: null, // key of the meter showing how it got here
  wide: false, // the timeline in its widened panel

  history: null, // every recorded quota window
  recent: null, // what each window spent lately, by key

  // Settings kept by Rust, as it last reported them.
  notifications: {
    codex: false,
    claude: false,
    codex_resets: false,
    claude_resets: false,
    warn_levels: [90, 95],
    used_up: true,
    forecast: true,
    quiet_hours: false,
    quiet_start: 22 * 60,
    quiet_end: 8 * 60,
  },
  trayIcon: "tightest", // "tightest", "logo", or an account id
  widget: { enabled: false, tray_gap: 10, width: 114 },
  widgetPlacement: "ok", // "ok" | "vertical_taskbar" | "no_taskbar"
  widgetMonitors: [],
  // Which accounts each surface hides. Only the panel half is read here, but the
  // whole record is held so Settings can draw both switches.
  visibility: { panel_hidden: [], widget_hidden: [] },
  updates: null,
  startOnLogin: null,

  // What the last attempt at something said when it failed, by the setting or
  // thing it was about. Shown beside that control, cleared on the next try.
  errors: {},

  // Inline confirms and edits. Reset keys are "codex:<credit id>" or
  // "claude:<account id>": a Claude claim spends whichever grant the server
  // names next, so the account is the handle.
  confirmingReset: null,
  usingReset: null,
  claudeResetNotice: null, // { account, text, error }
  confirmingRemove: null,
  clearingRecord: false,
  renaming: null, // { id, draft }
  addingFolder: null, // { draft }
  expandedHealth: new Set(),
};

// ---------- where the panel was ----------
// Its window is dropped after being hidden for a while, page and all, and the
// next one should carry on where that left off. Kept as it's hidden, along with
// anything half typed. Questions waiting for an answer aren't: one that spends
// something is better asked again.
const PLACE = ["tab", "creditsOpen", "openMeter", "renaming", "addingFolder"];
export const keepPlace = () =>
  store("place", JSON.stringify(Object.fromEntries(PLACE.map((name) => [name, state[name]]))));
export function returnToPlace() {
  try {
    const place = JSON.parse(stored("place")) || {};
    for (const name of PLACE) if (name in place) state[name] = place[name];
  } catch (_) {}
}

// The reaches the recent figures offer. Under a quarter of an hour most windows
// read as 0%, the percentages providers report being too coarse to resolve it,
// and past a few hours it stops being "recent".
export const RECENT_CHOICES = [
  { minutes: 15, label: "15m" },
  { minutes: 30, label: "30m" },
  { minutes: 60, label: "1h" },
  { minutes: 180, label: "3h" },
];
export const recentMinutes = () => state.widget.recent_minutes || 60;

// ---------- which accounts are on show ----------
// Settings ignores this on purpose: it is where the switches live, so it always
// lists every account.
const panelShows = (id) => accountShown(state.visibility, "panel", id);
export const shownClaudeAccounts = () =>
  (state.data?.claude?.accounts || []).filter((a) => panelShows(claudeAccount(a.id)));
// A snapshot with no per-account list still stands for one account, the default
// folder, which the empty id keys here as it does in the widget.
export const claudeInPanel = () =>
  (state.data?.claude?.accounts || []).length
    ? shownClaudeAccounts().length > 0
    : panelShows(claudeAccount(""));
export const codexInPanel = () => panelShows(CODEX_ACCOUNT);

export const shownAccountCount = () =>
  (codexInPanel() && state.data?.codex?.available ? 1 : 0) + shownClaudeAccounts().length;

// The accounts the widget is drawing, in its own order, so Settings can offer a
// row for each and preview where they land. Identity and order only.
export function widgetAccounts() {
  const out = [];
  const add = (id, label, provider) => {
    if (accountShown(state.visibility, "widget", id)) out.push({ id, label, provider });
  };
  const { codex, claude } = state.data || {};
  if (codex?.available) add(CODEX_ACCOUNT, "Codex", "codex");
  if (claude?.available) {
    const list = claude.accounts || [];
    if (list.length) for (const a of list) add(claudeAccount(a.id), a.label || "Claude", "claude");
    else add(claudeAccount(""), "Claude", "claude");
  }
  return out;
}

// ---------- the windows one account reports ----------
// Providers' own lists when there is one. Older responses carry only named
// gauges, so those are put into the same shape here and nothing after this has
// to know there were two.
//
//   key    the recorder's key, which the history and recent figures go by
//   label  as the provider names it: "Session (5h)", "Weekly (Fable)"
//   brief  the same without the length, for a card
//   short  one word, for the timeline's margin
function describe(provider, account, q) {
  const scope = q.scope_model || q.scope_surface || "";
  const session = q.group === "session";
  const span = (Number(q.gauge.window_minutes) || 0) * MINUTE;
  const end = typeof q.gauge.resets_at === "number" ? q.gauge.resets_at * 1000 : 0;
  return {
    key: historyKey(provider, account, q.id),
    label: q.label,
    brief: session ? "Session" : q.label,
    short: session ? "Session" : scope || (q.group === "reserve" ? "Reserve" : q.label),
    group: q.group,
    scoped: !!scope,
    gauge: q.gauge,
    used: Math.min(100, Math.max(0, Number(q.gauge.used_percent) || 0)),
    // Zero when there is no telling where the window sits in time.
    span: end ? span : 0,
    start: end - span,
    end,
  };
}

const named = (id, label, group, gauge, extra) => gauge && { id, label, group, gauge, ...extra };

export function codexWindows(cx) {
  const list = cx.quotas?.length
    ? cx.quotas
    : [named("session", "Session", "session", cx.primary), named("weekly", "Weekly", "weekly", cx.secondary)];
  return list.filter((q) => q?.gauge).map((q) => describe("codex", "", q));
}

export function claudeWindows(a) {
  const model = a.seven_day_model;
  const list = a.quotas?.length
    ? a.quotas
    : [
        named("session", "Session", "session", a.five_hour),
        named("weekly", "Weekly", "weekly", a.seven_day),
        model && named("weekly_model", `Weekly (${model.model})`, "weekly", model.gauge, { scope_model: model.model }),
      ];
  return list
    .filter((q) => q?.gauge)
    .map((q) => describe("claude", a.id, q))
    .filter((w) => prefs.showModelWeekly || !w.scoped);
}

// Every live window on show, with whose it is. What the top strip, the compact
// Overview and the timeline all choose from.
export function panelWindows() {
  const out = [];
  const cx = state.data?.codex;
  if (cx?.live && codexInPanel())
    for (const w of codexWindows(cx))
      out.push({ ...w, provider: "codex", account: CODEX_ACCOUNT, accountLabel: "Codex", tab: "codex" });
  for (const a of shownClaudeAccounts().filter((x) => x.live))
    for (const w of claudeWindows(a))
      out.push({
        ...w,
        provider: "claude",
        account: claudeAccount(a.id),
        accountLabel: a.label || "Claude",
        tab: "claude",
      });
  return out;
}

// The ones that can stop you, of those: an add-on allowance can't, and a reserve
// only matters while the main limit is drained.
export function limitsInPlay() {
  const drained = codexReserve(state.data?.codex)?.drained;
  return panelWindows().filter((w) => w.group !== "additional" && (w.group !== "reserve" || drained));
}

// ---------- resets ----------
// The first to lapse is the first to go.
export const codexResets = (cx) =>
  (cx?.resets?.credits || [])
    .filter((credit) => credit.status === "available")
    .sort((a, b) => (a.expires_at ?? Infinity) - (b.expires_at ?? Infinity) || 0);
export const claudeResetCount = (a) => (a.live && a.resets?.next_credit_id ? a.resets.available_count || 0 : 0);

// The reset that would refill one of the windows above, as the key its confirm
// goes by. Null when that account has none.
export function resetKeyFor(limit) {
  if (limit.provider === "codex") {
    const credit = codexResets(state.data?.codex)[0];
    return credit ? `codex:${credit.id}` : null;
  }
  const a = shownClaudeAccounts().find((x) => claudeAccount(x.id) === limit.account);
  return a && claudeResetCount(a) ? `claude:${a.id}` : null;
}

// ---------- usage credits ----------
export const creditAccounts = () => shownClaudeAccounts().filter((a) => a.extra_usage);

// Dollars against the monthly cap, or null when there is nothing to meter:
// credits switched off, or on with no cap reported.
export function creditsOf(a) {
  const extra = a.extra_usage;
  const cap = extra?.monthly_limit || 0;
  if (!extra?.is_enabled || cap <= 0) return null;
  const used = Math.min(cap, extra.used_credits || 0);
  const usedPercent = typeof extra.utilization === "number" ? extra.utilization : (used / cap) * 100;
  return { used, cap, usedPercent: Math.min(100, Math.max(0, usedPercent)) };
}
