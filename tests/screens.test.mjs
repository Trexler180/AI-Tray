// Every screen, drawn from every situation the demo backend knows (see
// dev/demo.js), with the settings both ways. Not a check on how any of it
// looks; a check that no combination prints "undefined", leaves a tag open, or
// offers a button with nothing behind it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { page } from "./dom.mjs";
import { prefs, state } from "../src/state.js";
import {
  claudeScreen,
  codexScreen,
  creditsScreen,
  failedScreen,
  loadingScreen,
  overview,
  windowsScreen,
} from "../src/screens.js";
import { settingsScreen } from "../src/settings.js";

// With the line ends made one kind: git checks text out with CRLF on Windows.
const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

// The demo as its page would load it, with only as much of a page as it needs.
function backend(scene) {
  const window = {};
  vm.runInNewContext(read("dev/demo.js"), {
    window,
    location: { search: `?bare=1&scene=${scene}` },
    URLSearchParams,
    structuredClone,
    setTimeout,
  });
  return window.__TAURI__.core.invoke;
}

async function load(scene) {
  const invoke = backend(scene);
  state.data = await invoke("get_usage");
  state.history = await invoke("get_window_history");
  state.recent = await invoke("get_recent_burn", { minutes: 60 });
  state.notifications = await invoke("get_notification_settings");
  state.widget = await invoke("get_widget_settings");
  state.widgetMonitors = await invoke("list_widget_monitors");
  state.visibility = await invoke("get_account_visibility");
  state.updates = await invoke("get_update_state");
  state.startOnLogin = await invoke("get_start_on_login");
}

// The names main.js has something to do for, as its three tables list them.
const main = read("src/main.js");
const handled = new Set(
  ["PRESS", "CHANGE", "TYPED"].flatMap((table) => {
    const body = main.match(new RegExp(`const ${table} = \\{\\n([\\s\\S]*?)\\n\\};`))?.[1];
    assert.ok(body, `${table} not found in main.js`);
    return [...body.matchAll(/^ {2}(?:async )?(\w+)[(:,]/gm)].map((m) => m[1]);
  })
);
const camel = (name) => name.replace(/^data-/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase());

function* elements(node) {
  if (node.nodeType === 1) yield node;
  for (const child of node.childNodes) yield* elements(child);
}

function check({ head, body }, where) {
  for (const html of [head, body]) {
    assert.doesNotMatch(html, /undefined|NaN|Infinity|\[object|null/, where);
    for (const el of elements(page(html))) {
      const actions = el.attributes.map((a) => a.name).filter((name) => handled.has(camel(name)));
      if (["BUTTON", "INPUT"].includes(el.nodeName) && !el.hasAttribute("disabled"))
        assert.ok(actions.length, `${where}: nothing happens on ${JSON.stringify(el.attributes)}`);
      if (el.nodeName === "BUTTON") assert.equal(el.type, "button", where);
    }
  }
}

const SCENES = ["busy", "calm", "out", "spent", "many", "twins", "offline", "empty", "first-run", "connecting", "reading", "failing"];
const SWITCHES = ["meterFillsUp", "meterMotion", "showBurnRate", "showBurnProjection", "showRecentBurn"];
const SECTIONS = ["alerts", "display", "widget", "accounts", "advanced"];

for (const scene of SCENES)
  test(`every screen holds up in the "${scene}" scene`, async () => {
    await load(scene);
    for (const on of [false, true]) {
      for (const name of SWITCHES) prefs[name] = on;
      prefs.compactOverview = on ? "on" : "off";
      const where = (screen) => `${scene}, switches ${on ? "on" : "off"}, ${screen}`;
      check(overview(), where("overview"));
      check(creditsScreen(), where("credits"));
      prefs.valueOpen = false;
      check(codexScreen(), where("codex, value shut"));
      check(claudeScreen(), where("claude, value shut"));
      prefs.valueOpen = true;
      for (const by of ["projects", "models", "accounts", "tokens"])
        for (const scope of ["today", "week", "month"]) {
          Object.assign(prefs, { valueBy: by, valueScope: scope });
          check(codexScreen(), where(`codex by ${by}, ${scope}`));
          check(claudeScreen(), where(`claude by ${by}, ${scope}`));
        }
      for (const wide of [false, true])
        for (const range of ["day", "week", "two"]) {
          state.wide = wide;
          prefs.windowRange = range;
          check(windowsScreen(), where(`${range} timeline`));
        }
      for (const section of SECTIONS) {
        prefs.settingsSection = section;
        check(settingsScreen(), where(`settings, ${section}`));
      }
    }
  });

test("every meter opens onto its own chart", async () => {
  await load("busy");
  for (const screen of [codexScreen, claudeScreen]) {
    const keys = [...screen().body.matchAll(/data-meter="([^"]*)"/g)].map((m) => m[1].replaceAll("&quot;", '"'));
    assert.ok(keys.length >= 2);
    for (const key of keys) {
      state.openMeter = key;
      const drawn = screen();
      check(drawn, key);
      assert.equal(drawn.body.split('class="bd"').length - 1, 1, key);
    }
  }
  state.openMeter = null;
});

test("questions, edits and failures are drawn where they belong", async () => {
  await load("busy");
  prefs.settingsSection = "accounts";
  const [account] = state.data.claude.accounts;
  const [credit] = state.data.codex.resets.credits;

  state.confirmingReset = `codex:${credit.id}`;
  assert.match(codexScreen().body, /data-reset-confirm/);
  state.confirmingReset = `claude:${account.id}`;
  assert.match(claudeScreen().body, /data-reset-confirm/);
  check(claudeScreen(), "confirming a reset");
  // Each is a separate spend, so while one is going through the rest are shut.
  Object.assign(state, { confirmingReset: null, usingReset: `claude:${account.id}` });
  assert.match(codexScreen().body, /data-reset-use="[^"]*"[^>]* disabled/);
  check(claudeScreen(), "using a reset");
  Object.assign(state, { usingReset: null, claudeResetNotice: { account: account.id, text: "<b>no</b>", error: true } });
  assert.match(claudeScreen().body, /&lt;b&gt;no/);
  state.claudeResetNotice = null;

  state.renaming = { id: account.id, draft: `"quoted"` };
  assert.match(settingsScreen().body, /data-rename-input[^>]*value="&quot;quoted&quot;"|value="&quot;quoted&quot;"[^>]*data-rename-input/);
  check(settingsScreen(), "renaming");
  Object.assign(state, { renaming: null, addingFolder: { draft: "C:\\x" } });
  check(settingsScreen(), "adding a folder");
  state.addingFolder = null;
  for (const a of state.data.claude.accounts) {
    state.confirmingRemove = a.id;
    check(settingsScreen(), "removing");
  }
  state.confirmingRemove = null;

  prefs.settingsSection = "advanced";
  state.clearingRecord = true;
  assert.match(settingsScreen().body, /data-record-confirm/);
  check(settingsScreen(), "forgetting the record");
  state.clearingRecord = false;
  for (const kind of ["checking", "up_to_date", "available", "downloading", "installing", "failed", "error"]) {
    state.updates.status = { kind, version: "1.2.3", message: "It didn't work.", downloaded: 5, total: 10, percent: 50 };
    check(settingsScreen(), `updater: ${kind}`);
  }
});

test("the reset that lapses first is the one offered, unless another was asked for", async () => {
  await load("out");
  prefs.valueOpen = false;
  const day = 86400;
  const now = Math.floor(Date.now() / 1000);
  state.data.codex.resets.credits = [
    { id: "late", status: "available", expires_at: now + 20 * day },
    { id: "spent", status: "redeemed", expires_at: now + day },
    { id: "whenever", status: "available", expires_at: null },
    { id: "soon", status: "available", expires_at: now + 3 * day },
  ];
  const pill = () => codexScreen().body.match(/data-reset-use="([^"]*)" aria-expanded="(\w+)"[\s\S]*?<\/svg>([^<]*)</).slice(1);
  assert.deepEqual(pill(), ["codex:soon", "false", " 3 resets · first ends in 2d"]);
  assert.doesNotMatch(codexScreen().body, /class="ask"/);
  // As the tray menu does, which goes by the provider's own order.
  state.confirmingReset = "codex:late";
  assert.deepEqual(pill(), ["codex:late", "true", " 3 resets · first ends in 2d"]);
  assert.match(codexScreen().body, /data-reset-confirm="codex:late"/);
  state.confirmingReset = null;
  // On its own, all of the time left is its own.
  state.data.codex.resets.credits.splice(0, 3);
  assert.deepEqual(pill(), ["codex:soon", "false", " 1 reset · 2d 23h left"]);
  // Nothing banked is the ordinary state, and not worth a line.
  state.data.codex.resets.credits = [];
  assert.doesNotMatch(codexScreen().body, /Limits<\/h2>|data-reset-use/);
});

test("a provider still to answer is loading, not signed out", async () => {
  await load("connecting");
  Object.assign(prefs, { compactOverview: "off", settingsSection: "advanced", valueOpen: false });
  const screens = [overview, codexScreen, claudeScreen, windowsScreen, settingsScreen].map((screen) => screen());
  for (const { head, body } of screens)
    assert.doesNotMatch(head + body, /unavailable|signed in|sign in (to|with)|no data|logs only|class="dot warn"|class="stamp"/i);
  const [over, codex, claude, windows] = screens.map(({ body }) => body);
  // What the logs know is there already, last known Codex limits included.
  assert.match(over, /API value|today/);
  assert.match(codex, /data-meter=/);
  assert.match(claude, /Loading live numbers/);
  assert.match(windows, /Loading live windows/);
  // One has answered and the rest haven't.
  state.data.codex.live = true;
  state.data.codex.health.source = "live_api";
  prefs.compactOverview = "on";
  assert.match(overview().body, /Still loading the rest/);
  // Not on this machine is only said once that is known.
  Object.assign(state.data.codex, { available: false, live: false });
  assert.match(codexScreen().body, /No Codex sessions found/);
  state.data.codex.health.source = "loading";
  assert.match(codexScreen().body, /Loading Codex/);
  prefs.compactOverview = "auto";
});

test("logs still being read are not a day without any use", async () => {
  await load("reading");
  Object.assign(prefs, { compactOverview: "off", settingsSection: "advanced" });
  for (const open of [false, true]) {
    prefs.valueOpen = open;
    for (const { head, body } of [overview, codexScreen, claudeScreen, settingsScreen].map((screen) => screen()))
      assert.doesNotMatch(head + body, /\$0|[^\d]0 tokens|Nothing used yet|unavailable|no data|class="dot warn"|estimate</i);
    assert.match(codexScreen().body, /data-meter=[\s\S]*Reading the session logs/);
    assert.match(claudeScreen().body, /data-meter=[\s\S]*Reading the session logs/);
  }
  // Codex's are in. Its own figure is whole; the total of both isn't yet.
  state.data.codex.history_health.source = "local_logs";
  state.data.claude.history_health = { source: "loading" };
  state.data.codex.today = { cost: 3, tokens: 9 };
  assert.match(overview().body, /\$3\.00 today[\s\S]*reading logs/);
  assert.doesNotMatch(overview().head, /\$/);
  // Claude has no account here and Codex's logs are slow: not signed out yet.
  Object.assign(state.data.claude, { available: false, accounts: [] });
  Object.assign(state.data.codex, { available: false, live: false, health: { source: "loading" } });
  state.data.codex.history_health = { source: "loading" };
  assert.match(overview().body, /Loading usage/);
  assert.match(claudeScreen().body, /Loading Claude/);
  assert.match(codexScreen().body, /Loading Codex/);
  for (const { health, history_health } of [state.data.codex, state.data.claude])
    health.source = history_health.source = "unavailable";
  assert.match(overview().body, /Nothing to show yet/);
  Object.assign(prefs, { compactOverview: "auto", valueOpen: false });
});

test("before the first numbers, and without them", () => {
  Object.assign(state, { data: null, loadError: "the <disk> is full" });
  check(loadingScreen(), "loading");
  check(failedScreen(), "failed");
  assert.match(failedScreen().body, /the &lt;disk&gt; is full/);
});

test("the demo answers everything the panel and the widget ask of the app", () => {
  const registered = read("src-tauri/src/lib.rs")
    .match(/generate_handler!\[([\s\S]*?)\]/)[1]
    .split(",")
    .map((entry) => entry.trim().split("::").pop())
    .filter(Boolean);
  const demo = read("dev/demo.js").match(/const commands = \{([\s\S]*?)\n {2}\};/)[1];
  const missing = registered.filter((name) => !new RegExp(`^ {4}(?:async )?${name}[(:]`, "m").test(demo));
  assert.deepEqual(missing, []);
});
