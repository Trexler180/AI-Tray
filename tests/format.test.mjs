// How numbers, times and names are worded. Every figure on screen goes through
// these, and most of the ways they can be wrong are at the edges: a number that
// rounds up into the next unit, a time that is tomorrow, a model nobody has
// heard of.
//
// Times are built in the machine's own time zone and compared with the
// functions' own clock wording, so this passes wherever it is run.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aboutText,
  agoText,
  atText,
  clockTime,
  DAY,
  dayName,
  dayShort,
  durText,
  fmtDate,
  gapText,
  HOUR,
  hourTick,
  MINUTE,
  modelName,
  monthDay,
  monthName,
  pctText,
  shareText,
  tokens,
  untilText,
  usd,
  usdShort,
  weekday,
  whenShort,
} from "../src/format.js";

// Monday, half past two in the afternoon.
const now = new Date(2026, 11, 21, 14, 30).getTime();
const unix = (ms) => Math.round(ms / 1000);
const later = (ms) => unix(now + ms);

test("money keeps its cents until they stop meaning anything", () => {
  assert.equal(usd(8.4), "$8.40");
  assert.equal(usdShort(8.421), "$8.42");
  assert.equal(usdShort(999.99), "$999.99");
  assert.equal(usdShort(999.996), "$1,000");
  assert.equal(usdShort(1284.2), "$1,284");
  assert.equal(usdShort(undefined), "$0.00");
  assert.equal(usd(NaN), "$0.00");
});

test("tokens never show a thousand of a smaller unit", () => {
  assert.deepEqual(
    [0, undefined, 999, 1500, 999_949, 999_950, 2_540_000, 999_960_000, 1_234_000_000].map(tokens),
    ["0", "0", "999", "1.5K", "999.9K", "1.0M", "2.5M", "1.00B", "1.23B"]
  );
});

test("a percentage only says 100 when it is", () => {
  assert.deepEqual([0, 4.26, 9.94, 9.96, 42.4, 99.6, 99.94, 100].map(pctText), [
    "0.0%",
    "4.3%",
    "9.9%",
    "10%",
    "42%",
    "99%",
    "99%",
    "100%",
  ]);
});

test("a share is never rounded to nothing or to everything", () => {
  assert.equal(shareText(0, 10), "0%");
  assert.equal(shareText(5, 0), "0%");
  assert.equal(shareText(0.001, 10), "<1%");
  assert.equal(shareText(9.2, 10), "92%");
  assert.equal(shareText(9.98, 10), ">99%");
  assert.equal(shareText(10, 10), "100%");
});

test("axis hours read as people say them", () => {
  const at = (h) => new Date(2026, 11, 21, h).getTime();
  assert.deepEqual([0, 1, 11, 12, 13, 23].map((h) => hourTick(at(h), true)), [
    "12am",
    "1am",
    "11am",
    "12pm",
    "1pm",
    "11pm",
  ]);
  assert.deepEqual([0, 9, 13].map((h) => hourTick(at(h), false)), ["00:00", "09:00", "13:00"]);
});

test("a time that isn't today says which day", () => {
  const today = later(2 * HOUR);
  const thursday = later(3 * DAY);
  const inTwoWeeks = later(14 * DAY);
  const yesterday = later(-DAY);
  assert.equal(atText(today, now), clockTime(today));
  assert.equal(atText(thursday, now), `${weekday(thursday * 1000)} ${clockTime(thursday)}`);
  assert.equal(atText(inTwoWeeks, now), `${monthDay(inTwoWeeks * 1000)} ${clockTime(inTwoWeeks)}`);
  // A bare weekday behind us would read as the one ahead.
  assert.equal(atText(yesterday, now), `${monthDay(yesterday * 1000)} ${clockTime(yesterday)}`);
  // Ten hours on is past midnight, which is tomorrow and not today.
  const small = later(10 * HOUR);
  assert.equal(atText(small, now), `${weekday(small * 1000)} ${clockTime(small)}`);
});

test("a forecast drops minutes it can't know", () => {
  const soon = later(5 * HOUR);
  assert.equal(aboutText(soon, now), clockTime(soon));
  const far = later(3 * DAY + 12 * MINUTE);
  assert.ok(aboutText(far, now).startsWith(weekday(far * 1000)));
  assert.doesNotMatch(aboutText(far, now), /:42/);
});

test("the short form of when", () => {
  const evening = later(4 * HOUR);
  assert.equal(whenShort(evening, now), clockTime(evening));
  assert.equal(whenShort(later(3 * DAY), now), weekday(now + 3 * DAY));
  assert.equal(whenShort(later(9 * DAY), now), monthDay(now + 9 * DAY));
});

test("a bare date is the day it says, wherever it is read", () => {
  assert.equal(dayShort("2026-12-08"), monthDay(new Date(2026, 11, 8).getTime()));
});

// What each one stands in for, as the browser writes it.
const WRITTEN = [
  [weekday, { weekday: "short" }],
  [monthName, { month: "short" }],
  [monthDay, { month: "short", day: "numeric" }],
  [(ms) => fmtDate(ms / 1000), { year: "numeric", month: "short", day: "numeric" }],
];
function writtenRight(ms, where) {
  const date = new Date(ms);
  for (const [write, options] of WRITTEN)
    assert.equal(write(ms), date.toLocaleDateString([], options), `${where} ${date.toISOString()}`);
  const clock = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).toLowerCase();
  assert.equal(clockTime(ms / 1000), clock, `${where} ${date.toISOString()}`);
}

// Runs `check` as if the machine had been taken there.
function inZone(zone, check) {
  const home = process.env.TZ;
  process.env.TZ = zone;
  try {
    assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, zone);
    check();
  } finally {
    if (home === undefined) delete process.env.TZ;
    else process.env.TZ = home;
  }
}

test("dates are written as the browser would, wherever the machine is taken", () => {
  // Denver and Phoenix agree in winter and are an hour apart in summer.
  const zones = ["America/Denver", "America/Phoenix", "Asia/Tehran", "Australia/Lord_Howe", "Pacific/Kiritimati"];
  for (const zone of [...zones, zones[0]])
    inZone(zone, () => {
      for (let ms = now - 300 * DAY; ms < now + 100 * DAY; ms += 55 * HOUR + 7 * MINUTE) writtenRight(ms, zone);
    });
});

test("the hour the clocks change is written as the browser would", () => {
  inZone("America/New_York", () => {
    for (const change of ["2026-03-08T07:00Z", "2026-11-01T06:00Z"])
      for (let m = -90; m <= 90; m += 15) writtenRight(Date.parse(change) + m * MINUTE, "New York");
    // One o'clock comes round twice that night.
    assert.equal(clockTime(Date.parse("2026-11-01T05:30Z") / 1000), clockTime(Date.parse("2026-11-01T06:30Z") / 1000));
    assert.equal(dayName("2026-11-01"), new Date(2026, 10, 1).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }));
  });
});

test("a date that isn't one is said to be, not thrown", () => {
  for (const write of [weekday, monthName, monthDay, dayName, dayShort])
    for (const nonsense of [NaN, undefined, Infinity, "soon"]) assert.equal(write(nonsense), "Invalid Date");
  assert.equal(clockTime(undefined), "invalid date");
  assert.equal(fmtDate(NaN), "Invalid Date");
  assert.equal(fmtDate(undefined), "");
  // Nothing at all counts as the start of 1970, as it does for Date.
  assert.equal(monthDay(null), monthDay(0));
});

test("time left rounds down and never says zero", () => {
  assert.equal(untilText(later(2 * HOUR + 48 * MINUTE + 59000), now), "2h 48m");
  assert.equal(untilText(later(3 * DAY + 4 * HOUR), now), "3d 4h");
  assert.equal(untilText(later(20 * 1000), now), "1m");
  assert.equal(untilText(later(0), now), "now");
  assert.equal(untilText(later(-HOUR), now), "now");
});

test("lengths of time, for a column and for a sentence", () => {
  assert.equal(durText(HOUR), "1h 0m");
  assert.equal(agoText(HOUR), "1h");
  assert.equal(agoText(80 * MINUTE), "1h 20m");
  assert.equal(agoText(45 * MINUTE), "45m");
  assert.equal(gapText(18 * 60), "18 min");
  assert.equal(gapText(80 * 60), "1 h 20 min");
  assert.equal(gapText(2 * 3600), "2 h");
  assert.equal(gapText(3 * 86400 + 4 * 3600), "3 d 4 h");
  assert.equal(gapText(86400), "1 d");
});

test("models go by the names people use", () => {
  const names = {
    "claude-opus-5-5": "Opus 5.5",
    "claude-opus-5-5-20260901": "Opus 5.5",
    "claude-sonnet-5": "Sonnet 5",
    "claude-3-5-haiku-20241022": "Haiku 3.5",
    "claude-opus-5-5-fast": "Opus 5.5 Fast",
    "gpt-5.6-sol": "GPT-5.6 Sol",
    "gpt-6-codex-mini": "GPT-6 Codex Mini",
    "gpt-5.5-2026-04-01": "GPT-5.5",
  };
  for (const [id, name] of Object.entries(names)) assert.equal(modelName(id), name, id);
});

test("an id it doesn't recognise is left as it was logged", () => {
  for (const id of ["codex-auto-review", "o4-mini", "some-fast", "claude-instant"])
    assert.equal(modelName(id), id);
  assert.equal(modelName(""), "Unknown model");
  assert.equal(modelName(null), "Unknown model");
});
