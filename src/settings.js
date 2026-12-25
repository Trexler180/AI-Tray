// Settings, one section at a time. Like the other screens this only draws; the
// `data-` attributes are matched to what they do in main.js.

import { accountShown, claudeAccount, CODEX_ACCOUNT, esc, widgetRows } from "./shared.js";
import { agoText, clockTime, fmtDate } from "./format.js";
import { checkIcon, closeIcon, editIcon, minusIcon, nextIcon, openIcon, plusIcon } from "./icons.js";
import { healthOk, healthTitle, isLoading } from "./health.js";
import { meter } from "./meter.js";
import { COMPACT_FROM } from "./screens.js";
import {
  codexInPanel,
  creditAccounts,
  prefs,
  RECENT_CHOICES,
  recentMinutes,
  shownClaudeAccounts,
  state,
  widgetAccounts,
} from "./state.js";

const SECTIONS = {
  alerts: ["Alerts", alerts],
  display: ["Display", display],
  widget: ["Widget", widget],
  accounts: ["Accounts", accounts],
  advanced: ["Advanced", advanced],
};

export function settingsScreen() {
  const at = SECTIONS[prefs.settingsSection] ? prefs.settingsSection : "alerts";
  const nav = `<div class="segs" role="tablist" aria-label="Settings sections">${Object.entries(SECTIONS)
    .map(
      ([key, [label]]) =>
        `<button type="button" role="tab" aria-selected="${key === at}" class="${key === at ? "on" : ""}" data-settings-section="${key}">${label}</button>`
    )
    .join("")}</div>`;
  return { head: "<h1>Settings</h1>", body: nav + SECTIONS[at][1]() };
}

// ---------- the pieces ----------
const group = (title, rows, note = "") =>
  `<section class="group"><h3>${title}</h3>${rows ? `<div class="grp">${rows}</div>` : ""}${note}</section>`;

const lab = (label, sub = "") => `<span class="lab">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ""}</span>`;

const toggle = (label, sub, attrs, on, tone = "") =>
  `<label class="grp-row">${lab(label, sub)}<input class="sw ${tone}" type="checkbox" role="switch" ${attrs} ${on ? "checked" : ""} /></label>`;

const pref = (name, label, sub) => toggle(label, sub, `data-pref="${name}"`, prefs[name]);

// A row whose choices need the full width under its label.
const choices = (label, sub, buttons) =>
  `<div class="grp-row col">${lab(label, sub)}<div class="chips">${buttons}</div></div>`;

const choice = (attrs, label, on) =>
  `<button type="button" class="chip${on ? " on" : ""}" aria-pressed="${!!on}" ${attrs}>${esc(label)}</button>`;

const failed = (what) => `<div class="banner" role="alert">${what}</div>`;
const note = (text) => `<p class="note">${text}</p>`;

// ---------- Alerts ----------
const WARN_CHOICES = [50, 75, 90, 95];
const minutesToTime = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function alerts() {
  const n = state.notifications;
  const levels = new Set(n.warn_levels || []);
  const provider = (key, label, sub, tone) => toggle(label, sub, `data-notify-provider="${key}"`, n[key], tone);
  const quiet = n.quiet_hours
    ? `<div class="grp-row still">${lab("From")}<span class="times">
        <input class="field time" type="time" data-quiet="quiet_start" value="${minutesToTime(n.quiet_start)}" aria-label="Quiet hours start" />
        to
        <input class="field time" type="time" data-quiet="quiet_end" value="${minutesToTime(n.quiet_end)}" aria-label="Quiet hours end" /></span></div>`
    : "";
  return (
    group(
      "Limits",
      provider("codex", "Codex limits", "Warnings, run-outs and resets", "codex") +
        provider("claude", "Claude limits", "Warnings, run-outs and resets", "claude") +
        choices(
          "Warn at",
          "Each one once per window",
          WARN_CHOICES.map((level) => choice(`data-warn-level="${level}"`, `${level}%`, levels.has(level))).join("") +
            choice(`data-alert-flag="used_up"`, "Used up", n.used_up) +
            choice(`data-alert-flag="forecast"`, "Will run out early", n.forecast)
        ) +
        toggle("Quiet hours", n.quiet_hours ? "Nothing pops up in between" : "Hold alerts overnight", `data-alert-switch="quiet_hours"`, n.quiet_hours) +
        quiet,
      state.errors.alertOptions ? failed("Couldn't save the alert options. Try again.") : ""
    ) +
    group(
      "Resets",
      provider("codex_resets", "Codex reset credits", "When a free reset is granted", "codex") +
        provider("claude_resets", "Claude resets", "When one is banked, or about to lapse", "claude"),
      state.errors.notify ? failed("Couldn't save that alert setting. Try again.") : ""
    )
  );
}

// ---------- Display ----------
// A made-up window with something for every mark to show, so a switch can be
// judged by what it does and not by a description of it.
function sample() {
  const now = Date.now();
  const g = { used_percent: 46, window_minutes: 300, resets_at: Math.round(now / 1000) + 110 * 60 };
  const recent = { spent: 9, covered_seconds: 3600, matched: true };
  const keys = [
    prefs.meterPaceLine && ["pace", "an even pace"],
    prefs.showRecentBurn && ["lately", `last ${agoText(recentMinutes() * 60000)}`],
    prefs.showBurnProjection && ["ahead", "gone by the reset"],
  ].filter(Boolean);
  return `<div class="sample">
    ${meter("Sample session", g, { prefs, recent, readAt: now, now, key: "sample", still: true })}
    ${keys.length ? `<div class="keys ${prefs.meterFillsUp ? "fills" : "drains"}">${keys.map(([k, text]) => `<span><i class="key ${k}"></i>${esc(text)}</span>`).join("")}</div>` : ""}
  </div>`;
}

// The names behind the scoped-limits switch, so it can say what it shows and
// isn't offered to accounts that have none.
function scopeNames() {
  const names = shownClaudeAccounts().flatMap((a) =>
    a.quotas?.length
      ? a.quotas.map((q) => q.scope_model || q.scope_surface)
      : [a.seven_day_model?.model]
  );
  return [...new Set(names.filter(Boolean))];
}

function display() {
  const scopes = scopeNames();
  const reads = prefs.showRecentBurn || prefs.showBurnRate || prefs.showBurnProjection || prefs.meterMotion;
  const trayChoices = [["tightest", "Tightest limit"], ["logo", "Plain logo"]];
  if (codexInPanel() && state.data.codex.available) trayChoices.push([CODEX_ACCOUNT, "Codex"]);
  for (const a of shownClaudeAccounts()) trayChoices.push([claudeAccount(a.id), a.label || "Claude"]);
  const compact = [["auto", `From ${COMPACT_FROM} accounts`], ["on", "Always"], ["off", "Never"]];
  return (
    group(
      "Meters",
      sample() +
        pref("meterFillsUp", "Fill up as you use", `${prefs.meterFillsUp ? "Empty at first, full" : "Full at first, empty"} when used up. The widget too.`) +
        pref("meterPaceLine", "Pace mark", "Where an even pace would have the bar by now") +
        pref("showRecentBurn", "Recent usage", "Sets what went lately apart, at the bar's end") +
        pref("showBurnRate", "Burn rate", "› will last, ›› close, ››› runs out before the reset") +
        pref("showBurnProjection", "Run-out projection", "Stripes for how much more goes by the reset") +
        pref("meterMotion", "Live motion", "Bars keep moving between refreshes") +
        (reads || state.widget.show_recent
          ? choices(
              "How far back",
              state.widget.show_recent ? "What counts as lately, here and on the widget" : "What counts as lately",
              RECENT_CHOICES.map((c) => choice(`data-recent-minutes="${c.minutes}"`, c.label, c.minutes === recentMinutes())).join("")
            )
          : "") +
        (scopes.length ? pref("showModelWeekly", "Scoped limits", `Also show the ${scopes.join(" and ")} limit`) : ""),
      reads ? note("Speeds come from this app's own record, so they only cover time it was running.") : ""
    ) +
    group(
      "Layout",
      choices("Compact Overview", "One row per account instead of full cards", compact.map(([v, l]) => choice(`data-compact="${v}"`, l, prefs.compactOverview === v)).join("")) +
        choices("Tray icon", "The ring shows what's left: amber when low, red when running out", trayChoices.map(([v, l]) => choice(`data-tray-icon="${esc(v)}"`, l, state.trayIcon === v)).join(""))
    )
  );
}

// ---------- Widget ----------
// One picker per account over a miniature of where they land. Only from two
// accounts up: with one there is a single full-width bar whatever is picked.
function widgetLayout() {
  const list = widgetAccounts();
  if (list.length < 2) return "";
  const rowOf = (id) => state.widget.account_rows?.[id] || "auto";
  // The widget's own rule for splitting rows, so the miniature can't promise an
  // arrangement the taskbar won't draw.
  const preview = widgetRows(list, state.widget.account_rows)
    .map((row) => `<div>${row.map((a) => `<span class="${a.provider}">${esc(a.label)}</span>`).join("")}</div>`)
    .join("");
  return (
    `<div class="grp-row col still">${lab("Layout", "Which row each account sits on. Alone on a row means full width.")}
      <div class="mini">${preview}</div></div>` +
    list
      .map(
        (a) => `<div class="grp-row still" data-key="${esc(a.id)}"><span class="lab who"><i class="dot ${a.provider}"></i>${esc(a.label)}</span>
        <span class="chips">${[["auto", "Auto"], ["top", "Top"], ["bottom", "Bottom"]]
          .map(([value, label]) => choice(`data-widget-row="${esc(a.id)}" data-value="${value}"`, label, rowOf(a.id) === value))
          .join("")}</span></div>`
      )
      .join("")
  );
}

const PLACEMENT = {
  vertical_taskbar:
    "Your taskbar is on a side of the screen. The widget needs a wide strip, so it stays hidden until the taskbar is along the top or bottom.",
  no_taskbar:
    "There's no taskbar on this screen right now: it's set to auto-hide, or it's on another display. The widget waits rather than float over your windows.",
};

function widget() {
  const w = state.widget;
  const option = (name, label, sub, on) => toggle(label, sub, `data-widget-option="${name}"`, on);
  let rows = toggle("Show on the taskbar", "A small strip of meters, always on top", "data-widget-enabled", w.enabled);
  if (w.enabled) {
    rows +=
      option("show_pace", "Pace marks", "Where an even pace would have each bar", w.show_pace !== false) +
      option("show_weekly", "Weekly bars", "A thinner bar under each session", w.show_weekly !== false) +
      option("show_figures", "Percentages", "Beside the names, once every bar has the room", w.show_figures !== false) +
      option("show_recent", "Recent usage", "Underlines what went lately, at the bar's end", w.show_recent === true) +
      widgetLayout();
    // Dragging keeps to one taskbar, so this is the only way across screens.
    if (state.widgetMonitors.length > 1)
      rows += choices(
        "Display",
        "Which taskbar it sits on",
        state.widgetMonitors
          .map((m) =>
            choice(
              `data-widget-monitor="${esc(m.name)}"${m.usable ? "" : ` disabled data-tip="No taskbar on this display"`}`,
              m.label,
              m.selected
            )
          )
          .join("")
      );
    rows += `<div class="grp-row still">${lab("Width", "Or drag either end of it")}
        <span class="stepper"><button type="button" class="ib boxed" data-widget-width="-10" aria-label="Narrower">${minusIcon(12)}</button>
        <b>${Math.round(w.width || 114)} px</b>
        <button type="button" class="ib boxed" data-widget-width="10" aria-label="Wider">${plusIcon(12)}</button></span></div>
      <div class="grp-row still">${lab("Position and size", "Drag it along the taskbar to move it")}
        <button type="button" class="btn quiet" data-widget-reset>Reset</button></div>`;
  }
  const trouble = w.enabled && PLACEMENT[state.widgetPlacement];
  return group(
    "Taskbar widget",
    rows,
    (trouble ? `<div class="banner warn" role="status">${esc(trouble)}</div>` : "") +
      (state.errors.widget ? failed(`Couldn't read the widget settings. ${esc(state.errors.widget)}`) : "") +
      note("Windows doesn't let apps add to the taskbar itself, so this floats on top of it. Hover it for exact numbers, click it to open the panel.")
  );
}

// ---------- Accounts ----------
// Which surfaces draw one account. A labelled pair reads as the one choice it
// is, where two switches on a row read as two unrelated settings.
function shownOn(id) {
  return `<div class="shown-on"><span>Show in</span><span class="chips">${[["panel", "App"], ["widget", "Widget"]]
    .map(([surface, label]) => {
      const on = accountShown(state.visibility, surface, id);
      return `<button type="button" class="chip${on ? " on" : ""}" role="switch" aria-checked="${on}" data-vis-surface="${surface}" data-value="${esc(id)}">${label}</button>`;
    })
    .join("")}</span></div>`;
}

function accountRow({ id, label, badge = "", path = "", actions = "", below }) {
  return `<div class="grp-row col still" data-key="${esc(id)}">
    <div class="acct-line"><span class="lab"><span class="who">${esc(label)}</span>${badge}${path ? `<small class="path">${esc(path)}</small>` : ""}</span>${actions}</div>
    ${below}</div>`;
}

const defaultPill = `<span class="pill">default</span>`;

function claudeRow(a) {
  if (state.renaming?.id === a.id)
    return `<div class="grp-row still" data-key="${esc(a.id)}">
      <input class="field" data-rename-input type="text" maxlength="40" value="${esc(state.renaming.draft)}" placeholder="Account name" aria-label="Account name" />
      <button type="button" class="ib boxed ok" data-rename-save aria-label="Save" data-tip="Save\nEnter">${checkIcon(13)}</button>
      <button type="button" class="ib boxed" data-rename-cancel aria-label="Cancel" data-tip="Cancel\nEsc">${closeIcon(13)}</button></div>`;
  // Forgetting a folder takes the same two steps as spending a reset.
  const confirming = state.confirmingRemove === a.id;
  const actions = !a.id
    ? ""
    : confirming
      ? `<span class="confirm"><span>Stop tracking it?</span>
          <button type="button" class="ib boxed bad" data-remove-confirm="${esc(a.id)}" aria-label="Remove ${esc(a.label)}" data-tip="Remove">${checkIcon(13)}</button>
          <button type="button" class="ib boxed" data-remove-cancel aria-label="Keep it" data-tip="Keep it">${closeIcon(13)}</button></span>`
      : `<span class="acts"><button type="button" class="ib boxed" data-rename="${esc(a.id)}" aria-label="Rename ${esc(a.label)}" data-tip="Rename">${editIcon(13)}</button>${
          a.removable
            ? `<button type="button" class="ib boxed" data-remove="${esc(a.id)}" aria-label="Remove ${esc(a.label)}" data-tip="Stop tracking this folder">${closeIcon(13)}</button>`
            : ""
        }</span>`;
  return accountRow({
    id: claudeAccount(a.id),
    label: a.label,
    badge: a.active ? defaultPill : "",
    path: a.id,
    actions,
    below: confirming ? note("Its sign-in and its logs stay on disk.") : shownOn(claudeAccount(a.id)),
  });
}

// A second login kept in its own CLAUDE_CONFIG_DIR.
function addFolder() {
  if (!state.addingFolder)
    return `<button type="button" class="btn quiet wide" data-add-folder>${plusIcon(12)} Add a Claude folder</button>`;
  return `<div class="add-folder"><input class="field" data-folder-input type="text" value="${esc(state.addingFolder.draft)}"
        placeholder="Path to a Claude config folder" aria-label="Path to a Claude config folder" />
      <button type="button" class="ib boxed ok" data-folder-save aria-label="Add" data-tip="Add\nEnter">${checkIcon(13)}</button>
      <button type="button" class="ib boxed" data-folder-cancel aria-label="Cancel" data-tip="Cancel\nEsc">${closeIcon(13)}</button></div>
    ${note("A folder with its own <code>.credentials.json</code>, such as a second <code>CLAUDE_CONFIG_DIR</code>.")}
    ${state.errors.addFolder ? failed(esc(state.errors.addFolder)) : ""}`;
}

function accounts() {
  const { codex: cx, claude: cl } = state.data;
  let rows = cx.available
    ? accountRow({
        id: CODEX_ACCOUNT,
        label: "Codex",
        badge: cx.plan_type ? `<span class="pill">${esc(cx.plan_type)}</span>` : "",
        path: "~/.codex",
        below: shownOn(CODEX_ACCOUNT),
      })
    : "";
  if (cl.accounts?.length) rows += cl.accounts.map(claudeRow).join("");
  // A snapshot with no per-account list still stands for the default folder.
  // Without a row it would be the one account that couldn't be hidden.
  else if (cl.available) rows += claudeRow({ id: "", label: "Claude", active: true, removable: false });
  const credits =
    creditAccounts().length || (codexInPanel() && typeof cx.credits === "number")
      ? group(
          "Usage credits",
          `<button type="button" class="grp-row" data-credits>${lab("Manage credits", "Monthly caps and the past-limits switch")}${nextIcon(12)}</button>`
        )
      : "";
  return (
    group(
      "Accounts",
      rows,
      (state.errors.removeFolder ? failed(`Couldn't remove that folder. ${esc(state.errors.removeFolder)}`) : "") +
        (rows ? note("Hiding an account only takes it off that surface. Its usage is still collected.") : "") +
        addFolder()
    ) + credits
  );
}

// ---------- Advanced ----------
function source(key, label, health, estimate = null, localIsNormal = false) {
  if (!health) return "";
  const expanded = state.expandedHealth.has(key);
  const fact = (name, value) => (value ? `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>` : "");
  const files = [
    [health.files_scanned, "read"],
    [health.files_cached, "unchanged"],
    [health.files_skipped, "skipped"],
  ].filter(([n]) => n);
  const detail = expanded
    ? `<div class="source"><dl>
        ${fact("Last update", health.fetched_at && clockTime(health.fetched_at))}
        ${fact("Last attempt", health.attempted_at && clockTime(health.attempted_at))}
        ${fact("Last error", health.error_message)}
        ${fact("Files", files.map(([n, what]) => `${n} ${what}`).join(", "))}
        ${fact("Prices", estimate?.pricing_reviewed_at && `${estimate.catalog_version}, reviewed ${estimate.pricing_reviewed_at}`)}
      </dl><button type="button" class="btn quiet" data-health-copy="${esc(JSON.stringify({ health, estimate }, null, 2))}">Copy diagnostics</button>${
        key.endsWith("history") ? `<button type="button" class="btn quiet" data-cache-clear>Rebuild from the logs</button>` : ""
      }</div>`
    : "";
  return `<div class="grp-item" data-key="${esc(key)}"><button type="button" class="grp-row" data-health-toggle="${esc(key)}" aria-expanded="${expanded}">
      <i class="dot ${healthOk(health, localIsNormal) ? "ok" : isLoading(health) ? "" : "warn"}"></i><span class="lab">${esc(label)}</span>
      <span class="src">${esc(healthTitle(health))}</span><span class="turn">${openIcon(12)}</span></button>${detail}</div>`;
}

// Unlike the log indexes this record can't be rebuilt, so the row says how much
// of it there is before offering to throw it away.
function recordRow() {
  const series = state.history?.series || [];
  const n = series.reduce((sum, s) => sum + (s.instances || []).length, 0);
  const since = state.history?.recording_since;
  const sub = n
    ? `${n} window${n === 1 ? "" : "s"} across ${series.length} limit${series.length === 1 ? "" : "s"}${since ? `, since ${fmtDate(since)}` : ""}`
    : "Nothing recorded yet";
  const action = state.clearingRecord
    ? `<span class="confirm"><span>Can't be undone</span>
        <button type="button" class="ib boxed bad" data-record-confirm aria-label="Clear the record" data-tip="Clear it">${checkIcon(13)}</button>
        <button type="button" class="ib boxed" data-record-cancel aria-label="Keep it" data-tip="Keep it">${closeIcon(13)}</button></span>`
    : `<button type="button" class="btn quiet" data-record-clear${n ? "" : " disabled"}>Clear</button>`;
  return `<div class="grp-row still">${lab("Quota window history", sub)}${action}</div>`;
}

function advanced() {
  const { codex: cx, claude: cl } = state.data;
  return (
    group(
      "Where the numbers come from",
      source("codex-quota", "Codex limits", cx.health) +
        source("codex-history", "Codex value", cx.history_health, cx.estimate, true) +
        (cl.accounts || []).map((a) => source(`claude:${a.id}`, a.label, a.health)).join("") +
        source("claude-history", "Claude value", cl.history_health, cl.estimate, true) +
        recordRow(),
      state.errors.record ? failed("Couldn't clear the record. Try again.") : ""
    ) + about()
  );
}

// ---------- About ----------
const channelName = (channel) => (channel === "nightly" ? "Nightly" : "Stable");

function updateLine(u) {
  const status = u.status || { kind: "idle" };
  const check = `<button type="button" class="btn quiet" data-update-check>Check now</button>`;
  switch (status.kind) {
    case "checking":
      return ["Checking…", ""];
    case "up_to_date":
      return ["Up to date", check];
    case "available":
      return [`${channelName(status.channel)} ${status.version} is ready`, `<button type="button" class="btn codex" data-update-install>Install and restart</button>`];
    case "downloading":
      return [`Downloading… ${status.percent}%`, ""];
    case "installing":
      return [`Installing ${status.version}… the app will restart`, ""];
    case "error":
      return ["Couldn't check for updates", check];
    default:
      return [u.last_checked_at ? `Last checked ${clockTime(u.last_checked_at)}` : "Not checked yet", check];
  }
}

function about() {
  const u = state.updates;
  if (!u) return "";
  const [line, action] = updateLine(u);
  // Nightly reads the stable feed too, so switching to it never strands anyone
  // behind a stable release; switching back waits for stable to overtake.
  const channel = u.channel || "stable";
  return group(
    "About",
    `<div class="grp-row still">${lab(`${channelName(u.current_channel)} ${u.current_version}`, line)}${action}</div>` +
      choices(
        "Update channel",
        channel === "nightly" ? "Every build as it's made, and stable when that's newer" : "Tested releases only",
        ["stable", "nightly"].map((c) => choice(`data-update-channel="${c}"`, channelName(c), c === channel)).join("")
      ) +
      toggle("Check for updates", "In the background, every few hours", `data-update-toggle="check_automatically"`, u.settings.check_automatically) +
      toggle("Install automatically", "Update and restart without asking", `data-update-toggle="install_automatically"`, u.settings.install_automatically) +
      (state.startOnLogin === null
        ? ""
        : toggle("Start with Windows", "Opens in the tray when you sign in", "data-start-on-login", state.startOnLogin)),
    // The raw error can be long, and the row above keeps its height.
    (u.status?.kind === "error" ? failed(esc(u.status.message)) : "") +
      (state.errors.update ? failed("Couldn't save the update setting. Try again.") : "") +
      (state.errors.startOnLogin ? failed("Couldn't change the startup setting. Try again.") : "")
  );
}
