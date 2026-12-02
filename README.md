# 9Router — Best Health Fork

This is a fork of [decolua/9router](https://github.com/decolua/9router) that adds a
**"Best Health" combo routing mode** plus a set of supporting health-monitoring features.

## What is "Best Health"?

Best Health is a **peer routing strategy** for combos (alongside the built-in
`Fallback`, `Round Robin`, `Smart Router`, and `Fusion`). It is *not* a sub-mode of
Fallback.

**How it works:** it behaves like Fallback, but with a **dynamic priority order**.
A background probe pings every model in the combo and ranks them by
**success rate (highest first), then lowest latency**. The healthiest model sits at
the top and is tried first; the worst sits at the bottom.

### Routing behavior
- Ranking: **score (success %) descending → latency (EMA) ascending → original
  combo order** (for determinism).
- **Safe fallback:** the ranking function never returns an empty list. If all models
  are unhealthy / timed out / have no probe data yet, it returns the combo's original
  default order so user requests always route.
- **Visual + real:** reordering changes the actual routing priority, not just the UI.

## Features

### Combo routing
- New **"Best Health"** routing strategy, selectable from the combo editor alongside
  the four built-in strategies.
- Combos store a `mode` column (`priority` / `best-health`) with a backward-compatible
  SQLite migration.
- Health is tracked **globally per model key** (`provider:model`). Models shared
  between multiple Best Health combos are probed once and the result is shared.
- A model at **0% health keeps being probed** (no backoff) so recovery is detected.
- Models not in any Best Health combo are never probed.

### Background probe
- Global scheduler (singleton via `globalThis`, guarded by an `isProbing` overlap
  lock so probe cycles never stack).
- Every tunable lives in **Settings**, not env vars:
  - **Interval** — default 10 s
  - **Timeout** — default 8 s
  - **Models/cycle** (`probeN`) — default 2
  - **Window ticks** — default 30, range 8–30
- **Changing the window size resets all health data** (backend + UI): every score
  returns to 0% and routing falls back to default order.
- Lightweight probe payload (`Ping`, `max_tokens: 1`), resolved through the router's
  internal pipeline (`getModelInfo → getProviderCredentials → handleChatCore`) so
  custom node prefixes work.
- Probes carry an `x-health-probe` header and are **excluded from normal usage stats**.

### Health Check dashboard
- Dedicated **`/dashboard/health`** page (sidebar menu "Health Check"):
  - Per-model **window tick strip** (green = success, red = fail).
  - **Latency line graph** (per-probe instantaneous latency, min/max scale, latest
    value, fail markers).
  - Status badge, score %, success rate %, avg latency, tick count, last-check time,
    last error, and source combo per model.
  - Auto-refresh.
- Combo cards show **all models** (no "+N more" truncation) with a **health % badge**
  and **rank numbers `[1] [2] [3] …`** plus 🥇🥈🥉 medals for the top three.
- Combos page **reorders models visually** by health for Best Health combos.

### Usage separation
- Health-check probes are **split out of normal usage stats**:
  - Normal **Usage** shows only real user requests/tokens.
  - A separate **Usage (Health Check)** panel shows probe requests, success/fail,
    and token counts (per-model breakdown + recent requests).
- Recent Requests are likewise split into a separate **"Recent Requests
  (Health Check)"** box.

## Configuration

All settings live on the dashboard **Settings** page, under **Best Health Probe**:

| Setting | Default | Range |
|---|---|---|
| Probe interval | 10000 ms (10 s) | — |
| Probe timeout | 8000 ms | — |
| Models probed per cycle | 2 | — |
| Window ticks | 30 | 8–30 |

Changing the window size resets all health scores.

## Running

```bash
cp .env.example .env     # set JWT_SECRET and INITIAL_PASSWORD
docker compose -f docker-compose.besthealth.yml up -d
```

An image is also published to Docker Hub:

```bash
docker pull wekamks/9router-besthealth:latest
```

## License

Same as upstream 9Router (MIT). See the upstream project for full details.
