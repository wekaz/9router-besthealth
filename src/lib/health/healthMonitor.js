/**
 * Best Health model-scoring service.
 *
 * Maintains a per-model sliding window (default 30) of probe booleans and
 * derives a 0-100 health score. Health is GLOBAL per model key
 * (providerAlias:modelId) — shared by every Best Health combo that references
 * the same model.
 */
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../dataDir.js";
import { getConfig } from "./healthConfig.js";

const FILE_NAME = "healthScores.json";

/**
 * Status derived from a model's rolling metrics.
 *   healthy   — success rate >= 0.8
 *   degraded  — success rate between 0.5 and 0.8
 *   unhealthy — success rate <= 0.5, or the last probe failed outright
 */
export const STATUS = { HEALTHY: "healthy", DEGRADED: "degraded", UNHEALTHY: "unhealthy" };

// Exponential moving average smoothing factor for latency (ms). Higher reacts
// faster to latency spikes; 0.3 is a good middle ground for 60s probe cadence.
const LATENCY_EMA_ALPHA = 0.3;

// Success-rate thresholds used to derive status.
const HEALTHY_THRESHOLD = 0.8;
const DEGRADED_THRESHOLD = 0.5;

let scores = new Map(); // key -> entry (see emptyEntry)
let dirty = false;
let persistTimer = null;
let pendingWrite = false;

function windowSize() {
  try { return getConfig().windowSize || 30; } catch { return 30; }
}

function healthFilePath() {
  return path.join(getDataDir(), FILE_NAME);
}

function emptyEntry(key) {
  return {
    key,
    window: [],            // rolling booleans of probe outcomes
    latencies: [],         // rolling latency samples (ms) — kept for legacy compat
    latencyHistory: [],    // tick-aligned latency (ms) for the graph; null = failed probe
    tickCount: 0,          // probes recorded in current window
    score: 100,            // 0-100 health score (neutral until first probe)
    latencyMs: null,       // EMA of latency in ms (null = no data yet)
    successRate: null,     // 0-1 over the rolling window (null = no data yet)
    status: "unknown",     // healthy | degraded | unhealthy | unknown
    lastOk: null,          // boolean outcome of the most recent probe
    lastCheckedAt: null,   // epoch ms of the most recent probe
    lastError: null,       // last error message, cleared on success
    lastUpdate: Date.now(),
  };
}

/** Derive a status label from a success rate and the last probe outcome. */
function deriveStatus(successRate, lastOk, hasData) {
  if (!hasData) return "unknown";
  // A failed last probe with thin data leans unhealthy so routing avoids it.
  if (lastOk === false && (successRate == null || successRate <= DEGRADED_THRESHOLD)) {
    return STATUS.UNHEALTHY;
  }
  if (successRate == null) return "unknown";
  if (successRate >= HEALTHY_THRESHOLD) return STATUS.HEALTHY;
  if (successRate > DEGRADED_THRESHOLD) return STATUS.DEGRADED;
  return STATUS.UNHEALTHY;
}

function recompute(entry) {
  const size = windowSize();
  if (entry.window.length > size) entry.window = entry.window.slice(-size);
  if (entry.latencies.length > size) entry.latencies = entry.latencies.slice(-size);
  if (entry.latencyHistory.length > size) entry.latencyHistory = entry.latencyHistory.slice(-size);

  const hits = entry.window.filter(Boolean).length;
  entry.tickCount = entry.window.length;
  entry.score = entry.tickCount === 0 ? 100 : Math.round((hits / entry.tickCount) * 100);
  entry.successRate = entry.tickCount === 0 ? null : hits / entry.tickCount;
  entry.status = deriveStatus(entry.successRate, entry.lastOk, entry.tickCount > 0);
  entry.lastUpdate = Date.now();
  dirty = true;
}

export function getWindowSize() {
  return windowSize();
}

/**
 * Record a probe result for a model key.
 * @param {string} key
 * @param {boolean} success
 * @param {object} [meta] { latencyMs, error }
 * @returns {object} updated entry (copy)
 */
export function record(key, success, meta = {}) {
  let entry = scores.get(key);
  if (!entry) {
    entry = emptyEntry(key);
    scores.set(key, entry);
  }
  const ok = !!success;
  entry.window.push(ok);
  if (entry.window.length > windowSize()) entry.window.shift();

  // Latency EMA: blend the new sample into the running average. A single bad
  // sample moves the average but never dominates it.
  const lat = Number(meta.latencyMs);
  if (Number.isFinite(lat) && lat >= 0) {
    entry.latencies.push(lat);
    if (entry.latencies.length > windowSize()) entry.latencies.shift();
    entry.latencyMs = entry.latencyMs == null
      ? Math.round(lat)
      : Math.round(entry.latencyMs * (1 - LATENCY_EMA_ALPHA) + lat * LATENCY_EMA_ALPHA);
  }
  // Tick-aligned latency history: one slot per recorded probe so the UI graph can
  // plot each tick in order. Successful probes carry their ms latency; failed
  // probes are stored as null so the graph renders them as separate red markers
  // instead of inventing a fake value.
  entry.latencyHistory.push(ok && Number.isFinite(lat) && lat >= 0 ? Math.round(lat) : null);
  if (entry.latencyHistory.length > windowSize()) entry.latencyHistory.shift();

  entry.lastOk = ok;
  entry.lastCheckedAt = Date.now();
  entry.lastError = ok ? null : (meta.error || "probe failed") ;
  recompute(entry);
  return { ...entry };
}

/**
 * Get current health entry for a key (or null).
 */
export function get(key) {
  const entry = scores.get(key);
  return entry ? { ...entry } : null;
}

/**
 * Get all current health entries (copies).
 */
export function getAll() {
  const out = {};
  for (const [k, v] of scores) out[k] = { ...v };
  return out;
}

/**
 * Convert a model string ("provider/model" or bare id) to a health key
 * ("provider:model" or "local:<id>").
 */
function modelToKey(modelStr) {
  if (typeof modelStr !== "string") return String(modelStr);
  const slash = modelStr.indexOf("/");
  if (slash > 0) {
    return `${modelStr.slice(0, slash)}:${modelStr.slice(slash + 1)}`;
  }
  return `local:${modelStr}`;
}

/**
 * Order a combo's models by best health for routing.
 *
 * Ranking rules:
 *   1. Models with probe data rank above models with no data yet.
 *   2. Among models with data: healthier (higher score) first, then lower
 *      latency (healthy + fastest = best). Unknown latency ties break by score.
 *   3. Models with no data keep the combo's original relative order.
 *
 * SAFE FALLBACK (critical): this function NEVER returns an empty array. If
 * scoring yields nothing usable (all unhealthy, all timed out, or no probe data
 * yet — e.g. right after startup), the ORIGINAL model list in its default combo
 * order is returned so the request still gets processed instead of dropping to
 * zero candidates.
 *
 * @param {string} comboName - combo name (unused for scoring, kept for logs)
 * @param {Array<string>} models - combo member model strings
 * @returns {Array<string>} ordered models; always same length as input
 */
export function getOrderedModels(comboName, models) {
  // Fallback first: nothing to order, or nothing valid to order.
  if (!Array.isArray(models) || models.length === 0) return Array.isArray(models) ? models : [];

  const size = windowSize();
  const ranked = models.map((m, index) => {
    const key = modelToKey(m);
    const entry = scores.get(key);
    const hasData = !!(entry && entry.tickCount > 0);
    const ready = hasData && entry.tickCount >= size;
    return {
      model: m,
      index,
      score: hasData ? entry.score : null,
      // Lower latency is better; normalize to a sortable number (Infinity when unknown).
      latencyMs: hasData && Number.isFinite(entry.latencyMs) && entry.latencyMs != null
        ? entry.latencyMs
        : Infinity,
      hasData,
      ready,
    };
  });

  const anyData = ranked.some((r) => r.hasData);
  // SAFE FALLBACK: no probe data at all (fresh startup / probes never ran) →
  // return the untouched default order. Never hand back an empty list.
  if (!anyData) return models.slice();

  const withData = ranked.filter((r) => r.hasData).sort((a, b) => {
    // Healthy (ready) models first...
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    // ...then higher score (healthier)...
    if (a.score !== b.score) return b.score - a.score;
    // ...then lower latency (faster)...
    if (a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
    // ...then original combo order for full determinism.
    return a.index - b.index;
  });
  const withoutData = ranked.filter((r) => !r.hasData).sort((a, b) => a.index - b.index);

  const ordered = [...withData, ...withoutData].map((r) => r.model);

  // Final guard: if anything above produced fewer models than we started with
  // (defensive — should be impossible), fall back to the default order.
  if (ordered.length !== models.length) return models.slice();
  return ordered;
}

/**
 * Replace the whole store (used at boot to load persisted data).
 * @param {Object} data { version, updatedAt, scores: { key: entry } }
 */
export function load(data) {
  scores = new Map();
  if (!data || !data.scores) return;
  const size = windowSize();
  for (const [k, v] of Object.entries(data.scores || {})) {
    scores.set(k, {
      ...emptyEntry(k),
      window: Array.isArray(v.window) ? v.window.slice(-size) : [],
      latencies: Array.isArray(v.latencies) ? v.latencies.slice(-size) : [],
      latencyHistory: Array.isArray(v.latencyHistory) ? v.latencyHistory.slice(-size) : [],
      tickCount: Number(v.tickCount) || 0,
      score: Number(v.score) || 100,
      latencyMs: v.latencyMs == null ? null : Number(v.latencyMs),
      successRate: v.successRate == null ? null : Number(v.successRate),
      status: typeof v.status === "string" ? v.status : "unknown",
      lastCheckedAt: v.lastCheckedAt == null ? null : Number(v.lastCheckedAt),
      lastError: typeof v.lastError === "string" ? v.lastError : null,
      lastUpdate: Number(v.lastUpdate) || Date.now(),
    });
  }
  dirty = false;
}

/**
 * Snapshot current store for persistence.
 */
export function snapshot() {
  const scoresObj = {};
  for (const [k, v] of scores) scoresObj[k] = { ...v };
  return { version: 1, updatedAt: Date.now(), scores: scoresObj };
}

/**
 * Flush dirty store to disk (atomic write).
 */
export async function persist() {
  if (!dirty || pendingWrite) return;
  pendingWrite = true;
  try {
    const file = healthFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(snapshot(), null, 2));
    fs.renameSync(tmp, file);
    dirty = false;
  } catch (e) {
    console.error("[HealthMonitor] persist failed:", e && e.message ? e.message : e);
  } finally {
    pendingWrite = false;
  }
}

/**
 * Start periodic persistence (every persistEveryTicks ticks).
 * Caller is responsible for invoking healthMonitor.persist() on schedule.
 */
export function schedulePersist(everyTicks = 10) {
  if (persistTimer) clearInterval(persistTimer);
  let ticks = 0;
  persistTimer = setInterval(() => {
    ticks += 1;
    if (ticks >= everyTicks) {
      ticks = 0;
      persist().catch(() => { });
    }
  }, 1000);
  persistTimer.unref ? persistTimer.unref() : null;
}

export function stopPersist() {
  if (persistTimer) { clearInterval(persistTimer); persistTimer = null; }
}

export async function shutdown() {
  stopPersist();
  await persist();
}
