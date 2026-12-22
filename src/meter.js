// One quota window as a meter: a line of words, and under it a rail that
// carries everything measured. The two never share space, so nothing on the
// rail — the level, the pace notch, the recent band, the projection — is ever
// drawn across a number someone is trying to read.
//
// Pure: a gauge and the display settings in, HTML out.

import {
  burnRate,
  clamp,
  elapsedPercent,
  esc,
  estimateUsed,
  flowSeconds,
  meterTier,
  rateText,
  runsOutAt,
} from "./shared.js";
import {
  aboutText,
  agoText,
  atText,
  clockTime,
  gapText,
  pctText,
  sameDay,
  untilText,
  usd,
} from "./format.js";

// ---------- what a gauge says ----------
// Everything a meter draws, worked out once and in numbers, so the rail, the
// words, the tooltip and the screen-reader label can't disagree.
export function readMeter(g, { prefs = {}, recent = null, readAt = null, now = Date.now() } = {}) {
  const used = clamp(Number(g.used_percent) || 0, 0, 100);
  const tier = meterTier(g, now);
  // Rounding must not announce the end early: 99.6% is not used up yet.
  const usedShown = tier === "out" ? 100 : Math.min(99, Math.round(used));
  // A used-up window has no speed worth showing. Its news is when it's back.
  const rate = tier === "out" ? null : burnRate(g, recent, now);
  const resets = typeof g.resets_at === "number" ? g.resets_at : null;
  const flow = prefs.meterMotion && rate && rate.level !== "idle" ? flowSeconds(rate.perHour) : null;
  return {
    now,
    used,
    usedShown,
    leftShown: 100 - usedShown,
    tier,
    resets,
    runsOut: runsOutAt(g, now),
    elapsed: elapsedPercent(g, now),
    rate,
    recent,
    flow,
    // With live motion on, the rail carries on from the last reading at the
    // recent speed. Only the rail: the number stays what the provider said.
    drawn:
      flow === null || readAt === null
        ? used
        : estimateUsed(used, rate.perHour, now - readAt, resets === null ? Infinity : resets * 1000 - readAt),
  };
}

// ---------- the words ----------
// "9% in the last 45m". The span is what the record covers, not what was asked
// for, so a figure that can only speak for ten minutes says so.
export function recentText(recent) {
  const span = agoText(recent.covered_seconds * 1000);
  return recent.spent < 0.05
    ? `Nothing used in the last ${span}`
    : `${pctText(recent.spent)} used in the last ${span}`;
}

// What the recent speed means for the rest of the window. Worded apart from the
// forecast, which goes by the average since the window opened: the two disagree
// whenever someone has just sped up or stopped, and that is worth seeing.
export function rateTip(rate, usedPercent) {
  if (rate.level === "idle") return "Idle lately";
  const speed = `Lately ${rateText(rate.perHour)}`;
  if (rate.hoursLeft === null) return speed;
  if (rate.emptyIn < rate.hoursLeft)
    return `${speed}, which empties it in ${gapText(rate.emptyIn * 3600)}, ${gapText(
      (rate.hoursLeft - rate.emptyIn) * 3600
    )} early`;
  const spare = Math.max(0, 100 - usedPercent - rate.projected);
  return `${speed}, which leaves about ${spare.toFixed(0)}% at the reset`;
}

export function meterTip(m, prefs = {}) {
  const lines = [`${m.usedShown}% used · ${m.leftShown}% left`];
  if (m.resets !== null)
    lines.push(`Resets in ${untilText(m.resets, m.now)}, ${atText(m.resets, m.now)}`);
  if (m.elapsed !== null) lines.push(`${m.elapsed.toFixed(0)}% of the window gone`);
  if (m.runsOut !== null)
    lines.push(
      `Out by ${aboutText(m.runsOut, m.now)} at its average pace, ${gapText(m.resets - m.runsOut)} early`
    );
  if (m.recent && prefs.showRecentBurn) lines.push(recentText(m.recent));
  if (m.rate && (prefs.showBurnRate || prefs.showBurnProjection))
    lines.push(rateTip(m.rate, m.used));
  return lines;
}

// Arrows for how hard the window is being pushed against the fastest pace that
// still lasts it, then the speed itself.
const RATE_ARROWS = { calm: "›", tight: "››", over: "›››" };
function rateNote(rate) {
  if (rate.level === "idle") return note("idle", "dim");
  return `<span class="rate ${rate.level}"><i>${RATE_ARROWS[rate.level]}</i> ${esc(
    rateText(rate.perHour)
  )}</span>`;
}

const note = (text, cls = "") => `<span${cls ? ` class="${cls}"` : ""}>${esc(text)}</span>`;

// The right-hand side of the line, most important first: whatever doesn't fit
// is dropped from the end, never cut through the middle. Every tier says itself
// in a word as well as a colour.
function meterNotes(m, prefs) {
  const { now } = m;
  const rate = prefs.showBurnRate && m.rate ? rateNote(m.rate) : "";
  if (m.tier === "out")
    return m.resets === null
      ? ""
      : note(`back in ${untilText(m.resets, now)}`, "bad") + note(atText(m.resets, now));
  if (m.runsOut !== null)
    return (
      note(`out by ${aboutText(m.runsOut, now)}`, "bad") +
      // Two clock times side by side can be compared; a clock time and a
      // countdown can't.
      note(
        sameDay(m.resets * 1000, now)
          ? `resets ${clockTime(m.resets)}`
          : `resets ${untilText(m.resets, now)}`
      ) +
      rate
    );
  const word = m.tier === "crit" ? note("almost out", "bad") : m.tier === "low" ? note("low", "warn") : "";
  const back =
    m.resets === null
      ? ""
      : note(`resets ${untilText(m.resets, now)}`) + note(atText(m.resets, now));
  return word + rate + back;
}

// ---------- the rail ----------
// Marks are placed from whichever end the bar grows from, so "used" always runs
// the way the level does. A window barely moves in an hour, so most recent
// bands are a sliver: CSS gives them a floor, and hanging each one off the
// level is what makes that floor grow into the bar and not past its end.
function railMarks(m, prefs) {
  const from = prefs.meterFillsUp ? "left" : "right";
  const back = prefs.meterFillsUp ? "right" : "left";
  let html = "";
  const ahead =
    prefs.showBurnProjection && m.rate && m.rate.projected !== null
      ? Math.min(m.rate.projected, 100 - m.used)
      : 0;
  if (ahead >= 0.3)
    html += `<span class="m-ahead" style="${from}:${pc(m.drawn)};width:${pc(
      Math.min(ahead, 100 - m.drawn)
    )}"></span>`;
  // Never more than the meter itself shows: a window that rolled over mid-reach
  // spent some of that on the one before it.
  const lately =
    prefs.showRecentBurn && m.recent?.matched && m.tier !== "out"
      ? Math.min(m.recent.spent, m.used)
      : 0;
  if (lately >= 0.3)
    html += `<span class="m-lately" style="${back}:${pc(100 - m.drawn)};width:${pc(lately)}"></span>`;
  return html;
}

// A tenth of a percent is under half a pixel here. Any finer, and a meter that
// moves between refreshes would be redrawn for steps nobody could see.
const pc = (n) => `${Number(n.toFixed(1))}%`;

// The frame every meter shares, whatever is measured on it.
function frame({ key, cls, vars, words, notes, marks, pace, press, aria, tip, more = "" }) {
  const inside = `<span class="m-glow"></span><span class="m-line"><span class="m-name">${words}</span><span class="m-notes">${notes}</span></span><span class="m-rail"><span class="m-fill"></span>${marks}</span>${pace}`;
  const hint = `data-tip="${esc(tip.join("\n"))}"`;
  const top = press
    ? `<button type="button" class="m-top" ${press} ${hint} ${aria}>${inside}</button>`
    : `<div class="m-top" ${hint} ${aria}>${inside}</div>`;
  return `<div class="m ${cls}" data-key="${esc(key)}" style="${vars}">${top}${more}</div>`;
}

const words = (label, headline) => `${esc(label)} ${headline}`;

// A meter for one quota window. `tone` is the provider's colour class; a window
// that is low, running out or used up takes the tier's colour over it.
//
// `open` is the markup shown under an opened meter, or null while it is shut.
// A window whose length the provider doesn't report has nothing to open, and
// `still` is for one that is only there to be looked at.
export function meter(label, g, options = {}) {
  if (!g) return "";
  const { prefs = {}, tone = "codex", key = label, open = null, still = false } = options;
  const m = readMeter(g, options);
  const level = prefs.meterFillsUp ? m.drawn : 100 - m.drawn;
  const tip = meterTip(m, prefs);
  const spoken = `${label}: ${tip.join(". ")}`;
  const opens = !still && m.elapsed !== null;
  const headline =
    m.tier === "out"
      ? `<b class="bad">used up</b>`
      : prefs.meterFillsUp
        ? `<b>${m.usedShown}%</b> <i>used</i>`
        : `<b>${m.leftShown}%</b> <i>left</i>`;
  return frame({
    key,
    cls: [
      tone,
      m.tier === "ok" ? "" : m.tier,
      prefs.meterFillsUp ? "fills" : "drains",
      m.flow === null ? "" : "moving",
      open === null ? "" : "open",
    ]
      .filter(Boolean)
      .join(" "),
    // Anything that rounds to nothing is drawn as nothing: a sliver at the end
    // of an empty rail reads as "some left".
    vars: `--f:${pc(level < 0.5 ? 0 : level)}${m.flow === null ? "" : `;--flow:${m.flow.toFixed(2)}s`}`,
    words: words(label, headline),
    notes: meterNotes(m, prefs),
    marks: railMarks(m, prefs),
    pace:
      prefs.meterPaceLine === false || m.elapsed === null
        ? ""
        : `<span class="m-pace" style="--p:${pc(
            prefs.meterFillsUp ? m.elapsed : 100 - m.elapsed
          )}"></span>`,
    press: opens ? `data-meter="${esc(key)}" aria-expanded="${open !== null}"` : "",
    aria: opens
      ? `aria-label="${esc(spoken)}"`
      : `role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${
          prefs.meterFillsUp ? m.usedShown : m.leftShown
        }" aria-label="${esc(spoken)}"`,
    tip: opens && open === null ? [...tip, "Click to see how it got here"] : tip,
    more: open ?? "",
  });
}

// ---------- money ----------
// Credits are dollars against a monthly cap. There is no clock behind them, so
// no pace, no forecast, and only the plain thresholds.
export const creditsTier = (usedPercent) =>
  usedPercent >= 100 ? "out" : usedPercent >= 95 ? "crit" : usedPercent >= 80 ? "low" : "ok";

export function creditsMeter(label, { used, cap, usedPercent }, options = {}) {
  const { prefs = {}, key = "credits", link = false } = options;
  const tier = creditsTier(usedPercent);
  const shown = tier === "out" ? 100 : Math.min(99, Math.round(usedPercent));
  const level = prefs.meterFillsUp ? usedPercent : 100 - usedPercent;
  const spent = `${usd(used)} of ${usd(cap).replace(/\.00$/, "")} used`;
  const headline =
    tier === "out"
      ? `<b class="bad">used up</b>`
      : prefs.meterFillsUp
        ? `<b>${shown}%</b> <i>used</i>`
        : `<b>${100 - shown}%</b> <i>left</i>`;
  const word = tier === "crit" ? note("almost out", "bad") : tier === "low" ? note("low", "warn") : "";
  const tip = [spent, `${usd(Math.max(0, cap - used))} left of this month's cap`];
  if (link) tip.push("Click for the Credits screen");
  return frame({
    key,
    cls: ["credit", tier === "ok" ? "" : tier, prefs.meterFillsUp ? "fills" : "drains"]
      .filter(Boolean)
      .join(" "),
    vars: `--f:${pc(level < 0.5 ? 0 : level)}`,
    words: words(label, headline),
    notes: word + note(spent),
    marks: "",
    pace: "",
    press: link ? "data-credits" : "",
    aria: link
      ? `aria-label="${esc(`${label}: ${spent}. Open the Credits screen`)}"`
      : `role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${
          prefs.meterFillsUp ? shown : 100 - shown
        }" aria-label="${esc(`${label}: ${spent}`)}"`,
    tip,
  });
}
