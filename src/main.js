// The panel's controller: fetches what the screens show, draws whichever one is
// up, and carries out whatever is pressed. How things look is in screens.js and
// settings.js; what is known is in state.js.

import { morph } from "./morph.js";
import { installTooltips } from "./tooltip.js";
import { trackBurndown } from "./burndown.js";
import {
  claudeScreen,
  codexScreen,
  creditsScreen,
  failedScreen,
  loadingScreen,
  openedModel,
  overview,
  windowsScreen,
} from "./screens.js";
import { settingsScreen } from "./settings.js";
import {
  claudeInPanel,
  codexInPanel,
  keepPlace,
  prefs,
  recentMinutes,
  returnToPlace,
  setPref,
  state,
} from "./state.js";

const { invoke } = window.__TAURI__.core;

// What Rust sends is lost until it's being listened for, so the panel says it is
// ready only once every one of these is in place.
const listening = [];
const listen = (name, handler) => listening.push(window.__TAURI__.event.listen(name, handler));

const app = document.getElementById("app");
const headEl = document.getElementById("head");
const content = document.getElementById("content");
const screenEl = document.getElementById("screen");
const tabsEl = document.getElementById("tabs");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- drawing ----------
const SCREENS = {
  overview,
  codex: codexScreen,
  claude: claudeScreen,
  windows: windowsScreen,
  settings: settingsScreen,
};

function currentScreen() {
  if (!state.data) return state.loadError ? ["failed", failedScreen] : ["loading", loadingScreen];
  if (state.creditsOpen) return ["credits", creditsScreen];
  const name = SCREENS[state.tab] ? state.tab : "overview";
  // Different enough underneath to count as somewhere new: they start at the top
  // instead of having one screen's elements bent into another's.
  const place = { settings: prefs.settingsSection, windows: state.wide ? "wide" : "" }[name];
  return [place ? `${name}:${place}` : name, SCREENS[name]];
}

const tooltips = installTooltips(document.body);
let drawn = null; // the screen that is in the page now

// Synchronous on purpose: several actions draw and then focus what they drew.
function render() {
  hideEmptyTabs();
  const [name, screen] = currentScreen();
  const { head, body } = screen();
  app.classList.toggle("wide", name === "windows:wide");
  if (name === drawn) {
    morph(headEl, head);
    morph(screenEl, body);
  } else {
    // Keeps a keyboard user's place somewhere sensible when what they pressed
    // is gone: Tab carries on from the top of the new screen.
    const lost = headEl.contains(document.activeElement) || content.contains(document.activeElement);
    headEl.innerHTML = head;
    screenEl.innerHTML = body;
    content.scrollTop = 0;
    if (lost) content.focus({ preventScroll: true });
    drawn = name;
  }
  tooltips.refresh();
  fitWindow();
}

// Several things load at once when the panel starts, and each one is worth
// showing. One drawing for the lot is enough.
let queued = false;
function renderSoon() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    render();
  });
}

// Asks for a window as tall as the screen in it. Measured straight away and not
// on the next frame, because a hidden panel has no frames and should still be
// the right size by the time it is shown.
let fitted = "";
let fitting = Promise.resolve(); // done once the window has the size asked for
function fitWindow() {
  const { paddingTop, paddingBottom } = getComputedStyle(content);
  const height = Math.ceil(
    headEl.offsetHeight +
      parseFloat(paddingTop) +
      screenEl.offsetHeight +
      parseFloat(paddingBottom) +
      tabsEl.offsetHeight +
      2 // the panel's own border
  );
  const size = `${innerWidth} ${height}`;
  if (size !== fitted) {
    fitted = size;
    fitting = invoke("fit_window_height", { height }).catch(() => {});
  }
  return fitting;
}

// ---------- tabs ----------
const tabButtons = [...tabsEl.querySelectorAll(".tab")];
const openTabs = () => tabButtons.filter((t) => !t.hidden);

// A provider with nothing left to show has no tab. Settings and the Overview
// always do, so there is never a state with nowhere to turn it back on from.
function hideEmptyTabs() {
  const has = { codex: !state.data || codexInPanel(), claude: !state.data || claudeInPanel() };
  let moved = false;
  for (const button of tabButtons) {
    const hide = has[button.dataset.tab] === false;
    moved ||= button.hidden !== hide;
    button.hidden = hide;
  }
  if (has[state.tab] === false) {
    state.tab = "overview";
    moved = true;
  }
  if (moved) markTab();
}

// The one tab stop in the strip, and where the highlight behind it sits.
function markTab() {
  for (const button of tabButtons) {
    const on = button.dataset.tab === state.tab;
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    if (on) {
      tabsEl.style.setProperty("--x", `${button.offsetLeft}px`);
      tabsEl.style.setProperty("--w", `${button.offsetWidth}px`);
      tabsEl.dataset.on = state.tab;
    }
  }
}

function switchTab(tab) {
  state.tab = tab;
  state.creditsOpen = false;
  state.openMeter = null;
  state.confirmingRemove = null;
  state.clearingRecord = false;
  // The wide layout belongs to the timeline; leaving it puts the popover back.
  if (state.wide && tab !== "windows") setWide(false);
  markTab();
  render();
  if (tab === "windows") loadHistory();
  // Displays come and go while the panel is shut.
  if (tab === "settings") openedSettings();
}

function openedSettings() {
  if (prefs.settingsSection === "widget") loadWidgetSettings();
  if (prefs.settingsSection === "advanced") loadHistory();
}

async function setWide(on) {
  if (state.wide === on) return;
  state.wide = on;
  try {
    await invoke("set_panel_expanded", { expanded: on });
  } catch (_) {
    // The compact timeline in a compact window still works.
    state.wide = false;
  }
  render();
  markTab();
}

// ---------- the numbers ----------
// The spinner follows the request, then runs on to the end of its turn so it
// never stops part way round. Matches `spin` in styles.css.
const SPIN_MS = 700;
let collecting = null; // the collection in flight, if there is one
let spinTimer = 0;

function refresh() {
  collecting ||= collect().finally(() => (collecting = null));
  return collecting;
}

async function collect() {
  const started = Date.now();
  clearTimeout(spinTimer);
  state.spinning = true;
  state.loadError = null;
  render();
  // The last snapshot straight away; fresh numbers replace it when the slower
  // collection comes back.
  let done = false;
  invoke("get_cached_usage")
    .then((cached) => {
      if (done || !isNewer(cached)) return;
      state.data = cached;
      render();
    })
    .catch(() => {});
  try {
    state.data = await invoke("get_usage");
    state.refreshFailed = false;
  } catch (error) {
    // Old numbers beat none, as long as they're marked as old.
    if (state.data) state.refreshFailed = true;
    else state.loadError = String(error);
  }
  done = true;
  await loadRecord();
  const turned = (Date.now() - started) % SPIN_MS;
  spinTimer = setTimeout(() => {
    state.spinning = false;
    render();
  }, SPIN_MS - turned);
  render();
}

const isNewer = (snapshot) =>
  !!snapshot && (!state.data || snapshot.generated_at > state.data.generated_at);

// Every collection feeds the recorder, so what the panel holds of the record is
// a reading behind until it asks again. The recent figures are a few numbers and
// every meter can use them; the whole record is only worth fetching for a screen
// that draws it.
const loadRecord = () => Promise.all([loadRecent(), drawsHistory() && loadHistory(false)]);

const drawsHistory = () =>
  state.tab === "windows" ||
  !!state.openMeter ||
  (state.tab === "settings" && prefs.settingsSection === "advanced");

async function loadHistory(draw = true) {
  try {
    state.history = await invoke("get_window_history");
  } catch (_) {
    // The live windows can still be drawn without it.
  }
  if (draw) render();
}

async function loadRecent() {
  try {
    state.recent = await invoke("get_recent_burn", { minutes: recentMinutes() });
  } catch (_) {
    // The meters go without.
  }
}

// ---------- settings kept by Rust ----------
// Shows the new value at once, takes whatever Rust settled on, and puts the old
// one back if it refused. An answer that has been overtaken by a newer press is
// dropped, so quick clicks can't be undone by the first one's reply.
const turns = {};
async function save(slot, next, errorKey, call) {
  const turn = (turns[slot] = (turns[slot] || 0) + 1);
  const previous = state[slot];
  state[slot] = next;
  delete state.errors[errorKey];
  render();
  try {
    const settled = await call();
    if (turns[slot] === turn && settled !== null && settled !== undefined) state[slot] = settled;
  } catch (error) {
    if (turns[slot] === turn) state[slot] = previous;
    state.errors[errorKey] = String(error);
  }
  render();
}

const load = async (command, apply) => {
  try {
    apply(await invoke(command));
    renderSoon();
  } catch (_) {}
};

// Each on its own, and out loud. One failure used to look like "you only have
// one display", with nothing to say why.
async function loadWidgetSettings() {
  delete state.errors.widget;
  await Promise.all(
    [
      ["get_widget_settings", (v) => (state.widget = v)],
      ["get_widget_placement", (v) => (state.widgetPlacement = v)],
      ["list_widget_monitors", (v) => (state.widgetMonitors = v || [])],
    ].map(async ([command, apply]) => {
      try {
        apply(await invoke(command));
      } catch (error) {
        state.errors.widget = `${command}: ${error}`;
        console.error("widget settings:", command, error);
      }
    })
  );
  renderSoon();
}

const setNotify = (provider, enabled) =>
  save("notifications", { ...state.notifications, [provider]: enabled }, "notify", () =>
    invoke("set_notification_enabled", { provider, enabled })
  );

// The whole set each time, so Rust never holds half of an edit.
function setAlertOptions(changes) {
  const next = { ...state.notifications, ...changes };
  const { warn_levels, used_up, forecast, quiet_hours, quiet_start, quiet_end } = next;
  return save("notifications", next, "alertOptions", () =>
    invoke("set_notification_options", {
      options: { warn_levels, used_up, forecast, quiet_hours, quiet_start, quiet_end },
    })
  );
}

const setStartOnLogin = (enabled) =>
  save("startOnLogin", enabled, "startOnLogin", () => invoke("set_start_on_login", { enabled }));

const setWidgetEnabled = (enabled) =>
  save("widget", { ...state.widget, enabled }, "widget", async () => {
    await invoke("set_widget_enabled", { enabled });
    return invoke("get_widget_settings");
  });

// For the ones where Rust works out the result: do it, then read it back.
async function changeWidget(command, args) {
  try {
    await invoke(command, args);
  } catch (_) {}
  await loadWidgetSettings();
}

// ---------- resets ----------
// What a Claude claim came back with.
const CLAUDE_RESET_OUTCOMES = {
  reset: "Reset used. Your limits are clear again.",
  nothingToReset: "You're not at a limit, so there was nothing to reset. It's still banked.",
  noCredit: "There was no reset left to use.",
  alreadyRedeemed: "That one had already been used.",
};

// Starts on the answer that changes nothing. A held Enter repeats, and would
// otherwise run on through the question and spend the reset.
function askUseReset(key) {
  state.confirmingReset = key;
  state.claudeResetNotice = null;
  delete state.errors.codexReset;
  render();
  const keep = field("reset-cancel");
  keep?.scrollIntoView({ block: "nearest" });
  keep?.focus();
}

// Takes a reset to the question that spends it, on its own tab. The tray menu
// lands here too, so it is always the same two presses in the same place.
function goUseReset(key) {
  switchTab(key.startsWith("claude:") ? "claude" : "codex");
  askUseReset(key);
}

async function claimClaudeReset(account) {
  try {
    const creditId = (state.data.claude.accounts || []).find((a) => a.id === account)?.resets?.next_credit_id;
    if (!creditId) throw CLAUDE_RESET_OUTCOMES.noCredit;
    const outcome = await invoke("consume_claude_reset", { accountId: account, creditId });
    const notice = { account, text: CLAUDE_RESET_OUTCOMES[outcome] || "Done.", error: false };
    state.claudeResetNotice = notice;
    // News for a minute, not a caption for good.
    setTimeout(() => {
      if (state.claudeResetNotice !== notice) return;
      state.claudeResetNotice = null;
      render();
    }, 60000);
  } catch (error) {
    state.claudeResetNotice = { account, text: String(error), error: true };
  }
}

async function confirmUseReset(key) {
  // One at a time: each is a separate spend.
  if (state.usingReset) return;
  state.confirmingReset = null;
  state.usingReset = key;
  render();
  if (key.startsWith("claude:")) await claimClaudeReset(key.slice("claude:".length));
  else
    await invoke("consume_codex_reset", { creditId: key.slice("codex:".length) }).catch((error) => {
      state.errors.codexReset = String(error);
    });
  // Fresh numbers either way, with the buttons locked until they arrive: a card
  // still showing the count from before would offer the next one as if this
  // hadn't happened. A collection already running began before the claim, so it
  // doesn't count.
  render();
  await collecting;
  await refresh();
  state.usingReset = null;
  render();
}

// ---------- Claude folders ----------
const field = (name) => screenEl.querySelector(`[data-${name}]`);

function startRename(id) {
  const account = state.data.claude.accounts.find((a) => a.id === id);
  state.renaming = { id, draft: account?.label || "" };
  render();
  field("rename-input")?.select();
}

async function saveRename() {
  const { id, draft: label } = state.renaming;
  state.renaming = null;
  render();
  await invoke("set_claude_account_label", { id, label }).catch(() => {});
  refresh();
}

function cancelEdit() {
  state.renaming = null;
  state.addingFolder = null;
  delete state.errors.addFolder;
  render();
}

async function saveFolder() {
  try {
    await invoke("add_claude_directory", { path: state.addingFolder.draft });
    state.addingFolder = null;
    delete state.errors.addFolder;
    render();
    refresh();
  } catch (error) {
    // Left open so the path can be fixed.
    state.errors.addFolder = String(error);
    render();
  }
}

async function removeFolder(id) {
  state.confirmingRemove = null;
  delete state.errors.removeFolder;
  render();
  await invoke("remove_claude_directory", { id }).catch((error) => {
    state.errors.removeFolder = String(error);
  });
  refresh();
}

// ---------- what a press does ----------
// Looked up by the `data-` attribute on the nearest thing pressed that has one.
// Each gets that attribute's value and the element it was on.
const PRESS = {
  refresh: () => refresh(),
  goto: (tab) => switchTab(tab),
  tab: (tab) => switchTab(tab),

  async meter(key) {
    if (state.openMeter === key) {
      state.openMeter = null;
      return render();
    }
    state.openMeter = key;
    // Usually a few milliseconds, and better than drawing the chart twice.
    await Promise.race([loadHistory(false), wait(200)]);
    render();
    await fitWindow();
    screenEl.querySelector(".m.open")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  },
  credits() {
    state.creditsOpen = true;
    render();
  },
  creditsBack: () => closeCredits(),
  wide: (on) => setWide(on === "1"),
  windowRange: (range) => choose("windowRange", range),
  valueOpen: () => showValue(!prefs.valueOpen),
  valueScope(scope) {
    setPref("valueScope", scope);
    return showValue(true);
  },
  valueBy: (by) => choose("valueBy", by),
  openUrl: (url) => invoke("plugin:opener|open_url", { url }).catch(() => {}),

  useResetGo: goUseReset,
  resetUse(key) {
    if (state.confirmingReset === key) return PRESS.resetCancel();
    askUseReset(key);
  },
  resetConfirm: confirmUseReset,
  resetCancel() {
    const key = state.confirmingReset;
    state.confirmingReset = null;
    render();
    // Back to the pill it was asked from.
    screenEl.querySelector(`[data-reset-use="${CSS.escape(key)}"]`)?.focus();
  },

  async welcome(what) {
    if (what === "widget") await setWidgetEnabled(true);
    if (what === "start") await setStartOnLogin(true);
    if (what === "alerts")
      for (const provider of ["codex", "claude"])
        if (state.data?.[provider]?.available) await setNotify(provider, true);
  },
  welcomeDismiss: () => choose("welcomeDismissed", true),

  settingsSection(section) {
    choose("settingsSection", section);
    openedSettings();
  },
  warnLevel(value) {
    const levels = new Set(state.notifications.warn_levels || []);
    if (!levels.delete(Number(value))) levels.add(Number(value));
    setAlertOptions({ warn_levels: [...levels].sort((a, b) => a - b) });
  },
  alertFlag: (flag) => setAlertOptions({ [flag]: !state.notifications[flag] }),
  trayIcon: (mode) =>
    save("trayIcon", mode, "trayIcon", async () => (await invoke("set_tray_icon_mode", { mode })).icon),
  compact: (mode) => choose("compactOverview", mode),
  async recentMinutes(value) {
    const minutes = Number(value);
    await save("widget", { ...state.widget, recent_minutes: minutes }, "widget", () =>
      invoke("set_recent_minutes", { minutes }).then(() => null)
    );
    await loadRecent();
    render();
  },

  // No limits checked here: Rust owns them, and reading the result back is what
  // keeps the number honest at either end. The gap is the widget's own to set.
  widgetWidth: (step) =>
    changeWidget("set_widget_width", {
      width: (state.widget.width || 114) + Number(step),
      gap: null,
      commit: true,
    }),
  widgetMonitor: (name) => changeWidget("set_widget_monitor", { name }),
  widgetReset: () => changeWidget("reset_widget_position"),
  widgetRow(id, el) {
    const row = el.dataset.value === "auto" ? null : el.dataset.value;
    const rows = { ...state.widget.account_rows };
    if (row) rows[id] = row;
    else delete rows[id];
    save("widget", { ...state.widget, account_rows: rows }, "widget", () =>
      invoke("set_widget_account_row", { id, row })
    );
  },
  visSurface(surface, el) {
    const id = el.dataset.value;
    const list = `${surface}_hidden`;
    const hidden = new Set(state.visibility[list] || []);
    const hide = !hidden.has(id);
    if (hide) hidden.add(id);
    else hidden.delete(id);
    save("visibility", { ...state.visibility, [list]: [...hidden] }, "visibility", () =>
      invoke("set_account_hidden", { surface, id, hidden: hide })
    );
  },

  rename: startRename,
  renameSave: saveRename,
  renameCancel: cancelEdit,
  remove(id) {
    state.confirmingRemove = id;
    render();
    field("remove-cancel")?.focus();
  },
  removeConfirm: removeFolder,
  removeCancel() {
    state.confirmingRemove = null;
    render();
  },
  addFolder() {
    state.addingFolder = { draft: "" };
    render();
    field("folder-input")?.focus();
  },
  folderSave: saveFolder,
  folderCancel: cancelEdit,

  healthToggle(key) {
    if (!state.expandedHealth.delete(key)) state.expandedHealth.add(key);
    render();
  },
  healthCopy: (text, el) =>
    navigator.clipboard.writeText(text).then(
      () => (el.textContent = "Copied"),
      () => (el.textContent = "Couldn't copy")
    ),
  async cacheClear(_, el) {
    el.disabled = true;
    el.textContent = "Rebuilding…";
    await invoke("clear_history_cache").catch(() => {});
    await collecting;
    await refresh();
  },
  recordClear() {
    state.clearingRecord = true;
    render();
    field("record-cancel")?.focus();
  },
  recordCancel() {
    state.clearingRecord = false;
    render();
  },
  async recordConfirm() {
    state.clearingRecord = false;
    delete state.errors.record;
    try {
      await invoke("clear_window_history");
      state.history = null;
      state.recent = null;
    } catch (error) {
      state.errors.record = String(error);
    }
    render();
  },

  updateChannel: (channel) =>
    save("updates", { ...state.updates, channel }, "update", () => invoke("set_update_channel", { channel })),
  updateCheck: () => invoke("check_for_updates_now").catch(() => {}),
  updateInstall(_, el) {
    el.disabled = true;
    el.textContent = "Starting…";
    invoke("install_update").catch(() => {});
  },
};

// The same for switches and fields, once their value has changed.
const CHANGE = {
  pref: (name, el) => choose(name, el.checked),
  notifyProvider: (provider, el) => setNotify(provider, el.checked),
  alertSwitch: (flag, el) => setAlertOptions({ [flag]: el.checked }),
  quiet(edge, el) {
    const [h, m] = el.value.split(":").map(Number);
    if (Number.isFinite(h) && Number.isFinite(m)) setAlertOptions({ [edge]: h * 60 + m });
  },
  widgetEnabled: (_, el) => setWidgetEnabled(el.checked),
  widgetOption: (name, el) =>
    save("widget", { ...state.widget, [name]: el.checked }, "widget", () =>
      invoke("set_widget_option", { name, value: el.checked }).then(() => null)
    ),
  updateToggle: (key, el) =>
    save(
      "updates",
      { ...state.updates, settings: { ...state.updates.settings, [key]: el.checked } },
      "update",
      async () => {
        const settings = await invoke("set_update_setting", { key, enabled: el.checked });
        // The updater reports its progress in here too, and may have since.
        return { ...state.updates, settings };
      }
    ),
  startOnLogin: (_, el) => setStartOnLogin(el.checked),
};

// Drafts are kept outside the field, so a refresh in the middle of typing can't
// lose them.
const TYPED = {
  renameInput: { type: (text) => (state.renaming.draft = text), enter: saveRename },
  folderInput: { type: (text) => (state.addingFolder.draft = text), enter: saveFolder },
};

function choose(name, value) {
  setPref(name, value);
  render();
}

// It is the last thing on its tab, so what opens is below the fold until the
// window has grown to fit.
async function showValue(open) {
  choose("valueOpen", open);
  await fitWindow();
  if (open) screenEl.querySelector(".value")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function closeCredits() {
  state.creditsOpen = false;
  render();
}

function find(table, from) {
  for (let el = from; el && el !== document.body; el = el.parentElement)
    for (const name in el.dataset) if (Object.hasOwn(table, name)) return [name, el];
  return null;
}

app.addEventListener("click", (event) => {
  const hit = find(PRESS, event.target);
  if (hit) PRESS[hit[0]](hit[1].dataset[hit[0]], hit[1]);
});
app.addEventListener("change", (event) => {
  const hit = find(CHANGE, event.target);
  if (hit) CHANGE[hit[0]](hit[1].dataset[hit[0]], hit[1]);
});
app.addEventListener("input", (event) => {
  const hit = find(TYPED, event.target);
  if (hit) TYPED[hit[0]].type(event.target.value);
});

trackBurndown(screenEl, openedModel, () => prefs.meterFillsUp);

// ---------- keys ----------
// Esc backs out one step at a time, and out of the panel last: it has no title
// bar to close.
function back() {
  if (state.renaming || state.addingFolder) return cancelEdit();
  if (state.confirmingReset || state.confirmingRemove || state.clearingRecord) {
    state.confirmingReset = null;
    state.confirmingRemove = null;
    state.clearingRecord = false;
    return render();
  }
  if (state.openMeter) return PRESS.meter(state.openMeter);
  if (state.creditsOpen) return closeCredits();
  if (state.wide) return setWide(false);
  invoke("hide_panel").catch(() => {});
}

document.addEventListener("keydown", (event) => {
  const typed = find(TYPED, event.target);
  const { key, ctrlKey, altKey, metaKey } = event;
  const run = (action) => {
    event.preventDefault();
    action();
  };
  if (typed && key === "Enter") return run(TYPED[typed[0]].enter);
  if (key === "Escape") return run(back);
  if (key === "F5" || (ctrlKey && key.toLowerCase() === "r")) return run(refresh);
  if (ctrlKey && key === ",") return run(() => switchTab("settings"));
  // The rest of what a browser would do with a key — print, find, save, view
  // source — has no business in a panel.
  if ((ctrlKey && /^[fghjpsu]$/i.test(key)) || key === "F3" || key === "F7") return event.preventDefault();
  if (event.target.closest?.("input") || ctrlKey || altKey || metaKey) return;
  const tab = openTabs()[Number(key) - 1];
  if (tab) run(() => switchTab(tab.dataset.tab));
});

// Arrow keys along the tabs, as in any tab strip.
tabsEl.addEventListener("keydown", (event) => {
  const tabs = openTabs();
  const at = tabs.indexOf(document.activeElement);
  const next = {
    ArrowRight: tabs[(at + 1) % tabs.length],
    ArrowLeft: tabs[(at - 1 + tabs.length) % tabs.length],
    Home: tabs[0],
    End: tabs[tabs.length - 1],
  }[event.key];
  if (at < 0 || !next) return;
  event.preventDefault();
  next.focus();
  switchTab(next.dataset.tab);
});

// WebView2's menu offers Back, Print and Save as. Kept only where it can paste.
document.addEventListener("contextmenu", (event) => {
  if (!event.target.closest?.("input")) event.preventDefault();
});

// A line under the head while something has scrolled beneath it.
content.addEventListener("scroll", () => app.classList.toggle("scrolled", content.scrollTop > 2), {
  passive: true,
});
// Opening out for the timeline only gives the page its new width a moment after
// it was asked for, and content is another height at another width.
let width = innerWidth;
window.addEventListener("resize", () => {
  markTab();
  if (width !== innerWidth) fitWindow();
  width = innerWidth;
});

// ---------- from Rust ----------
// Sent each time the panel is shown. That is mostly the same page being shown
// again, so the way in has to be started by hand.
listen("refresh", () => {
  app.classList.remove("opening");
  void app.offsetWidth;
  app.classList.add("opening");
  refresh();
});
listen("refresh-now", refresh);
// A collection the panel didn't ask for has finished: the log watcher's, or the
// background poll's. Its snapshot is already there to be had, so asking the
// providers again would only be asking twice.
listen("usage-updated", async () => {
  if (collecting) return;
  const cached = await invoke("get_cached_usage").catch(() => null);
  if (!isNewer(cached)) return;
  state.data = cached;
  state.refreshFailed = false;
  await loadRecord();
  render();
});
// Rust puts the panel back to its usual size when it hides, so the next press on
// the tray opens the popover.
listen("collapse", () => {
  if (!state.wide) return;
  state.wide = false;
  render();
  markTab();
});
listen("goto", (event) => {
  if (event.payload === "settings") switchTab("settings");
});
listen("use-reset", (event) => {
  if (event.payload && state.data) goUseReset(event.payload);
});

// Settings that something other than this panel can change: the tray menu, the
// widget being dragged, the updater.
const follow = (name, apply, always = false) =>
  listen(name, ({ payload }) => {
    if (!payload) return;
    apply(payload);
    if (always || state.tab === "settings") render();
  });
follow("notification-settings", (v) => (state.notifications = v), true);
follow("tray-settings", (v) => (state.trayIcon = v.icon || state.trayIcon));
follow("widget-placement", (v) => (state.widgetPlacement = v));
follow("account-visibility", (v) => (state.visibility = v), true);
follow("update-state", (v) => (state.updates = v));
follow("widget-settings", (v) => {
  const before = recentMinutes();
  state.widget = v;
  // The recent figures are for the old reach until they're asked for again.
  if (recentMinutes() !== before) loadRecent().then(render);
});

// ---------- keeping up ----------
// Only while the panel is on screen. Hidden, there is nobody to count down for,
// and the background poll in Rust keeps the numbers moving for the widget and
// the alerts.
const TICK = 5000;
let ticks = 0;
setInterval(() => {
  if (document.hidden || !state.data) return;
  ticks++;
  if (ticks % (60000 / TICK) === 0) refresh();
  // Countdowns go by the minute, so twice a minute keeps them right. Moving
  // bars creep a pixel or so in five seconds at a hard pace.
  else if (prefs.meterMotion || ticks % 6 === 0) render();
}, TICK);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) keepPlace();
  else ticks = 0;
});

// ---------- start ----------
// Rust says so when this isn't the first window since the app started. The first
// one starts afresh, and so clears away the place a run before it left.
if (location.hash === "#again") returnToPlace();
else keepPlace();
// The translucent look only when Windows is really drawing acrylic behind it.
const glass = invoke("glass_enabled")
  .then((on) => document.documentElement.classList.toggle("glass", !!on))
  .catch(() => {});
render();
markTab();
// How far back "recent" goes is in here, so it comes before the first question
// about recent use.
const reach = loadWidgetSettings();
const loaded = [
  glass,
  reach.then(loadRecent),
  load("get_notification_settings", (v) => (state.notifications = v)),
  load("get_account_visibility", (v) => (state.visibility = v)),
  load("get_update_state", (v) => (state.updates = v)),
  load("get_start_on_login", (v) => (state.startOnLogin = v)),
  load("get_tray_settings", (v) => (state.trayIcon = v.icon || state.trayIcon)),
];

// The window is made for a click and kept hidden until this says it's worth
// seeing: the last known numbers drawn, at the size they need, and Rust's events
// being heard. Fresh numbers are fetched when it is shown, as they always are.
async function ready() {
  const cached = invoke("get_cached_usage").catch(() => null);
  await Promise.allSettled([...loaded, ...listening, drawsHistory() && loadHistory(false)]);
  const snapshot = await cached;
  if (isNewer(snapshot)) state.data = snapshot;
  render();
  await fitWindow();
  invoke("panel_ready").catch(() => {});
}
ready();
