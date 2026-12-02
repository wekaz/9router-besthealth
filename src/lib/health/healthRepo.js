/**
 * Persistence layer for Best Health scores.
 * Delegates in-memory store to healthMonitor; owns disk load/save.
 */
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../dataDir.js";
import { load, snapshot, persist, schedulePersist, stopPersist, shutdown } from "./healthMonitor.js";

const FILE_NAME = "healthScores.json";

export function healthFilePath() {
  return path.join(process.env.DATA_DIR || getDataDir(), FILE_NAME);
}

/**
 * Load persisted scores from disk into memory.
 */
export function loadFromDisk() {
  try {
    const file = healthFilePath();
    if (!fs.existsSync(file)) return false;
    const raw = fs.readFileSync(file, "utf8");
    const data = JSON.parse(raw);
    load(data);
    return true;
  } catch (e) {
    console.error("[HealthRepo] load failed:", e && e.message ? e.message : e);
    return false;
  }
}

/**
 * Save current scores to disk (atomic).
 */
export async function saveToDisk() {
  await persist();
}

/**
 * Start periodic persistence.
 */
export function startPersist(everyTicks = 10) {
  schedulePersist(everyTicks);
}

/**
 * Stop persistence timer and flush once.
 */
export async function stopAndFlush() {
  stopPersist();
  await persist();
}

export { snapshot, shutdown };
