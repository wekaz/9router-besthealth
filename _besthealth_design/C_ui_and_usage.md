# Best Health — UI & Usage Page Findings (9router)

## (1) Where the combo TYPE selector lives

**Correction to the brief:** `ComboFormModal.js` (186 lines) has **NO type/strategy selector**. Its default export (line 53) only manages `name` + `models`. Its `onSave` payload is:

```js
// src/shared/components/ComboFormModal.js:102-107
const handleSave = async () => {
  if (!validateName(name)) return;
  setSaving(true);
  await onSave({ name: forcePrefix + name.trim(), models });
  setSaving(false);
};
```

The real **strategy/type selector** is in the combos **list page**, per combo card:

```js
// src/app/(dashboard)/dashboard/combos/page.js:50-55
const STRATEGY_OPTIONS = [
  { value: "fallback", label: "Fallback — try in order" },
  { value: "round-robin", label: "Round Robin — rotate" },
  { value: "smart", label: "Smart Router — System One" },
  { value: "fusion", label: "Fusion — panel + judge" },
];
```

Rendered as a `<Select>` in `ComboCard`'s Actions column:

```js
// combos/page.js:794-802
{/* Strategy selector — always visible */}
<div className="w-full sm:w-[200px]">
  <Select
    options={STRATEGY_OPTIONS}
    value={current}
    onChange={(e) => onSetStrategy({ fallbackStrategy: e.target.value })}
    selectClassName="py-1.5 text-xs"
  />
</div>
```

`current` is derived from strategy (line 662): `const current = strategy.fallbackStrategy || "fallback";`

**Storage model:** the type is **NOT on the combo object**. It lives in a separate `comboStrategies` map (`settings.comboStrategies`, keyed by combo **name**) held by `CombosPage` (line 75). It is patched via `handleSetComboStrategy` (lines 341-356) and persisted through a settings API; an empty patch prunes the entry (`combos/page.js:345-348`). `ComboCard` reads it via the `strategy` prop (line 658).

### SmartPolicyModal
`SmartPolicyModal.js` configures the **smart router sub-policy only** (not the combo type). It's a radio-card list of 4 policies (lines 48-82): `smart` / `strict` / `per-turn` / `custom`, plus a confidence threshold slider (lines 154-161) and quick-preset chips (lines 166-179, `QUICK_THRESHOLDS = [60,70,75,80,85,90]`). It saves via:

```js
// SmartPolicyModal.js:40-44
onSave({ smartPolicy: selectedPolicy, sessionSticky: ..., confidenceThreshold: finalThreshold });
```

It is opened from `ComboCard` only when `isSmart` (`combos/page.js:740-788, 862-872`). It is the natural UI template for any "Best Health" config modal.

## (2) Minimal edit to add a 5th "Best Health" option

1. `combos/page.js:55` — append to `STRATEGY_OPTIONS`:
   `{ value: "best-health", label: "Best Health — auto-pick healthiest" }`
2. `combos/page.js:658-666` (`ComboCard`) — no change strictly required (`current` flows generically). Optionally add `const isBestHealth = current === "best-health";` alongside `isFusion`/`isSmart` (665-666) to gate a config row, mirroring the `isFusion` (718) / `isSmart` (741) blocks.
3. `combos/page.js:560-...` & `handleSetComboStrategy` (341-356) already pass any `fallbackStrategy` value through, so no strategy-store change needed. Note line 364/346 prune only on `"fallback"`, so `"best-health"` persists correctly.
4. Server side (out of scope for UI but required): add a `best-health` branch in the routing strategy resolver + include health data from the new endpoint.
5. Optional config modal: copy `SmartPolicyModal.js` → `BestHealthModal.js`, export from `src/shared/components/index.js` (near line 19 `ComboFormModal`).

No edit to `ComboFormModal.js` is needed for the type option (it doesn't own type).

## (3) Where a colored health badge sits

**A. Combo list card** (`combos/page.js`, `ComboCard`): next to the combo name at line 690, or inside the meta row at 691-709 / the caps row 710-716. Best spot is adjacent to the name:

```js
// combos/page.js:690
<code className="block truncate font-mono text-sm font-medium">{combo.name}</code>
```

The existing `Badge` component already supports the needed variants (`Badge.js:5-12`): `success` (green), `warning` (yellow), `error` (red), plus `dot` prop (line 24) and `size="sm"` — exactly the green/yellow/red health badge:

```js
// combos/page.js:756 — precedent inline badge usage
<Badge variant="success" size="sm" dot>{routerStatus.label}</Badge>
```

Mapping: `pct >= 80 → success`, `50-79 → warning`, `<50 → error`.

**B. ModelSelectModal combo list** (`src/shared/components/ModelSelectModal.js:738-760`) — the combo chips rendered where a user picks a combo as a model:

```js
// ModelSelectModal.js:739-760
{filteredCombos.map((combo) => {
  const isSelected = selectedModel === combo.name;
  return (
    <button key={combo.id} onClick={() => handleSelect({...})} className={...}>
      {addedModelValues.includes(combo.name) && (<span ...>check</span>)}
      {combo.name}
    </button>
  );
})}
```

Add a small inline badge after `{combo.name}` (line 758), inside the button, using a health color class per combo. Combos are fetched here via `fetchCombos()` → `/api/combos` (lines 163-172).

**C. ComboFormModal** — not a good host: it doesn't know the combo id until save, and has no health data. If a badge is desired there, place it in the modal header next to the title (line 113 `<Modal ... title={...}>`) only in **edit** mode (`isEdit`, line 109), fed by a new health prop. Lower priority than A/B.

## (4) Usage page template (for a new health-stats page)

**Page:** `src/app/(dashboard)/dashboard/usage/page.js` (77 lines). Structure:
- `Suspense` wrapper + `CardSkeleton` fallback (18-24).
- `SegmentedControl` for tabs (`overview`/`details`) synced to `?tab=` URL param (32-42) and a `SegmentedControl` for `PERIODS` (`today/24h/7d/30d/60d/all`, lines 9-16, 57-65).
- Renders `<UsageStats period setPeriod hidePeriodSelector>` (68-72), `<RequestLogger/>` (73), `<RequestDetailsTab/>` (74).

**Core stats component:** `src/shared/components/UsageStats.js` (545 lines). Data-fetching pattern to mirror:
- Providers loaded once (227-256) via `Promise.all([fetch("/api/providers"), fetch("/api/provider-nodes")])`.
- Stats via REST on period change (258-281):
  ```js
  fetch(`/api/usage/stats?period=${period}`).then(r => r.ok ? r.json() : null).then(data => { setStats(prev => ({...prev, ...data})); })
  ```
- **Real-time via SSE** (283-310): `new EventSource("/api/usage/stream")`, `es.onmessage` merges only live fields.
- A 1s `setInterval` tick (36-39) for relative-time display.
- Sorting via URL params (`toggleSort`, 312-321); table data via `useMemo` (`activeTableConfig`, 324+).
- Charts lazy-loaded to keep recharts out of the initial bundle (18-20):
  ```js
  const UsageChart = dynamic(() => import(".../usage/components/UsageChart"), { ssr: false });
  ```
  Other chart/table components under `src/app/(dashboard)/dashboard/usage/components/`: `UsageChart.js`, `ProviderBarChart.js`, `TopModelsChart.js`, `ProviderTopology.js`, `OverviewCards.js`, `UsageTable.js`, `tokenDisplay.js`, `RequestDetailsTab.js`.

**API behind it:** `src/app/api/usage/stats/route.js` — GET, `?period=` validated against `{"today","24h","7d","30d","60d","all"}`, calls `getUsageStats(period)` from `@/lib/usageDb`, `dynamic = "force-dynamic"` (lines 8-22). Other usage routes: `api/usage/chart`, `api/usage/history`, `api/usage/providers`, `api/usage/logs`, `api/usage/request-logs`, `api/usage/stream`.

**Health-stats page recipe:** create `src/app/(dashboard)/dashboard/health/page.js` copying the usage page shell (Suspense + SegmentedControl tabs + period selector), a `HealthStats` component mirroring `UsageStats` (fetch `/api/combos` + new `/api/combos/health`, SSE or poll for live updates, `dynamic()`-loaded recharts for a per-combo health bar/line chart, a `UsageTable`-style table listing combo → success %, latency, error rate, colored Badge). Reuse `Badge` variants for green/yellow/red.

## (5) Combos API contract

**GET `/api/combos`** (`src/app/api/combos/route.js:10-18`) → `{ combos: [...] }` via `getCombos()` from `@/lib/localDb`. Each combo carries at least `{ id, name, models, kind }` (kind set on create, line 41). **Note: no strategy/health fields** — strategy lives in settings, not on the combo row.

**POST `/api/combos`** (21-48): body `{ name, models, kind }`, name required + regex-validated (`VALID_NAME_REGEX`, line 7), unique name enforced (36-39), returns the created combo (201).

**GET/PUT/DELETE `/api/combos/[id]`** (`[id]/route.js`):
- GET (9-23) → combo object or 404.
- PUT (26-61) → body is a **partial combo patch** passed straight to `updateCombo(id, body)` (line 46); name validated if present; on success calls `resetComboRotation(prev.name)` / new name (52-54) to invalidate rotation state when "models/strategy/name may have changed". Returns updated combo.
- DELETE (64-80) → `{ success: true }`.

**Attaching health data:** cleanest is a new `GET /api/combos/health` (or `/api/usage/health`) route returning `{ health: { [comboName]: { successPct, latencyMs, errorRate, lastChecked } } }`, joined client-side by combo name in `CombosPage`/`ModelSelectModal`. Alternatively enrich GET `/api/combos` by merging health into each combo object (would need `getCombos` in `localDb` extended or a join in the route). PUT does not need changes for read-only health; only if "best-health" strategy needs persisted config, add it to the combo strategy settings (via `comboStrategies`, not the combo row).

## Extra note
`src/app/api/health/route.js` is a trivial `{ ok: true }` CORS ping — **not** a per-provider/combo health source. Real per-combo health must be derived from usage logs (`@/lib/usageDb`, `api/usage/*`) or a new aggregation.
