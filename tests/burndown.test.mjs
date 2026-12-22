// What an opened meter says about a window: the line it draws, where it says
// the line is heading, and the four facts underneath. A forecast is the easiest
// thing in the app to get confidently wrong, so most of this is about when it
// must hold its tongue.

import { test } from "node:test";
import assert from "node:assert/strict";
import { axisTicks, burndown, burndownFacts, burndownModel, levelAt, readout } from "../src/burndown.js";
import { aboutText, clockTime, DAY, HOUR, MINUTE, monthDay } from "../src/format.js";
import { wellFormed } from "./dom.mjs";

const now = new Date(2026, 11, 21, 14, 0).getTime();
const gauge = (used, leftMs, minutes = 300) => ({
  used_percent: used,
  window_minutes: minutes,
  resets_at: (now + leftMs) / 1000,
});
// A window as the recorder has it, read every so often on its way up.
function recorded(start, span, used, { until = start + span, every = 10 * MINUTE } = {}) {
  const samples = [];
  for (let at = start + every; at <= until; at += every)
    samples.push({ at, used: (used * (at - start)) / (until - start) });
  return { start, end: start + span, last: until, used, samples };
}
const model = (g, options = {}) => burndownModel(g, { now, ...options });
const facts = (m, fills) => burndownFacts(m, fills).map((fact) => fact.join(", "));
const WEEK = 7 * DAY;

test("nothing to draw without a length", () => {
  assert.equal(model({ used_percent: 40, window_minutes: 0, resets_at: now / 1000 }), null);
  assert.equal(model({ used_percent: 40, window_minutes: 300, resets_at: null }), null);
  assert.equal(burndownModel(null, { now }), null);
});

test("the line starts at the opening, ends at now, and only climbs", () => {
  const start = now - 2 * HOUR;
  const own = recorded(start, 5 * HOUR, 40, { until: now - 5 * MINUTE });
  const m = model(gauge(40, 3 * HOUR), { instances: [own] });
  assert.deepEqual([m.points[0].at, m.points[0].used], [start, 0]);
  assert.deepEqual([m.points.at(-1).at, m.points.at(-1).used], [now, 40]);
  assert.ok(m.points.every((p, i) => !i || p.at >= m.points[i - 1].at));
  assert.equal(m.points.length, own.samples.length + 2);
});

test("a record whose times have drifted is still this window's", () => {
  // The provider nudged the reset by twenty minutes since it was recorded.
  const own = recorded(now - 2 * HOUR - 20 * MINUTE, 5 * HOUR, 38, { until: now });
  const before = recorded(now - 8 * HOUR, 5 * HOUR, 90);
  const m = model(gauge(40, 3 * HOUR), { instances: [before, own] });
  assert.ok(m.points.length > 10);
  assert.deepEqual(m.finished, [before]);
});

test("a climb nobody watched is marked as a guess", () => {
  const start = now - 4 * HOUR;
  const own = recorded(start, 5 * HOUR, 20, { until: start + HOUR });
  const m = model(gauge(60, HOUR), { instances: [own] });
  assert.equal(m.points.at(-1).guess, true);
  assert.equal(m.points[3].guess, false);
  // With no record at all the whole line is one.
  assert.deepEqual(model(gauge(60, HOUR)).points.map((p) => p.guess), [false, true]);
});

test("too early to call", () => {
  const m = model(gauge(9, 4.8 * HOUR));
  assert.equal(m.early, true);
  assert.equal(m.ahead, null);
  assert.equal(facts(m)[0], "Too early to call, 4% of the window gone");
  assert.equal(facts(model(gauge(0, 2 * HOUR)))[0], "Untouched so far, 60% of the window gone");
});

test("heading for empty, it says when and how early", () => {
  // 60% in two hours leaves 40% for an hour and twenty minutes.
  const m = model(gauge(60, 3 * HOUR));
  const empty = now + 80 * MINUTE;
  assert.ok(Math.abs(m.ahead.at - empty) < 1000);
  assert.equal(m.ahead.used, 100);
  assert.equal(facts(m)[0], `Out by ${clockTime(empty / 1000)}, 1 h 40 min before it resets`);
});

test("below where the meter warns, running out is only a possibility", () => {
  // 45% in two of five hours would empty it, but 45% is not worth an alarm.
  const m = model(gauge(45, 3 * HOUR));
  assert.equal(m.runsOut, null);
  assert.equal(facts(m)[0], `Could run out ${aboutText(m.ahead.at / 1000, now)}, if it keeps this pace`);
});

test("going gently, it says what will be left and what would last", () => {
  const m = model(gauge(20, 3 * HOUR));
  assert.equal(m.ahead.used, 50);
  assert.deepEqual(facts(m).slice(0, 2), [
    "About 50% left over, at the reset, at this pace",
    "Up to 27%/h, lasts until the reset",
  ]);
});

test("used up, the only news is when it's back", () => {
  const m = model(gauge(100, 72 * MINUTE));
  assert.equal(m.ahead, null);
  assert.equal(m.rate, null);
  assert.equal(facts(m)[0], `Back ${clockTime((now + 72 * MINUTE) / 1000)}, in 1h 12m`);
  assert.ok(!facts(m).some((f) => f.includes("lasts until")));
});

test("near the reset there is nothing to save up for", () => {
  assert.equal(facts(model(gauge(30, 20 * MINUTE)))[1], "No need to hold back, it resets in 20m");
});

test("what it usually comes to, worded the way the meters count", () => {
  const start = now - 2 * HOUR;
  const past = [70, 50, 90].map((used, i) => recorded(start - (i + 1) * 6 * HOUR, 5 * HOUR, used));
  const m = model(gauge(20, 3 * HOUR), { instances: past });
  assert.equal(m.finished.length, 3);
  assert.equal(facts(m).at(-1), "Usually 30% left, at the reset, over the last 3");
  assert.equal(facts(m, true).at(-1), "Usually 70% used, at the reset, over the last 3");
});

test("a window the app stopped watching isn't counted as finished", () => {
  const start = now - 2 * HOUR;
  const abandoned = recorded(start - 6 * HOUR, 5 * HOUR, 30, { until: start - 4 * HOUR });
  assert.deepEqual(model(gauge(20, 3 * HOUR), { instances: [abandoned] }).finished, []);
});

test("a week is planned in days", () => {
  const start = now - 4 * DAY;
  const own = recorded(start, WEEK, 40, { until: now, every: 30 * MINUTE });
  const last = recorded(start - WEEK, WEEK, 82, { every: HOUR });
  const m = model(gauge(40, 3 * DAY, 7 * 1440), { instances: [last, own] });
  const said = facts(m);
  assert.equal(said[1], "Up to 20% a day, lasts until the reset");
  // Ten a day all week, and it is two in the afternoon.
  assert.equal(said[2], "6% used today, 10% yesterday");
  assert.equal(said[3], `18% left last time, when it reset ${monthDay(last.end)}`);
});

test("today isn't claimed when midnight went unwatched", () => {
  const start = now - 4 * DAY;
  const own = recorded(start, WEEK, 10, { until: start + DAY, every: HOUR });
  const said = facts(model(gauge(40, 3 * DAY, 7 * 1440), { instances: [own] }));
  assert.ok(!said.some((f) => f.includes("today")), said.join(" / "));
});

test("the readout and the line are the same numbers", () => {
  const m = model(gauge(40, 3 * HOUR));
  assert.deepEqual(levelAt(m, m.start), { used: 0, ahead: false });
  assert.deepEqual(levelAt(m, now), { used: 40, ahead: false });
  assert.deepEqual(levelAt(m, now - HOUR), { used: 20, ahead: false });
  assert.deepEqual(levelAt(m, now + HOUR), { used: 60, ahead: true });
  assert.equal(readout(m, now - HOUR, true).text, "20% used · even pace 20%");
  assert.equal(readout(m, now + HOUR, false).text, "about 40% left · even pace 40%");
  // Nothing is claimed about the rest of a window it's too early to call.
  const early = model(gauge(9, 4.8 * HOUR));
  assert.deepEqual([readout(early, now + HOUR, true).text, readout(early, now + HOUR, true).used], ["", null]);
});

test("the axis goes by whole hours or whole days", () => {
  const session = axisTicks(model(gauge(40, 3 * HOUR)));
  assert.deepEqual(session.lines.map((t) => new Date(t).getHours()), [13, 14, 15, 16]);
  assert.ok(session.lines.every((t) => new Date(t).getMinutes() === 0));
  const week = axisTicks(model(gauge(40, 3 * DAY, 7 * 1440)));
  assert.equal(week.lines.length, 7);
  assert.ok(week.lines.every((t) => new Date(t).getHours() === 0));
});

test("it draws whatever it is given", () => {
  const own = recorded(now - 2 * HOUR, 5 * HOUR, 40, { until: now - HOUR });
  for (const used of [0, 9, 45, 60, 99.7, 100])
    for (const left of [4.9, 3, 0.2, -1])
      for (const meterFillsUp of [true, false]) {
        const m = model(gauge(used, left * HOUR), { instances: [own], recent: { spent: 4, covered_seconds: 3600, matched: true } });
        const html = burndown(m, { key: `claude|C:\\a "b"|session`, prefs: { meterFillsUp } });
        wellFormed(html);
        assert.doesNotMatch(html, /NaN|undefined|Infinity|null/, `${used}% with ${left} h left`);
      }
});
