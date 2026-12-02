import { NextResponse } from "next/server";
import { state as healthState } from "@/lib/health/healthScheduler.js";

export const dynamic = "force-dynamic";

/**
 * GET /api/health/stats
 * Statistik probe Best Health (mirip halaman usage bawaan, tapi terpisah).
 * Tidak mencemari usage/biaya bawaan 9router.
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "all"; // kept for UI parity
    const st = healthState();
    const scoresArr = Object.values(st.scores || {}).map((s) => ({
      key: s.key,
      score: s.score,
      status: s.status || "unknown",
      latencyMs: s.latencyMs ?? null,
      successRate: s.successRate ?? null, // 0-1, null when no data yet
      tickCount: s.tickCount,
      lastCheckedAt: s.lastCheckedAt ?? null,
      lastError: s.lastError ?? null,
      lastUpdate: s.lastUpdate,
    }));
    // Quick roll-up so the UI can badge each combo at a glance.
    const summary = {
      total: scoresArr.length,
      healthy: scoresArr.filter((s) => s.status === "healthy").length,
      degraded: scoresArr.filter((s) => s.status === "degraded").length,
      unhealthy: scoresArr.filter((s) => s.status === "unhealthy").length,
      unknown: scoresArr.filter((s) => s.status === "unknown").length,
    };
    return NextResponse.json({
      period,
      started: st.started,
      probing: st.probing ?? false,
      windowSize: st.windowSize,
      config: st.config,
      modelCount: scoresArr.length,
      summary,
      scores: scoresArr,
    });
  } catch (error) {
    console.error("[API] Failed to get health stats:", error);
    return NextResponse.json({ error: "Failed to fetch health stats" }, { status: 500 });
  }
}
