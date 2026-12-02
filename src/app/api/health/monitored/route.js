import { NextResponse } from "next/server";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { state as healthState } from "@/lib/health/healthScheduler.js";
import { getWindowSize } from "@/lib/health/healthMonitor.js";

export const dynamic = "force-dynamic";

/**
 * Convert a model string ("provider/model" or bare id) to a health key
 * ("provider:model" or "local:<id>"). Mirrors healthMonitor.modelToKey.
 */
function modelToKey(modelStr) {
  if (typeof modelStr !== "string") return String(modelStr);
  const slash = modelStr.indexOf("/");
  if (slash > 0) return `${modelStr.slice(0, slash)}:${modelStr.slice(slash + 1)}`;
  return `local:${modelStr}`;
}

/**
 * GET /api/health/monitored
 *
 * Per-model Best Health data for the health page, one entry per unique model
 * that belongs to at least one Best Health combo. Includes the tick-aligned
 * `latencyHistory` (ms per probe, null = failed probe) used by the latency line
 * graph, plus window metadata so the graph can size its X axis.
 *
 * Does NOT touch routing — read-only snapshot.
 */
export async function GET() {
  try {
    const st = healthState();
    const windowSize = getWindowSize();
    const combos = await getCombos();
    const scores = st.scores || {};

    // Unique models across every Best Health combo, in first-seen order.
    const seen = new Set();
    const monitored = [];
    for (const combo of combos) {
      if (combo.mode !== "best-health") continue;
      for (const modelStr of combo.models || []) {
        const key = modelToKey(modelStr);
        if (seen.has(key)) continue;
        seen.add(key);
        const s = scores[key] || null;
        const latencyHistory = Array.isArray(s?.latencyHistory)
          ? s.latencyHistory.slice(-windowSize)
          : [];
        monitored.push({
          key,
          model: modelStr,
          score: s ? s.score : null,
          status: s ? s.status : "unknown",
          latencyMs: s ? s.latencyMs : null,
          successRate: s ? s.successRate : null,
          tickCount: s ? s.tickCount : 0,
          lastCheckedAt: s ? s.lastCheckedAt : null,
          lastError: s ? s.lastError : null,
          latencyHistory,
          windowSize,
        });
      }
    }

    return NextResponse.json({
      windowSize,
      tickCount: monitored.reduce((m, x) => Math.max(m, x.tickCount), 0),
      modelCount: monitored.length,
      started: st.started,
      probing: st.probing ?? false,
      models: monitored,
    });
  } catch (error) {
    console.error("[API] Failed to get monitored health:", error);
    return NextResponse.json({ error: "Failed to fetch monitored health" }, { status: 500 });
  }
}
