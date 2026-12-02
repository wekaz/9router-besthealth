# B_persist_and_usage.md

Findings on 9router persistence patterns, usage recording, probe exclusion, and combo modules.
Repo: /opt/data/cache/scratch/9router

---

## 1) PERSISTENCE PATTERNS + RECOMMENDED HEALTH-STORE APPROACH

### Storage engines
`src/lib/db/driver.js` resolves an adapter from `src/lib/db/adapters/` (sqljs default, better-sqlite3 optional, plus nodeSqlite/bunSqlite). All tables live in `data.sqlite` at `DB_DIR/data.sqlite` (see `src/lib/db/paths.js`).

### KV/settings pattern (arbitrary JSON)
`src/lib/db/schema.js` line 104-112 defines a `kv` table:

```js
kv: {
  columns: {
    scope: "TEXT NOT NULL",
    key: "TEXT NOT NULL",
    value: "TEXT NOT NULL",
  },
  primaryKey: "PRIMARY KEY (scope, key)",
  indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
},
```

`src/lib/db/helpers/kvStore.js` exposes `makeKv(scope)` returning `{get, getAll, set, setMany, remove, clear}` — all JSON-serialized into `value`, scoped by `(scope, key)` composite PK. Existing consumers:
- `src/lib/db/repos/pricingRepo.js` line 5: `const pricingKv = makeKv("pricing");`
- `src/lib/db/repos/aliasRepo.js` line 5-7: `makeKv("modelAliases")`, `makeKv("customModels")`, `makeKv("mitmAlias")`
- `open-sse/services/thoughtSignatureStore.js` line 9: `const signatureKv = makeKv(SCOPE);`

So the KV table is the established, repo-idiomatic way to store arbitrary small JSON blobs without a schema migration.

### settings.comboStrategies storage
`src/lib/db/schema.js` line 28 defines `settings` as a single row (`id=1`) whose `data` column holds one JSON blob. `src/lib/db/repos/settingsRepo.js`:
- line 7-12 `DEFAULT_SETTINGS` includes `comboStrategy: "fallback"` (line 17) and `comboStrategies: {}` (line 19).
- line 74-78 `readRaw()` reads `SELECT data FROM settings WHERE id = 1` → `parseJson`.
- line 114-128 `updateSettings(updates)` does an atomic read-merge-write inside `db.transaction(...)`, upserting via `INSERT ... ON CONFLICT(id) DO UPDATE SET data = excluded.data`.
- So `settings.comboStrategies` is a nested JSON object inside the single `settings.data` blob, not its own table.

### File-based persistence (JSON on disk)
Legacy file stores exist under `DATA_DIR` (via `src/lib/dataDir.js`, `~/.9router` or env `DATA_DIR`):
- `src/lib/db/paths.js` lines 8-13 `LEGACY_FILES`: `main: db.json`, `usage: usage.json`, `disabled: disabledModels.json`, `details: request-details.json`.
- `src/lib/db/migrate.js` line 11-12: `MIGRATED_MARKER = .migrated-from-json` — legacy JSON was imported into SQLite once.
- Active JSON-on-disk usage (logging, not config):
  - `open-sse/utils/requestLogger.js` line 61-66 `writeJsonFile` → `fs.writeFileSync(filePath, JSON.stringify(...))` under `logs/` per-session files (`1_req_client.json`, etc.).
  - `open-sse/services/lazyRuntime.js` line 46 writes a package manifest.
  - `open-sse/transformer/responsesTransformer.js` lines 40-41 write stream dumps.
  - `open-sse/executors/devin-cli.js` lines 110, 374 write scripts.

So active *config/data* persistence is SQLite (via kv/settings/repos); JSON-on-disk is used for logs/dumps/manifests, not for app state.

### Schema migration pattern
`src/lib/db/migrations/index.js` registers `MIGRATIONS` sorted by version; `schema.js` line 3 `SCHEMA_VERSION = 2` with a comment: "Bump this by +1 EVERY TIME you change the schema". `syncSchemaFromTables()` (in schema.js / migrate.js) auto-adds missing tables/columns/indexes from `TABLES` after versioned migrations, so a new `TABLES` entry is picked up on boot; destructive changes need a migration file.

### Recommendation for the 30-tick health score file
Use the **existing `kv` table** via `makeKv("health")`, NOT a JSON file on disk, and NOT a new migration. Reasons:
1. KV already exists in schema (`src/lib/db/schema.js:104`) with `(scope, key)` PK and JSON values — zero schema change, zero migration needed.
2. It is the repo-idiomatic small-store pattern (pricingRepo, aliasRepo, thoughtSignatureStore all use `makeKv`).
3. Survives restart (SQLite), unlike in-memory; survives adapter reinstantiation since data lives in `data.sqlite`.
4. File-based JSON config persistence is not the active pattern (legacy `*.json` files were migrated into SQLite per `migrate.js`; active `fs.writeFileSync` calls are logs/dumps only).

Minimal code:
```js
import { makeKv } from "@/lib/db/helpers/kvStore.js";
const healthKv = makeKv("health");
await healthKv.set("score30", { ticks: [...], updatedAt: now });
const s = await healthKv.get("score30", fallback);
```

If instead a dedicated table were wanted, add a `healthScore` entry to `TABLES` in `schema.js` (columns: id/key/value/ts) and bump `SCHEMA_VERSION` to 3 — but that's overkill for one small score; `makeKv` is sufficient.

---

## 2) USAGE-RECORDING CALL PATH

The canonical usage write is **`saveRequestUsage`** in `src/lib/db/repos/usageRepo.js:243`:

```js
export async function saveRequestUsage(entry) {
  try {
    const db = await getAdapter();
    if (!entry.timestamp) entry.timestamp = new Date().toISOString();
    entry.cost = await calculateCost(entry.provider, entry.model, entry.tokens);
    ...
    db.transaction(() => {
      ... INSERT INTO usageHistory(...) ...
      ... upsert usageDaily(dateKey, data) ...          // aggregated per-day stats
      ... increment _meta 'totalRequestsLifetime' ...     // lifetime counter
    });
    ...
  } catch (e) { console.error("Failed to save usage stats:", e); }
}
```

It writes to three stores in one transaction: `usageHistory`, `usageDaily` (dateKey → JSON blob), and `_meta` (`totalRequestsLifetime`). Schema at `src/lib/db/schema.js:113-156` (`usageHistory`, `usageDaily`, `requestDetails` tables).

### Call path (chat / SSE)
`chat.js` → `handleChatCore` (`open-sse/handlers/chatCore.js:314`) → the streaming/non-streaming handlers → **`saveUsageStats`** (`open-sse/handlers/chatCore/requestDetail.js:118`), which gates on non-zero tokens and calls `saveRequestUsage`:

```js
export function saveUsageStats({ provider, model, tokens, connectionId, apiKey, endpoint, label="USAGE", silent=false }) {
  if (!tokens || typeof tokens !== "object") return;
  const inTokens = tokens.input_tokens ?? tokens.prompt_tokens ?? 0;
  const outTokens = tokens.output_tokens ?? tokens.completion_tokens ?? 0;
  if (inTokens === 0 && outTokens === 0) return;          // <-- zero-token requests are skipped
  ...
  saveRequestUsage({ provider, model, tokens: normalized, timestamp, connectionId, apiKey, endpoint }).catch(() => {});
}
```

Callers of `saveUsageStats`:
- `open-sse/handlers/chatCore/streamingHandler.js:149` (label "STREAM USAGE", silent:true)
- `open-sse/handlers/chatCore/nonStreamingHandler.js:287` (silent:true)
- `open-sse/handlers/chatCore/sseToJsonHandler.js:214` and :326 (silent:true)

Separately, `open-sse/handlers/chatCore/requestDetail.js:139` (`saveUsageStats` def) calls `saveRequestUsage`, and `requestDetail.js:427` / `chatCore.js:427` call `saveRequestDetail` (line 143 of `requestDetailsRepo.js`) for error details — that's observability detail storage, not the billing usage counter.

Other handlers also call `saveRequestUsage` directly:
- `src/sse/handlers/systemone.js:147`
- `src/sse/handlers/embeddings.js:145`
- `src/sse/handlers/imageGeneration.js:32`

There is **no flag/skip mechanism inside `saveRequestUsage`/`saveUsageStats` for internal/health/test requests**. The only existing skip is the zero-token early return (`requestDetail.js:124`): requests with 0 in/out tokens are not counted. The `silent` param only suppresses the console log line, not the DB write.

There is a test asserting exclusion: `tests/unit/embedding-usage-persistence.test.js:89` expects `saveRequestUsage` not to be called for a specific case, but that's handler-level gating, not a shared flag.

### re: requestDetailsRepo.saveRequestDetail line 143
`saveRequestDetail(detail)` (`requestDetailsRepo.js:143`) buffers details in memory and flushes to the `requestDetails` table in batches (`flushToDatabase`, line 88). It's gated by `config.enabled` (observability flag from `settings.enableObservability` / `ENABLE_REQUEST_LOGS`, lines 144-145). This is the per-request detail log, distinct from `saveRequestUsage` (the billing/usage counter).

---

## 3) NON-USAGE PROBE MARKING MECHANISM

### Existing convention
**None found.** Grep for `isProbe|probeRequest|isHealth|healthCheck|isInternal|skipUsage|x-9router|internalRequest` under `src/` and `open-sse/` returned **0 matches**. There is no internal header, request option, `source` field, or bypass flag that marks a request as non-usage. The only exclusion is the zero-token early return in `saveUsageStats` (`requestDetail.js:124`).

### Minimal safe hook
Add a request-context flag checked at the `saveUsageStats` call site (the single chokepoint for all chat usage writes). Since `saveUsageStats` already accepts an options bag with `silent`, add a parallel boolean (e.g. `nonUsage` / `excludeFromUsage`):

```js
export function saveUsageStats({ ..., nonUsage = false }) {
  ...
  if (nonUsage) return;   // probe/health request — do not count
  ...
  saveRequestUsage({...}).catch(() => {});
}
```

Then, at the probe call site (health-check/probe handler before it reaches the chat handler), pass `nonUsage: true`. Because `saveUsageStats` is the only function that calls `saveRequestUsage` for chat traffic (`streamingHandler.js:149`, `nonStreamingHandler.js:287`, `sseToJsonHandler.js:214,326`), one `if (nonUsage) return` covers all chat probe paths.

Alternative hook points (less minimal):
- In `saveRequestUsage` itself (`usageRepo.js:243`) — would also exclude `systemone`/`embeddings`/`imageGeneration` traffic, which may be desirable or not depending on scope.
- Handler-level `if (isProbe) return` before calling `saveUsageStats` — more invasive, duplicated across 4 call sites.

### What to cite
- No existing probe flag exists (0 grep hits).
- `saveUsageStats` (`open-sse/handlers/chatCore/requestDetail.js:118-147`) is the single chokepoint; it already has a skip for zero tokens (line 124) and a `silent` option (line 118) — precedent for an options-based skip.
- `saveUsageStats` callers: `streamingHandler.js:149`, `nonStreamingHandler.js:287`, `sseToJsonHandler.js:214` & `326`.

---

## 4) ACTUAL SHAPE OF comboPresets.js AND combosRepo.js

### comboPresets.js (`src/lib/comboPresets.js`, 121 lines)

Exports:
- `VALID_COMBO_NAME_REGEX` (line 10) — `/^[a-zA-Z0-9_.\-]+$/`
- `PRESET_SOURCES` (line 11) — `new Set(["cursor", "claude"])`
- `isValidComboPresetName(name)` (line 26) — boolean validator
- `buildCursorPresetItems(opts = {})` (line 67) — builds Cursor preset items from live catalog or static `cu` registry; returns `[{ name, models }]`
- `buildClaudePresetItems()` (line 80) — builds Claude presets from `cc` registry + Claude Code aliases (`CLAUDE_EXTRA_ALIAS_TARGETS` at line 17)
- `buildPresetItems(source, opts = {})` (line 109) — public entry; validates `source` against `PRESET_SOURCES`, maps items to `{ name, models, exists }`

Consumers: `src/app/api/combos/presets/route.js:3` imports `buildPresetItems, PRESET_SOURCES`; `tests/unit/combo-presets.test.js:7`.

Note: the task claim that combo logic is in `comboPresets.js` is partially accurate — it builds *preset items* (name → models list), but it does NOT persist combos. Persistence is in `combosRepo.js`. `comboPresets.js` has no DB access; it's pure presentational logic. `combosRepo.js` is the actual persistence layer for combos.

### combosRepo.js (`src/lib/db/repos/combosRepo.js`, 73 lines)

Exports:
- `getCombos()` (line 17) — `SELECT * combos ORDER BY createdAt ASC` (note: missing `FROM` and `WHERE` keywords in raw SQL as written at lines 19, 25, 31 — appears to be a pre-existing bug/abstraction quirk; the adapter may normalize it)
- `getComboById(id)` (line 23)
- `getComboByName(name)` (line 29)
- `createCombo(data)` (line 35) — inserts with `uuidv4()` id, `stringifyJson(models)`
- `updateCombo(id, data)` (line 53) — transactional read-merge-write
- `deleteCombo(id)` (line 69)

Helper `rowToCombo(row)` (line 5) parses `models` JSON. All combo rows store `models` as a JSON string in a `TEXT NOT NULL` column (schema `src/lib/db/schema.js:93-102`). Table `combos`: `id TEXT PK, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL`.

Shape of a combo: `{ id, name, kind, models: string[], createdAt, updatedAt }`.

Note: `combosRepo.js` does **not** reference `comboStrategy`/`comboStrategies` — those live in `settingsRepo.js` (`DEFAULT_SETTINGS.comboStrategy` line 17, `comboStrategies` line 19) as part of the single `settings.data` JSON blob.
