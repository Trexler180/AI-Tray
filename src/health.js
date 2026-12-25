// Where a set of numbers came from, and whether that is worth mentioning.
//
// Warn-only on purpose: a healthy live source draws nothing, and an amber pill
// names the problem when data is cached, logs-only or missing. The full
// diagnostics live in Settings → Advanced.

import { esc } from "./shared.js";

function ageText(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  if (s < 60) return `${Math.round(s)} sec`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(s < 7200 ? 1 : 0)} hr`;
}

// Asked for the first time and not heard from yet, which is nobody's fault.
export const isLoading = (health) => health?.source === "loading";

export function healthTitle(health) {
  if (isLoading(health)) return "Loading";
  if (health?.source === "live_api") return "Live API";
  if (health?.source === "memory_cache")
    return `Cached API result · ${ageText(health.stale_age_seconds)} old`;
  if (health?.source === "local_logs") {
    const files = (health.files_scanned || 0) + (health.files_cached || 0);
    return `Local logs${files ? ` · ${files} files` : ""}`;
  }
  return "Data unavailable";
}

// Local logs are the expected source for cost history but a fallback for live
// quotas, so the caller says which reading counts as healthy.
export function healthOk(health, localIsNormal = false) {
  if (health?.source === "live_api") return true;
  return health?.source === "local_logs" && localIsNormal;
}

export function healthBadge(health) {
  if (healthOk(health)) return "";
  if (isLoading(health)) return `<span class="pill">loading</span>`;
  const text =
    health?.source === "memory_cache"
      ? `cached ${ageText(health.stale_age_seconds)}`
      : health?.source === "local_logs"
        ? "logs only"
        : "no data";
  const why = health?.error_message ? `\n${health.error_message}` : "";
  return `<span class="pill warn" data-tip="${esc(healthTitle(health) + why)}">${esc(text)}</span>`;
}
