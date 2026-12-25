// The Overview, the two provider tabs, the Credits screen and the timeline's
// frame. Each returns { head, body }: the head stays put while the body scrolls.
//
// These only describe a screen. What a press does is in main.js, found by the
// `data-` attribute on the thing pressed.

import { byUrgency, codexReserve, esc, meterTier, runsOutAt, tightestLimit } from "./shared.js";
import { aboutText, atText, clockTime, DAY, fmtDate, gapText, untilText, usd, whenShort } from "./format.js";
import {
  alertIcon,
  backIcon,
  bellIcon,
  checkIcon,
  closeIcon,
  expandIcon,
  nextIcon,
  powerIcon,
  providerIcon,
  refreshIcon,
  resetIcon,
  shrinkIcon,
  widgetIcon,
} from "./icons.js";
import {
  claudeInPanel,
  claudeResetCount,
  claudeWindows,
  codexInPanel,
  codexResets,
  codexWindows,
  creditAccounts,
  creditsOf,
  limitsInPlay,
  panelWindows,
  prefs,
  resetKeyFor,
  shownAccountCount,
  shownClaudeAccounts,
  state,
} from "./state.js";
import { burndown, burndownModel } from "./burndown.js";
import { creditsMeter, meter } from "./meter.js";
import { healthBadge, isLoading } from "./health.js";
import { rangeControl, recordedInstances, timeline } from "./timeline.js";
import { valueCard } from "./value.js";

// ---------- shared pieces ----------
// The right end of every head: when the numbers are from, then whatever acts on
// the panel, always in the same order and the same size.
function headRight(extra = "") {
  const { data, refreshFailed, spinning } = state;
  const stamp = data?.generated_at
    ? `<span class="stamp" data-tip="${esc(
        `Last updated ${clockTime(data.generated_at)}\nEvery minute while this is open`
      )}">${esc(clockTime(data.generated_at))}</span>`
    : "";
  const label = refreshFailed && !spinning ? "Refresh failed. Try again" : "Refresh";
  return `<span class="head-right">${stamp}${extra}<button type="button" class="ib${
    spinning ? " busy" : refreshFailed ? " warn" : ""
  }" id="refresh" data-refresh data-tip="${label}\nF5" aria-label="${label}">${refreshIcon(15)}</button></span>`;
}

const head = (title, extras = "", right = headRight()) => `<h1>${esc(title)}</h1>${extras}${right}`;

const pill = (text, cls = "", tip = "") =>
  `<span class="pill${cls ? ` ${cls}` : ""}"${tip ? ` data-tip="${esc(tip)}"` : ""}>${esc(text)}</span>`;

// The pills beside a name, most important first: ones that don't fit are dropped
// whole. A source that needs mentioning outranks the rest, which are always
// there to be found on the provider's own tab.
const tags = (health, ...rest) => {
  const badge = healthBadge(health);
  const shown = (badge ? [badge, ...rest.reverse()] : rest).filter(Boolean).join("");
  return shown && `<span class="tags">${shown}</span>`;
};

const banner = (text, cls = "") => `<div class="banner${cls ? ` ${cls}` : ""}" role="status">${text}</div>`;

// The last numbers stay up when a refresh fails, which is right, but the time in
// the head alone would read as if they were current.
const staleBanner = () =>
  state.refreshFailed && state.data?.generated_at
    ? banner(`Couldn't refresh. These numbers are from ${esc(clockTime(state.data.generated_at))}.`, "warn")
    : "";

const empty = (title, detail) => `<div class="empty"><b>${title}</b>${detail}</div>`;

// ---------- meters ----------
// The model behind the opened meter, kept so the pointer reads the same numbers
// the chart was drawn from. Only ever one: opening another closes the last.
let opened = { key: null, model: null };
export const openedModel = (key) => (opened.key === key ? opened.model : null);

function windowMeter(w, tone, label) {
  const readAt = (state.data?.generated_at || Date.now() / 1000) * 1000;
  const recent = state.recent?.[w.key] ?? null;
  let open = null;
  if (state.openMeter === w.key) {
    const model = burndownModel(w.gauge, { instances: recordedInstances(state.history, w.key), recent });
    opened = { key: w.key, model };
    if (model) open = burndown(model, { key: w.key, prefs });
  }
  return meter(label, w.gauge, { prefs, tone, key: w.key, recent, readAt, open });
}

const windowMeters = (windows, tone, labelOf) => windows.map((w) => windowMeter(w, tone, labelOf(w))).join("");

const credits = (a, label, link) => {
  const c = creditsOf(a);
  return c ? creditsMeter(label, c, { prefs, key: `credits|${a.id}`, link }) : "";
};

// ---------- the one to worry about ----------
// "session", "weekly limit", "Fable weekly limit".
function limitName(w) {
  if (w.group === "session") return "session";
  if (w.group === "weekly") return w.scoped ? `${w.short} weekly limit` : "weekly limit";
  return w.label;
}

const whoOf = (w) =>
  w.provider === "claude" && shownClaudeAccounts().length > 1 ? w.accountLabel : w.provider === "claude" ? "Claude" : "Codex";

// Where there is still room, when this account is the one running dry: the
// other account whose own tightest window has the most left. Nothing to say
// unless it's enough to be worth moving to.
function roomElsewhere(limits, account) {
  const byAccount = new Map();
  for (const w of limits) {
    if (w.account === account) continue;
    const worst = byAccount.get(w.account);
    if (!worst || w.used > worst.used) byAccount.set(w.account, w);
  }
  const best = [...byAccount.values()].sort((a, b) => a.used - b.used)[0];
  if (!best || best.used > 75 || meterTier(best.gauge) !== "ok") return "";
  return `${whoOf(best)} has ${100 - Math.round(best.used)}% left`;
}

// Top of the Overview: the one window most likely to stop you, when that is, and
// the ways round it. Not there at all while everything is calm.
function strip(limits) {
  const top = tightestLimit(limits);
  const tier = top ? meterTier(top.gauge) : "ok";
  if (tier === "ok") return "";
  const g = top.gauge;
  const out = runsOutAt(g);
  const left = `${100 - Math.min(99, Math.round(top.used))}% left`;
  const resets = typeof g.resets_at === "number" ? g.resets_at : null;
  const [says, detail] =
    tier === "out"
      ? ["is used up", resets === null ? "" : `Back ${atText(resets)}, in ${untilText(resets)}`]
      : out !== null
        ? [`runs out by ${aboutText(out)}`, `${gapText(resets - out)} before it resets`]
        : [tier === "crit" ? "is almost out" : "is low", resets === null ? left : `${left}, resets ${atText(resets)}`];
  const more = [detail, roomElsewhere(limits, top.account)].filter(Boolean);
  const reset = resetKeyFor(top);
  return `<div class="strip ${tier === "low" ? "warn" : "bad"}" role="status">
    <span class="strip-ic">${alertIcon(16)}</span>
    <b>${esc(`${whoOf(top)} ${limitName(top)} ${says}`)}</b>
    ${more.length ? `<span class="strip-more">${more.map((s) => `<i>${esc(s)}</i>`).join("")}</span>` : ""}
    ${reset ? `<button type="button" class="btn ${top.provider}" data-use-reset-go="${esc(reset)}">Use a reset</button>` : ""}
  </div>`;
}

// ---------- first launch ----------
// The widget, the alerts and starting with Windows are all off or out of sight
// by default, and most people never open Settings to find them.
function welcome() {
  if (prefs.welcomeDismissed) return "";
  const alertsOn = state.notifications.codex || state.notifications.claude;
  const rows = [
    ["widget", widgetIcon(15), "Show meters on the taskbar", "Always in view, next to the clock", state.widget.enabled],
    ["alerts", bellIcon(15), "Warn me before a limit runs out", "When one is low, running out, or used up", alertsOn],
  ];
  if (state.startOnLogin !== null)
    rows.push(["start", powerIcon(15), "Start with Windows", "Opens quietly in the tray", state.startOnLogin]);
  if (rows.every((r) => r[4])) return "";
  return `<section class="card welcome">
    <div class="card-hd"><h2>Set up AI Usage</h2>
      <button type="button" class="ib small" data-welcome-dismiss aria-label="Dismiss" data-tip="Dismiss">${closeIcon(13)}</button></div>
    ${rows
      .map(
        ([key, icon, title, sub, on]) => `<div class="setup" data-key="${key}">
        <span class="setup-ic">${icon}</span>
        <span class="lab">${esc(title)}<small>${esc(sub)}</small></span>
        ${on ? `<span class="done">${checkIcon(13)} On</span>` : `<button type="button" class="btn codex" data-welcome="${key}">Turn on</button>`}
      </div>`
      )
      .join("")}
  </section>`;
}

// ---------- Overview ----------
const providerMark = (provider) => `<span class="mark ${provider}">${providerIcon(provider, 14)}</span>`;

// A card's way through to its own tab, carrying today's figure once it is known.
const cardLink = (tab, usage) =>
  `<button type="button" class="more" data-goto="${tab}" data-tip="${esc(
    `Today at API prices\nNot a bill. Open ${tab === "codex" ? "Codex" : "Claude"} for the rest.`
  )}">${isLoading(usage.history_health) ? "reading logs" : `${usd(usage.today.cost)} today`} ${nextIcon(11)}</button>`;

const resetsPill = (tab, count, detail) =>
  count
    ? `<button type="button" class="pill link ${tab}" data-goto="${tab}" data-tip="${esc(
        `${count} reset${count === 1 ? "" : "s"} ready to use\n${detail}`
      )}">${resetIcon(11)} ${count} reset${count === 1 ? "" : "s"}</button>`
    : "";

function reserveStatus(reserve) {
  if (reserve.spent)
    return reserve.drained
      ? "The reserve is used up too. Both come back when their windows reset."
      : "The reserve is used up. It refills when its window resets.";
  return reserve.drained
    ? "In use: your regular limit is used up, so Codex is drawing on the reserve."
    : "Standing by for when your regular limit runs out.";
}

function codexCard(cx) {
  const reserve = codexReserve(cx);
  // A glance, so the reserve only earns a line here once it's what is being spent.
  const windows = codexWindows(cx).filter(
    (w) => w.group !== "reserve" || (reserve?.drained && w.gauge === reserve.primary.gauge)
  );
  const resets = codexResets(cx);
  return `<section class="card" data-key="codex">
    <div class="card-hd">${providerMark("codex")}<h2>Codex</h2>
      ${tags(cx.health, cx.plan_type && pill(cx.plan_type), resetsPill("codex", resets.length, "Refills your limits at once"))}
      ${cardLink("codex", cx)}</div>
    ${windowMeters(windows, "codex", (w) => w.brief)}
    ${reserve?.drained ? `<p class="note">${esc(reserveStatus(reserve))}</p>` : ""}
    ${cx.available ? "" : `<p class="note">No Codex sessions on this machine yet.</p>`}
  </section>`;
}

const notLive = (a) =>
  `<p class="note">${
    isLoading(a?.health)
      ? "Loading live numbers…"
      : "Live numbers unavailable. Open Claude Code signed in to this account to bring them back."
  }</p>`;
// Whether anyone on show is still to be heard from for the first time.
const someLoading = () =>
  (codexInPanel() && isLoading(state.data.codex.health)) || shownClaudeAccounts().some((a) => isLoading(a.health));

function claudeCard(cl, accounts) {
  const multi = accounts.length > 1;
  const resets = (a) => resetsPill("claude", claudeResetCount(a), "Refills that account's limits at once");
  const blocks = accounts
    .map((a) => {
      const name = multi
        ? `<div class="acct-hd"><span class="who">${esc(a.label)}</span>${tags(a.health, a.active && pill("default"), resets(a))}</div>`
        : "";
      const body = a.live
        ? // Credits stay in the account's own block: one bar after the lot would
          // read as belonging to whichever account was listed last.
          windowMeters(claudeWindows(a), "claude", (w) => w.brief) + credits(a, "Credits", true)
        : notLive(a);
      return `<div class="acct" data-key="${esc(a.id)}">${name}${body}</div>`;
    })
    .join("");
  return `<section class="card" data-key="claude">
    <div class="card-hd">${providerMark("claude")}<h2>Claude</h2>
      ${multi || !accounts.length ? "" : tags(accounts[0].health, resets(accounts[0]))}
      ${cardLink("claude", cl)}</div>
    ${blocks || notLive()}
  </section>`;
}

// One row per account: its tightest window, in the order the strip above them
// picks its one from.
function compactRows(limits) {
  const seen = new Set();
  const rows = byUrgency(limits)
    .filter((w) => !seen.has(w.account) && seen.add(w.account))
    .map((w) => ({ ...w, tier: meterTier(w.gauge) }));
  return `<section class="card rows">${rows
    .map((w) => {
      const g = w.gauge;
      const out = runsOutAt(g);
      const resets = typeof g.resets_at === "number" ? g.resets_at : null;
      const when =
        w.tier === "out" && resets
          ? `back ${whenShort(resets)}`
          : out !== null
            ? `out by ${whenShort(out)}`
            : resets
              ? `resets ${whenShort(resets)}`
              : "";
      const used = w.tier === "out" ? 100 : Math.min(99, Math.round(w.used));
      const says =
        w.tier === "out" ? "used up" : prefs.meterFillsUp ? `${used}% used` : `${100 - used}% left`;
      const level = prefs.meterFillsUp ? w.used : 100 - w.used;
      return `<button type="button" class="row-acct ${w.provider} ${w.tier === "ok" ? "" : w.tier}" data-goto="${w.tab}" data-key="${esc(w.account)}">
        ${providerMark(w.provider)}
        <span class="row-mid"><span class="row-name">${esc(w.accountLabel)}<small>${esc(w.brief)}</small></span>
          <span class="m-rail" style="--f:${(level < 0.5 ? 0 : level).toFixed(1)}%"><span class="m-fill"></span></span></span>
        <span class="row-end"><b>${esc(says)}</b><small>${esc(when)}</small></span>
      </button>`;
    })
    .join("")}</section>
    <p class="note">Each account's tightest window, worst first.${someLoading() ? " Still loading the rest." : ""}</p>`;
}

// Four accounts of full cards is where the Overview stops fitting on screen.
export const COMPACT_FROM = 4;
const compact = () =>
  prefs.compactOverview === "on" || (prefs.compactOverview === "auto" && shownAccountCount() >= COMPACT_FROM);

export function overview() {
  const { codex: cx, claude: cl } = state.data;
  const codex = codexInPanel();
  const claude = claudeInPanel();
  // Adds up what's on this screen: a provider that is hidden here shouldn't be
  // quietly inside its total.
  const counted = [codex && cx, claude && cl].filter(Boolean);
  const today = counted.reduce((sum, usage) => sum + usage.today.cost, 0);
  // Part of a total would read as the whole of it.
  const reading = counted.some((usage) => isLoading(usage.history_health));
  // "API value" and never just "today": a bare dollar figure up here reads as a
  // bill, which is the one thing it isn't.
  const value = pill(
    reading ? "reading logs" : `${usd(today)} API value`,
    "",
    "Today at API prices\nWhat these tokens would have cost through the API, from the logs on this machine. Not your subscription bill."
  );
  if (!codex && !claude)
    return {
      head: head("Overview"),
      body: empty("Every account is hidden here", "Turn one back on in Settings → Accounts."),
    };
  // Neither is missing until its logs and its provider have both been heard from.
  if (!cx.available && !cl.available && (reading || isLoading(cx.health))) return loadingScreen();
  if (!cx.available && !cl.available)
    return {
      head: head("Overview"),
      body:
        welcome() +
        empty(
          "Nothing to show yet",
          "Sign in to Codex or Claude Code on this machine, and their limits appear here."
        ),
    };
  const limits = limitsInPlay();
  return {
    head: head("Overview", value),
    body: [
      staleBanner(),
      welcome(),
      strip(limits),
      compact() && limits.length
        ? compactRows(limits)
        : `${codex && cx.available ? codexCard(cx) : ""}${claude && cl.available ? claudeCard(cl, shownClaudeAccounts()) : ""}`,
    ].join(""),
  };
}

// ---------- resets ----------
// A banked reset is there for months and wanted once, so it is a pill on the
// line above the limits it refills. Spending one can't be undone, so pressing
// it only brings up the question, in the row under it.
//
// `each` is when every reset banked lapses, the one `key` would spend in front.
function resetPill({ key, tone, each }) {
  const many = each.length > 1;
  const count = `${each.length} reset${many ? "s" : ""}`;
  const ends = each.filter(Boolean).sort((a, b) => a - b);
  const left = ends.length ? ends[0] * 1000 - Date.now() : Infinity;
  const dates = ends.map(fmtDate);
  const tip = [`${count} banked`, "Refills these limits at once"];
  if (!many && ends.length) tip.push(`Use by ${dates[0]}`);
  else if (ends.length) tip.push(ends.length === 1 ? `The first lapses ${dates[0]}` : `They lapse ${dates.join(", ")}`);
  const asking = state.confirmingReset === key || state.usingReset === key;
  // The time only once there is little enough of it to matter, and in amber for
  // the last day. Of several, only the first is running out of it.
  const time = left > 0 && left <= 7 * DAY ? untilText(ends[0]) : "";
  const when = !time ? "" : many ? ` · first ends in ${time.split(" ")[0]}` : ` · ${time} left`;
  return `<button type="button" class="pill link ${tone}${left <= DAY ? " warn" : ""}" data-reset-use="${esc(key)}" aria-expanded="${asking}"${
    state.usingReset ? " disabled" : ""
  } data-tip="${esc(tip.join("\n"))}">${resetIcon(11)} ${count}${when}</button>`;
}

function resetQuestion({ key, tone, each }) {
  const using = state.usingReset === key;
  if (!using && state.confirmingReset !== key) return "";
  return `<div class="ask" data-key="ask">
    <span class="lab">Use a reset now?<small>Refills these limits at once.${
      each[0] ? ` Unused, it lapses ${esc(fmtDate(each[0]))}.` : ""
    }</small></span>
    ${
      using
        ? `<button type="button" class="btn ${tone}" disabled>Using…</button>`
        : `<button type="button" class="btn quiet" data-reset-cancel>Keep it</button>
          <button type="button" class="btn ${tone}" data-reset-confirm="${esc(key)}">Use it</button>`
    }</div>`;
}

function codexReset(cx) {
  const credits = codexResets(cx);
  if (!credits.length) return null;
  // The tray menu may have asked about another than the first.
  const asked = credits.find((c) => [state.confirmingReset, state.usingReset].includes(`codex:${c.id}`));
  const order = asked ? [asked, ...credits.filter((c) => c !== asked)] : credits;
  return { key: `codex:${order[0].id}`, tone: "codex", each: order.map((c) => c.expires_at) };
}

function claudeReset(a) {
  const count = claudeResetCount(a);
  // Only the next one's end is ever reported.
  return count
    ? { key: `claude:${a.id}`, tone: "claude", each: [a.resets.next_expires_at, ...Array(count - 1).fill(null)] }
    : null;
}

// How the last one went, where it was asked for.
const codexResetSaid = () =>
  state.errors.codexReset ? banner(`Couldn't use that reset. ${esc(state.errors.codexReset)}`) : "";

function claudeResetSaid(a) {
  const notice = state.claudeResetNotice?.account === a.id ? state.claudeResetNotice : null;
  if (!notice) return "";
  return notice.error
    ? banner(`Couldn't use that reset. ${esc(notice.text)}`)
    : `<p class="note ok">${esc(notice.text)}</p>`;
}

// The top of a card of limits: whose they are, where there is more than one
// account to tell apart, and what is banked against them. With neither to say
// there is no line at all.
function limitsHead({ name = "", tagged = "", reset = null, said = "" }) {
  const line =
    name || reset
      ? `<div class="card-hd">${name || "<h2>Limits</h2>"}${tagged}${reset ? resetPill(reset) : ""}</div>`
      : "";
  return line + (reset ? resetQuestion(reset) : "") + said;
}

// ---------- provider tabs ----------
export function codexScreen() {
  const cx = state.data.codex;
  const loading = isLoading(cx.health);
  if (!cx.available)
    return {
      head: head("Codex"),
      body: loading
        ? empty("Loading Codex", "Waiting for its logs and the live numbers.")
        : empty("No Codex sessions found", "Looked in <code>~/.codex/sessions</code>."),
    };
  const reserve = codexReserve(cx);
  const windows = codexWindows(cx);
  const main = windows.filter((w) => w.group !== "reserve");
  const spare = windows.filter((w) => w.group === "reserve");
  return {
    head: head("Codex", (cx.plan_type ? pill(cx.plan_type) : "") + healthBadge(cx.health)),
    body: [
      staleBanner(),
      cx.live || loading
        ? ""
        : banner("Live numbers unavailable. These are the last ones from the session logs.", "warn"),
      `<section class="card">${limitsHead({ reset: codexReset(cx), said: codexResetSaid() })}${windowMeters(main, "codex", (w) => w.label)}${
        spare.length
          ? `${windowMeters(spare, "codex", (w) => w.label)}<p class="note">${esc(reserveStatus(reserve))}</p>`
          : ""
      }${
        typeof cx.credits === "number"
          ? `<button type="button" class="line" data-credits><span>Credits</span><b>${esc(cx.credits.toFixed(2))}</b>${nextIcon(11)}</button>`
          : ""
      }</section>`,
      valueCard({ usage: cx, tone: "codex", scope: prefs.valueScope, by: prefs.valueBy, open: prefs.valueOpen }),
    ].join(""),
  };
}

export function claudeScreen() {
  const cl = state.data.claude;
  if (!cl.available)
    return {
      head: head("Claude"),
      body: isLoading(cl.history_health)
        ? empty("Loading Claude", "Reading the session logs.")
        : empty("No Claude data", "Sign in with Claude Code, or check <code>~/.claude</code>."),
    };
  const accounts = shownClaudeAccounts();
  const multi = accounts.length > 1;
  const names = Object.fromEntries(accounts.map((a) => [a.id, a.label]));
  const blocks = accounts
    .map(
      (a) => `<section class="card" data-key="${esc(a.id)}">
      ${limitsHead({
        name: multi ? `${providerMark("claude")}<h2>${esc(a.label)}</h2>` : "",
        tagged: multi ? tags(a.health, a.active && pill("default")) : "",
        reset: claudeReset(a),
        said: claudeResetSaid(a),
      })}${
        a.live
          ? windowMeters(claudeWindows(a), "claude", (w) => w.label) + credits(a, "Credits", true)
          : notLive(a)
      }</section>`
    )
    .join("");
  return {
    head: head("Claude", multi ? "" : healthBadge(accounts[0]?.health)),
    body: [
      staleBanner(),
      blocks || banner("Live numbers unavailable: the sign-in has expired, or this machine is offline. Open Claude Code to refresh it.", "warn"),
      valueCard({ usage: cl, tone: "claude", scope: prefs.valueScope, by: prefs.valueBy, open: prefs.valueOpen, names }),
    ].join(""),
  };
}

// ---------- Credits ----------
const BILLING_URL = "https://claude.ai/settings/billing";

// Everything about credits in one place, so the tabs can stay to one line about
// them. The past-limits switch is only shown: it can't be changed from here.
export function creditsScreen() {
  const cx = state.data.codex;
  const accounts = creditAccounts();
  const multi = shownClaudeAccounts().length > 1;
  const line = (label, value) => `<div class="line still"><span>${label}</span>${value}</div>`;
  const claude = accounts
    .map((a) => {
      const c = creditsOf(a);
      const on = a.extra_usage.is_enabled;
      return `<section class="card" data-key="${esc(a.id)}">
        <div class="card-hd">${providerMark("claude")}<h2>${esc(a.label)}</h2>${tags(a.health, a.active && multi && pill("default"))}</div>
        ${
          c
            ? credits(a, "This month", false) +
              line("Spent", `<b>${usd(c.used)}</b>`) +
              line("Monthly cap", `<b>${usd(c.cap)}</b>`)
            : on
              ? `<p class="note">Credits are on, but no monthly cap was reported.</p>`
              : ""
        }
        ${line("Use credits past plan limits", on ? pill("On", "credit") : pill("Off"))}
      </section>`;
    })
    .join("");
  return {
    head: `<button type="button" class="ib" data-credits-back aria-label="Back" data-tip="Back\nEsc">${backIcon(15)}</button><h1>Credits</h1>${headRight()}`,
    body: [
      accounts.length
        ? `${claude}<div class="aside"><p class="note">The cap and the switch are set in Claude's billing settings.</p>
            <button type="button" class="btn quiet" data-open-url="${BILLING_URL}">Open billing</button></div>`
        : empty("No usage credits reported", "They show up here after a live refresh, on plans that have them."),
      codexInPanel() && typeof cx.credits === "number"
        ? `<section class="card"><div class="card-hd">${providerMark("codex")}<h2>Codex</h2></div>
            ${line("Balance", `<b>${esc(cx.credits.toFixed(2))}</b>`)}
            <p class="note">Codex spends these on its own once a limit is used up.</p></section>`
        : "",
    ].join(""),
  };
}

// ---------- quota windows ----------
export function windowsScreen() {
  const wide = state.wide;
  const swap = wide
    ? `<button type="button" class="ib" data-wide="0" aria-label="Shrink" data-tip="Shrink\nEsc">${shrinkIcon(15)}</button>`
    : `<button type="button" class="ib" data-wide="1" aria-label="Expand" data-tip="Expand">${expandIcon(15)}</button>`;
  const control = rangeControl(prefs.windowRange);
  const body = timeline({
    windows: panelWindows(),
    history: state.history,
    range: prefs.windowRange,
    wide,
    fills: prefs.meterFillsUp,
    empty:
      !codexInPanel() && !claudeInPanel()
        ? "<b>Every account is hidden here</b>Turn one back on in Settings → Accounts."
        : someLoading()
          ? "<b>Loading live windows</b>Waiting for the providers to answer."
          : "<b>No live windows</b>Sign in to Codex or Claude Code, then refresh.",
  });
  return {
    head: head("Quota windows", wide ? control : "", headRight(swap)),
    body: staleBanner() + (wide ? "" : control) + body,
  };
}

// ---------- before there is anything ----------
export function loadingScreen() {
  const card = (n) =>
    `<section class="card ghost"><div class="card-hd"><i></i></div>${`<div class="m"></div>`.repeat(n)}</section>`;
  return { head: head("Overview"), body: `<div role="status" aria-label="Loading usage">${card(2)}${card(3)}</div>` };
}

export const failedScreen = () => ({
  head: head("Overview"),
  body: `<div class="empty"><b>Couldn't load your usage</b>${esc(state.loadError)}
    <button type="button" class="btn codex" data-refresh>Try again</button></div>`,
});
