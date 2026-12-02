/**
 * Best Health global scheduler.
 *
 * Runs one global tick every N seconds (default 10s). Each tick probes up to
 * `probeN` models (default 2) round-robin across ALL models that belong to at
 * least one combo with mode === "best-health". Models shared between multiple
 * Best Health combos are probed once per tick and the result is shared.
 *
 * Model 0% health keeps getting probed (no backoff) so recovery is detected.
 * Models NOT in any Best Health combo are never probed.
 */
import { getCombos } from "../db/repos/combosRepo.js";
import { probeModel } from "./healthProbe.js";
import { record, getOrderedModels, getAll, getWindowSize } from "./healthMonitor.js";
import { loadFromDisk, saveToDisk, startPersist, stopAndFlush } from "./healthRepo.js";
import { getConfig, setConfig, applySettingsConfig } from "./healthConfig.js";

let intervalHandle = null;
let started = false;
let tickCounter = 0;
let pointer = 0; // global round-robin pointer across the deduped model list
let isProbing = false; // concurrency lock: a probe cycle must NEVER overlap another
let activeIntervalMs = null; // currently scheduled timer interval (for live re-apply)

/**
 * Resolve provider base URL for a model key "providerAlias:modelId".
 * Best-effort: try registry connections; fall back to empty string (probe will
 * then use the model's default endpoint via handleSingleModel-style resolution).
 */
async function resolveBaseURL(providerAlias) {
  try {
    const { getProviderConnections } = await import("../db/repos/connectionsRepo.js");
    const conns = await getProviderConnections({ provider: providerAlias, isActive: true });
    if (conns && conns.length > 0) {
      const c = conns[0];
      if (c.baseURL) return c.baseURL;
      if (c.apiBase) return c.apiBase;
    }
  } catch { /* fall through */ }
  return "";
}

/**
 * Build probe URL for a model key.
 */
async function probeUrlForKey(key) {
  const [providerAlias, ...rest] = key.split(":");
  const model = rest.join(":");
  const base = await resolveBaseURL(providerAlias);
  const basePart = base ? base.replace(/\/+$/, "") : "";
  return `${basePart}/chat/completions`;
}

/**
 * One scheduler probe cycle.
 *
 * Guarded by isProbing so overlapping cycles are skipped (never stacked): if the
 * previous cycle's network probes are still in flight when the timer fires, this
 * invocation returns immediately instead of piling up work.
 */
export async function tick() {
  if (isProbing) {
    console.log("[HealthScheduler] previous probe cycle still running — skipping tick");
    return;
  }
  isProbing = true;
  try {
    await syncConfigFromSettings();
    await runProbeCycle();
    maybeRearmInterval();
  } catch (e) {
    // Catch-all so no probe error can escape as an unhandled rejection.
    console.error("[HealthScheduler] probe cycle error:", e && e.message ? e.message : e);
  } finally {
    isProbing = false;
  }
}

/**
 * Read interval/timeout from the Settings page (DB) and re-arm the timer if the
 * cadence changed. Called once per tick so edits on the Settings page are picked
 * up on the next cycle without a restart. Never throws (applySettingsConfig is
 * defensive and returns current config on DB failure).
 */
async function syncConfigFromSettings() {
  await applySettingsConfig();
}

/**
 * Re-arm the scheduler timer if the interval from Settings changed. Called at the
 * very end of a tick so the new cadence takes effect from the next cycle onward.
 */
function maybeRearmInterval() {
  const cfg = getConfig();
  if (activeIntervalMs !== null && cfg.intervalMs !== activeIntervalMs) {
    activeIntervalMs = cfg.intervalMs;
    if (intervalHandle) clearInterval(intervalHandle);
    intervalHandle = setInterval(() => { tick(); }, activeIntervalMs);
    intervalHandle.unref ? intervalHandle.unref() : null;
    console.log("[HealthScheduler] interval updated from Settings:", activeIntervalMs, "ms");
  }
}

async function runProbeCycle() {
  const cfg = getConfig();
  const allCombos = (await getCombos()) || [];
  const bhCombos = allCombos.filter((c) => c.mode === "best-health" && Array.isArray(c.models) && c.models.length > 0);

  // Collect unique model keys across ALL Best Health combos (dedupe) so shared
  // models are probed once and the result is shared. Models not in any
  // Best Health combo are never probed.
  const seen = new Set();
  const keys = [];
  for (const combo of bhCombos) {
    for (const m of combo.models) {
      const key = comboKeyForModel(m);
      if (!seen.has(key)) {
        seen.add(key);
        keys.push({ key, model: m, comboName: combo.name });
      }
    }
  }
  if (keys.length === 0) return;

  // Round-robin pick N unique models evenly, NOT following combo list order.
  const n = Math.min(cfg.probeN, keys.length);
  const picked = [];
  for (let i = 0; i < n; i++) {
    const idx = (pointer + i) % keys.length;
    picked.push(keys[idx]);
  }
  pointer = (pointer + n) % keys.length;

  // Probe picked models concurrently. Every error (network / timeout / 4xx / 5xx)
  // is captured inside probeModel's try/catch and returned as a result object,
  // so Promise.all never rejects with an unhandled rejection.
  const results = await Promise.all(picked.map(async ({ key, model }) => {
    try {
      const url = await probeUrlForKey(key);
      if (!url || !/^https?:\/\//.test(url)) {
        // No resolvable endpoint — record as unhealthy rather than throwing.
        return { key, ok: false, status: null, error: "no resolvable endpoint URL", ms: 0 };
      }
      const r = await probeModel({
        url,
        opts: { timeoutMs: cfg.probeTimeoutMs, prompt: cfg.probePrompt },
      });
      return { key, ...r };
    } catch (e) {
      // Defensive: probeModel already catches, but guard the URL resolution too.
      return {
        key,
        ok: false,
        status: null,
        error: e && e.message ? e.message : String(e),
        ms: 0,
      };
    }
  }));

  // Record results (incl. latency + error) into the health monitor, per key.
  for (const r of results) {
    try {
      record(r.key, r.ok, { latencyMs: r.ms, error: r.error || null });
    } catch (e) {
      console.error("[HealthScheduler] record failed:", e && e.message ? e.message : e);
    }
  }

  tickCounter += 1;
  if (tickCounter % cfg.persistEveryTicks === 0) {
    await saveToDisk().catch(() => { });
  }
}

/**
 * Map a model string "provider/model" or bare id to a health key.
 * For bare combo member ids we default provider alias from the string prefix if present.
 */
function comboKeyForModel(modelStr) {
  if (typeof modelStr !== "string") return String(modelStr);
  const slash = modelStr.indexOf("/");
  if (slash > 0) {
    return `${modelStr.slice(0, slash)}:${modelStr.slice(slash + 1)}`;
  }
  // bare id — use as-is; provider unknown, keyed by the id itself
  return `local:${modelStr}`;
}

/**
 * Start the scheduler (idempotent via globalThis guard).
 */
export function start() {
  if (started) return;
  // Config now comes from the Settings page (DB). Start with defaults and let the
  // first tick apply the DB values via applySettingsConfig(); the timer is re-armed
  // then if the operator-set interval differs from the default.
  const cfg = getConfig();
  activeIntervalMs = cfg.intervalMs;
  loadFromDisk();
  startPersist(cfg.persistEveryTicks);

  intervalHandle = setInterval(() => {
    // tick() is guarded by isProbing and swallows its own errors, so the timer
    // never accumulates overlapping cycles or emits unhandled rejections.
    tick();
  }, cfg.intervalMs);
  intervalHandle.unref ? intervalHandle.unref() : null;
  started = true;
  console.log("[HealthScheduler] Best Health monitor started (interval", cfg.intervalMs, "ms, N=", cfg.probeN, ")");
  // Best-effort: pull interval/timeout from Settings immediately so the very first
  // cycle uses the operator values (tick also re-applies on every cycle).
  applySettingsConfig().then((c) => {
    maybeRearmInterval();
    console.log("[HealthScheduler] config applied from Settings (interval", c.intervalMs, "ms, timeout", c.probeTimeoutMs, "ms)");
  }).catch(() => { /* keep defaults */ });
}

/**
 * Stop the scheduler and flush persist.
 */
export async function stop() {
  if (!started) return;
  if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
  await stopAndFlush();
  started = false;
  console.log("[HealthScheduler] Best Health monitor stopped");
}

/**
 * Expose current health snapshot (for admin API).
 */
export function state() {
  return {
    started,
    probing: isProbing, // true while a probe cycle is in flight
    config: getConfig(),
    scores: getAll(),
    windowSize: getWindowSize(),
  };
}

export { record, getOrderedModels, setConfig, getConfig, applySettingsConfig };
