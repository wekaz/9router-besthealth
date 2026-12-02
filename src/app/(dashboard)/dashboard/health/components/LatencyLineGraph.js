"use client";

import { useLayoutEffect, useRef, useState } from "react";

/**
 * LatencyLineGraph — readable line graph of per-probe latency for one model.
 *
 * Replaces the old naked-polyline sparkline (William: "susah dibaca cara bacanya").
 * What makes it legible:
 *   • Y axis with min / mid / max numeric (ms) gridline labels so the scale is obvious.
 *   • X axis with start / middle / end tick markers for the probe window.
 *   • A dot on every successful probe + STRAIGHT lines between dots (no curves).
 *   • A soft, transparent area fill under the line to emphasize the trend shape.
 *   • The LATEST latency rendered as a prominent number at the right edge.
 *   • Failed probes drawn as separate red dots + a small legend.
 *
 * Pure inline SVG (React component) — no chart library. Width is measured from the
 * container and the SVG is rendered at real pixel size so text and dots stay crisp
 * and undistorted at any card width. Theme-aware via CSS variables (dark + light).
 *
 * Props:
 *   history    {Array<number|null>} tick-aligned latency (ms); null = failed probe
 *   avg        {number|null}        average latency (ms) shown beside the latest
 *   windowSize {number}             full window size (draws empty slots when not full)
 *   height     {number}             plot height in px (default 76)
 */

const H = 76;
const PAD = { top: 12, right: 10, bottom: 16, left: 42 };
const LINE = "var(--color-brand-500)";
const GRID = "currentColor";
const DANGER = "var(--color-danger)";
const MUTED = "var(--color-text-muted)";
const EMPTY_MSG = "Belum ada data latency";

function fmtMs(n) {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 10000) return `${Math.round(n / 1000)}s`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.round(n)}ms`;
}

function niceRange(values) {
  const nums = values.filter((v) => v != null && Number.isFinite(v));
  if (nums.length === 0) return { min: 0, max: 100 };
  let min = Math.min(...nums);
  let max = Math.max(...nums);
  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.25, 10);
    min -= pad;
    max += pad;
  }
  return { min, max };
}

export default function LatencyLineGraph({
  history = [],
  avg = null,
  windowSize = 30,
  height = H,
}) {
  const wrapRef = useRef(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const slots = Math.max(windowSize, history.length) || windowSize;
  const measured = width > 0;
  const plotW = Math.max(measured ? width : 0, 120) - PAD.left - PAD.right;
  const plotH = height - PAD.top - PAD.bottom;

  const hasData = history.some((v) => v != null);
  const { min, max } = hasData ? niceRange(history) : { min: 0, max: 100 };

  const xAt = (i) =>
    slots <= 1 ? PAD.left + plotW / 2 : PAD.left + (i / (slots - 1)) * plotW;
  const yAt = (v) => PAD.top + (1 - (v - min) / (max - min)) * plotH;

  const points = [];
  history.forEach((v, i) => {
    if (v != null) points.push({ x: xAt(i), y: yAt(v), i });
  });
  const failed = [];
  history.forEach((v, i) => {
    // Failed probes: park at mid-height so they don't imply a fake latency value.
    if (v === null) failed.push({ x: xAt(i), y: PAD.top + plotH / 2, i });
  });

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(2)},${p.y.toFixed(2)}`)
    .join(" ");
  const areaPath =
    points.length > 1
      ? `${linePath} L${points[points.length - 1].x.toFixed(2)},${(PAD.top + plotH).toFixed(2)} L${points[0].x.toFixed(2)},${(PAD.top + plotH).toFixed(2)} Z`
      : "";

  const yTicks = [
    { v: max, label: fmtMs(max) },
    { v: (min + max) / 2, label: fmtMs((min + max) / 2) },
    { v: min, label: fmtMs(min) },
  ];

  const midIdx = Math.floor((slots - 1) / 2);
  const xTicks =
    slots <= 1
      ? [{ i: 0, label: "1", anchor: "start" }]
      : [
          { i: 0, label: "1", anchor: "start" },
          ...(slots > 2 ? [{ i: midIdx, label: String(midIdx + 1), anchor: "middle" }] : []),
          { i: slots - 1, label: String(slots), anchor: "end" },
        ];

  const lastIdx = history.length - 1;
  const last = lastIdx >= 0 ? history[lastIdx] : null;
  const hasFailure = failed.length > 0;
  const gridOpacity = 0.12;
  const axisOpacity = 0.22;

  return (
    <div className="w-full select-none" ref={wrapRef}>
      <div className="w-full" style={{ height }}>
        {measured && (
          <svg
            width={width}
            height={height}
            role="img"
            aria-label="Grafik latency per probe"
            className="block"
          >
            {/* Y gridlines + ms labels */}
            {hasData &&
              yTicks.map((t, k) => {
                const y = yAt(t.v);
                return (
                  <g key={`y-${k}`}>
                    <line
                      x1={PAD.left}
                      x2={PAD.left + plotW}
                      y1={y}
                      y2={y}
                      stroke={GRID}
                      strokeOpacity={k === yTicks.length - 1 ? axisOpacity : gridOpacity}
                      strokeDasharray={k === yTicks.length - 1 ? "none" : "3 3"}
                    />
                    <text x={0} y={y - 3} fill={MUTED} fontSize="9">
                      {t.label}
                    </text>
                  </g>
                );
              })}

            {/* X baseline + tick markers */}
            <line
              x1={PAD.left}
              x2={PAD.left + plotW}
              y1={PAD.top + plotH}
              y2={PAD.top + plotH}
              stroke={GRID}
              strokeOpacity={axisOpacity}
            />
            {xTicks.map((t, k) => (
              <text
                key={`x-${k}`}
                x={xAt(t.i)}
                y={height - 4}
                fill={MUTED}
                fontSize="9"
                textAnchor={t.anchor}
              >
                {t.label}
              </text>
            ))}

            {/* Empty state */}
            {!hasData && (
              <text
                x={PAD.left + plotW / 2}
                y={PAD.top + plotH / 2}
                fill={MUTED}
                fontSize="11"
                textAnchor="middle"
              >
                {EMPTY_MSG}
              </text>
            )}

            {/* Soft area fill under the line */}
            {hasData && areaPath && (
              <path d={areaPath} fill={LINE} fillOpacity={0.12} stroke="none" />
            )}

            {/* The line — straight segments between dots */}
            {hasData && linePath && (
              <path
                d={linePath}
                fill="none"
                stroke={LINE}
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}

            {/* Data dots — one per successful probe */}
            {points.map((p) => (
              <circle
                key={`d-${p.i}`}
                cx={p.x}
                cy={p.y}
                r={2.25}
                fill={LINE}
                stroke="var(--color-surface)"
                strokeWidth={1}
              />
            ))}

            {/* Failed probes — separate red markers */}
            {failed.map((f) => (
              <circle
                key={`f-${f.i}`}
                cx={f.x}
                cy={f.y}
                r={2.5}
                fill={DANGER}
                stroke="var(--color-surface)"
                strokeWidth={1}
              />
            ))}

            {/* Emphasize the latest successful point */}
            {points.length > 0 && (
              <circle
                cx={points[points.length - 1].x}
                cy={points[points.length - 1].y}
                r={3.25}
                fill={LINE}
                stroke="var(--color-surface)"
                strokeWidth={1.5}
              />
            )}
          </svg>
        )}
      </div>

      {/* LATEST value + legend row (crisp HTML text, outside SVG) */}
      <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-3 text-text-muted">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-1.5 w-3 rounded-sm" style={{ background: LINE }} />
            Latency per probe
          </span>
          {hasFailure && (
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-1.5 w-1.5 rounded-full"
                style={{ background: DANGER }}
              />
              Gagal
            </span>
          )}
        </div>
        <div className="flex items-baseline gap-1 whitespace-nowrap">
          <span className="text-text-muted">Terakhir</span>
          <span className="text-sm font-semibold" style={{ color: LINE }}>
            {fmtMs(last)}
          </span>
          {avg != null && <span className="text-text-muted">· avg {fmtMs(avg)}</span>}
        </div>
      </div>
    </div>
  );
}
