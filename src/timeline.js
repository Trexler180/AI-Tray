// Quota windows laid out in time. Every box is one window: it runs from when the
// window opened to when it resets, and the rail along its bottom is how much of
// the allowance went — the same drawing as a meter, so it reads the same way.
//
// The range decides what can be drawn honestly. Across a day a five-hour window
// is a full-size box and a row of them shows the shape of the day; across a week
// it would be three pixels wide, so the longer ranges carry the long windows
// only. Across a day it's the other way round: a weekly window runs off both
// edges, so its row shows what went hour by hour instead.
//
// Pure: windows and the record in, HTML out.

import { clamp, elapsedPercent, esc, meterTier, runsOutAt } from "./shared.js";
import {
  aboutText,
  atText,
  clockMs,
  DAY,
  HOUR,
  hourTick,
  monthDay,
  monthName,
  pctText,
  sameDay,
  startOfDay,
  untilText,
  weekday,
} from "./format.js";

// `fit` sizes the range to the windows themselves. Seven columns can't hold a
// seven-day window *and* the day it started, so a literal week would clip every
// reset off the right edge; "Week" means "the windows you're in", which for
// weekly limits comes out around eight to eleven days.
const RANGES = {
  day: { label: "Today", days: 1 },
  week: { label: "Week", fit: true, min: 7, max: 12 },
  two: { label: "2 weeks", days: 14 },
};
// Too brief to read at week scale.
const SESSION_MAX = 12 * HOUR;

// ---------- the record ----------
// One window's recorded occurrences, oldest first, in ms and percent. The wire
// has unix seconds.
//
// The samples are only read once something asks for them. A month of them is a
// lot to go through on every render, and most windows are drawn without.
export function recordedInstances(history, key) {
  const series = (history?.series || []).find((s) => s.key === key);
  const pct = (n) => clamp(Number(n) || 0, 0, 100);
  return (series?.instances || []).map((i) => ({
    start: i.start * 1000,
    end: i.end * 1000,
    last: (i.last_seen || i.end) * 1000,
    used: pct(i.used),
    get samples() {
      return (i.samples || []).map((s) => ({ at: s.at * 1000, used: pct(s.used) }));
    },
  }));
}

// ---------- the axis ----------
// The multi-day ranges begin on the day the earliest window in view opened, so a
// weekly box shows where it started as well as where it resets. A fixed range
// then runs its full length from there; a `fit` one stops at the last reset. The
// floor keeps today on the chart if a window opened further back than that.
export function axisFor(range, now, rows = []) {
  const spec = RANGES[range] || RANGES.day;
  const today = startOfDay(now);
  // The middle of tomorrow taken back to its midnight, so a day with a clock
  // change in it is still one day.
  const addDays = (from, n) => startOfDay(from + n * DAY + 12 * HOUR);
  if (spec.days === 1) return { from: today, to: addDays(today, 1), days: 1 };

  const earliest = rows.reduce((first, row) => Math.min(first, row.start), now);
  const furthest = rows.reduce((last, row) => Math.max(last, row.end), now);
  const longest = spec.days || spec.max;
  const from = Math.max(Math.min(startOfDay(earliest), today), addDays(today, 1 - longest));
  const days =
    spec.days ||
    clamp(Math.round((addDays(startOfDay(furthest), 1) - from) / DAY), spec.min, spec.max);
  return { from, to: addDays(from, days), days };
}

const place = (axis, t) => ((t - axis.from) / (axis.to - axis.from)) * 100;
const inside = (axis, t) => clamp(place(axis, t), 0, 100);

// Column lines and what they are called.
function axisColumns(axis, wide) {
  if (axis.days === 1) {
    const step = (wide ? 2 : 4) * HOUR;
    const out = [];
    for (let t = axis.from; t < axis.to; t += step)
      out.push({ at: place(axis, t), label: hourTick(t), center: place(axis, t) });
    return out;
  }
  const out = [];
  for (let i = 0, t = axis.from; i < axis.days; i++) {
    const next = startOfDay(t + 36 * HOUR);
    out.push({
      at: place(axis, t),
      center: (place(axis, t) + place(axis, next)) / 2,
      label: `${wide ? `${weekday(t)} ` : ""}${new Date(t).getDate()}`,
      now: sameDay(t, Date.now()),
      month: monthName(t),
    });
    t = next;
  }
  return out;
}

// ---------- which windows, where ----------
// The occurrences of one window that fall in range.
//
// What was recorded is drawn where it happened: rolling windows start when you
// first use them, so the real ones don't sit on a neat grid. Ahead of the live
// one the next two are sketched from its length. Nothing is sketched behind it;
// a stretch with no record is a stretch nobody was watching, and it stays blank.
export function windowSlots(row, instances, axis, now) {
  const visible = (start, end) => end > axis.from && start < axis.to;
  const slots = [];
  if (visible(row.start, row.end))
    slots.push({ start: row.start, end: row.end, used: row.used, state: now < row.end ? "live" : "done" });
  for (const i of instances) {
    if (!visible(i.start, i.end)) continue;
    // The newest instance is usually the live window seen a moment ago.
    if (slots.some((s) => s.start < i.end && i.start < s.end)) continue;
    slots.push({ start: i.start, end: i.end, used: i.used, state: "done" });
  }
  for (let n = 0; n < 2; n++) {
    const start = row.end + n * row.span;
    // One that only just begins before the range ends would be a stray dash.
    if (visible(start, start + row.span) && inside(axis, start) < 97)
      slots.push({ start, end: start + row.span, used: 0, state: "next" });
  }
  return slots.sort((a, b) => a.start - b.start);
}

// What a window spent hour by hour, or day by day, from the climbs between
// samples. A fall means the window rolled over, not that quota came back, so
// only rises count. Null when too little was recorded to say.
export function burnBuckets(instances, axis) {
  const size = axis.days === 1 ? HOUR : DAY;
  const count = Math.round((axis.to - axis.from) / size);
  const samples = instances
    .flatMap((i) => i.samples)
    .filter((s) => s.at >= axis.from - size && s.at <= axis.to)
    .sort((a, b) => a.at - b.at);
  if (samples.length < 3) return null;
  const buckets = new Array(count).fill(0);
  for (let i = 1; i < samples.length; i++) {
    const rise = samples[i].used - samples[i - 1].used;
    const index = Math.floor((samples[i].at - axis.from) / size);
    if (rise > 0 && index >= 0 && index < count) buckets[index] += rise;
  }
  return buckets.some((v) => v > 0.01) ? buckets : null;
}

// ---------- drawing ----------
const pc = (n) => `${+n.toFixed(2)}%`;
const tierOf = (used, gauge, now) => {
  const tier = gauge ? meterTier(gauge, now) : meterTier({ used_percent: used }, now);
  return tier === "ok" ? "" : tier;
};

function slotBox(row, slot, axis, now) {
  const left = inside(axis, slot.start);
  const width = Math.max(0.8, inside(axis, slot.end) - left);
  // Squared off where the window carries on past the edge of the range.
  const cut = `${place(axis, slot.start) < -0.01 ? " from-before" : ""}${
    place(axis, slot.end) > 100.01 ? " goes-on" : ""
  }`;
  const at = `style="left:${pc(left)};width:${pc(width)};--f:${pc(slot.used)}"`;
  const times = `${atText(slot.start / 1000, now)} to ${atText(slot.end / 1000, now)}`;
  if (slot.state === "next")
    return `<div class="tl-box next${cut}" ${at} data-tip="${esc(
      `Next ${row.label}\nIf it opens as soon as this one resets\n${times}`
    )}"></div>`;
  const live = slot.state === "live";
  // Finished windows are red only if they ran out; how close the rest came is
  // what the number is for.
  const tier = live ? tierOf(slot.used, row.gauge, now) : slot.used >= 99.95 ? "out" : "";
  const elapsed = live ? elapsedPercent(row.gauge, now) : null;
  return `<div class="tl-box ${slot.state} ${tier}${cut}" ${at} data-tip="${esc(
    `${row.accountLabel} · ${row.label}\n${times}\n${pctText(slot.used)} used${live ? " so far" : ""}`
  )}">
    <span class="tl-pct">${pctText(slot.used)}</span>
    <span class="tl-rail"><i></i></span>${
      elapsed === null ? "" : `<span class="tl-pace" style="left:${pc(elapsed)}"></span>`
    }</div>`;
}

function burnColumns(row, buckets, axis) {
  const max = Math.max(...buckets, 0.5);
  const width = 100 / buckets.length;
  return buckets
    .map((v, i) => {
      if (v <= 0.01) return "";
      const from = axis.from + i * (axis.days === 1 ? HOUR : DAY);
      const when =
        axis.days === 1 ? `${clockMs(from)} to ${clockMs(from + HOUR)}` : `${weekday(from)}, ${monthDay(from)}`;
      return `<i class="tl-burn" style="left:${pc(i * width)};width:${pc(width)};height:${pc(
        12 + (v / max) * 88
      )}" data-tip="${esc(`${when}\n${pctText(v)} of ${row.label}`)}"></i>`;
    })
    .join("");
}

function timelineRow(row, instances, axis, columns, now, wide) {
  const session = row.span <= SESSION_MAX;
  const buckets = axis.days === 1 && !session ? burnBuckets(instances, axis) : null;
  const marks =
    axis.days === 1 && !session
      ? buckets
        ? burnColumns(row, buckets, axis)
        : `<span class="tl-quiet">Nothing recorded yet today</span>`
      : windowSlots(row, instances, axis, now)
          .map((slot) => slotBox(row, slot, axis, now))
          .join("");
  const tier = tierOf(row.used, row.gauge, now);
  const out = runsOutAt(row.gauge, now);
  const resets = row.end / 1000;
  const detail = !wide
    ? ""
    : tier === "out"
      ? `<span class="bad">back ${esc(atText(resets, now))}</span>`
      : out !== null
        ? `<span class="bad">out by ${esc(aboutText(out, now))}</span>`
        : `<span>resets ${esc(atText(resets, now))}</span>`;
  return `<div class="tl-row ${row.provider} ${tier}" data-key="${esc(row.key)}">
    <div class="tl-name" data-tip="${esc(
      `${row.label}\n${pctText(row.used)} used\nResets in ${untilText(resets, now)}, ${atText(resets, now)}`
    )}"><span>${esc(wide ? row.label : row.short)}</span><b>${pctText(row.used)}${wide ? " <i>used</i>" : ""}</b>${detail}</div>
    <div class="tl-plot">${columns
      .map((c) => `<i class="tl-line${c.now ? " today" : ""}" style="left:${pc(c.at)}"></i>`)
      .join("")}<i class="tl-now" style="left:${pc(inside(axis, now))}"></i>${marks}</div>
  </div>`;
}

function axisRow(axis, columns, now) {
  const here = inside(axis, now);
  const day = axis.days === 1;
  const labels = columns
    .filter((c) => !day || Math.abs(c.center - here) > 8)
    .map((c) => `<span class="${c.now ? "today" : ""}" style="left:${pc(c.center)}">${esc(c.label)}</span>`)
    .join("");
  const months = [...new Set(columns.map((c) => c.month).filter(Boolean))].join("–");
  return `<div class="tl-row tl-axis" aria-hidden="true"><div class="tl-name">${esc(months)}</div>
    <div class="tl-plot">${labels}${day ? `<b style="left:${pc(clamp(here, 3, 97))}">now</b>` : ""}</div></div>`;
}

// One group per Codex install or Claude account, shortest window first.
function groupByAccount(windows, range) {
  const groups = new Map();
  for (const w of windows) {
    if (!(w.span > 0)) continue;
    if (!groups.has(w.account))
      groups.set(w.account, { id: w.account, provider: w.provider, label: w.accountLabel, rows: [] });
    groups.get(w.account).rows.push(w);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      rows: group.rows
        .filter((row) => RANGES[range].days === 1 || row.span > SESSION_MAX)
        .sort((a, b) => a.span - b.span),
    }))
    .filter((group) => group.rows.length);
}

export const rangeControl = (range) =>
  `<div class="segs" role="tablist" aria-label="Range">${Object.entries(RANGES)
    .map(
      ([key, { label }]) =>
        `<button type="button" role="tab" aria-selected="${key === range}" class="${
          key === range ? "on" : ""
        }" data-window-range="${key}">${esc(label)}</button>`
    )
    .join("")}</div>`;

// How far back the record can speak for, while that is recent enough to matter:
// an empty stretch should read as "wasn't watching", not "nothing happened".
function recordNote(history, now) {
  const since = history?.recording_since;
  if (!since) return "Past windows fill in from here on, while the app is running.";
  if (now - since * 1000 > 3 * DAY) return "";
  return `Recording since ${atText(since, now)}, so nothing earlier is shown.`;
}

// `windows` are the live ones the panel is showing (see `panelWindows` in
// state.js), `empty` what to say when there are none. Everything here counts
// what was used, there being nothing "left" of a window that is over; `fills` is
// whether the meters do too, and when they don't the difference is spelled out.
export function timeline({ windows, history, range, now = Date.now(), wide = false, fills = true, empty = "" }) {
  const groups = groupByAccount(windows, range);
  if (!groups.length)
    return `<div class="empty">${
      windows.length ? "Only short windows are live.<br/>They're on Today." : empty
    }</div>`;
  const axis = axisFor(range, now, groups.flatMap((g) => g.rows));
  const columns = axisColumns(axis, wide);
  const today = axis.days === 1;
  const has = (long) => groups.some((g) => g.rows.some((row) => row.span > SESSION_MAX === long));
  const notes = [
    today && has(false) && "Boxes run from opening to reset, dashed ones come next.",
    today && has(true) && "Bars are what went each hour.",
    !today && "Boxes run from opening to reset. Five-hour windows are on Today.",
    !fills && "Percentages here are what's used.",
    recordNote(history, now),
  ].filter(Boolean);
  return `<div class="tl${wide ? " wide" : ""}">
    ${axisRow(axis, columns, now)}
    ${groups
      .map(
        (g) => `<section class="tl-group" data-key="${esc(g.id)}">
        <header><span class="dot ${g.provider}"></span><span class="who">${esc(g.label)}</span>
          <span class="next">next reset in ${esc(
            untilText(Math.min(...g.rows.map((row) => row.end)) / 1000, now)
          )}</span></header>
        ${g.rows
          .map((row) => timelineRow(row, recordedInstances(history, row.key), axis, columns, now, wide))
          .join("")}
      </section>`
      )
      .join("")}
    <p class="note">${esc(notes.join(" "))}</p>
  </div>`;
}
