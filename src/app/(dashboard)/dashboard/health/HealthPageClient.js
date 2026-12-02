"use client";

import { useCallback, useEffect, useState } from "react";
import { Card } from "@/shared/components";
import LatencyLineGraph from "./components/LatencyLineGraph";

/**
 * Health Check page — Best Health monitor per model.
 *
 * For every model in a Best Health combo this renders:
 *   • a status badge + health score + success rate + avg latency (numbers),
 *   • the window tick strip (one bar per probe — success/fail),
 *   • a readable LINE GRAPH of per-probe latency (LatencyLineGraph).
 *
 * Read-only: it never touches routing. Polls /api/health/monitored for live data.
 */

const STATUS_META = {
  healthy: { label: "Sehat", var: "--color-success" },
  degraded: { label: "Menurun", var: "--color-warning" },
  unhealthy: { label: "Tidak Sehat", var: "--color-danger" },
  unknown: { label: "Belum diketahui", var: "--color-text-muted" },
};

function StatusPill({ status }) {
  const meta = STATUS_META[status] || STATUS_META.unknown;
  // Semantic vars flip automatically between dark/light, so one set of rules covers
  // both themes without per-theme overrides.
  const style = {
    color: `var(${meta.var})`,
    backgroundColor: `color-mix(in srgb, var(${meta.var}) 12%, transparent)`,
    borderColor: `color-mix(in srgb, var(${meta.var}) 35%, transparent)`,
  };
  return (
    <span
      className="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold"
      style={style}
    >
      {meta.label}
    </span>
  );
}

function fmtMs(n) {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 10000) return `${Math.round(n / 1000)}s`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.round(n)}ms`;
}

function fmtPct(rate) {
  if (rate == null) return "—";
  return `${Math.round(rate * 100)}%`;
}

/** Window tick strip: one bar per probe tick (success = brand, fail = red, pending = faint). */
function WindowStrip({ history, windowSize }) {
  const slots = Math.max(windowSize, history.length);
  const cells = [];
  for (let i = 0; i < slots; i += 1) {
    const v = history[i];
    let cls = "bg-border-subtle";
    let title = `tick ${i + 1}: belum diprobe`;
    if (v === true || typeof v === "number") {
      cls = "bg-brand-500";
      title = `tick ${i + 1}: sukses`;
    } else if (v === null) {
      cls = "bg-red-500";
      title = `tick ${i + 1}: gagal`;
    }
    cells.push(<div key={i} className={`h-4 flex-1 rounded-sm ${cls}`} title={title} />);
  }
  return (
    <div>
      <div className="flex items-center justify-between text-[11px] text-text-muted mb-1">
        <span>
          Window status ({history.filter((v) => v != null).length}/{windowSize} tick)
        </span>
      </div>
      <div className="flex gap-[2px]" aria-label="Window status tick">
        {cells}
      </div>
    </div>
  );
}

function Metric({ label, value, tone }) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-text-muted">{label}</p>
      <p className={`text-lg font-semibold ${tone || "text-text-main"}`}>{value}</p>
    </div>
  );
}

function ModelCard({ model }) {
  const meta = STATUS_META[model.status] || STATUS_META.unknown;
  // Window strip consumes latencyHistory directly:
  //   undefined = belum diprobe · null = tick gagal · number = tick sukses
  const strip = model.latencyHistory || [];

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-text-main truncate" title={model.model}>
            {model.model}
          </h3>
          <p className="text-[11px] text-text-muted mt-0.5 truncate" title={model.lastError || ""}>
            {model.lastCheckedAt
              ? `Dicek ${new Date(model.lastCheckedAt).toLocaleTimeString()}`
              : "Belum diprobe"}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <StatusPill status={model.status} />
          <span
            className="text-lg font-bold"
            style={{ color: `var(${meta.var})` }}
          >
            {model.score == null ? "—" : `${model.score}`}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3 mb-4">
        <Metric label="Success" value={fmtPct(model.successRate)} />
        <Metric label="Avg Latency" value={fmtMs(model.latencyMs)} />
        <Metric label="Tick" value={`${model.tickCount ?? 0}/${model.windowSize}`} />
      </div>

      <div className="mb-4">
        <WindowStrip history={strip} windowSize={model.windowSize} />
      </div>

      <LatencyLineGraph
        history={model.latencyHistory || []}
        avg={model.latencyMs}
        windowSize={model.windowSize}
        height={80}
      />
    </Card>
  );
}

function SkeletonCard() {
  return (
    <Card className="p-4">
      <div className="h-4 w-1/3 rounded bg-surface-2 animate-pulse mb-3" />
      <div className="grid grid-cols-3 gap-3 mb-4">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-8 rounded bg-surface-2 animate-pulse" />
        ))}
      </div>
      <div className="h-20 rounded bg-surface-2 animate-pulse" />
    </Card>
  );
}

export default function HealthPageClient() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/health/monitored", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setData(json);
      setError(null);
    } catch (e) {
      setError(e && e.message ? e.message : "Gagal memuat data health");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 10000);
    return () => clearInterval(id);
  }, [refresh]);

  const models = data?.models || [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-text-main">Health Check</h1>
          <p className="text-sm text-text-muted">
            Best Health monitor — {data ? `${data.modelCount} model dipantau` : "memuat…"}
            {data?.windowSize ? ` · window ${data.windowSize} tick` : ""}
          </p>
        </div>
        <span className="text-[11px] text-text-muted inline-flex items-center gap-1">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-success animate-pulse" />
          Live
        </span>
      </div>

      {error && (
        <Card className="p-4">
          <p className="text-sm text-danger">Gagal memuat data health: {error}</p>
        </Card>
      )}

      {loading ? (
        <div className="grid gap-4 md:grid-cols-2">
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : models.length === 0 ? (
        <Card className="p-8 text-center">
          <p className="text-sm text-text-muted">
            Belum ada model Best Health yang dipantau. Tambahkan combo dengan mode
            &ldquo;Best Health&rdquo; untuk mulai memantau latency.
          </p>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {models.map((m) => (
            <ModelCard key={m.key} model={m} />
          ))}
        </div>
      )}
    </div>
  );
}
