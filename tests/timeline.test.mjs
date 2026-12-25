// Quota windows laid out in time. The hard part is not drawing something that
// wasn't seen: what was recorded goes where it happened, what comes next is a
// sketch, and a stretch nobody watched stays blank.

import { test } from "node:test";
import assert from "node:assert/strict";
import { axisFor, burnBuckets, recordedInstances, timeline, windowSlots } from "../src/timeline.js";
import { DAY, HOUR, startOfDay } from "../src/format.js";
import { wellFormed } from "./dom.mjs";

const now = new Date(2026, 11, 21, 14, 0).getTime();
const today = startOfDay(now);
const row = (endsIn, span, used, extra = {}) => {
  const end = now + endsIn;
  return {
    key: "codex||session", account: "codex", accountLabel: "Codex", provider: "codex",
    label: "Session (5h)", short: "Session",
    start: end - span, end, span, used,
    gauge: { used_percent: used, window_minutes: span / 60000, resets_at: end / 1000 },
    ...extra,
  };
};
const session = (endsIn = 2 * HOUR, used = 40) => row(endsIn, 5 * HOUR, used);
const weekly = (endsIn = 3 * DAY, used = 40) =>
  row(endsIn, 7 * DAY, used, { key: "codex||weekly", label: "Weekly", short: "Weekly" });
const instance = (start, end, used, samples = []) => ({ start, end, last: end, used, samples });
const states = (slots) => slots.map((s) => s.state);

test("today is today, midnight to midnight", () => {
  const axis = axisFor("day", now);
  assert.deepEqual([axis.from, axis.to, axis.days], [today, startOfDay(now + DAY), 1]);
  assert.deepEqual(axisFor("no such range", now), axis);
});

test("a week stretches to hold the windows you're in", () => {
  // Opened four days ago, resets in three: both ends have to be on it.
  const w = weekly();
  const axis = axisFor("week", now, [w]);
  assert.ok(axis.from <= w.start && axis.to >= w.end);
  assert.ok(axis.days >= 7 && axis.days <= 12, `${axis.days} days`);
  // A month-long window would squash everything else; today stays on the chart.
  const long = axisFor("week", now, [row(5 * DAY, 30 * DAY, 10)]);
  assert.equal(long.days, 12);
  assert.ok(long.from <= today && long.to > now);
});

test("two weeks is two weeks", () => {
  const axis = axisFor("two", now, [weekly()]);
  assert.equal(axis.days, 14);
  assert.equal(Math.round((axis.to - axis.from) / DAY), 14);
});

test("the live window isn't drawn a second time from the record", () => {
  const live = session();
  const slots = windowSlots(live, [instance(live.start - 60000, live.end - 60000, 38)], axisFor("day", now), now);
  assert.deepEqual(states(slots), ["live", "next", "next"].slice(0, slots.length));
  assert.equal(slots[0].used, 40);
});

test("past windows go where they happened, with nothing made up between", () => {
  const live = session();
  const earlier = instance(today + HOUR, today + 6 * HOUR, 71);
  const slots = windowSlots(live, [earlier], axisFor("day", now), now);
  assert.equal(states(slots)[0], "done");
  assert.deepEqual([slots[0].start, slots[0].end], [earlier.start, earlier.end]);
  // The gap from six to eleven in the morning stays a gap.
  assert.equal(slots[1].start, live.start);
});

test("what comes next is sketched from when this one resets", () => {
  const live = session(HOUR);
  const next = windowSlots(live, [], axisFor("day", now), now).filter((s) => s.state === "next");
  assert.deepEqual(next.map((s) => s.start), [live.end, live.end + live.span]);
});

test("a window that has reset is no longer live", () => {
  const slots = windowSlots(session(-HOUR), [], axisFor("day", now), now);
  assert.equal(slots[0].state, "done");
});

test("hourly use counts climbs, and a reset is not a refund", () => {
  const at = (h, used) => ({ at: today + h * HOUR, used });
  const samples = [at(8.5, 60), at(9.5, 66), at(10.5, 2), at(11.5, 5)];
  const buckets = burnBuckets([instance(today, now, 5, samples)], axisFor("day", now));
  assert.equal(buckets.length, 24);
  assert.deepEqual([buckets[8], buckets[9], buckets[10], buckets[11]], [0, 6, 0, 3]);
});

test("too little on record is nothing to say", () => {
  const axis = axisFor("day", now);
  assert.equal(burnBuckets([], axis), null);
  assert.equal(burnBuckets([instance(today, now, 5, [{ at: now - HOUR, used: 4 }, { at: now, used: 5 }])], axis), null);
});

test("the record arrives in seconds and is read in milliseconds", () => {
  const history = {
    series: [{ key: "codex||session", instances: [{ start: 100, end: 200, last_seen: 180, used: 140, samples: [{ at: 110, used: -3 }] }] }],
  };
  assert.deepEqual(recordedInstances(history, "codex||session"), [
    { start: 100000, end: 200000, last: 180000, used: 100, samples: [{ at: 110000, used: 0 }] },
  ]);
  assert.deepEqual(recordedInstances(history, "someone else"), []);
  assert.deepEqual(recordedInstances(null, "codex||session"), []);
});

test("nobody reading the record can change it for the next", () => {
  const history = {
    series: [{ key: "k", instances: [{ start: 100, end: 200, used: 5, samples: [{ at: 110, used: 1 }, { at: 120, used: 2 }] }] }],
  };
  const before = structuredClone(history);
  const first = recordedInstances(history, "k");
  first[0].samples[0].used = 99;
  first[0].samples.reverse();
  first.length = 0;
  assert.deepEqual(recordedInstances(history, "k")[0].samples, [{ at: 110000, used: 1 }, { at: 120000, used: 2 }]);
  assert.deepEqual(history, before);
  // And a reading added since is there the next time.
  history.series[0].instances[0].samples.push({ at: 130, used: 3 });
  assert.equal(recordedInstances(history, "k")[0].samples.length, 3);
});

test("samples are only gone through for a row that draws them", () => {
  let read = 0;
  const past = (key, start, end) => ({
    key,
    instances: [{ start: start / 1000, end: end / 1000, used: 50, get samples() { return read++, []; } }],
  });
  const history = {
    series: [past("codex||session", today, today + 5 * HOUR), past("codex||weekly", today - 8 * DAY, today - DAY)],
  };
  draw({ windows: [session()], history });
  draw({ windows: [weekly()], history, range: "week" });
  assert.equal(read, 0);
  draw({ windows: [weekly()], history });
  assert.equal(read, 1);
});

const draw = (options) => {
  const html = timeline({ history: null, range: "day", now, ...options });
  wellFormed(html);
  assert.doesNotMatch(html, /NaN|undefined|Infinity/);
  return html;
};

test("short windows are for today, and the longer ranges say so", () => {
  const windows = [session(), weekly()];
  assert.equal([...draw({ windows }).matchAll(/class="tl-row codex/g)].length, 2);
  const week = draw({ windows, range: "week" });
  assert.equal([...week.matchAll(/class="tl-row codex/g)].length, 1);
  assert.match(week, /Five-hour windows are on Today/);
  assert.match(draw({ windows: [session()], range: "week" }), /Only short windows are live/);
  assert.match(draw({ windows: [], empty: "Nobody home" }), /Nobody home/);
});

test("beside meters that count down, it says that it counts up", () => {
  const windows = [session()];
  assert.doesNotMatch(draw({ windows, fills: true }), /what's used|what&#39;s used/);
  assert.match(draw({ windows, fills: false }), /Percentages here are what&#39;s used\./);
  assert.match(draw({ windows, wide: true }), /<b>40% <i>used<\/i><\/b>/);
});

test("wide or narrow, a window about to run out says so", () => {
  const windows = [session(3 * HOUR, 80)];
  assert.match(draw({ windows }), /class="tl-row codex crit"/);
  assert.match(draw({ windows, wide: true }), /<span class="bad">out by /);
  const spent = draw({ windows: [session(3 * HOUR, 100)], wide: true });
  assert.match(spent, /class="tl-row codex out"/);
  assert.match(spent, /<span class="bad">back /);
});
