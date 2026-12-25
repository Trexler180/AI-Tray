// A stand-in for the Rust side, so the panel and the widget can be worked on in
// an ordinary browser: `npm run dev`, then open http://localhost:1420/ or
// http://localhost:1420/widget.html.
//
// Only the dev server loads this (see vite.config.js), and it steps aside when
// a real Tauri is behind the page, so `npm run tauri dev` is unaffected and none
// of it reaches a build. Every number and name in here is invented; it reads
// nothing from disk and calls nothing on the network.
//
// Pick a situation with ?scene=
//
//   busy       a session heading for empty, with everything else in play
//   calm       nothing near a limit
//   out        Codex used up and drawing on its reserve
//   spent      every session used up
//   many       five accounts, which switches on the compact Overview
//   twins      two accounts on one plan, under the long names they get by default
//   offline    live endpoints unreachable: old numbers, and one account with none
//   empty      neither CLI installed
//   first-run  the setup card, with everything off
//   connecting the logs are read and no provider has answered yet
//   reading    the providers have answered and the logs are still being read
//   failing    every refresh fails
//
// ?glass=1 previews the acrylic panel, and ?bare=1 drops the backdrop so the
// page is the window, at the size the app asked for.

(() => {
  if (window.__TAURI__) return;

  const params = new URLSearchParams(location.search);
  const scene = params.get("scene") || "busy";
  const bare = params.has("bare");

  const MIN = 60;
  const HOUR = 3600;
  const DAY = 86400;
  const now = () => Math.floor(Date.now() / 1000);

  // Seeded, so a scene draws the same history every time it is opened.
  function seeded(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Same wording as `human_until` in util.rs.
  function until(unix) {
    let secs = unix - now();
    if (secs <= 0) return "now";
    const d = Math.floor(secs / DAY);
    const h = Math.floor((secs % DAY) / HOUR);
    const m = Math.floor((secs % HOUR) / MIN);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${Math.max(1, m)}m`;
  }

  // ---------- accounts ----------
  // [used percent, seconds until reset]
  const SCENES = {
    busy: {
      codex: { plan: "pro", session: [86, 57 * MIN], weekly: [41, 3 * DAY + 4 * HOUR], resets: 1 },
      claude: [
        {
          label: "Max",
          session: [34, 2 * HOUR + 48 * MIN],
          weekly: [58, 2 * DAY + 6 * HOUR],
          fable: [71, 2 * DAY + 6 * HOUR],
          credits: [13.2, 20],
          resets: 1,
        },
        { label: "Team", dir: ".claude-work", session: [12, 4 * HOUR + 10 * MIN], weekly: [23, 5 * DAY + 2 * HOUR] },
      ],
    },
    calm: {
      codex: { plan: "plus", session: [22, 3 * HOUR + 5 * MIN], weekly: [31, 4 * DAY + 9 * HOUR] },
      claude: [
        {
          label: "Max",
          session: [18, 3 * HOUR + 31 * MIN],
          weekly: [36, 3 * DAY + 11 * HOUR],
          fable: [27, 3 * DAY + 11 * HOUR],
        },
      ],
    },
    out: {
      codex: {
        plan: "plus",
        session: [100, 1 * HOUR + 12 * MIN],
        weekly: [83, 1 * DAY + 3 * HOUR],
        reserve: [38, 1 * DAY + 3 * HOUR],
        resets: 2,
      },
      claude: [
        {
          label: "Max",
          session: [96, 38 * MIN],
          weekly: [81, 1 * DAY + 2 * HOUR],
          fable: [92, 1 * DAY + 2 * HOUR],
          credits: [19.1, 20],
        },
      ],
    },
    spent: {
      codex: { plan: "plus", session: [100, 2 * HOUR + 10 * MIN], weekly: [71, 2 * DAY + 3 * HOUR] },
      claude: [
        { label: "Max", session: [100, 38 * MIN], weekly: [88, 1 * DAY + 2 * HOUR], resets: 1 },
        { label: "Team", dir: ".claude-work", session: [64, 3 * HOUR + 10 * MIN], weekly: [100, 2 * DAY + 2 * HOUR] },
      ],
    },
    many: {
      codex: { plan: "pro", session: [64, 2 * HOUR + 2 * MIN], weekly: [52, 2 * DAY + 20 * HOUR] },
      claude: [
        { label: "Max", session: [83, 1 * HOUR + 4 * MIN], weekly: [61, 2 * DAY + 6 * HOUR] },
        { label: "Team", dir: ".claude-work", session: [12, 4 * HOUR + 10 * MIN], weekly: [23, 5 * DAY + 2 * HOUR] },
        { label: "Client", dir: ".claude-client", session: [47, 3 * HOUR], weekly: [96, 1 * DAY + 1 * HOUR] },
        { label: "Research", dir: ".claude-lab", session: [5, 4 * HOUR + 44 * MIN], weekly: [8, 6 * DAY + 3 * HOUR] },
      ],
    },
    twins: {
      // The biggest day of the month so far.
      today: 3.4,
      codex: { plan: "plus", session: [0, 5 * HOUR], weekly: [84, 3 * DAY + 5 * HOUR] },
      claude: [
        {
          label: "Pro · .claude",
          session: [72, 2 * HOUR + 40 * MIN],
          weekly: [79, 1 * DAY + 20 * HOUR],
          resets: 1,
          lapses: 3 * DAY + 4 * HOUR,
        },
        // No reset time until it is used: the session starts with the first message.
        {
          label: "Pro · .claude-work",
          dir: ".claude-work",
          session: [0, null],
          weekly: [46, 2 * DAY + 15 * HOUR],
          resets: 1,
          lapses: 3 * DAY + 4 * HOUR,
        },
      ],
    },
  };
  SCENES["first-run"] = SCENES.calm;
  SCENES.failing = SCENES.calm;
  SCENES.offline = SCENES.busy;
  SCENES.empty = { codex: null, claude: [] };
  const spec = SCENES[scene] || SCENES.busy;
  const opened = now();
  const online = scene !== "offline";
  const connecting = scene === "connecting";
  const reading = scene === "reading";

  const gauge = ([used, left], minutes) => ({
    used_percent: used,
    window_minutes: minutes,
    resets_at: left === null ? null : opened + left,
    resets_in: left === null ? null : until(opened + left),
  });
  const quota = (id, label, group, reading, minutes, scope = null) => ({
    id,
    label,
    kind: id,
    group,
    scope_model: scope,
    scope_surface: null,
    gauge: gauge(reading, minutes),
  });
  const health = (source, extra = {}) => ({
    source,
    fetched_at: now(),
    attempted_at: now(),
    stale_age_seconds: null,
    error_kind: null,
    error_message: null,
    files_scanned: 0,
    files_cached: 0,
    files_skipped: 0,
    ...extra,
  });
  // Numbers fetched a while ago still count as live, with their age beside them.
  const quotaHealth = () =>
    connecting
      ? health("loading", { fetched_at: null, attempted_at: null })
      : online
      ? health("live_api")
      : health("memory_cache", {
          fetched_at: now() - 11 * MIN,
          stale_age_seconds: 11 * MIN,
          error_kind: "offline",
          error_message: "The usage endpoint could not be reached.",
        });
  const lapsed = () =>
    connecting ? quotaHealth() : health("unavailable", {
      error_kind: "unauthorized",
      error_message: "The sign-in for this account has expired.",
    });

  // ---------- value ----------
  const pad = (n) => String(n).padStart(2, "0");
  const day_of = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const FOLDERS = [
    // name, then its share of today, of the week and of the month
    ["atlas-api", 0.52, 0.41, 0.36],
    ["storefront", 0.31, 0.22, 0.24],
    ["design-tokens", 0, 0.16, 0.17],
    ["infra", 0.17, 0.12, 0.1],
    ["field-notes", 0, 0.07, 0.07],
    ["sandbox", 0, 0.02, 0.04],
    ["old-dashboard", 0, 0, 0.02],
  ];
  const estimate = (extra = {}) => ({
    confidence: "high",
    catalog_version: "demo.1",
    pricing_reviewed_at: day_of(new Date(Date.now() - 17 * DAY * 1000)),
    pricing_stale: false,
    unknown_models: [],
    ...extra,
  });

  // Thirty days that look like someone's month: busy weekdays, quiet weekends,
  // the odd big day, and a today that isn't over.
  //
  // `models` are [id, dollars per million tokens all in, share of today, of the
  // week, of the month]. `kinds` are [share of the tokens, list price], which is
  // enough to say what each kind came to. `accounts` are [id, share].
  function history(seed, perDay, models, kinds, accounts = []) {
    const rnd = seeded(seed);
    const today = new Date();
    const blended = (at) => 1 / models.reduce((sum, m) => sum + m[at] / m[1], 0);
    const daily = [];
    for (let i = 29; i >= 0; i--) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const weekend = day.getDay() === 0 || day.getDay() === 6;
      let cost = perDay * (weekend ? 0.08 + rnd() * 0.35 : 0.55 + rnd() * 0.95);
      if (rnd() > 0.9) cost *= 1.7;
      if (weekend && rnd() > 0.7) cost = 0;
      if (i === 0) cost = perDay * (spec.today || 0.62);
      daily.push({ date: day_of(day), cost, tokens: Math.round((cost / blended(4)) * 1e6) });
    }
    const worth = Object.values(kinds).reduce((sum, [share, price]) => sum + share * price, 0);
    const period = (days, at) => {
      const span = daily.slice(-days);
      const cost = span.reduce((sum, d) => sum + d.cost, 0);
      const total = span.reduce((sum, d) => sum + d.tokens, 0);
      return {
        cost,
        tokens: total,
        kinds: Object.fromEntries(
          Object.entries(kinds).map(([kind, [share, price]]) => [
            kind,
            { tokens: Math.round(total * share), cost: (cost * share * price) / worth },
          ])
        ),
        models: models
          .filter((m) => m[at + 2])
          .map((m) => ({
            model: m[0],
            cost: cost * m[at + 2],
            tokens: Math.round(((cost * m[at + 2]) / m[1]) * 1e6),
            confidence: "high",
          })),
        projects: FOLDERS.filter((f) => f[at + 1]).map((f) => ({
          name: f[0],
          path: `D:\\code\\${f[0]}`,
          cost: cost * f[at + 1],
          tokens: Math.round(total * f[at + 1]),
        })),
        accounts: accounts.map(([id, share]) => ({ id, cost: cost * share, tokens: Math.round(total * share) })),
      };
    };
    return {
      daily,
      today: period(1, 0),
      week: period(7, 1),
      month: period(30, 2),
      estimate: estimate(),
      history_health: health("local_logs", { files_scanned: 2, files_cached: 148 }),
    };
  }
  const NOTHING = { cost: 0, tokens: 0, kinds: {}, models: [], projects: [], accounts: [] };
  const NO_HISTORY = {
    daily: [],
    today: NOTHING,
    week: NOTHING,
    month: NOTHING,
    estimate: estimate(),
    history_health: health("unavailable"),
  };
  const UNREAD = { ...NO_HISTORY, history_health: health("loading", { fetched_at: null, attempted_at: null }) };

  const codexHistory = history(
    11,
    21,
    [
      ["gpt-6.3-astra", 2.38, 0.82, 0.58, 0.51],
      ["gpt-6.2-sol", 0.59, 0.12, 0.27, 0.29],
      ["gpt-6.1-terra", 0.3, 0.06, 0.12, 0.16],
      ["gpt-6-luna", 0.03, 0, 0.03, 0.04],
    ],
    { input: [0.109, 8], cache_read: [0.862, 0.4], output: [0.029, 40] }
  );
  const claudeHistory = history(
    29,
    44,
    [
      ["claude-opus-5-6", 1.05, 0.66, 0.6, 0.63],
      ["claude-sonnet-5-6", 0.53, 0.22, 0.27, 0.24],
      ["claude-fable-5-2", 1.92, 0.12, 0.11, 0.1],
      ["claude-haiku-5-5-20261008", 0.03, 0, 0.02, 0.03],
    ],
    { input: [0.008, 4], cache_write: [0.052, 8], cache_read: [0.919, 0.2], output: [0.021, 20] },
    spec.claude.map((a, i, all) => [
      `C:\\Users\\you\\${a.dir || ".claude"}`,
      // Halving, with the last taking what is left, so they come to one.
      i === all.length - 1 ? 0.5 ** i : 0.5 ** (i + 1),
    ])
  );

  // ---------- the snapshot ----------
  const HOME = "C:\\Users\\you\\";

  function codexUsage() {
    const c = spec.codex;
    if (!c)
      return {
        available: false,
        live: false,
        plan_type: null,
        primary: null,
        secondary: null,
        quotas: [],
        credits: null,
        updated_at: null,
        resets: null,
        health: health("unavailable"),
        ...NO_HISTORY,
      };
    const quotas = [
      quota("session", "Session (5h)", "session", c.session, 300),
      quota("weekly", "Weekly", "weekly", c.weekly, 10080),
    ];
    if (c.reserve) quotas.push(quota("codex_reserve:weekly", "Luna Reserve", "reserve", c.reserve, 10080));
    const credit = (n) => ({
      id: `credit-${n}`,
      status: "available",
      title: "Free rate-limit reset",
      description: null,
      granted_at: opened - (6 + n) * DAY,
      expires_at: opened + (n === 1 && c.resets > 1 ? 20 * HOUR : (24 - n) * DAY),
      expires_in: until(opened + (n === 1 && c.resets > 1 ? 20 * HOUR : (24 - n) * DAY)),
      redeem_started_at: null,
      redeemed_at: null,
    });
    const spent = usedResets.has("codex") ? 1 : 0;
    const credits = Array.from({ length: Math.max(0, (c.resets || 0) - spent) }, (_, n) => credit(n + 1 + spent));
    return {
      available: true,
      live: !connecting,
      plan_type: c.plan,
      primary: quotas[0].gauge,
      secondary: quotas[1].gauge,
      quotas,
      credits: null,
      updated_at: now(),
      resets: connecting ? null : { available: true, available_count: credits.length, credits },
      health: quotaHealth(),
      ...(reading ? UNREAD : codexHistory),
    };
  }

  const labels = {};
  const removed = new Set();
  const usedResets = new Set();
  const added = [];

  function claudeAccounts() {
    return [...spec.claude, ...added]
      .map((a, i) => {
        const id = `${HOME}${a.dir || ".claude"}`;
        const quotas = [
          quota("session", "Session (5h)", "session", a.session, 300),
          quota("weekly_all", "Weekly", "weekly", a.weekly, 10080),
        ];
        if (a.fable) quotas.push(quota("weekly_scoped:fable", "Weekly (Fable)", "weekly", a.fable, 10080, "Fable"));
        const banked = Math.max(0, (a.resets || 0) - (usedResets.has(id) ? 1 : 0));
        const lapses = opened + (a.lapses || 12 * DAY);
        const live = !connecting && (online || i === 0);
        if (!live)
          return {
            id,
            label: labels[id] || a.label,
            subscription_type: "max",
            active: i === 0,
            removable: i > 0,
            live,
            five_hour: null,
            seven_day: null,
            seven_day_model: null,
            quotas: [],
            extra_usage: null,
            resets: null,
            health: lapsed(),
          };
        return {
          id,
          label: labels[id] || a.label,
          subscription_type: "max",
          active: i === 0,
          removable: i > 0,
          live,
          five_hour: quotas[0].gauge,
          seven_day: quotas[1].gauge,
          seven_day_model: a.fable ? { model: "Fable", gauge: quotas[2].gauge } : null,
          quotas,
          extra_usage: a.credits
            ? {
                is_enabled: true,
                monthly_limit: a.credits[1],
                used_credits: a.credits[0],
                utilization: (a.credits[0] / a.credits[1]) * 100,
                currency: "USD",
              }
            : null,
          resets:
            a.resets === undefined
              ? null
              : {
                  available_count: banked,
                  next_credit_id: banked ? "tenure" : null,
                  next_expires_at: banked ? lapses : null,
                  next_expires_in: banked ? until(lapses) : null,
                },
          health: quotaHealth(),
        };
      })
      .filter((a) => !removed.has(a.id));
  }

  function claudeUsage() {
    const accounts = claudeAccounts();
    const first = accounts[0];
    return {
      available: accounts.length > 0,
      live: accounts.length > 0 && !connecting,
      five_hour: first?.five_hour || null,
      seven_day: first?.seven_day || null,
      seven_day_model: first?.seven_day_model || null,
      quotas: first?.quotas || [],
      accounts,
      health: accounts.length ? quotaHealth() : health("unavailable"),
      ...(reading ? UNREAD : accounts.length ? claudeHistory : NO_HISTORY),
    };
  }

  let revision = 0;
  const snapshot = () => ({
    codex: codexUsage(),
    claude: claudeUsage(),
    generated_at: connecting ? 0 : now(),
    partial: connecting || reading,
    revision: ++revision,
    error: null,
  });

  // ---------- the window record ----------
  // A percentage that climbs in bursts and lands on `used`, sampled the way the
  // recorder does: every reading while it moves, sparsely while it doesn't.
  function climb(rnd, start, end, used, stop, rush) {
    const last = Math.min(end, stop);
    const steps = 46;
    const weights = Array.from({ length: steps }, (_, i) => {
      const hour = new Date((start + ((last - start) * i) / steps) * 1000).getHours();
      const awake = end - start < 12 * HOUR || (hour >= 9 && hour < 23) ? 1 : 0.02;
      const idle = rnd() < 0.3 ? 0.08 : 1;
      return awake * idle * (0.35 + rnd()) * (rush && i > steps * 0.68 ? 2.4 : 1);
    });
    const total = weights.reduce((a, b) => a + b, 0);
    let level = 0;
    const samples = [{ at: start, used: 0 }];
    weights.forEach((w, i) => {
      level += (w / total) * used;
      samples.push({
        at: Math.round(start + ((last - start) * (i + 1)) / steps),
        used: Math.round(level * 10) / 10,
      });
    });
    samples[samples.length - 1] = { at: last, used };
    return samples;
  }

  function buildSeries() {
    const series = [];
    const stop = now();
    const add = (provider, account, account_label, q, seed) => {
      const rnd = seeded(seed);
      const span = q.gauge.window_minutes * 60;
      const end = q.gauge.resets_at ?? stop + span;
      const instances = [];
      const session = span < 12 * HOUR;
      if (session) {
        // Two or three sittings a day, fewer at weekends.
        for (let back = 14; back >= 0; back--) {
          const day = new Date((stop - back * DAY) * 1000);
          day.setHours(0, 0, 0, 0);
          const base = day.getTime() / 1000;
          const weekend = day.getDay() === 0 || day.getDay() === 6;
          for (const hour of [8.6, 13.9, 19.2]) {
            if (rnd() < (weekend ? 0.75 : 0.18)) continue;
            const start = Math.round(base + (hour + (rnd() - 0.5) * 0.8) * HOUR);
            if (start + span > end - span) continue;
            const used = Math.round(Math.min(100, 18 + rnd() * 90));
            instances.push({ start, end: start + span, used, samples: climb(rnd, start, start + span, used, stop) });
          }
        }
      } else {
        const used = Math.round(46 + rnd() * 44);
        instances.push({
          start: end - 2 * span,
          end: end - span,
          used,
          samples: climb(rnd, end - 2 * span, end - span, used, stop),
        });
      }
      const used = q.gauge.used_percent;
      instances.push({ start: end - span, end, used, samples: climb(rnd, end - span, end, used, stop, used > 80) });
      series.push({
        key: `${provider}|${account}|${q.id}`,
        provider,
        account,
        account_label,
        window: q.id,
        label: q.label,
        group: q.group,
        window_minutes: q.gauge.window_minutes,
        instances: instances.map((i) => ({
          ...i,
          first_seen: i.samples[0].at,
          last_seen: i.samples[i.samples.length - 1].at,
        })),
      });
    };
    const usage = snapshot();
    usage.codex.quotas.forEach((q, i) => add("codex", "", "Codex", q, 101 + i));
    usage.claude.accounts.forEach((a, k) =>
      a.quotas.forEach((q, i) => add("claude", a.id, a.label, q, 211 + k * 17 + i))
    );
    return series;
  }
  let record = scene === "first-run" ? [] : buildSeries();

  // What `recent_in` in windows_history.rs works out from the same samples.
  function recentBurn(minutes) {
    const out = {};
    for (const s of record) {
      const samples = s.instances[s.instances.length - 1].samples;
      const last = samples[samples.length - 1];
      const from = last.at - minutes * MIN;
      const before = [...samples].reverse().find((x) => x.at <= from) || samples[0];
      const covered = last.at - before.at;
      out[s.key] = {
        spent: Math.max(0, last.used - before.used),
        covered_seconds: covered,
        matched: covered > 0 && covered <= minutes * MIN * 2,
      };
    }
    return out;
  }

  // ---------- settings, kept for as long as the page is open ----------
  const firstRun = scene === "first-run";
  let notifications = {
    codex: !firstRun,
    claude: !firstRun,
    codex_resets: !firstRun,
    claude_resets: false,
    warn_levels: [75, 90, 95],
    used_up: true,
    forecast: true,
    quiet_hours: !firstRun,
    quiet_start: 22 * 60,
    quiet_end: 8 * 60,
  };
  let widget = {
    enabled: !firstRun,
    tray_gap: 10,
    width: 114,
    show_pace: true,
    show_weekly: true,
    show_figures: true,
    show_recent: false,
    recent_minutes: 60,
    account_rows: {},
    monitor: "DISPLAY1",
  };
  let visibility = { panel_hidden: [], widget_hidden: [] };
  let tray = { icon: "tightest" };
  let startOnLogin = !firstRun;
  let updates = {
    status: { kind: "up_to_date" },
    current_version: "0.0.0-demo",
    current_channel: "stable",
    channel: "stable",
    settings: { check_automatically: true, install_automatically: false },
    last_checked_at: opened - 35 * MIN,
  };

  const listeners = new Map();
  const emit = (name, payload) =>
    (listeners.get(name) || []).forEach((handler) => handler({ event: name, payload }));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const refuse = (message) => Promise.reject(message);

  let latest = null;
  const widgetChanged = () => {
    emit("widget-settings", widget);
    return widget;
  };

  const commands = {
    // ---- numbers ----
    async get_usage() {
      await wait(params.has("bare") ? 30 : 650);
      if (scene === "failing" && latest) return refuse("The demo is set to fail.");
      latest = snapshot();
      return latest;
    },
    get_cached_usage: () => latest,
    get_window_history: () => ({
      series: record,
      recording_since: record.length ? opened - 14 * DAY : null,
    }),
    get_recent_burn: ({ minutes }) => recentBurn(minutes),
    clear_window_history: () => {
      record = [];
    },
    clear_history_cache: () => wait(300),

    // ---- the window ----
    fit_window_height: ({ height }) =>
      sizeTo(window.__DEMO__.width, Math.min(760, Math.max(300, Math.round(height)))),
    set_panel_expanded: ({ expanded }) => sizeTo(expanded ? 940 : 380, 580),
    glass_enabled: () => params.has("glass"),
    open_panel: () => {},
    hide_panel: () => {},

    // ---- alerts ----
    get_notification_settings: () => notifications,
    set_notification_enabled: ({ provider, enabled }) =>
      (notifications = { ...notifications, [provider]: enabled }),
    set_notification_options: ({ options }) => (notifications = { ...notifications, ...options }),

    // ---- accounts ----
    set_claude_account_label: ({ id, label }) => {
      if (label.trim()) labels[id] = label.trim();
      else delete labels[id];
    },
    add_claude_directory: async ({ path }) => {
      await wait(150);
      const dir = path.trim().split(/[\\/]/).pop();
      if (!dir) return refuse("Enter a folder path.");
      added.push({ label: dir, dir, session: [3, 4 * HOUR + 50 * MIN], weekly: [11, 6 * DAY] });
      return null;
    },
    remove_claude_directory: ({ id }) => {
      removed.add(id);
    },
    get_account_visibility: () => visibility,
    set_account_hidden: ({ surface, id, hidden }) => {
      const key = `${surface}_hidden`;
      const rest = visibility[key].filter((x) => x !== id);
      visibility = { ...visibility, [key]: hidden ? [...rest, id] : rest };
      emit("account-visibility", visibility);
      return visibility;
    },

    // ---- resets ----
    consume_codex_reset: async () => {
      await wait(700);
      usedResets.add("codex");
      if (spec.codex) spec.codex.session = [0, 5 * HOUR];
    },
    consume_claude_reset: async ({ accountId }) => {
      await wait(700);
      usedResets.add(accountId);
      return "reset";
    },

    // ---- widget ----
    get_widget_settings: () => widget,
    get_widget_placement: () => "ok",
    get_widget_edges: () => ({ left: false, right: false }),
    list_widget_monitors: () => [
      { name: "DISPLAY1", label: "Display 1 (primary)", primary: true, usable: true, selected: widget.monitor === "DISPLAY1" },
      { name: "DISPLAY2", label: "Display 2", primary: false, usable: true, selected: widget.monitor === "DISPLAY2" },
    ],
    set_widget_monitor: ({ name }) => {
      widget = { ...widget, monitor: name };
      return widgetChanged();
    },
    set_widget_enabled: ({ enabled }) => {
      widget = { ...widget, enabled };
      widgetChanged();
    },
    set_widget_option: ({ name, value }) => {
      widget = { ...widget, [name]: value };
      widgetChanged();
    },
    set_widget_width: ({ width, gap }) => {
      widget = { ...widget, width: Math.min(420, Math.max(72, width)), tray_gap: gap ?? widget.tray_gap };
      widgetChanged();
    },
    set_widget_gap: ({ gap }) => {
      widget = { ...widget, tray_gap: gap };
    },
    set_widget_account_row: ({ id, row }) => {
      const account_rows = { ...widget.account_rows };
      if (row) account_rows[id] = row;
      else delete account_rows[id];
      widget = { ...widget, account_rows };
      return widgetChanged();
    },
    set_recent_minutes: ({ minutes }) => {
      widget = { ...widget, recent_minutes: minutes };
      widgetChanged();
    },
    reset_widget_position: () => {
      widget = { ...widget, tray_gap: 10, width: 114 };
      widgetChanged();
    },

    // ---- app ----
    get_tray_settings: () => tray,
    set_tray_icon_mode: ({ mode }) => (tray = { icon: mode }),
    get_start_on_login: () => startOnLogin,
    set_start_on_login: ({ enabled }) => (startOnLogin = enabled),
    get_update_state: () => updates,
    set_update_setting: ({ key, enabled }) => {
      updates = { ...updates, settings: { ...updates.settings, [key]: enabled } };
      return updates.settings;
    },
    set_update_channel: ({ channel }) => (updates = { ...updates, channel }),
    check_for_updates_now: async () => {
      updates = { ...updates, status: { kind: "checking" } };
      emit("update-state", updates);
      await wait(900);
      updates = { ...updates, status: { kind: "up_to_date" }, last_checked_at: now() };
      emit("update-state", updates);
    },
    install_update: () => refuse("There is nothing to install in the demo."),
    "plugin:opener|open_url": ({ url }) => {
      window.open(url, "_blank", "noopener");
    },
  };

  // Calls made, newest last, for checking what a screen costs.
  const calls = [];
  window.__DEMO__ = { calls, emit, scene, height: 0, width: 380 };

  window.__TAURI__ = {
    core: {
      invoke: async (command, args = {}) => {
        calls.push(command);
        const handler = commands[command];
        if (!handler) throw `the demo has no "${command}" command`;
        // Cloned, as crossing the real bridge would, so the page can't end up
        // sharing an object with the settings kept here.
        const result = await handler(args);
        return result === undefined ? null : structuredClone(result);
      },
    },
    event: {
      listen: async (name, handler) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(handler);
        return () => listeners.get(name).delete(handler);
      },
    },
  };

  // ---------- the window it would be in ----------
  function sizeTo(width, height) {
    Object.assign(window.__DEMO__, { width, height });
    document.documentElement.style.setProperty("--demo-w", `${width}px`);
    document.documentElement.style.setProperty("--demo-h", `${height}px`);
  }

  if (bare) return;
  const style = document.createElement("style");
  style.textContent = `
    html { min-height: 100%; background:
      radial-gradient(60% 80% at 18% 12%, #35506b 0, transparent 70%),
      radial-gradient(55% 75% at 88% 24%, #5b4a72 0, transparent 70%),
      linear-gradient(160deg, #1c2836, #10151e); }
    @media (prefers-color-scheme: light) {
      html { background:
        radial-gradient(60% 80% at 18% 12%, #bcd6ee 0, transparent 70%),
        radial-gradient(55% 75% at 88% 24%, #e3cfe6 0, transparent 70%),
        linear-gradient(160deg, #dfe8f1, #c9d4e0); }
    }
    body:has(> #app) { min-height: 100vh; display: grid; place-items: center; }
    #app.panel { width: var(--demo-w, 380px); height: var(--demo-h, 560px); max-height: 96vh; }
    body:has(> #widget) { height: 48px; width: 114px; position: fixed; right: 220px; bottom: 0; }
  `;
  document.documentElement.append(style);
})();
