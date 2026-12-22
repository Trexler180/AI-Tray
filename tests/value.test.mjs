// The API value card: three totals that double as the period control, a month
// of days, and where it went. The figures come added up from Rust (value.rs), so
// what matters here is that the card points at the right ones and never hides
// a part of them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { valueCard } from "../src/value.js";
import { wellFormed } from "./dom.mjs";

const kinds = (input, cache_write, cache_read, output) =>
  Object.fromEntries(
    Object.entries({ input, cache_write, cache_read, output }).map(([kind, tokens]) => [kind, { tokens, cost: tokens / 1e6 }])
  );
const project = (name, cost) => ({ name, path: `C:\\work\\${name}`, cost, tokens: cost * 1e6 });
const period = (projects, extra = {}) => ({
  cost: projects.reduce((sum, p) => sum + p.cost, 0),
  tokens: projects.reduce((sum, p) => sum + p.tokens, 0),
  kinds: kinds(1000, 2000, 90000, 7000),
  models: [],
  projects,
  accounts: [],
  ...extra,
});
const usage = (over = {}) => ({
  daily: Array.from({ length: 30 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, "0")}`, cost: i, tokens: i * 1e6 })),
  today: period([project("atlas", 8), project("billing", 2)]),
  week: period([project("atlas", 60), project("billing", 40)]),
  month: period([project("atlas", 900), project("billing", 384)]),
  estimate: { confidence: "high", pricing_reviewed_at: "2026-12-21", pricing_stale: false, unknown_models: [] },
  ...over,
});
const card = (options = {}) => {
  const html = valueCard({ usage: usage(), tone: "codex", ...options });
  wellFormed(html);
  return html;
};
const all = (html, pattern) => [...html.matchAll(pattern)].map((m) => m[1]);
const names = (html) => all(html, /class="v-name">([^<]*)</g);
const costs = (html) => all(html, /class="v-cost">([^<]*)</g);

test("the three totals are the control, and the chosen one is said to be", () => {
  const html = card({ scope: "week" });
  assert.deepEqual(all(html, /<b>(\$[^<]*)<\/b><small>/g), ["$10.00", "$100.00", "$1,284"]);
  assert.match(html, /aria-checked="true" class="v-tile on" data-value-scope="week"/);
  assert.equal(all(html, /aria-checked="(true)"/g).length, 1);
});

test("a period lights the days it adds up", () => {
  const lit = (scope) => all(card({ scope }), /class="v-day (lit)"/g).length;
  assert.deepEqual(["today", "week", "month"].map(lit), [1, 7, 30]);
});

test("what's underneath is for the chosen period", () => {
  assert.deepEqual(costs(card({ scope: "today" })), ["$8.00", "$2.00"]);
  assert.deepEqual(costs(card({ scope: "month" })), ["$900.00", "$384.00"]);
  assert.deepEqual(all(card({ scope: "today" }), /class="v-share">([^<]*)</g), ["80%", "20%"]);
});

test("a long list is folded without losing any of it", () => {
  const many = Array.from({ length: 20 }, (_, i) => project(`p${i}`, 20 - i));
  const html = card({ usage: usage({ today: period(many) }) });
  assert.deepEqual(names(html), ["p0", "p1", "p2", "p3", "p4", "15 others"]);
  // 15 + 14 + … + 1
  assert.equal(costs(html).at(-1), "$120.00");
  const tip = html.match(/data-tip="(15 others[^"]*)"/)[1];
  assert.match(tip, /p5 · \$15\.00/);
  assert.match(tip, /and 7 more/);
  // Six is five and one: folding one away would only hide it.
  const six = card({ usage: usage({ today: period(many.slice(0, 6)) }) });
  assert.deepEqual(names(six), ["p0", "p1", "p2", "p3", "p4", "p5"]);
});

test("accounts are only offered when there are two to tell apart", () => {
  assert.doesNotMatch(card(), /data-value-by="accounts"/);
  // Chosen on the Claude tab, then met on one that has no such split.
  assert.match(card({ by: "accounts" }), /class="on" data-value-by="projects"/);
  const accounts = [
    { id: "C:\\Users\\you\\.claude", cost: 6, tokens: 6e6 },
    { id: "C:\\Users\\you\\.claude-work", cost: 4, tokens: 4e6 },
  ];
  const both = usage({ today: period([], { accounts }), month: period([], { accounts }) });
  const html = card({ usage: both, by: "accounts", names: { [accounts[0].id]: "Max" } });
  // One that has been hidden or removed since still goes by its folder.
  assert.deepEqual(names(html), ["Max", ".claude-work"]);
});

test("models go by name, with a word when the price is a guess", () => {
  const models = [
    { model: "claude-opus-5-5", confidence: "high", cost: 5, tokens: 1e6 },
    { model: "codex-auto-review", confidence: "low", cost: 1, tokens: 1e6 },
  ];
  const html = card({ usage: usage({ today: period([], { models }) }), by: "models" });
  assert.deepEqual(names(html), ["Opus 5.5", "codex-auto-review"]);
  assert.match(html, /codex-auto-review\nPriced at a low-confidence rate/);
  assert.doesNotMatch(html, /high-confidence/);
});

test("the token split says how much of the reading was cached", () => {
  const html = card({ by: "tokens" });
  assert.deepEqual(names(html).sort(), ["Cache reads", "Cache writes", "Input", "Output"]);
  // 90 of 93 thousand read; output isn't reading.
  assert.match(html, /97% of what was read came from cache/);
});

test("the estimate speaks up only when it deserves a second look", () => {
  const badge = (estimate) => all(card({ usage: usage({ estimate }) }), /class="pill warn"[^>]*>([^<]*)</g)[0];
  assert.equal(badge({ confidence: "high" }), undefined);
  assert.equal(badge({ confidence: "low" }), "low estimate");
  assert.equal(badge({ confidence: "high", pricing_stale: true }), "prices may be old");
  const html = card({ usage: usage({ estimate: { confidence: "medium", unknown_models: ["gpt-9"] } }) });
  assert.match(html, /Priced at a fallback rate: gpt-9\./);
  assert.match(html, /Not your subscription bill/);
});

test("nothing used is said, not drawn as something", () => {
  const nothing = period([]);
  const html = card({
    usage: usage({ today: { ...nothing, kinds: {} }, daily: usage().daily.map((d) => ({ ...d, cost: 0, tokens: 0 })) }),
  });
  assert.match(html, /Nothing used yet/);
  assert.doesNotMatch(html, /v-peak/);
  assert.equal(all(html, /height:(0\.0%)/g).length, 30);
});

test("a folder's name can't break out of the markup", () => {
  const html = card({ usage: usage({ today: period([project(`<b>"x"`, 1)]) }) });
  assert.deepEqual(names(html), ["&lt;b&gt;&quot;x&quot;"]);
});
