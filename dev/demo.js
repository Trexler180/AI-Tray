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
//   many       five accounts, which switches on the compact Overview
//   offline    live endpoints unreachable, old numbers from logs
//   empty      neither CLI installed
//   first-run  the setup card, with everything off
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
    many: {
      codex: { plan: "pro", session: [64, 2 * HOUR + 2 * MIN], weekly: [52, 2 * DAY + 20 * HOUR] },
      claude: [
        { label: "Max", session: [83, 1 * HOUR + 4 * MIN], weekly: [61, 2 * DAY + 6 * HOUR] },
        { label: "Team", dir: ".claude-work", session: [12, 4 * HOUR + 10 * MIN], weekly: [23, 5 * DAY + 2 * HOUR] },
        { label: "Client", dir: ".claude-client", session: [47, 3 * HOUR], weekly: [96, 1 * DAY + 1 * HOUR] },
        { label: "Research", dir: ".claude-lab", session: [5, 4 * HOUR + 44 * MIN], weekly: [8, 6 * DAY + 3 * HOUR] },
      ],
    },
  };
  SCENES["first-run"] = SCENES.calm;
  SCENES.failing = SCENES.calm;
  SCENES.offline = SCENES.busy;
  SCENES.empty = { codex: null, claude: [] };
  const spec = SCENES[scene] || SCENES.busy;
  const opened = now();
  const live = scene !== "offline";

  const gauge = ([used, left], minutes) => ({
    used_percent: used,
    window_minutes: minutes,
    resets_at: opened + left,
    resets_in: until(opened + left),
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
  const quotaHealth = () =>
    live
      ? health("live_api")
      : health("memory_cache", {
          fetched_at: now() - 11 * MIN,
          stale_age_seconds: 11 * MIN,
          error_kind: "offline",
          error_message: "The usage endpoint could not be reached.",
        });

  // ---------- history ----------
  const FOLDERS = ["atlas-api", "storefront", "design-tokens", "infra", "field-notes", "sandbox"];

  // Thirty days of value that look like someone's month: busy weekdays, quiet
  // weekends, the odd big day, and a today that isn't over.
  function history(seed, perDay, models, breakdown) {
    const rnd = seeded(seed);
    const daily = [];
    const today = new Date();
    const per = models.map(() => 0);
    for (let i = 29; i >= 0; i--) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const weekend = day.getDay() === 0 || day.getDay() === 6;
      let cost = perDay * (weekend ? 0.08 + rnd() * 0.35 : 0.55 + rnd() * 0.95);
      if (rnd() > 0.9) cost *= 1.7;
      if (weekend && rnd() > 0.7) cost = 0;
      if (i === 0) cost = perDay * 0.62;
      const tokens = models.reduce((sum, m, k) => {
        per[k] += cost * m.share;
        return sum + ((cost * m.share) / m.perMillion) * 1e6;
      }, 0);
      const pad = (n) => String(n).padStart(2, "0");
      daily.push({
        date: `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`,
        tokens: Math.round(tokens),
        cost,
      });
    }
    const cost_30d = daily.reduce((s, d) => s + d.cost, 0);
    const tokens_30d = daily.reduce((s, d) => s + d.tokens, 0);
    const last = daily[daily.length - 1];
    const weights = [0.38, 0.24, 0.17, 0.11, 0.07, 0.03];
    const today_weights = [0.52, 0.31, 0, 0.17, 0, 0];
    return {
      cost_today: last.cost,
      tokens_today: last.tokens,
      cost_30d,
      tokens_30d,
      daily,
      models: models
        .map((m, k) => ({
          model: m.model,
          tokens: Math.round((per[k] / m.perMillion) * 1e6),
          value: per[k],
          confidence: "high",
        }))
        .sort((a, b) => a.model.localeCompare(b.model)),
      token_breakdown: Object.fromEntries(
        Object.entries(breakdown).map(([key, share]) => [key, Math.round(tokens_30d * share)])
      ),
      projects: FOLDERS.map((name, k) => ({
        name,
        path: `D:\\code\\${name}`,
        cost_today: last.cost * today_weights[k],
        tokens_today: Math.round(last.tokens * today_weights[k]),
        cost_30d: cost_30d * weights[k],
        tokens_30d: Math.round(tokens_30d * weights[k]),
      })),
      estimate: {
        confidence: "high",
        catalog_version: "demo.1",
        pricing_reviewed_at: daily[12].date,
        pricing_stale: false,
        unknown_models: [],
      },
      history_health: health("local_logs", { files_scanned: 2, files_cached: 148 }),
    };
  }
  const NO_HISTORY = {
    cost_today: 0,
    tokens_today: 0,
    cost_30d: 0,
    tokens_30d: 0,
    daily: [],
    models: [],
    token_breakdown: { input: 0, cached_input: 0, output: 0, reasoning_output: 0, cache_creation: 0, cache_read: 0 },
    projects: [],
    estimate: { confidence: "high", catalog_version: "demo.1", pricing_reviewed_at: "", pricing_stale: false, unknown_models: [] },
    history_health: health("unavailable"),
  };

  const codexHistory = history(
    11,
    21,
    [
      { model: "gpt-6-sol", share: 0.51, perMillion: 0.34 },
      { model: "gpt-5.6-sol", share: 0.29, perMillion: 0.66 },
      { model: "gpt-5.6-terra", share: 0.16, perMillion: 0.31 },
      { model: "gpt-6-luna", share: 0.04, perMillion: 0.02 },
    ],
    { input: 0.971, cached_input: 0.862, output: 0.029, reasoning_output: 0.012, cache_creation: 0, cache_read: 0 }
  );
  const claudeHistory = history(
    29,
    44,
    [
      { model: "claude-opus-5-5", share: 0.63, perMillion: 0.58 },
      { model: "claude-sonnet-5-5", share: 0.24, perMillion: 0.31 },
      { model: "claude-fable-5-1", share: 0.1, perMillion: 1.24 },
      { model: "claude-haiku-4-5-20251001", share: 0.03, perMillion: 0.17 },
    ],
    { input: 0.008, cached_input: 0, output: 0.021, reasoning_output: 0, cache_creation: 0.052, cache_read: 0.919 }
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
      live,
      plan_type: c.plan,
      primary: quotas[0].gauge,
      secondary: quotas[1].gauge,
      quotas,
      credits: null,
      updated_at: now(),
      resets: { available: true, available_count: credits.length, credits },
      health: quotaHealth(),
      ...codexHistory,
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
                  next_expires_at: banked ? opened + 12 * DAY : null,
                  next_expires_in: banked ? until(opened + 12 * DAY) : null,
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
      live: live && accounts.length > 0,
      five_hour: first?.five_hour || null,
      seven_day: first?.seven_day || null,
      seven_day_model: first?.seven_day_model || null,
      quotas: first?.quotas || [],
      accounts,
      health: accounts.length ? quotaHealth() : health("unavailable"),
      ...(accounts.length ? claudeHistory : NO_HISTORY),
    };
  }

  const snapshot = () => ({
    codex: codexUsage(),
    claude: claudeUsage(),
    generated_at: now(),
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
      const end = q.gauge.resets_at;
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
    fit_window_height: ({ height }) => sizeTo(380, Math.min(640, Math.max(420, Math.round(height)))),
    set_panel_expanded: ({ expanded }) => (expanded ? sizeTo(940, 580) : sizeTo(380, 580)),
    glass_enabled: () => params.has("glass"),
    open_panel: () => {},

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
    window: {
      getCurrentWindow: () => ({ isVisible: async () => true, hide: async () => {} }),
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
