/**
 * HealthBadge — small colored badge showing Best Health score for a model.
 * Renders next to combo selection in the UI.
 * Props:
 *   score   {number|null} 0-100, or null when not enough data
 *   ticks   {number}      how many probe ticks recorded so far
 *   ready   {boolean}     true when window is full (30 ticks)
 */
export default function HealthBadge({ score, ticks = 0, ready = false, size = "sm" }) {
  const pct = score == null ? "—" : `${score}%`;
  const color = score == null ? "#9ca3af" : score >= 80 ? "#16a34a" : score >= 50 ? "#ca8a04" : "#dc2626";
  const bg = score == null ? "#f3f4f6" : score >= 80 ? "#dcfce7" : score >= 50 ? "#fef3c7" : "#fee2e2";
  const pad = size === "lg" ? "2px 8px" : "1px 6px";
  const fs = size === "lg" ? "13px" : "11px";

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        padding: pad,
        borderRadius: 999,
        background: bg,
        color: color,
        fontSize: fs,
        fontWeight: 600,
        border: "1px solid",
        borderColor:
          score == null ? "#e5e7eb" : score >= 80 ? "#bbf7d0" : score >= 50 ? "#fcd34d" : "#fecaca",
      }}
      title={`Best Health: ${pct} (${ticks}/30 ticks)`}
    >
      {pct}
    </span>
  );
}
