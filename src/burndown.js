// What an opened meter shows: how the window's allowance has gone so far, where
// an even pace would have it, and where the pace it is on leads. Under the
// chart, the four things worth knowing about it in words.
//
// The model is worked out apart from the markup, so the forecast can be tested
// without a screen and the readout under the pointer reads the same numbers the
// line was drawn from.

import { burnRate, clamp, esc, rateText, runsOutAt } from "./shared.js";
import {
  aboutText,
  agoText,
  atText,
  clockMs,
  DAY,
  gapText,
  HOUR,
  hourTick,
  MINUTE,
  monthDay,
  startOfDay,
  untilText,
  weekday,
} from "./format.js";

// Below this much of a window, a pace says more about the first ten minutes
// than about the rest. Same floor as `runsOutAt`.
const EARLY_FRACTION = 0.1;
const EARLY = 10 * MINUTE;
// From here up a window is planned in days rather than hours.
const LONG = 2 * DAY;

// ---------- the numbers ----------
// `instances` is the recorder's list for this window, times already in ms.
// Null when the provider reports no length to draw it against.
export function burndownModel(g, { instances = [], recent = null, now = Date.now() } = {}) {
  const span = (Number(g?.window_minutes) || 0) * MINUTE;
  if (typeof g?.resets_at !== "number" || span <= 0) return null;
  const end = g.resets_at * 1000;
  const start = end - span;
  const here = clamp(now, start, end);
  const used = clamp(Number(g.used_percent) || 0, 0, 100);

  // The recorder lets a rolling window's times drift, so its own record is the
  // one that covers most of the same stretch rather than one with equal ends.
  const shared = (i) => Math.min(i.end, end) - Math.max(i.start, start);
  const own = instances
    .filter((i) => shared(i) > span / 2)
    .reduce((best, i) => (best && shared(best) >= shared(i) ? best : i), null);

  const points = [
    { at: start, used: 0 },
    ...(own?.samples || []).filter((s) => s.at > start && s.at < here),
    { at: here, used },
  ].sort((a, b) => a.at - b.at);
  // A climb across a gap in the record happened somewhere inside it, and
  // nobody saw where. Drawn faint: the ends are real, the slope between is not.
  const gap = Math.max(45 * MINUTE, span * 0.02);
  points.forEach((p, i) => {
    const last = points[i - 1];
    p.guess = !!last && p.at - last.at > gap && p.used - last.used > 1;
  });

  const elapsed = here - start;
  const early = elapsed < Math.max(EARLY, span * EARLY_FRACTION);
  let ahead = null;
  if (!early && used > 0 && used < 100 && here < end) {
    const perMs = used / elapsed;
    const empty = here + (100 - used) / perMs;
    ahead = empty < end ? { at: empty, used: 100 } : { at: end, used: used + perMs * (end - here) };
  }

  return {
    start,
    end,
    span,
    now: here,
    used,
    points,
    early,
    ahead,
    runsOut: runsOutAt(g, now),
    rate: used < 100 ? burnRate(g, recent, now) : null,
    recent,
    finished: instances
      // One the app stopped watching halfway through ended who knows where.
      .filter((i) => i !== own && i.end <= start + span / 2 && i.end - i.last <= span * 0.15)
      .sort((a, b) => b.end - a.end),
  };
}

// The level at a moment, read off the line that was drawn.
export function levelAt(model, at) {
  const { points, ahead, now } = model;
  if (at > now) {
    if (!ahead) return null;
    if (at >= ahead.at) return { used: ahead.used, ahead: true };
    const t = (at - now) / (ahead.at - now);
    return { used: model.used + (ahead.used - model.used) * t, ahead: true };
  }
  const i = Math.max(1, points.findIndex((p) => p.at >= at));
  const a = points[i - 1];
  const b = points[i] || a;
  const t = b.at > a.at ? clamp((at - a.at) / (b.at - a.at), 0, 1) : 1;
  return { used: a.used + (b.used - a.used) * t, ahead: false };
}

const paceAt = (model, at) => clamp(((at - model.start) / model.span) * 100, 0, 100);

const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// ---------- in words ----------
// Up to four [headline, detail] pairs: where it's heading, what would last,
// what it's doing now, and what it usually does. `fills` is whether the meters
// count what's used or what's left, which past windows are then put in too.
export function burndownFacts(model, fills = false) {
  const { now, end, used } = model;
  const ended = (n) => (fills ? `${Math.round(n)}% used` : `${100 - Math.round(n)}% left`);
  const resets = Math.round(end / 1000);
  const facts = [];
  const whole = (n) => `${Math.round(n)}%`;

  if (used >= 100) facts.push([`Back ${atText(resets, now)}`, `in ${untilText(resets, now)}`]);
  else if (model.runsOut !== null)
    facts.push([
      `Out by ${aboutText(model.runsOut, now)}`,
      `${gapText(resets - model.runsOut)} before it resets`,
    ]);
  else if (used < 0.5) facts.push(["Untouched so far", `${whole(paceAt(model, now))} of the window gone`]);
  else if (model.early) facts.push(["Too early to call", `${whole(paceAt(model, now))} of the window gone`]);
  else if (model.ahead?.used >= 100)
    // Under the floor where the meter itself starts warning, so no louder here.
    facts.push([`Could run out ${aboutText(model.ahead.at / 1000, now)}`, "if it keeps this pace"]);
  else if (model.ahead)
    facts.push([`About ${whole(100 - model.ahead.used)} left over`, "at the reset, at this pace"]);

  const long = model.span >= LONG;
  const hoursLeft = (end - now) / HOUR;
  if (used < 100 && hoursLeft > 0) {
    const perHour = (100 - used) / hoursLeft;
    if (perHour > 60) facts.push(["No need to hold back", `it resets in ${untilText(resets, now)}`]);
    else if (long && hoursLeft > 24) facts.push([`Up to ${budget(perHour * 24)} a day`, "lasts until the reset"]);
    else facts.push([`Up to ${budget(perHour)}/h`, "lasts until the reset"]);
  }

  const today = long ? spentToday(model) : null;
  if (today) facts.push(today);
  else if (model.rate)
    facts.push(
      model.rate.level === "idle"
        ? ["Idle", `for the last ${agoText(model.recent.covered_seconds * 1000)}`]
        : [
            `${rateText(model.rate.perHour)} lately`,
            `over the last ${agoText(model.recent.covered_seconds * 1000)}`,
          ]
    );

  const done = model.finished;
  if (!long && done.length >= 3)
    facts.push([`Usually ${ended(median(done.map((i) => i.used)))}`, `at the reset, over the last ${done.length}`]);
  else if (long && done.length)
    facts.push([`${ended(done[0].used)} last time`, `when it reset ${monthDay(done[0].end)}`]);
  else if (used >= 0.5 && !model.early)
    facts.push([`${whole(paceAt(model, now))} of the window gone`, `started ${atText(model.start / 1000, now)}`]);

  return facts.slice(0, 4);
}

const budget = (n) => `${n >= 10 ? n.toFixed(0) : n.toFixed(1)}%`;

// "6% used today", set against yesterday when the window was open then. Null if
// midnight fell in a stretch nobody watched, which leaves nothing to subtract.
function spentToday(model) {
  const midnight = startOfDay(model.now);
  const since = (from, to) => {
    if (from <= model.start) return levelAt(model, to).used;
    const i = model.points.findIndex((p) => p.at >= from);
    if (i < 0 || model.points[i].guess) return null;
    return Math.max(0, levelAt(model, to).used - levelAt(model, from).used);
  };
  const today = since(midnight, model.now);
  if (today === null) return null;
  const text = (n) => (n > 0 && n < 1 ? "<1%" : `${Math.round(n)}%`);
  const before = startOfDay(midnight - 12 * HOUR);
  const yesterday = model.start < midnight ? since(before, midnight) : null;
  return [
    `${text(today)} used today`,
    yesterday === null ? "since midnight" : `${text(yesterday)} yesterday`,
  ];
}

// ---------- the drawing ----------
const X = 1000;
const Y = 100;

// Whole hours for a session, whole days for anything planned in days: lines
// where people already think of time as divided.
export function axisTicks(model) {
  const { start, end, span } = model;
  const step = [1, 2, 3, 6, 12, 24, 48].map((h) => h * HOUR).find((s) => span / s <= 8) || 7 * DAY;
  const lines = [];
  const labels = [];
  if (step < DAY) {
    for (let t = startOfDay(start); t < end; t += step)
      if (t > start) {
        lines.push(t);
        labels.push({ at: t, text: hourTick(t) });
      }
    return { lines, labels };
  }
  const days = Math.round(step / DAY);
  // From the middle of the next day back to its midnight, so a day that is 23
  // or 25 hours long still ends where the calendar says.
  const next = (t) => startOfDay(t + 36 * HOUR);
  for (let day = startOfDay(start), n = 0; day < end; day = next(day), n++) {
    if (day > start) lines.push(day);
    if (n % days) continue;
    const from = Math.max(day, start);
    const to = Math.min(next(day), end);
    // A sliver of a day at either end has no room for its name.
    if (to - from < 0.5 * DAY) continue;
    labels.push({ at: (from + to) / 2, text: span > 8 * DAY ? monthDay(day) : weekday(day) });
  }
  return { lines, labels };
}

// `drawn` is what the vertical axis measures: used climbing from the bottom, or
// what is left falling from the top, whichever way the meters run.
export function burndown(model, { key = "", prefs = {} } = {}) {
  const fills = !!prefs.meterFillsUp;
  const x = (at) => ((at - model.start) / model.span) * X;
  const y = (used) => (fills ? Y - used : used);
  const p = (at, used) => `${+x(at).toFixed(1)} ${+y(used).toFixed(1)}`;
  const pct = (n) => `${+n.toFixed(2)}%`;

  let line = "";
  let guess = "";
  model.points.forEach((point, i) => {
    if (!i) return;
    const last = model.points[i - 1];
    const joined = i > 1 && last.guess === point.guess;
    const leg = `${joined ? "" : `M${p(last.at, last.used)}`}L${p(point.at, point.used)}`;
    if (point.guess) guess += leg;
    else line += leg;
  });
  const area = `M${p(model.start, 0)}${model.points
    .map((point) => `L${p(point.at, point.used)}`)
    .join("")}L${+x(model.now).toFixed(1)} ${Y}L0 ${Y}Z`;

  const ticks = axisTicks(model);
  const grid = ticks.lines.map((t) => `M${+x(t).toFixed(1)} 0V${Y}`).join("");
  const here = (x(model.now) / X) * 100;
  const labels = ticks.labels
    .map((l) => ({ ...l, left: (x(l.at) / X) * 100 }))
    // Clear of "now", and of the ends, where half the word would be cut off.
    .filter((l) => Math.abs(l.left - here) > 9 && l.left > 3 && l.left < 97)
    .map((l) => `<span style="left:${pct(l.left)}">${esc(l.text)}</span>`)
    .join("");

  const spot = paceLabelSpot(model, fills);
  const facts = burndownFacts(model, fills);
  const cells = facts
    .map(([head, detail]) => `<div><b>${esc(head)}</b><span>${esc(detail)}</span></div>`)
    .join("");
  const summary = facts.map((fact) => fact.join(" ")).join(". ");

  return `<div class="bd">
    <div class="bd-plot" data-burndown="${esc(key)}" tabindex="0" role="group"
      aria-label="${esc(`How this window has gone. ${summary}. Arrow keys read along the line.`)}">
      <svg viewBox="0 0 ${X} ${Y}" preserveAspectRatio="none" aria-hidden="true">
        <path class="bd-grid" d="${grid}M0 0H${X}M0 ${Y}H${X}"/>
        <path class="bd-pace" d="M${p(model.start, 0)}L${p(model.end, 100)}"/>
        <path class="bd-area" d="${area}"/>
        ${guess ? `<path class="bd-guess" d="${guess}"/>` : ""}
        ${line ? `<path class="bd-line" d="${line}"/>` : ""}
        ${
          model.ahead
            ? `<path class="bd-ahead" d="M${p(model.now, model.used)}L${p(model.ahead.at, model.ahead.used)}"/>`
            : ""
        }
      </svg>
      ${
        spot
          ? `<span class="bd-pace-name ${spot.above ? "above" : "below"} ${fills ? "up" : "down"}" style="left:${pct(
              spot.left
            )};top:${pct(spot.top)}">even pace</span>`
          : ""
      }
      ${
        model.ahead?.used >= 100
          ? `<i class="bd-dot out" style="left:${pct((x(model.ahead.at) / X) * 100)};top:${pct(y(100))}"></i>`
          : ""
      }
      <i class="bd-dot" style="left:${pct(here)};top:${pct(y(model.used))}"></i>
      <div class="bd-hover" data-keep><i class="bd-cross"></i><i class="bd-dot"></i><output class="bd-read"></output></div>
    </div>
    <div class="bd-axis" aria-hidden="true">${labels}<b style="left:${pct(clamp(here, 4, 96))}">now</b></div>
    <div class="bd-facts">${cells}</div>
  </div>`;
}

// Where along the pace line its name fits: as far from the drawn line as it
// gets, on the side that line isn't. Null when the two run together the whole
// way, where any name would sit on top of one of them.
function paceLabelSpot(model, fills) {
  let best = null;
  for (const at of [0.26, 0.34, 0.42, 0.5, 0.58, 0.66, 0.74]) {
    const when = model.start + model.span * at;
    const pace = at * 100;
    const level = levelAt(model, when);
    const off = level ? level.used - pace : 0;
    const room = level ? Math.abs(off) : 100;
    if (!best || room > best.room) best = { at, pace, room, off };
  }
  if (best.room < 5) return null;
  // Above on screen is more used when bars fill up, and less when they drain.
  const lineIsAbove = fills ? best.off > 0 : best.off < 0;
  return {
    left: best.at * 100,
    top: fills ? 100 - best.pace : best.pace,
    above: !lineIsAbove,
  };
}

// ---------- reading it ----------
// "1:20 pm · 61% used · even pace 54%"
export function readout(model, at, fills) {
  const level = levelAt(model, at);
  const when = model.span >= LONG ? `${weekday(at)} ${clockMs(at)}` : clockMs(at);
  if (!level) return { when, text: "", used: null };
  const share = (used) => `${Math.round(fills ? used : 100 - used)}%`;
  const word = fills ? "used" : "left";
  return {
    when,
    used: level.used,
    text: `${level.ahead ? "about " : ""}${share(level.used)} ${word} · even pace ${share(paceAt(model, at))}`,
  };
}

// A crosshair that follows the pointer, or the arrow keys once the chart has
// focus. `find` hands back the model a chart was drawn from, by its key.
export function trackBurndown(host, find, fillsUp) {
  let shown = null;
  let at = 0;

  const hide = () => {
    shown?.querySelector(".bd-hover")?.classList.remove("on");
    shown = null;
  };
  const show = (plot, fraction) => {
    const model = find(plot.dataset.burndown);
    const hover = plot.querySelector(".bd-hover");
    if (!model || !hover) return;
    if (shown !== plot) hide();
    shown = plot;
    at = clamp(fraction, 0, 1);
    const fills = fillsUp();
    const read = readout(model, model.start + model.span * at, fills);
    const [cross, dot, output] = hover.children;
    cross.style.left = dot.style.left = `${at * 100}%`;
    dot.hidden = read.used === null;
    if (read.used !== null) dot.style.top = `${fills ? 100 - read.used : read.used}%`;
    output.replaceChildren(
      Object.assign(document.createElement("b"), { textContent: read.when }),
      read.text && ` · ${read.text}`
    );
    // Kept inside the plot: past the middle it hangs off the other side.
    const room = plot.clientWidth - output.offsetWidth;
    output.style.left = `${clamp(at * plot.clientWidth - output.offsetWidth / 2, 0, Math.max(0, room))}px`;
    hover.classList.add("on");
  };

  host.addEventListener("pointermove", (event) => {
    const plot = event.target.closest?.(".bd-plot");
    if (!plot) return hide();
    const box = plot.getBoundingClientRect();
    show(plot, (event.clientX - box.left) / box.width);
  });
  host.addEventListener("pointerleave", hide);
  host.addEventListener("focusout", hide);
  host.addEventListener("keydown", (event) => {
    if (!event.target.matches?.(".bd-plot")) return;
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const model = find(event.target.dataset.burndown);
    if (!model) return;
    // Starts from now, which is where the line ends and the eye already is.
    show(event.target, shown === event.target ? at + step / 24 : (model.now - model.start) / model.span);
  });
}
