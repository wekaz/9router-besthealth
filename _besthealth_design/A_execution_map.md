# 9router Combo Execution Map

## 1. Core Execution Engine

**Centralized in `open-sse/services/combo.js`.**

All handlers — chat, search, imageGeneration, tts, fetch, embeddings — delegate combo failover to **`handleComboChat`** (line 354) and **`handleFusionChat`** (line 820). Each handler:
1. Calls `getComboModels(modelStr)` → gets the ordered model array
2. Reads `settings.comboStrategies[modelStr]?.fallbackStrategy` (or global `settings.comboStrategy`)
3. Passes `comboStrategy` string and the model array to `handleComboChat`
4. `handleComboChat` owns the entire failover loop — for/of at line 471, error classification, retry-after, session-sticky tracking

**`handleComboChat` signature (line 354):**
```js
export async function handleComboChat({
  body,
  models,         // ordered model array from DB
  handleSingleModel,
  log,
  comboName,
  comboStrategy,  // "fallback" | "round-robin" | "smart"
  comboStickyLimit = 1,
  autoSwitch = true,
  sessionId = null,
  smartPolicy = "smart",
  sessionSticky = true,
  confidenceThreshold = 0.8,
  resolveSmartChoice = null,
}) {
```

**Failover loop starts at line 471:**
```js
for (let i = 0; i < rotatedModels.length; i++) {
  const modelStr = rotatedModels[i];
  // ...
  const result = await handleSingleModel(body, modelStr);
  // ... peek/zero-content check, fallback classification, retry-after, request-scoped 4xx
  // All models failed → line 651: return 503 JSON
}
```

## 2. Per-Strategy Branch Map

### Strategy Resolution (handlers)

| File | Line | What |
|------|------|------|
| `src/sse/handlers/chat.js` | 113–115 | Reads `settings.comboStrategies[modelStr]?.fallbackStrategy`, falls back to `settings.comboStrategy` |
| `src/sse/handlers/chat.js` | 119 | `if (comboStrategy === "fusion")` → `handleFusionChat` |
| `src/sse/handlers/chat.js` | 157 | `if (comboStrategy === "smart")` → wires `resolveSmartChoice` callback |
| `src/sse/handlers/search.js` | 81–82 | Same pattern: per-combo then global |
| `src/sse/handlers/imageGeneration.js` | 79–80 | Same pattern |
| `src/sse/handlers/tts.js` | 52–53 | Same pattern |
| `src/sse/handlers/fetch.js` | 101–102 | Same pattern |

### handleComboChat Internal Branches

| Strategy | Lines | Function | Behavior |
|----------|-------|----------|----------|
| `"smart"` | 372–448 | `handleComboChat` | Calls `resolveSmartChoice(body, models)` for first-turn or per-session selection; uses `orderModelsByChoice` to reorder the model array. Session-sticky: `getStickyComboModel` / `setStickyComboModel`. |
| `"round-robin"` | 231–260 | `getRotatedModels` (line 451 call) | Rotates `models` array by an in-memory counter per `comboName`. Increments after `stickyLimit` requests. |
| `"fallback"` (default) | 231–234 | `getRotatedModels` | Returns `models` unchanged — first model always tried first, full list as failover. |

### Fusion Strategy

| File | Line | Behavior |
|------|------|----------|
| `open-sse/services/combo.js` | 820–898 | `handleFusionChat`: fans out to ALL models in parallel (non-streaming, tools stripped), collects via quorum/grace window, runs a judge model on collected answers. `judgeModel` from `comboStrategies[name]?.judgeModel`. `tuning` overrides `FUSION_DEFAULTS`. No retry loop — always runs all panel members. |

## 3. Reorder Injection Point

**The exact point where `getComboModels` is read and the array order is consumed:**

### Primary path (chat, imageGeneration, tts):

**File: `src/sse/services/model.js`**
```
 85: export async function getComboModels(modelStr) {
 86:   if (modelStr.includes("/")) return null;
 87:   const combo = await getComboByName(modelStr);   // ← DB lookup: combo.models[0..N] in creation order
 88:   if (combo && combo.models && combo.models.length > 0) {
 89:     return combo.models;                          // ← ARRAY RETURNED, order = DB order
 90:   }
 91:   return null;
 92: }
```

**File: `src/sse/handlers/chat.js`**
```
110:   const comboModels = await getComboModels(modelStr);  // ← array acquired
111:   if (comboModels) {
116:     const augmentedModels = await filterAdapterModels(
           keyAccess,
           augmentModelsWithCapacityAdapter(comboModels, ...),  // ← adapters may ADD models
           comboModels
         );
142:     return handleComboChat({
143:       body,
144:       models: augmentedModels,           // ← PASSED IN; first element = primary
145:       ...
146:       comboName: modelStr,
147:       comboStrategy,
148:       comboStickyLimit,
```

Inside `handleComboChat`, the models array is processed at **three layers** before the failover loop:

**Layer 1 — smart/round-robin rotation (line 372/451):**
```js
if (comboStrategy === "smart") {
  // lines 372–448: resolveSmartChoice → orderModelsByChoice → rotatedModels
  // orderModelsByChoice (systemoneRouter.js:144): moves chosen model to index 0
  // others sorted by probability descending
  rotatedModels = orderModelsByChoice(models, smartResult);   // line 406 or 435
} else {
  rotatedModels = getRotatedModels(models, comboName, comboStrategy, comboStickyLimit);
  // getRotatedModels: for round-robin shifts start index; for fallback returns models as-is
}
```

**Layer 2 — capability auto-switch (line 454–464):**
```js
if (autoSwitch) {
  const required = detectRequiredCapabilities(body);
  if (required.size > 0) {
    const reordered = reorderByCapabilities(rotatedModels, required);
    // reorderByCapabilities (line 86): re-sorts so cap-satisfying models come first
    rotatedModels = reordered;
  }
}
```

**Layer 3 — failover loop (line 471):**
```js
for (let i = 0; i < rotatedModels.length; i++) {
  const modelStr = rotatedModels[i];   // index 0 = primary; rest = fallback order
```

**Reorder injection opportunities (in priority order):**
1. **BEST**: `src/sse/services/model.js` line 89 — `combo.models` returned from DB — changes the `comboModels` base order used by all handlers. Affects fallback default and round-robin initial state.
2. **GOOD**: `src/sse/handlers/chat.js` line 116 — `augmentModelsWithCapacityAdapter` — the adapter-added models go to the back; injecting before this would change capacity-adapter priority.
3. **GOOD**: `open-sse/services/combo.js` line 406/435 — `orderModelsByChoice` — the smart router's reorder; intercepting before line 471 can change smart-routing output.
4. **GOOD**: `open-sse/services/combo.js` line 451 — `getRotatedModels` — the rotation state for round-robin; injecting here changes the rotated order per session.
5. **OK**: `open-sse/services/combo.js` line 458 — `reorderByCapabilities` — capability auto-switch reorder; injecting before this changes the auto-switched order.

### Secondary path (search, fetch):

**File: `open-sse/services/combo.js` line 282:**
```js
export function getComboModelsFromData(modelStr, combosData) {
  const combos = Array.isArray(combosData) ? combosData : (combosData?.combos || []);
  const combo = combos.find(c => c.name === modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return combo.models;   // ← same: array order consumed at line 471
  }
  return null;
}
```
Search/fetch handlers get combos from `settings.combos` (in-memory), same order semantics.

## 4. comboStrategies Config Shape + Persistence

### Default (src/lib/db/repos/settingsRepo.js, lines 17–19):
```js
comboStrategy: "fallback",         // global default
comboStickyRoundRobinLimit: 1,
comboStrategies: {},             // per-combo overrides: { "my-combo": { fallbackStrategy, ... } }
```

### comboStrategies Shape (per-combo key):
```js
comboStrategies: {
  "<combo-name>": {
    fallbackStrategy: "fallback" | "round-robin" | "smart" | "fusion",
    judgeModel: "provider/model",         // fusion only
    fusionTuning: {                      // fusion only, merges with FUSION_DEFAULTS
      minPanel: 2,
      stragglerGraceMs: 8000,
      panelHardTimeoutMs: 90000,
    },
    smartPolicy: "smart" | "strict" | "per-turn" | "custom",
    sessionSticky: true | false,
    confidenceThreshold: 0.8,            // smart-switch custom threshold
    routerModel: "oc/jev-1.13-free",    // smart router model
  }
}
```

### FUSION_DEFAULTS (open-sse/services/combo.js, line 745):
```js
const FUSION_DEFAULTS = {
  minPanel: 2,             // answers needed before stragglers get a grace window
  stragglerGraceMs: 8000,  // wait this long for laggards once quorum is reached
  panelHardTimeoutMs: 90000, // absolute cap so one hung model can't stall forever
};
```

### Persistence:

- **Read**: `src/app/api/settings/route.js` GET (line 17) → `settingsRepo.get()` (includes `comboStrategies` in returned settings object)
- **Write**: `src/app/api/settings/route.js` PATCH (line 38) — validates `comboStrategies` field, calls `settingsRepo.save()`, triggers `resetComboRotation()` on changes (line 96)
- **UI**: `src/app/(dashboard)/dashboard/combos/page.js` — `persistComboStrategies` at line 271 → `PATCH /api/settings` with `{ comboStrategies: updated }`

### combos DB (comboModels source):
- **File**: `src/lib/db/repos/combosRepo.js`
- **`getComboByName(name)`** at line 29 — queries `SELECT * FROM combos WHERE name = ?`
- `combo.models` is a JSON-serialized array stored in DB; `parseJson(row.models, [])` at line 11
- The `models` array order in the DB row IS the canonical model priority order

### Smart Router Model Order (systemoneRouter.js):

**File: `src/sse/services/systemoneRouter.js` line 29:**
```js
export async function resolveSmartChoice({ body, models, routerModel = "oc/jev-1.13-free", log, timeoutMs = 8000 }) {
```
- Only called when `comboStrategy === "smart"`
- Calls `open-sse/handlers/systemoneCore.js` → `parseSystemOneRouteAnswer` → returns `{ choice, confidence, probabilities }`
- `orderModelsByChoice` (line 144) moves chosen model to index 0, sorts others by probability desc

### Round-Robin In-Memory State:

**File: `open-sse/services/combo.js` line 111:**
```js
const comboRotationState = new Map();  // in-memory; wiped on server restart
// { comboName: { index: number, consecutiveUseCount: number } }
```
- Per-process, not shared across instances
- Cleared by `resetComboRotation()` (line 266) on settings change

### Smart Session-Sticky State:

**File: `open-sse/services/systemoneRouter.js` lines 170–:**
```js
const stickyComboStore = new Map();  // in-memory; keyed "comboName:sessionId"
```
- TTL: 2 hours (`STICKY_SESSION_TTL_MS`)
- Max sessions: 5000 (auto-pruned)
