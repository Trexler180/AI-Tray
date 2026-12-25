// The taskbar widget. It has room for very little, so nearly every rule here is
// about what to leave out, and about never cutting something in half to make it
// fit.

import { test } from "node:test";
import assert from "node:assert/strict";
import { hoverText, nameFor, widgetCells, widgetMarkup, worthSliding } from "../src/cells.js";
import { clockTime, HOUR } from "../src/format.js";
import { wellFormed } from "./dom.mjs";

const now = new Date(2026, 11, 21, 14, 0).getTime();
const gauge = (used, leftMs = 2 * HOUR, minutes = 300) => ({
  used_percent: used,
  window_minutes: minutes,
  resets_at: (now + leftMs) / 1000,
});
const week = (used, leftMs = 72 * HOUR) => gauge(used, leftMs, 7 * 1440);
const quota = (id, group, g, extra = {}) => ({ id, label: id, group, gauge: g, ...extra });
const claude = (id, label, five, seven, extra = {}) => ({ id, label, five_hour: five, seven_day: seven, quotas: [], ...extra });
const usage = (codex, accounts) => ({
  codex: codex ? { available: true, quotas: [], ...codex } : { available: false },
  claude: accounts ? { available: true, accounts } : { available: false },
});

// A stand-in for measuring text: one unit a character, so many to a row.
const room = (chars) => (text, cols) => text.length <= Math.floor(chars / cols);
const draw = (list, options = {}) => {
  const html = widgetMarkup(list, { fits: room(40), now, ...options });
  wellFormed(html);
  assert.doesNotMatch(html, /NaN|undefined|null/);
  return html;
};
const all = (html, pattern) => [...html.matchAll(pattern)].map((m) => m[1]);
// What each main bar has written on it, once per bar.
const labels = (html) =>
  all(html, /<\/u>(?:<s[^>]*><\/s>)?(?:<i[^>]*><\/i>)?<b>(.*?)<\/b>/g).map((t) => t.replace(/<em>(.*?)<\/em>/, " $1"));

test("Codex first, then each Claude account, less whatever is hidden", () => {
  const data = usage({ primary: gauge(30), secondary: week(20) }, [
    claude("a", "Max", gauge(10), week(5)),
    claude("b", "Team", gauge(50), week(60)),
  ]);
  const ids = (hidden = []) => widgetCells(data, { widget_hidden: hidden }).map((c) => c.id);
  assert.deepEqual(ids(), ["codex", "claude:a", "claude:b"]);
  assert.deepEqual(ids(["claude:a"]), ["codex", "claude:b"]);
  assert.deepEqual(ids(["codex", "claude:a", "claude:b"]), []);
  // The panel's own list is none of its business.
  assert.equal(widgetCells(data, { panel_hidden: ["codex"], widget_hidden: [] }).length, 3);
});

test("an account with nothing to show gets no cell", () => {
  assert.deepEqual(widgetCells(null, null), []);
  assert.deepEqual(widgetCells(usage(null, [claude("a", "Max", null, null)]), null), []);
});

test("one that only meters weekly gets one bar, not an empty second one", () => {
  const [cell] = widgetCells(usage({ secondary: week(41) }), null);
  assert.equal(cell.five, null);
  const html = draw([cell]);
  assert.equal(all(html, /class="(cell)/g).length, 1);
  assert.deepEqual(labels(html), ["Codex 41%"]);
  // And switching the weekly bars off must not make it disappear.
  assert.deepEqual(labels(draw([cell], { opts: { show_weekly: false } })), ["Codex 41%"]);
});

test("with the main limit drained, Codex stands for its reserve", () => {
  const reserve = (used) =>
    usage({
      primary: gauge(100),
      secondary: week(70),
      quotas: [quota("session", "session", gauge(100)), quota("reserve", "reserve", week(used), { label: "Reserve" })],
    });
  const [cell] = widgetCells(reserve(38), null);
  assert.deepEqual([cell.label, cell.five.used_percent, cell.fiveKey], ["Reserve", 38, "codex||reserve"]);
  // Dry as well: back to saying when the real one returns.
  assert.equal(widgetCells(reserve(100), null)[0].label, "Codex");
});

test("a name is shortened by the word, never through one", () => {
  const upTo = (n) => (text) => text.length <= n;
  assert.equal(nameFor("Claude Work Account", upTo(30)), "Claude Work Account");
  assert.equal(nameFor("Claude Work Account", upTo(12)), "Work Account");
  assert.equal(nameFor("Claude Work Account", upTo(6)), "Work");
  assert.equal(nameFor("Claude Work Account", upTo(2)), "W");
  assert.equal(nameFor("claude-client", upTo(8)), "client");
  // Its whole name is the provider's, so that is what it keeps.
  assert.equal(nameFor("Codex", upTo(3)), "C");
});

test("two accounts on one plan don't end up under one name", () => {
  const upTo = (n) => (text) => text.length <= n;
  const pair = ["Pro · .claude", "Pro · .claude-work"];
  const names = (labels, n) => labels.map((label, i) => nameFor(label, upTo(n), labels.filter((_, k) => k !== i)));
  assert.deepEqual(names(["Codex", ...pair], 8), ["Codex", "Pro", "work"]);
  assert.deepEqual(names(["Codex", ...pair], 20), ["Codex", ...pair]);
  // By whatever is different, wherever in the name it is.
  assert.deepEqual(names(["Max · .claude", "Team · .claude-work"], 5), ["Max", "Team"]);
  assert.deepEqual(names(["Lab North", "Lab South"], 6), ["North", "South"]);
  // The same name twice is what they were called.
  assert.deepEqual(names(["Main One", "Main One"], 5), ["Main", "Main"]);
  // And so it is on the bar, where the other one is a row away.
  const list = widgetCells(usage({ primary: gauge(30) }, pair.map((label, i) => claude(String(i), label, gauge(10), null))), null);
  assert.deepEqual(labels(draw(list, { fits: room(8), opts: { account_rows: { codex: "top", "claude:0": "bottom", "claude:1": "bottom" } } })), [
    "Codex",
    "Pro",
    "work",
  ]);
});

test("the pace mark waits until there is a pace", () => {
  const mark = (leftMs, options) =>
    draw(widgetCells(usage({ primary: gauge(0, leftMs) }), null), options).match(/<i class="(\w*)" style="--p:([^"]*)"/)?.slice(1);
  assert.equal(mark(5 * HOUR), undefined);
  assert.equal(mark(5 * HOUR, { fillsUp: false }), undefined);
  assert.deepEqual(mark(4 * HOUR), ["", "20%"]);
  // Over the filled part it takes the other tone.
  assert.deepEqual(mark(4 * HOUR, { fillsUp: false }), ["on", "80%"]);
});

test("figures are on every bar or on none", () => {
  const list = widgetCells(usage({ primary: gauge(30) }, [claude("a", "Research", gauge(10), null)]), null);
  assert.deepEqual(labels(draw(list, { fits: room(20) })), ["Codex 30%", "Research 10%"]);
  // Codex alone would still have had room for its own.
  assert.deepEqual(labels(draw(list, { fits: room(11) })), ["Codex", "Research"]);
  assert.deepEqual(labels(draw(list, { opts: { show_figures: false } })), ["Codex", "Research"]);
});

test("they count what's left when the bars drain", () => {
  const list = widgetCells(usage({ primary: gauge(30) }), null);
  const filling = draw(list, { fillsUp: true });
  const draining = draw(list, { fillsUp: false });
  assert.deepEqual([labels(filling)[0], all(filling, /--f:([\d.]+%)/g)[0]], ["Codex 30%", "30%"]);
  assert.deepEqual([labels(draining)[0], all(draining, /--f:([\d.]+%)/g)[0]], ["Codex 70%", "70%"]);
});

test("used up, a bar says when it's back, however little room there is", () => {
  const list = widgetCells(usage({ primary: gauge(100, 72 * 60000) }), null);
  assert.deepEqual(labels(draw(list, { fits: room(40) })), ["Codex 1h 12m"]);
  assert.deepEqual(labels(draw(list, { fits: room(9) })), ["↻ 1h 12m"]);
  assert.deepEqual(labels(draw(list, { fits: room(5) })), ["↻ 1h"]);
  assert.deepEqual(labels(draw(list, { fits: room(1) })), ["↻"]);
});

test("a bar turns when its window won't last, not only when it's nearly gone", () => {
  const tier = (g) => all(draw(widgetCells(usage({ primary: g }), null)), /class="cell codex (\w+) /g)[0];
  assert.equal(tier(gauge(60, 0.5 * HOUR)), "ok");
  assert.equal(tier(gauge(60, 3 * HOUR)), "crit");
  assert.equal(tier(gauge(85, 0.2 * HOUR)), "low");
  assert.equal(tier(gauge(100)), "out");
});

test("the recent band needs its switch, a record that fits, and enough to see", () => {
  const list = widgetCells(usage({ primary: gauge(40) }), null);
  const band = (burn, opts = { show_recent: true }) =>
    all(draw(list, { opts, burns: { "codex||session": burn } }), /<s style="[^"]*width:([\d.]+%)/g)[0];
  assert.equal(band({ spent: 9, matched: true }), "9%");
  assert.equal(band({ spent: 9, matched: true }, {}), undefined);
  assert.equal(band({ spent: 9, matched: false }), undefined);
  assert.equal(band({ spent: 0.2, matched: true }), undefined);
  // Never longer than the bar it's part of.
  assert.equal(band({ spent: 90, matched: true }), "40%");
  // Past the end of a bar that drains, where it needs another tone.
  const draining = draw(list, { opts: { show_recent: true }, burns: { "codex||session": { spent: 9, matched: true } }, fillsUp: false });
  assert.match(draining, /<s style="left:60%;width:9%" class="gone">/);
});

test("a bar slides only when its end moves far enough to see", () => {
  // Two accounts to a row on a widget of the usual size, where a point is half a pixel.
  assert.equal(worthSliding(40, 41, 47), false);
  assert.equal(worthSliding(40, 50, 47), true);
  // Dragged out wide, a point is four.
  assert.equal(worthSliding(40, 41, 402), true);
  // Down as well as up: a window starting over empties the bar, or fills it.
  assert.equal(worthSliding(90, 0, 47), true);
  assert.equal(worthSliding(40, 40, 402), false);
});

test("accounts go on the rows they were pinned to", () => {
  const list = widgetCells(
    usage({ primary: gauge(30) }, [claude("a", "Max", gauge(10), null), claude("b", "Team", gauge(50), null)]),
    null
  );
  const rows = (opts) => draw(list, { opts }).split('class="row"').slice(1).map((r) => all(r, /data-key="([^"]*)"/g));
  assert.deepEqual(rows({}), [["codex", "claude:a"], ["claude:b"]]);
  assert.deepEqual(rows({ account_rows: { codex: "bottom" } }), [["claude:a", "claude:b"], ["codex"]]);
});

test("a label can't break out of the markup", () => {
  const list = widgetCells(usage(null, [claude(`C:\\"x"`, `<i>&`, gauge(10), null)]), null);
  assert.deepEqual(labels(draw(list)), ["&lt;i&gt;&amp; 10%"]);
});

test("the hover text is the whole story", () => {
  const list = widgetCells(usage({ primary: gauge(60, 3 * HOUR), secondary: week(100) }, [claude("a", "Max", gauge(12), null)]), null);
  const [codex, max, hint] = hoverText(list, { now }).split("\n");
  assert.match(codex, /^Codex: 60% used, out by .+ · week used up, back \w+/);
  assert.equal(max, `Max: 12% used, resets ${clockTime((now + 2 * HOUR) / 1000)}`);
  assert.equal(hint, "Click to open the panel, drag to move");
  assert.match(hoverText(list, { fillsUp: false, now }), /Max: 88% left/);
});
