// What the tokens would have cost at API prices: today, this week and this
// month, and folded away under them a month of days and where it went.
//
// The three totals are also the control. Picking one opens the rest, lights the
// days it adds up and re-ranks the list, so it is always plain which stretch of
// time a figure is about. Pure: a provider's usage in, HTML out.

import { esc } from "./shared.js";
import { dayName, dayShort, modelName, shareText, tokens, usd, usdShort } from "./format.js";
import { openIcon } from "./icons.js";
import { isLoading } from "./health.js";

const SCOPES = [
  { id: "today", label: "Today", days: 1 },
  { id: "week", label: "7 days", days: 7 },
  { id: "month", label: "30 days", days: 30 },
];

// Rows past these are folded into one, so the card keeps its height. Its tooltip
// names a few of them, but not a screenful.
const ROWS = 5;
const NAMED = 8;

const DISCLAIMER =
  "Not your subscription bill. Estimated from the token logs on this machine at API list prices.";

function explain(estimate) {
  const lines = ["API-equivalent value", DISCLAIMER];
  if (estimate?.pricing_reviewed_at)
    lines.push(
      `Prices reviewed ${estimate.pricing_reviewed_at}${estimate.pricing_stale ? ", so they may be out of date" : ""}.`
    );
  if (estimate?.unknown_models?.length)
    lines.push(`Priced at a fallback rate: ${estimate.unknown_models.join(", ")}.`);
  return lines.join("\n");
}

// Only says something when the figure deserves a second look.
function estimateBadge(estimate) {
  const confidence = estimate?.confidence || "low";
  if (estimate?.pricing_stale)
    return `<span class="pill warn" data-tip="${esc(explain(estimate))}">prices may be old</span>`;
  if (confidence === "high") return "";
  return `<span class="pill warn" data-tip="${esc(explain(estimate))}">${esc(confidence)} estimate</span>`;
}

// ---------- the days ----------
function dayChart(daily, scope) {
  const days = daily || [];
  if (!days.length) return "";
  const lit = days.length - scope.days;
  const peak = days.reduce((top, d, i) => (d.cost > days[top].cost ? i : top), 0);
  const max = Math.max(days[peak].cost, 0.01);
  const bars = days
    .map((d, i) => {
      const tip = `${i === days.length - 1 ? "Today" : dayName(d.date)}\n${usd(d.cost)} · ${tokens(d.tokens)} tokens`;
      const height = d.cost > 0 ? Math.max(4, (d.cost / max) * 100) : 0;
      return `<i class="v-day${i >= lit ? " lit" : ""}" data-tip="${esc(tip)}"><b style="height:${height.toFixed(1)}%"></b></i>`;
    })
    .join("");
  // The one number that gives the bars a scale, over the bar it belongs to. At
  // either end it stops short of the card's edge, going by a width its text
  // can't be over: the biggest day is often today, the last bar there is.
  const at = ((peak + 0.5) / days.length) * 100;
  const text = usdShort(days[peak].cost);
  const half = text.length * 3;
  const label =
    days[peak].cost > 0
      ? `<span class="v-peak" style="left:clamp(${half}px,${at.toFixed(1)}%,100% - ${half}px)">${esc(text)}</span>`
      : "";
  return `<div class="v-days" role="img" aria-label="${esc(
    `Value per day over the last ${days.length} days. Highest was ${usd(days[peak].cost)} on ${dayName(days[peak].date)}.`
  )}">${label}${bars}</div>
  <div class="v-axis"><span>${esc(dayShort(days[0].date))}</span><span>Today</span></div>`;
}

// ---------- where it went ----------
// Token kinds as people meet them on a price list. The two CLIs count cached
// input differently, but the backend has already told the kinds apart, so these
// always add up to the total.
const KINDS = {
  input: "Input",
  cache_write: "Cache writes",
  cache_read: "Cache reads",
  output: "Output",
};

const BREAKDOWNS = {
  projects: {
    label: "Projects",
    rows: (period) =>
      (period.projects || []).map((p) => ({
        name: p.name,
        tip: p.path || "Folder not recorded",
        cost: p.cost,
        tokens: p.tokens,
      })),
  },
  models: {
    label: "Models",
    rows: (period) =>
      (period.models || []).map((m) => ({
        name: modelName(m.model),
        tip: m.confidence === "high" ? m.model : `${m.model}\nPriced at a ${m.confidence}-confidence rate`,
        cost: m.cost,
        tokens: m.tokens,
      })),
  },
  accounts: {
    label: "Accounts",
    rows: (period, names) =>
      (period.accounts || []).map((a) => ({
        name: names[a.id] || a.id.split(/[\\/]/).pop() || "Claude",
        tip: a.id,
        cost: a.cost,
        tokens: a.tokens,
      })),
  },
  tokens: {
    label: "Tokens",
    rows: (period) =>
      Object.entries(KINDS).map(([kind, name]) => ({
        name,
        cost: period.kinds?.[kind]?.cost || 0,
        tokens: period.kinds?.[kind]?.tokens || 0,
      })),
    note: cacheNote,
  },
};

// The one thing the token split is good for beyond curiosity: how much of the
// reading was paid for at the cached rate.
function cacheNote(period) {
  const n = (kind) => period.kinds?.[kind]?.tokens || 0;
  const cached = n("cache_read");
  const read = cached + n("input") + n("cache_write");
  return cached > 0 ? `${shareText(cached, read)} of what was read came from cache` : "";
}

function breakdown(period, by, names) {
  const kind = BREAKDOWNS[by];
  const rows = kind
    .rows(period, names)
    .filter((r) => r.cost > 0 || r.tokens > 0)
    .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  if (!rows.length) return `<div class="v-none">Nothing used yet</div>`;
  const total = rows.reduce((sum, r) => sum + r.cost, 0);
  const top = rows[0].cost || 1;
  // One left over is a row of its own; folding it would hide it for nothing.
  const cut = rows.length > ROWS + 1 ? ROWS : rows.length;
  const shown = rows.slice(0, cut);
  const rest = rows.slice(cut);
  const more = rest.length > NAMED + 1 ? rest.length - NAMED : 0;
  if (rest.length)
    shown.push({
      name: `${rest.length} others`,
      tip: [
        ...rest.slice(0, more ? NAMED : rest.length).map((r) => `${r.name} · ${usd(r.cost)}`),
        ...(more ? [`and ${more} more`] : []),
      ].join("\n"),
      cost: rest.reduce((sum, r) => sum + r.cost, 0),
      tokens: rest.reduce((sum, r) => sum + r.tokens, 0),
      rest: true,
    });
  const note = kind.note?.(period) || "";
  return (
    shown
      .map(
        (r) => `<div class="v-row${r.rest ? " rest" : ""}" data-key="${esc(`${by}|${r.rest ? "" : r.tip || r.name}`)}"
          data-tip="${esc(`${r.name}\n${r.tip && r.tip !== r.name ? `${r.tip}\n` : ""}${usd(r.cost)} · ${tokens(r.tokens)} tokens`)}">
        <span class="v-name">${esc(r.name)}</span>
        <span class="v-bar"><i style="width:${Math.max(1.5, (Math.min(r.cost, top) / top) * 100).toFixed(1)}%"></i></span>
        <span class="v-cost">${esc(usdShort(r.cost))}</span>
        <span class="v-share">${shareText(r.cost, total)}</span>
      </div>`
      )
      .join("") + (note ? `<div class="v-note">${esc(note)}</div>` : "")
  );
}

// The days and the breakdown, for one period. Accounts are only offered as a
// split when there is more than one to split between.
function details(usage, at, by, names) {
  const split = (usage.month?.accounts || []).length > 1;
  const kinds = Object.keys(BREAKDOWNS).filter((k) => k !== "accounts" || split);
  const chosen = kinds.includes(by) ? by : kinds[0];
  return `<div class="v-more">${dayChart(usage.daily, at)}
    <div class="segs small" role="tablist" aria-label="Break down by">${kinds
      .map(
        (k) =>
          `<button type="button" role="tab" aria-selected="${k === chosen}" class="${k === chosen ? "on" : ""}" data-value-by="${k}">${BREAKDOWNS[k].label}</button>`
      )
      .join("")}</div>
    <div class="v-rows">${breakdown(usage[at.id] || {}, chosen, names)}</div></div>`;
}

// `names` maps an account id to the label it goes by.
export function valueCard({ usage, tone, scope = "today", by = "projects", open = false, names = {} }) {
  if (isLoading(usage.history_health))
    return `<section class="card value ${tone}"><div class="card-hd"><h2>API value</h2></div>
      <p class="note">Reading the session logs…</p></section>`;
  const at = SCOPES.find((s) => s.id === scope) || SCOPES[0];
  const tiles = SCOPES.map(({ id, label }) => {
    const { cost, tokens: used } = usage[id] || {};
    const on = open && id === at.id;
    const tip = `${tokens(used)} tokens${open ? "" : "\nClick to see where they went"}`;
    return `<button type="button" class="v-tile${on ? " on" : ""}" aria-pressed="${on}" data-value-scope="${id}" data-tip="${esc(tip)}">
      <span>${label}</span><b>${esc(usdShort(cost))}</b></button>`;
  }).join("");
  const fold = open ? "Show less" : "Show the days and where it went";
  return `<section class="card value ${tone}">
    <div class="card-hd"><h2>API value</h2>
      <span class="info" tabindex="0" role="img" aria-label="${esc(explain(usage.estimate))}"
        data-tip="${esc(explain(usage.estimate))}">i</span>
      ${estimateBadge(usage.estimate)}
      <span class="v-sum">${open ? `${esc(tokens(usage[at.id]?.tokens))} tokens` : ""}</span>
      <button type="button" class="ib small v-fold" data-value-open aria-expanded="${open}" aria-label="${fold}" data-tip="${fold}">${openIcon(13)}</button></div>
    <div class="v-tiles" role="group" aria-label="Period">${tiles}</div>
    ${open ? details(usage, at, by, names) : ""}
  </section>`;
}
