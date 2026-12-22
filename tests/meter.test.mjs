// A meter says the same thing five ways: a rail, a headline, notes, a tooltip
// and a label for screen readers. These hold them together, and pin the few
// judgements in them: what counts as worth a warning, and what must never be
// rounded into something it isn't.

import { test } from "node:test";
import assert from "node:assert/strict";
import { creditsMeter, creditsTier, meter, meterTip, rateTip, readMeter, recentText } from "../src/meter.js";
import { atText, clockTime } from "../src/format.js";
import { wellFormed } from "./dom.mjs";

const now = new Date(2026, 11, 21, 14, 0).getTime();
const HOUR = 3600;
const seconds = now / 1000;
// A five-hour window with this much of it still to run.
const gauge = (used, hoursLeft = 2.5, minutes = 300) => ({
  used_percent: used,
  window_minutes: minutes,
  resets_at: seconds + hoursLeft * HOUR,
});
const lately = (spent, minutes = 60) => ({ spent, covered_seconds: minutes * 60, matched: true });

// What is written on it, without the markup.
const words = (html) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
const draw = (g, options = {}) => {
  const html = meter("Session", g, { now, ...options });
  wellFormed(html);
  return html;
};
const style = (html, name) => html.match(new RegExp(`--${name}:([^;"]+)`))?.[1];

test("a calm window says what's left and when it's back", () => {
  const g = gauge(37);
  const html = draw(g);
  assert.equal(words(html), `Session 63% left resets 2h 30m ${clockTime(g.resets_at)}`);
  assert.equal(style(html, "f"), "63%");
  assert.match(html, /class="m codex drains"/);
});

test("filled the other way round it counts what's used", () => {
  const html = draw(gauge(37), { prefs: { meterFillsUp: true } });
  assert.match(words(html), /^Session 37% used/);
  assert.equal(style(html, "f"), "37%");
  assert.match(html, /class="m codex fills"/);
});

test("it is never called used up before it is", () => {
  assert.equal(readMeter(gauge(99.7), { now }).usedShown, 99);
  assert.match(words(draw(gauge(99.7))), /^Session 1% left out by/);
  assert.match(words(draw(gauge(100))), /^Session used up back in 2h 30m/);
});

test("each step of trouble has a word as well as a colour", () => {
  // Late in the window, so none of these is a forecast.
  assert.match(draw(gauge(50, 0.2)), /class="m codex drains"/);
  const low = draw(gauge(84, 0.2));
  assert.match(low, /class="m codex low drains"/);
  assert.match(words(low), /16% left low resets/);
  const critical = draw(gauge(96, 0.1));
  assert.match(critical, /class="m codex crit drains"/);
  assert.match(words(critical), /4% left almost out resets/);
});

test("a window that won't last says when, against when it resets", () => {
  // 80% gone in half the window: the other fifth lasts 37 minutes more.
  const g = gauge(80);
  const at = Math.round(seconds + (20 / 80) * 2.5 * HOUR);
  const html = draw(g);
  assert.equal(words(html), `Session 20% left out by ${clockTime(at)} resets ${clockTime(g.resets_at)}`);
  assert.match(html, /class="m codex crit drains"/);
});

test("the tooltip spells out every mark that is on", () => {
  const g = gauge(40);
  const plain = meterTip(readMeter(g, { now }));
  assert.deepEqual(plain, ["40% used · 60% left", `Resets in 2h 30m, ${atText(g.resets_at, now)}`, "50% of the window gone"]);
  const prefs = { showRecentBurn: true, showBurnRate: true };
  const full = meterTip(readMeter(g, { now, recent: lately(9), prefs }), prefs);
  assert.deepEqual(full.slice(3), [
    "9.0% used in the last 1h",
    "Lately 9.0%/h, which leaves about 38% at the reset",
  ]);
});

test("the recent speed is put into what it leads to", () => {
  const over = readMeter(gauge(60), { now, recent: lately(40) }).rate;
  assert.equal(over.level, "over");
  assert.equal(rateTip(over, 60), "Lately 40%/h, which empties it in 1 h, 1 h 30 min early");
  assert.equal(rateTip(readMeter(gauge(60), { now, recent: lately(0) }).rate, 60), "Idle lately");
  assert.equal(recentText(lately(0, 45)), "Nothing used in the last 45m");
});

test("marks only show when asked for, and never past the end of the rail", () => {
  const recent = lately(12);
  assert.doesNotMatch(draw(gauge(40), { recent }), /m-lately|m-ahead|class="rate/);
  const html = draw(gauge(70), {
    recent: lately(30),
    prefs: { showRecentBurn: true, showBurnProjection: true, showBurnRate: true },
  });
  // 30 an hour for two and a half hours would be 75; only 30 is left.
  const width = (name) => Number(html.match(new RegExp(`${name}" style="[^"]*width:([\\d.]+)%`))[1]);
  assert.equal(width("m-ahead"), 30);
  assert.equal(width("m-lately"), 30);
  assert.match(words(html), /››› 30%\/h/);
});

test("the recent band is never longer than what the window has used", () => {
  // Rolled over mid-reach: part of that was spent on the window before.
  const html = draw(gauge(5, 4.5), { recent: lately(30), prefs: { showRecentBurn: true } });
  assert.match(html, /m-lately" style="[^"]*width:5%/);
});

test("with motion on the rail runs ahead of the reading, the number doesn't", () => {
  const options = { recent: lately(30), readAt: now - 60000, prefs: { meterMotion: true } };
  const html = draw(gauge(40), options);
  assert.equal(style(html, "f"), "59.5%");
  assert.match(words(html), /^Session 60% left/);
  assert.match(html, /moving/);
  // Idle, there is nothing to carry on with.
  assert.doesNotMatch(draw(gauge(40), { ...options, recent: lately(0) }), /moving/);
});

test("only a window with a length opens", () => {
  assert.match(draw(gauge(40)), /<button type="button" class="m-top" data-meter="Session" aria-expanded="false"/);
  assert.match(draw(gauge(40), { open: "<p>chart</p>" }), /aria-expanded="true".*<p>chart<\/p>/s);
  const endless = draw({ used_percent: 40, window_minutes: 0, resets_at: null });
  assert.doesNotMatch(endless, /<button|m-pace/);
  assert.match(endless, /role="meter"[^>]*aria-valuenow="60"/);
  assert.doesNotMatch(draw(gauge(40), { still: true }), /<button/);
});

test("names from outside can't break out of the markup", () => {
  const html = meter(`<img src=x onerror="a">`, gauge(40), { now, key: `claude|C:\\a"b|session` });
  wellFormed(html);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-meter="claude\|C:\\a&quot;b\|session"/);
});

test("no gauge, no meter", () => {
  assert.equal(meter("Session", null), "");
});

test("credits go by the plain thresholds, having no clock", () => {
  assert.deepEqual([10, 80, 95, 100].map(creditsTier), ["ok", "low", "crit", "out"]);
  const html = creditsMeter("Credits", { used: 13.2, cap: 20, usedPercent: 66 }, { link: true });
  wellFormed(html);
  assert.equal(words(html), "Credits 34% left $13.20 of $20 used");
  assert.match(html, /data-credits/);
  assert.match(words(creditsMeter("Credits", { used: 20, cap: 20, usedPercent: 100 })), /^Credits used up/);
});
