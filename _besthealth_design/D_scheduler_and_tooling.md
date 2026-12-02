# Health-Probe Scheduler Design — 9router Codebase Analysis

## 1. Scheduler Template: quotaAutoPing.js

### 1a. Global Singleton Guard

**File:** `src/shared/services/quotaAutoPing.js`
**Lines 30–36:**

```js
// Survive Next.js hot reload and keep one scheduler per server process.
const g = (global.__quotaAutoPing ??= {
  interval: null,
  running: false,
  resetCache: {},
  failureCache: {},
});
```

`globalThis` (`global.__quotaAutoPing`) is the persistence mechanism so the scheduler survives HMR/re-import. `??=` only creates once.

### 1b. Interval Loop

**Lines 333–339:**

```js
export function startQuotaAutoPing() {
  if (g.interval) return;              // idempotent guard
  console.log("[AutoPing] scheduler started");
  runQuotaAutoPingTick().catch(() => {}); // fire immediately
  g.interval = setInterval(() => { runQuotaAutoPingTick().catch(() => {}); }, C.tickIntervalMs);
  if (g.interval.unref) g.interval.unref(); // don't keep process alive
}

export function stopQuotaAutoPing() {
  if (!g.interval) return;
  clearInterval(g.interval);
  g.interval = null;
  console.log("[AutoPing] scheduler stopped");
}
```

Pattern: `if (g.interval) return` for idempotent start; `clearInterval(g.interval)` on stop; `g.interval.unref()` to avoid keeping Node alive for no reason.

### 1c. Tick Function

**Lines 294–331:**

```js
export async function runQuotaAutoPingTick(deps = createDefaultDeps(), state = g) {
  if (state.running) return;          // reentrancy guard
  state.running = true;
  try {
    const settings = await deps.getSettings();
    for (const [provider, providerConfig] of Object.entries(C.providers)) { ... }
    console.warn("[AutoPing] tick error:", e.message);
  } finally {
    state.running = false;
  }
}
```

Reentrancy guard via `state.running` flag inside the tick; tick takes injectable deps for testability.

### 1d. Config

**File:** `src/shared/constants/config.js`
**Lines 66–95:** `QUOTA_AUTOPING_CONFIG` is a plain JS object with hardcoded defaults. Config values are NOT read from env vars — they are used as-is. The ping model, text, max_tokens are defined in the constants.

### 1e. Default Deps (how to call providers)

**Lines 282–291:**

```js
function createDefaultDeps() {
  return {
    getSettings,
    getProviderConnections,
    updateProviderConnection,
    resolveConnectionProxyConfig,
    refreshAndUpdateCredentials,
    proxyAwareFetch,        // low-level fetch (line 9)
    getExecutor,            // per-provider executor (line 7)
  };
}
```

## 2. HTTP Probe Pattern

### Low-level: `proxyAwareFetch` (undici-based)

**File:** `open-sse/utils/proxyFetch.js` (line 476)

```js
export async function proxyAwareFetch(url, options = {}, proxyOptions = null) {
  // ... uses undici under the hood
  const res = await deps.proxyAwareFetch(CLAUDE_PING_URL, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens, messages: [...] }),
  }, proxyOptions);
  return res.ok; // boolean
}
```

Signature: `proxyAwareFetch(url, fetchInit, proxyOptions)`. Returns a `Response`-like object with `.ok`, `.status`, `.text()` etc.

### Mid-level: `getExecutor(provider)` + `execute()`

**File:** `open-sse/executors/index.js` (line 94)

```js
export function getExecutor(provider) { ... }
```

Usage from quotaAutoPing (line 157–172):

```js
const executor = deps.getExecutor("codex");
const { response } = await executor.execute({
  model: providerConfig.pingModel,
  stream: true,
  credentials: { accessToken, connectionId, providerSpecificData },
  proxyOptions,
  log: console,
  body: { ... },
});
if (!response.ok) { try { await response.body?.cancel?.(); } catch {} return false; }
await drainResponseBody(response); // must drain body even on success
return true;
```

For a health probe: call `proxyAwareFetch(url, {method, headers, body})` directly — it handles proxy, returns raw HTTP status/body. For streaming responses, drain the body via `drainResponseBody` helper (defined at line 138 of quotaAutoPing.js).

## 3. Config System

**No env var config for app runtime settings.** Settings are stored in an SQLite `settings` table (row `id=1`) via `src/lib/db/repos/settingsRepo.js`.

```js
// Read
export async function getSettings() { return mergeWithDefaults(await readRaw()); }
// Write
export async function updateSettings(updates) { ... }
// App-specific settings keys:
settings.claudeAutoPing  // connections + schedules
settings.codexAutoPing
settings.tunnelEnabled, settings.mitmEnabled, etc.
```

Env vars (`.env.example`) are for server-level config only (`PORT`, `DATA_DIR`, `JWT_SECRET`, proxy vars). Provider-specific app settings go into the settings table via `updateSettings()`.

**Pattern for new health-probe config** (idiomatic for 9router): add a new settings key `healthProbe` to the settings table. Example shape:

```js
// defaults in src/shared/constants/config.js
export const HEALTH_PROBE_CONFIG = {
  enabled: false,
  intervalMs: 10000,       // 10s
  probeCount: 3,
  timeoutMs: 5000,
  customPrompt: "ping",
};
```

Register as `settingsKey: "healthProbe"` (analogous to `claudeAutoPing` / `codexAutoPing`).

For env-var overrides: read `process.env.HEALTH_PROBE_INTERVAL_MS ?? C.intervalMs` in the scheduler's `createDefaultDeps()` or at the top of the module, mirroring how `DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || ...` is done in `src/lib/headroom/detect.js`.

## 4. Server Bootstrap / Registration Point

### Primary: `src/app/layout.js` → `src/shared/services/bootstrap.js`

**File:** `src/app/layout.js` (line 7):
```js
import "@/shared/services/bootstrap"; // Auto-run initializeApp (watchdog, auto-resume tunnel)
```

**File:** `src/shared/services/bootstrap.js` (lines 1–12):
```js
import initializeApp from "./initializeApp.js";

const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build"
  || process.env.NEXT_PHASE === "phase-export"
  || process.env.NEXT_PHASE === "phase-static";

if (typeof window === "undefined" && !isBuildPhase && !global.__appBootstrapped) {
  global.__appBootstrapped = true;
  initializeApp().catch((e) => console.error("[Bootstrap] init failed:", e.message));
}
```

### Inside `initializeApp` — where to register health-probe scheduler

**File:** `src/shared/services/initializeApp.js` (lines 110–117):
```js
if (hasQuotaAutoPingEnabled(settings)) {
  import("@/shared/services/quotaAutoPing")
    .then(({ startQuotaAutoPing }) => startQuotaAutoPing())
    .catch((e) => console.log("[AutoPing] scheduler start failed:", e.message));
}

// Proactive OAuth token refresh ...
import("@/sse/services/backgroundTokenRefresh.js")
  .then(({ startBackgroundTokenRefresh }) => startBackgroundTokenRefresh())
  .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));
```

**Registration point for health-probe scheduler:** add directly below or alongside the `configureQuotaAutoPing` call in `src/app/api/settings/route.js` (line 105-106) for when settings change, AND in `initializeApp.js` for startup boot — following the same two-site pattern as `backgroundTokenRefresh.js` (started from both `initializeApp` AND `custom-server.js`).

### Secondary: `custom-server.js` (server-only entry)

**File:** `custom-server.js` (lines 76–78):
```js
server.once("listening", () => {
  startBackgroundTokenRefreshFromCustomServer();
});
```

**Lines 18–47:** `startBackgroundTokenRefreshFromCustomServer()` — same pattern as scheduler: dynamic import + singleton guard + SIGINT/SIGTERM cleanup.

**NOTE:** `quotaAutoPing` is NOT started from `custom-server.js`; it relies on `initializeApp()` (loaded via `src/app/layout.js`). `backgroundTokenRefresh` is dual-registered from both.

### Next.js instrumentation

**File:** `src/instrumentation.js` (lines 1–13):
```js
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();
    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
  }
}
```

**Not used for scheduling.** Only for runtime-specific setup (log buffer, catalog source, catalog sync).

## 5. Build / Typecheck / Test Commands

### package.json scripts (`/opt/data/cache/scratch/9router/package.json`):

| Command | What it does |
|---------|-------------|
| `npm run build` | `next build --webpack` + `node scripts/copy-standalone-assets.mjs` |
| `npm run dev` | `next dev --port 20127` |
| `npm run dev:webpack` | `next dev --webpack --port 20127` |
| `npm run start` | `node custom-server.js --port 20127` |
| `npm run build:bun` | `bun --bun next build --webpack` |
| `npm run start:bun` | `bun ./.next/standalone/custom-server.js` |

**No `typecheck`, `lint`, or `test` scripts in package.json.**

### ESLint

**File:** `eslint.config.mjs` exists at repo root. Run with: `npx eslint .` (no npm script).

### Tests

**Directory:** `tests/` with its own `package.json`:

```
npm --prefix tests run test      → vitest run --reporter=verbose
npm --prefix tests run test:watch → vitest --reporter=verbose
```

**Framework:** vitest (`^4.1.12`), node environment, JS-only (`*.test.js`), 60 maxConcurrency. Vitest config includes `@/` and `open-sse/` path aliases.

### Node / npm

```
node --version: reported (not shown in output — run separately)
```

## 6. Deps Installed

**`node_modules/` does NOT exist** in `/opt/data/cache/scratch/9router/`. Build/typecheck/test commands CANNOT run locally without `npm install` first.

Commands that would validate the design:
```bash
npm install
npm run build       # slow (~minutes)
npx eslint .        # fast (~seconds)
npm --prefix tests run test   # requires open-sse/ deps, fast for unit tests
```

Recommended local validation loop:
```bash
npx eslint src/shared/services/your-health-probe.js open-sse/
npm --prefix tests run test
```
