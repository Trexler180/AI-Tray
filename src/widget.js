// The taskbar widget's window: keeps the cells current, and turns presses into
// clicks, moves and resizes. What a cell looks like is in cells.js.

import { hoverText, widgetCells, widgetMarkup, worthSliding } from "./cells.js";
import { morph } from "./morph.js";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const host = document.getElementById("widget");
const content = document.getElementById("content");
const grips = {
  left: document.getElementById("grip-l"),
  right: document.getElementById("grip-r"),
};

/** Horizontal padding on `.w`, doubled — the rail is the window less that. */
const SIDE_PADDING = 18;
/** `gap` on `.row`. */
const CGAP = 2;
/** Breathing room a name needs inside its cell before it reads as cramped. */
const NAME_PAD = 7;
/** Mirrors MIN_WIDTH/MAX_WIDTH in widget.rs, which clamps authoritatively. Kept
 *  here so a drag past the limit doesn't build up slack that has to be undone
 *  before the width responds again. */
const MIN_WIDTH = 72;
const MAX_WIDTH = 420;

/** Rail width available to the cells right now. Follows the window, since the
 *  widget is resizable. */
function rail() {
  return Math.max(24, window.innerWidth - SIDE_PADDING);
}
/** Label size, scaled to the strip the widget landed in and published to CSS.
 *  Owned here because the fit test below measures against it: an estimate in one
 *  place and a font-size in the other would drift apart. */
function labelPx() {
  return Math.min(11, Math.max(7, window.innerHeight * 0.185));
}

/** Real text measurement rather than a characters-times-a-constant guess:
 *  account names are proportional ("Team" is far narrower than "Personal"),
 *  and the guess is what let names overflow their cells the first time. */
const measurer = document.createElement("canvas").getContext("2d");
function textWidth(text, px) {
  measurer.font = `650 ${px}px "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif`;
  return measurer.measureText(text).width;
}

let data = null;
/** Drawing options, owned by the panel's Settings tab and pushed here.
 *  `account_rows` pins accounts to a row; empty means the balanced flow. */
let opts = {
  show_pace: true,
  show_weekly: true,
  show_figures: true,
  show_recent: false,
  recent_minutes: 60,
  account_rows: {},
};
/** Recent spend per window key, from the recorder. Null while the band is off. */
let burns = null;
/** Which accounts the two surfaces hide. Only the widget half is read here; the
 *  panel keeps its own, so an account can be on the taskbar and out of the
 *  panel or the other way round. */
let visibility = { panel_hidden: [], widget_hidden: [] };

/** Which way the bars run, as the panel's meters are set to. Both windows are
 *  the same origin, so they share the storage the choice is kept in, and a
 *  change made in the panel arrives as a `storage` event. */
const fillsUp = () => {
  try {
    return localStorage.getItem("meterFillsUp") === "1";
  } catch {
    return false;
  }
};

/** Changes the cells, sliding only the bars that visibly move. What counts is how
 *  far a bar is from where it is drawn right now, not from its last number, so a
 *  slide already under way is left to finish. */
function show(html) {
  const before = [...content.querySelectorAll(".cell")].map((cell) => ({
    cell,
    level: parseFloat(getComputedStyle(cell).getPropertyValue("--f")),
    width: cell.offsetWidth,
  }));
  morph(content, html);
  // Nothing in this loop may measure the page: that would put the new levels on
  // screen before the bars are told to slide to them.
  for (const { cell, level, width } of before)
    if (worthSliding(level, parseFloat(cell.style.getPropertyValue("--f")), width)) cell.classList.add("slides");
}

function render() {
  const px = labelPx();
  document.documentElement.style.setProperty("--label-px", `${px.toFixed(2)}px`);
  const list = widgetCells(data, visibility);
  const up = fillsUp();
  const title = list.length ? hoverText(list, { fillsUp: up }) : "AI Usage, click to open the panel";
  if (host.title !== title) host.title = title;
  if (!list.length) {
    morph(content, `<div class="idle"></div>`);
    return;
  }
  const fits = (text, cols) => textWidth(text, px) + NAME_PAD <= (rail() - CGAP * (cols - 1)) / cols;
  show(widgetMarkup(list, { opts, burns, fillsUp: up, fits }));
}

async function refresh() {
  try {
    const cached = await invoke("get_cached_usage");
    if (cached) data = cached;
  } catch {
    // Keep the last snapshot on screen; the widget never blanks on a hiccup.
  }
  await loadBurns();
  render();
}

/** The recorder does the measuring (see `recent_in` in windows_history.rs), so
 *  the widget asks for one number per bar rather than having the whole window
 *  history shipped to it on every refresh. */
async function loadBurns() {
  if (!opts.show_recent) {
    burns = null;
    return;
  }
  try {
    burns = await invoke("get_recent_burn", { minutes: opts.recent_minutes || 60 });
  } catch {
    // The bars simply go without their band.
  }
}

async function loadVisibility() {
  try {
    visibility = await invoke("get_account_visibility");
  } catch {
    // Nothing hidden is the safe reading: a cell too many is a smaller failure
    // than an account silently missing from the bar.
  }
}

async function loadOptions() {
  try {
    opts = await invoke("get_widget_settings");
  } catch {
    // Defaults are the same as the backend's, so a failure here just means the
    // widget draws everything until the next change comes through.
  }
  await loadVisibility();
  await loadBurns();
  render();
}

// Both of these are permission-gated. Reporting a failure rather than letting
// it become an unhandled rejection: without them the widget silently stops
// updating live and only refreshes on the minute timer below.
function subscribe(name, handler) {
  listen(name, handler).catch((err) => {
    console.error(`widget: cannot listen for "${name}"`, err);
  });
}

// The backend broadcasts this whenever a background collection finishes.
subscribe("usage-updated", refresh);
// ...and this when the Settings tab changes how the widget should draw.
subscribe("widget-settings", (event) => {
  const before = `${opts.show_recent}|${opts.recent_minutes}`;
  if (event.payload) opts = event.payload;
  render();
  // A drag or resize broadcasts these too, so only go back to the recorder when
  // the band itself changed.
  if (`${opts.show_recent}|${opts.recent_minutes}` !== before) loadBurns().then(render);
});
// ...and this when an account is shown or hidden. Only the widget's own half of
// the payload matters here, but it arrives whole so the panel can use the same
// event.
subscribe("account-visibility", (event) => {
  if (event.payload) visibility = event.payload;
  render();
});
window.addEventListener("storage", (event) => {
  if (event.key === "meterFillsUp") render();
});
// The strip changes height when the taskbar is switched to small icons, or when
// the widget moves to a display at another scale. Labels are sized off that.
// Throttled: this also fires on every frame of a grip-drag, and each render
// measures every name.
let renderQueued = false;
window.addEventListener("resize", () => {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
});
// The pace mark moves with the clock even when the numbers don't, and a window
// that has quietly reset should stop looking full.
setInterval(refresh, 60_000);

// A click anywhere on the widget opens the panel; a drag moves it along the
// taskbar. Telling those apart needs a movement threshold — landing on a 114px
// target and pressing in one motion always carries a pixel or two of travel,
// and treating that as a drag swallows the click.
const DRAG_THRESHOLD_PX = 5;

/** Where the press started, or null once it has been claimed as a drag. */
let press = null;
/** An in-progress move along the bar: the gap it started from, and how far the
 *  pointer has travelled since. Dragging right shrinks the gap to the tray. */
let moving = null;
let moveQueued = false;

function scheduleMove(commit) {
  if (!moving) return;
  const gap = Math.max(0, moving.from - moving.dx);
  if (commit) {
    invoke("set_widget_gap", { gap, commit: true }).catch((err) =>
      console.error("widget: set_widget_gap failed", err)
    );
    return;
  }
  // One reposition per frame: pointermove fires far more often, and each call
  // is an IPC round trip plus a window move.
  if (moveQueued) return;
  moveQueued = true;
  requestAnimationFrame(() => {
    moveQueued = false;
    if (moving) invoke("set_widget_gap", { gap: Math.max(0, moving.from - moving.dx), commit: false }).catch(() => {});
  });
}

host.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const side = sideOfGrip(e.target);
  if (side) {
    startResize(e, side);
    return;
  }
  press = { x: e.clientX, y: e.clientY };
});

// ---- resizing from either side edge ----
// Movement deltas rather than absolute coordinates: the edge being dragged is
// moving under the cursor as the window resizes, so anything measured against
// the window would chase itself.
let resizing = null;
let queued = false;

function sideOfGrip(target) {
  if (target === grips.left) return "left";
  if (target === grips.right) return "right";
  return null;
}

function startResize(e, side) {
  // The gap is snapshotted here rather than read per frame because the drag
  // itself changes it, and `opts` only catches up on the commit at the end.
  resizing = { side, from: window.innerWidth, gap: opts.tray_gap ?? 10, dx: 0 };
  grips[side].setPointerCapture?.(e.pointerId);
  e.preventDefault();
}

function resizeTo(commit) {
  const { side, from, dx } = resizing;
  // Dragging the left edge left widens; dragging the right edge right widens.
  const wanted = side === "left" ? from - dx : from + dx;
  const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, wanted));
  // The window hangs off its right edge, so widening from that side has to come
  // out of the tray gap for the left edge to hold still. Measured off the width
  // that was actually applied, not the raw travel: past MIN/MAX the widget then
  // stops dead instead of sliding along the bar.
  const gap = side === "right" ? Math.max(0, resizing.gap - (width - from)) : null;
  invoke("set_widget_width", { width, gap, commit }).catch(() => {});
}

for (const [side, grip] of Object.entries(grips)) {
  grip.addEventListener("pointermove", (e) => {
    if (resizing?.side !== side) return;
    resizing.dx += e.movementX;
    // One resize per frame at most; a pointermove can fire far more often, and
    // each one is an IPC round trip plus a window resize.
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (resizing) resizeTo(false);
    });
  });

  for (const kind of ["pointerup", "pointercancel"]) {
    grip.addEventListener(kind, (e) => {
      if (resizing?.side !== side) return;
      resizeTo(true); // the release is the only thing that touches disk
      resizing = null;
      grip.releasePointerCapture?.(e.pointerId);
      // Whatever the drag ran into is only safe to act on now — see showGrips.
      if (pendingEdges) showGrips(pendingEdges);
    });
  }
}

// ---- grips at the ends of the bar ----
// A side that is already up against the end of the taskbar has nothing left to
// pull from, so its grip goes rather than sitting there dead. The backend is
// the one that knows: it does the clamping when it places the window.
let pendingEdges = null;

function showGrips(edges) {
  if (!edges) return;
  // Never mid-drag: hiding the element the pointer is captured by drops the
  // rest of the gesture, including the release that writes the size to disk.
  if (resizing) {
    pendingEdges = edges;
    return;
  }
  pendingEdges = null;
  grips.left.hidden = !!edges.left;
  grips.right.hidden = !!edges.right;
}

subscribe("widget-edges", (event) => showGrips(event.payload));
// The event only fires on a change, so the state at startup has to be asked for.
invoke("get_widget_edges")
  .then(showGrips)
  .catch(() => {});

host.addEventListener("pointermove", (e) => {
  if (moving) {
    moving.dx += e.movementX;
    scheduleMove(false);
    return;
  }
  if (!press) return;
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD_PX) return;
  // Past the threshold, this is a move rather than a click.
  //
  // Deliberately not `startDragging()`: that hands the window to the OS drag
  // loop, which will happily carry it into the middle of the desktop. The
  // widget only belongs on the taskbar, so it drives its own position the same
  // way the resize grip does — the backend places it, and its strip clamp is
  // the only place it can end up.
  press = null;
  moving = { from: opts.tray_gap ?? 10, dx: 0 };
  host.setPointerCapture?.(e.pointerId);
});

host.addEventListener("pointerup", (e) => {
  if (moving) {
    scheduleMove(true);
    moving = null;
    host.releasePointerCapture?.(e.pointerId);
    return;
  }
  if (!press || e.button !== 0) return;
  press = null;
  invoke("open_panel").catch((err) => console.error("widget: open_panel failed", err));
});

// A press that ends anywhere else — off the widget, or cancelled by the drag
// loop — must not leave a stale press behind to fire on the next release.
for (const kind of ["pointerup", "pointercancel"]) {
  window.addEventListener(kind, (e) => {
    if (e.target === host) return;
    press = null;
    if (moving) {
      scheduleMove(true);
      moving = null;
    }
    // A resize the grip's own handler didn't see — capture lost, say. Left set,
    // it would treat the next hover over that grip as a continued drag.
    if (resizing && !sideOfGrip(e.target)) {
      resizeTo(true);
      resizing = null;
      showGrips(pendingEdges);
    }
  });
}

loadOptions();
refresh();
