// How the panel words numbers, times and names. Pure functions with no screen
// behind them, so the same figure can't be phrased two ways on two tabs, and so
// they can be tested without a window.

export const MINUTE = 60000;
export const HOUR = 3600000;
export const DAY = 86400000;

const pad2 = (n) => String(n).padStart(2, "0");

// ---------- amounts ----------
export const usd = (n) => "$" + (Number.isFinite(n) ? n : 0).toFixed(2);

// "$1,284" once cents stop meaning anything, "$8.42" while they do.
export function usdShort(n) {
  const value = Number.isFinite(n) ? n : 0;
  return value >= 999.995
    ? "$" + Math.round(value).toLocaleString("en-US")
    : usd(value);
}

// Each unit takes over where the one below would round up to a thousand of
// itself, so nothing is ever "1000.0K".
export function tokens(n) {
  n = n || 0;
  if (n >= 999.95e6) return (n / 1e9).toFixed(2) + "B";
  if (n >= 999.95e3) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

// Rounding must not announce the end early, here or on a meter: 99.6% is not
// used up yet.
export function pctText(n) {
  if (n >= 99.95) return "100%";
  return n < 9.95 ? `${n.toFixed(1)}%` : `${Math.min(99, Math.round(n))}%`;
}

// A share of a whole: "92%". Something present but tiny is "<1%" and not
// nothing, and what it leaves over is ">99%" and not everything.
export function shareText(part, whole) {
  if (!(whole > 0) || !(part > 0)) return "0%";
  const pct = (part / whole) * 100;
  if (pct < 1) return "<1%";
  return part < whole && pct >= 99.5 ? ">99%" : `${Math.round(pct)}%`;
}

// ---------- writing dates ----------
// What `toLocaleDateString` and `toLocaleTimeString` write, without the new
// formatter they build on every call. That was most of what a render cost.
//
// A formatter is stuck with the time zone it was made in, and this app runs for
// weeks: through clock changes, and on laptops that travel. So these are made
// for UTC and handed the time on the wall here, which Date works out afresh.
function dateWriter(options) {
  let format;
  return (when) => {
    const date = new Date(when);
    const wall = new Date(date.getTime() - date.getTimezoneOffset() * MINUTE);
    // As they do, where a formatter would throw.
    if (Number.isNaN(wall.getTime())) return "Invalid Date";
    format ||= new Intl.DateTimeFormat([], { ...options, timeZone: "UTC" });
    return format.format(wall);
  };
}

// ---------- clock times ----------
// Every time in the panel follows the machine's own 12- or 24-hour setting.
const twelveHour = new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12;

// `hour: "numeric"` rather than "2-digit" so it reads 4:42 pm, never 04:42 pm.
const writeClock = dateWriter({ hour: "numeric", minute: "2-digit" });
export const clockTime = (unix) => writeClock(unix * 1000).toLowerCase();
export const clockMs = (ms) => clockTime(ms / 1000);

// Axis ticks have no room for minutes that are always :00 — "8am", or "08:00"
// where the clock runs to 24.
export function hourTick(ms, hour12 = twelveHour) {
  const hour = new Date(ms).getHours();
  if (!hour12) return `${pad2(hour)}:00`;
  return `${((hour + 11) % 12) + 1}${hour < 12 ? "am" : "pm"}`;
}

export const startOfDay = (ms) => new Date(ms).setHours(0, 0, 0, 0);
export const sameDay = (a, b) => startOfDay(a) === startOfDay(b);

export const weekday = dateWriter({ weekday: "short" });
export const monthName = dateWriter({ month: "short" });
// "Dec 21", in whichever order the locale writes it.
export const monthDay = dateWriter({ month: "short", day: "numeric" });

// Calendar days from today to `ms`: 0 today, 1 tomorrow, -1 yesterday.
const daysAway = (ms, now = Date.now()) =>
  Math.round((startOfDay(ms) - startOfDay(now)) / DAY);

// "4:52 pm" today, "Thu 9:00 am" within the week, "Oct 21 9:00 am" beyond. A
// bare clock time days away reads as today. Same wording as `clock_text` in
// alerts.rs.
export function atText(unix, now = Date.now()) {
  const ms = unix * 1000;
  const days = daysAway(ms, now);
  if (days === 0) return clockTime(unix);
  return `${days > 0 && days < 7 ? weekday(ms) : monthDay(ms)} ${clockTime(unix)}`;
}

// The same, for a forecast. Past tomorrow the minutes of an estimate are
// invented precision, so it settles for the hour: "Thu 9 am".
export function aboutText(unix, now = Date.now()) {
  const ms = unix * 1000;
  if (ms - now < DAY) return atText(unix, now);
  const hour = twelveHour
    ? hourTick(ms, true).replace(/(am|pm)$/, " $1")
    : hourTick(ms, false);
  return `${daysAway(ms, now) < 7 ? weekday(ms) : monthDay(ms)} ${hour}`;
}

// "4:10 pm" today, "Thu" within a week, else a date.
export function whenShort(unix, now = Date.now()) {
  const away = unix * 1000 - now;
  if (away < 20 * HOUR) return clockTime(unix);
  return away < 6.5 * DAY ? weekday(unix * 1000) : monthDay(unix * 1000);
}

// Local calendar date like "Jul 18, 2026" from a unix-seconds timestamp.
const writeDate = dateWriter({ year: "numeric", month: "short", day: "numeric" });
export const fmtDate = (unix) => (typeof unix === "number" ? writeDate(unix * 1000) : "");

// "Mon, Dec 8" from the backend's YYYY-MM-DD. The time is spelled out because a
// bare date parses as UTC, which is yesterday anywhere west of Greenwich.
const writeDay = dateWriter({ weekday: "short", month: "short", day: "numeric" });
export const dayName = (date) => writeDay(`${date}T00:00`);
export const dayShort = (date) => monthDay(new Date(`${date}T00:00`).getTime());

// ---------- lengths of time ----------
export function durText(ms) {
  const m = Math.max(0, Math.round(ms / MINUTE));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

// "2h 48m" until a unix time, counted from now rather than from whenever the
// snapshot was collected: a figure read five minutes ago is five minutes out.
// Rounds down, as `human_until` in util.rs does.
export function untilText(unix, now = Date.now()) {
  const ms = unix * 1000 - now;
  if (ms <= 0) return "now";
  return durText(Math.max(MINUTE, Math.floor(ms / MINUTE) * MINUTE));
}

// How long ago something was, for a sentence rather than a duration column:
// "45m", "1h", "1h 20m". durText keeps the zero minutes ("1h 0m"), which reads
// oddly mid-sentence.
export function agoText(ms) {
  const m = Math.max(0, Math.round(ms / MINUTE));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

// "18 min", "1 h 20 min", "3 d 4 h" — a gap for the middle of a sentence.
export function gapText(seconds) {
  const minutes = Math.max(0, Math.round(seconds / 60));
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// ---------- names ----------
// "Opus 5.5" from "claude-opus-5-5-20260901", "GPT-5.6 Sol" from "gpt-5.6-sol".
// Ids are written for machines, and a column of them is hard to scan. Anything
// that isn't recognisably one of the two families is left exactly as logged,
// since a wrong guess at a name is worse than an ugly one.
export function modelName(id) {
  const raw = String(id || "");
  // Fast mode is priced, and so listed, as a model of its own.
  const fast = /^(claude-.+)-fast$/i.exec(raw);
  if (fast && modelName(fast[1]) !== fast[1]) return `${modelName(fast[1])} Fast`;
  const bare = raw.toLowerCase().replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  const word = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const versions = "\\d{1,2}(?:-\\d{1,2})?";

  // claude-opus-5-5, and the older claude-3-5-haiku order.
  let m =
    bare.match(new RegExp(`^claude-([a-z]+)-(${versions})$`)) ||
    bare.match(new RegExp(`^claude-(${versions})-([a-z]+)$`))?.map((v, i, a) => [v, a[2], a[1]][i]);
  if (m) return `${word(m[1])} ${m[2].replace("-", ".")}`;

  m = bare.match(/^gpt-(\d+(?:\.\d+)?)((?:-[a-z]+)*)$/);
  if (m) return `GPT-${m[1]}${m[2].split("-").filter(Boolean).map((s) => ` ${word(s)}`).join("")}`;
  return raw || "Unknown model";
}
