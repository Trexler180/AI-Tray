// How accounts are drawn on the taskbar. Pure: what the widget knows goes in,
// HTML comes out, and the one thing only a window can do — measure text — is
// handed in as `fits`.
//
// The arrangement (from design/taskbar-flowed-cells-mockups.html, treatment 01):
// accounts in reading order, Codex first, flowed over two rows with each name
// set inside its own bar and a thinner weekly bar tucked underneath.
//
// A cell takes its colour from `meterTier`, the rule the panel, the tray icon
// and the notifications go by, so it turns red when a window is going to run
// out early and not only once it nearly has.

import {
  accountShown,
  clamp,
  claudeAccount,
  CODEX_ACCOUNT,
  codexReserve,
  elapsedPercent,
  esc,
  groupKey,
  historyKey,
  meterTier,
  runsOutAt,
  widgetRows,
} from "./shared.js";
import { aboutText, untilText, whenShort } from "./format.js";

// ---------- who gets a cell ----------
// One account's two windows. `id` is the key it is shown, hidden and pinned to
// a row by; the other keys are the recorder's, for what each window spent lately.
function account(id, label, provider, five, week, keys = {}) {
  if (!five && !week) return null;
  return { id, label, provider, five, week, fiveKey: keys.five, weekKey: keys.week };
}

// Codex is a single login; Claude reports one entry per config folder. Either
// window may be missing: Codex plans that only meter weekly report no session.
export function widgetCells(usage, visibility) {
  const shown = (id) => accountShown(visibility, "widget", id);
  const out = [];
  const cx = usage?.codex;
  if (cx?.available && shown(CODEX_ACCOUNT)) {
    // Grouped as codex.rs groups them when it derives primary and secondary.
    const inGroup = (group) => cx.quotas?.find((q) => q.group === group)?.gauge || null;
    const reserve = codexReserve(cx);
    // With the regular limit drained a full bar says nothing new, and how much
    // Luna Reserve is left does. So the cell stands for the reserve until the
    // regular limit is back, or the reserve has run dry too.
    out.push(
      reserve?.drained && !reserve.spent
        ? account(CODEX_ACCOUNT, reserve.primary.label, "codex", reserve.primary.gauge, null, {
            five: historyKey("codex", "", reserve.primary.id),
          })
        : account(
            CODEX_ACCOUNT,
            "Codex",
            "codex",
            cx.primary || inGroup("session"),
            cx.secondary || inGroup("weekly"),
            {
              five: groupKey("codex", "", cx.quotas, "session", "session"),
              week: groupKey("codex", "", cx.quotas, "weekly", "weekly"),
            }
          )
    );
  }
  const cl = usage?.claude;
  if (cl?.available) {
    for (const a of cl.accounts || [])
      if (shown(claudeAccount(a.id)))
        out.push(
          account(claudeAccount(a.id), a.label || "Claude", "claude", a.five_hour, a.seven_day, {
            five: groupKey("claude", a.id, a.quotas, "session", "session"),
            week: groupKey("claude", a.id, a.quotas, "weekly", "weekly"),
          })
        );
    // No account list means nothing was recorded against an account either, so
    // these windows have no history to look up. It is still one account as far
    // as hiding goes, keyed by the empty folder the panel uses for it.
    if (!cl.accounts?.length && shown(claudeAccount("")))
      out.push(account(claudeAccount(""), "Claude", "claude", cl.five_hour, cl.seven_day));
  }
  return out.filter(Boolean);
}

// ---------- names ----------
// The longest form of a name that fits: the whole of it, then the words that
// tell it from the `others` on the bar, then the first of those, then an
// initial. Never a fragment, since a name cut off mid-word looks like a bug.
//
// Two accounts on one plan are "Pro · .claude" and "Pro · .claude-work" until
// they are renamed, and by first word alone they would both be "Pro". The
// provider goes too when there is anything else: it is what a folder's name
// says least with.
const wordsOf = (label) => label.split(/[\s\-_/\\.·]+/).filter(Boolean);
const isProvider = (word) => /^(claude|codex)$/i.test(word);

export function nameFor(label, fits, others = []) {
  const name = label.trim();
  if (fits(name)) return name;
  const shared = new Set(others.flatMap(wordsOf).map((word) => word.toLowerCase()));
  const words = wordsOf(name);
  const telling = words.filter((word) => !shared.has(word.toLowerCase()));
  const kept = telling.length ? telling : words;
  const own = kept.every(isProvider) ? kept : kept.filter((word) => !isProvider(word));
  for (const candidate of [own.join(" "), own[0]])
    if (candidate && fits(candidate)) return candidate;
  return ([...(own[0] || name)][0] || "?").toUpperCase();
}

// ---------- one bar ----------
const used = (g) => clamp(Number(g?.used_percent) || 0, 0, 100);
const pc = (n) => `${Number(n.toFixed(1))}%`;

// Below this the band is a sub-pixel sliver on a bar this size, which reads as
// a rendering fault and not as a reading.
const RECENT_MIN = 0.5;

// Rounding must not announce the end early: 99.6% is not used up yet.
const wholePercent = (g) => (used(g) >= 100 ? 100 : Math.min(99, Math.round(used(g))));

function bar(g, tone, { cls = "", text = "", wide = false, pace, recent = 0, fillsUp, now }) {
  const spent = used(g);
  const tier = meterTier(g, now);
  const level = fillsUp ? spent : 100 - spent;
  const elapsed = pace ? elapsedPercent(g, now) : null;
  const at = fillsUp ? elapsed : 100 - elapsed;
  // Its tone goes by what it sits on, as the name's does. A window that has only
  // just opened has no pace yet, and the mark would be a nick in the bar's end.
  const mark =
    elapsed === null || elapsed < 1 ? "" : `<i class="${at < level ? "on" : ""}" style="--p:${pc(at)}"></i>`;
  // Never more than the bar itself shows: a window that rolled over mid-reach
  // spent some of that on the one before it. It hangs off the level's end, on
  // the side the allowance went from.
  const lately = tier === "out" ? 0 : Math.min(recent || 0, spent);
  const band =
    lately < RECENT_MIN
      ? ""
      : `<s style="${fillsUp ? "right" : "left"}:${pc(100 - spent)};width:${pc(lately)}"${fillsUp ? "" : ` class="gone"`}></s>`;
  // The name twice, each copy in the ink that reads on what is behind it and cut
  // to that part of the bar. One ink with a glow round it was legible on neither.
  const label = text ? `<b>${text}</b><b class="on" aria-hidden="true">${text}</b>` : "";
  return `<span class="cell ${tone} ${tier} ${cls}${wide ? " wide" : ""}" style="--f:${pc(level)}"><u></u>${band}${mark}${label}</span>`;
}

// A sliding bar redraws the widget on every frame, and most refreshes move one
// by a point, about half a pixel here: a lot of work for something nobody can
// see. So a bar slides only when its end has this many pixels to go.
const SLIDE_MIN_PX = 2;

export const worthSliding = (from, to, width) => (Math.abs(to - from) / 100) * width >= SLIDE_MIN_PX;

// ---------- the whole strip ----------
// `burns` is what each window spent lately, by the recorder's key; null while
// the band is off.
export function widgetMarkup(list, { opts = {}, burns = null, fillsUp = true, fits, now = Date.now() }) {
  const rows = widgetRows(list, opts.account_rows);
  const named = rows.map((row) =>
    row.map((a) =>
      nameFor(a.label, (s) => fits(s, row.length), list.filter((other) => other !== a).map((other) => other.label))
    )
  );
  // Figures go beside the names once every cell has room for both. All or none:
  // a number on one bar and not on its neighbour reads as one of them missing.
  const figures =
    opts.show_figures !== false &&
    rows.every((row, r) => row.every((_, i) => fits(`${named[r][i]}  100%`, row.length)));
  const lately = (key) => {
    const burn = opts.show_recent && key ? burns?.[key] : null;
    return burn?.matched ? burn.spent : 0;
  };

  const column = (a, name, cols) => {
    const draw = { pace: opts.show_pace !== false, fillsUp, now };
    // An account with one window, or with its weekly bar switched off, gets a
    // single bar filling the slot. An empty second one would read as "nothing
    // used", the opposite of "no such window". The fallback looks at the real
    // weekly, or an account that only has one would vanish with the switch.
    const weekly = opts.show_weekly !== false && a.five ? a.week : null;
    const main = a.five || a.week;
    // A used-up window's news is when it's back, so that takes the figure's
    // place, and the name's too where there isn't room for both.
    let text = esc(name);
    let wide = figures;
    if (used(main) >= 100 && typeof main.resets_at === "number") {
      const back = untilText(main.resets_at, now);
      wide = fits(`${name}  ${back}`, cols);
      const short = [`↻ ${back}`, `↻ ${back.split(" ")[0]}`].find((s) => fits(s, cols)) || "↻";
      text = wide ? `${text}<em>${esc(back)}</em>` : esc(short);
    } else if (figures) {
      const spent = wholePercent(main);
      text += `<em>${fillsUp ? spent : 100 - spent}%</em>`;
    }
    const top = bar(main, a.provider, { ...draw, text, wide, recent: lately(a.five ? a.fiveKey : a.weekKey) });
    // No band on the weekly bar: it is a few pixels tall, and an hour barely
    // moves a week's allowance.
    return `<div class="col" data-key="${esc(a.id)}">${top}${weekly ? bar(weekly, a.provider, { ...draw, cls: "wk" }) : ""}</div>`;
  };

  return `<div class="grid">${rows
    .map((row, r) => `<div class="row">${row.map((a, i) => column(a, named[r][i], row.length)).join("")}</div>`)
    .join("")}</div>`;
}

// ---------- the hover readout ----------
// The bars give the shape at a glance; this is for when the number matters.
function windowLine(g, fillsUp, now) {
  const resets = typeof g.resets_at === "number" ? g.resets_at : null;
  if (used(g) >= 100) return resets ? `used up, back ${whenShort(resets, now)}` : "used up";
  const spent = wholePercent(g);
  const level = fillsUp ? `${spent}% used` : `${100 - spent}% left`;
  const out = runsOutAt(g, now);
  if (out !== null) return `${level}, out by ${aboutText(out, now)}`;
  return resets ? `${level}, resets ${whenShort(resets, now)}` : level;
}

export function hoverText(list, { fillsUp = true, now = Date.now() } = {}) {
  const line = (g) => windowLine(g, fillsUp, now);
  return [
    ...list.map((a) => `${a.label}: ${line(a.five || a.week)}${a.five && a.week ? ` · week ${line(a.week)}` : ""}`),
    "Click to open the panel, drag to move",
  ].join("\n");
}
