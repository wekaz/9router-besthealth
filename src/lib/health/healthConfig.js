/**
 * Default configuration for Best Health combo mode.
 * Interval & timeout are sourced from the Settings page (DB) via
 * `applySettingsConfig()`; this module holds the in-memory copy and defaults.
 */
export const DEFAULT_CONFIG = {
  intervalMs: 60_000,   // probe cycle interval (ms) — spec default 60s
  probeN: 2,            // unique models probed per cycle (round-robin) — spec default 2
  probeTimeoutMs: 8_000,// per-probe timeout (ms) — default 8s, tunable in Settings
  probePrompt: "Ping",  // small prompt sent during probe
  windowSize: 30,       // sliding window size per model
  persistEveryTicks: 5, // persist to disk every N cycles
};

let config = { ...DEFAULT_CONFIG };

export function getConfig() {
  return { ...config };
}

const NUMERIC_KEYS = ["intervalMs", "probeN", "probeTimeoutMs", "windowSize", "persistEveryTicks"];

export function setConfig(partial) {
  if (!partial || typeof partial !== "object") return getConfig();
  // Only accept finite positive numbers so a stray POST can't wedge the
  // scheduler (e.g. intervalMs: 0 would otherwise busy-loop the timer).
  for (const key of NUMERIC_KEYS) {
    const v = partial[key];
    if (v === undefined) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) config[key] = Math.round(n);
  }
  if (typeof partial.probePrompt === "string" && partial.probePrompt.trim()) {
    config.probePrompt = partial.probePrompt.trim();
  }
  return getConfig();
}

/**
 * NOTE: Configuration source is the Settings page (DB), not env vars.
 * HEALTH_PROBE_INTERVAL_MS / HEALTH_PROBE_TIMEOUT_MS env overrides were removed;
 * use `applySettingsConfig()` (called each tick by the scheduler) instead.
 */

/**
 * Apply settings overrides (preferred source: Settings page / DB, NOT env).
 *
 * Reads `healthProbeIntervalMs` / `healthProbeTimeoutMs` /
 * `healthProbeConcurrency` from the settings repo
 * and applies them so the running scheduler picks up operator changes. Missing
 * or invalid values fall back to the current in-memory config. Never throws —
 * if the DB isn't reachable yet we simply keep whatever is already loaded.
 *
 * NOTE: env vars (HEALTH_PROBE_INTERVAL_MS / HEALTH_PROBE_TIMEOUT_MS) are no
 * longer a configuration source; the Settings page owns these values.
 */
export async function applySettingsConfig() {
  try {
    const { getSettings } = await import("../db/repos/settingsRepo.js");
    const s = await getSettings();
    const patch = {};
    if (s && s.healthProbeIntervalMs !== undefined) patch.intervalMs = s.healthProbeIntervalMs;
    if (s && s.healthProbeTimeoutMs !== undefined) patch.probeTimeoutMs = s.healthProbeTimeoutMs;
    // Per-cycle model count ("probeN"). Named healthProbeConcurrency in the
    // Settings store for clarity ("how many models probed per cycle").
    if (s && s.healthProbeConcurrency !== undefined) patch.probeN = s.healthProbeConcurrency;
    if (Object.keys(patch).length > 0) setConfig(patch);
  } catch (e) {
    console.error(
      "[HealthConfig] applySettingsConfig failed (keeping current config):",
      e && e.message ? e.message : e,
    );
  }
  return getConfig();
}

export function getDataDirConfig() {
  // Not used directly; kept for parity with healthRepo naming.
  return { ...DEFAULT_CONFIG };
}
