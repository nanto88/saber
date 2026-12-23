# Developer guide: run, debug and test Saber as a Chrome extension

This guide covers:
- loading the extension from source
- using its debug mode
- inspecting each part in Chrome DevTools
- running the automated tests

For end-user features see [user-guide.md](user-guide.md). For code layout and conventions see [contributor-guide.md](contributor-guide.md).

---

## 1. Prerequisites

| Tool | Version used | Check |
|---|---|---|
| Node.js | 24.x | `node -v` |
| npm | 11.x | `npm -v` |
| Google Chrome or Chromium | 116 or newer (`minimum_chrome_version`) | `chrome://version` |

Install dependencies once:

```bash
npm install
```

---

## 2. Build and load the extension (unpacked)

1. Build the bundles into `dist/`:

   ```bash
   npm run build
   ```

   For automatic rebuilds while you edit, run this instead:

   ```bash
   npm run watch
   ```

2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `dist/` folder (not the project root).
4. Pin **Saber** in the toolbar. Clicking its icon opens the **side panel**.

**If the panel says "No target tab":**
- The panel looks for the active web tab when it opens, when it gets focus, and when you press **Find tab**, **Record** or **Run**.
- If the tab was opened before you loaded or reloaded the extension, the panel injects the scripts again. This works on localhost and on granted origins.
- If the panel still says "No target tab", the active tab is not a web page (for example `chrome://` or a new tab).
- If the site is not allowed yet, the panel shows **Allow on this site** and **Allow on all sites** instead.

**After every rebuild:** press the **↻ reload** icon on the extension card in `chrome://extensions`, then reload the target tab. Content scripts are only injected when a page loads.

> `npm run watch` rebuilds the files but Chrome does not reload the extension by itself. Always press ↻.

---

## 3. Try it on a local page

The extension works on `http://localhost/*` and `http://127.0.0.1/*` out of the box. Any app you run locally works. For a quick start, serve the test pages:

```bash
python3 -m http.server 8091 --directory tests/fixtures/pages
```

Open `http://localhost:8091/lab.html` (iframes, shadow DOM, upload) or `http://localhost:8091/spa.html` (single-page navigation).

---

## 4. Debug mode (step-by-step playback)

Debugging is part of every run; there is no separate Debug mode or Dry run.

1. Record or import a flow, then select it in the side panel.
2. Tick **Pause before every step** in the run box and press **▶ Run**. The run pauses **before** the first step. (Or set **⏸ Pause here** on one step card, or press **Pause** during a run.)
3. Stay on the **Steps** tab. The run panel at the top shows the status, the controls and the **inspector**, and each step card shows its result. The inspector shows the next step's details:
   - the target selector it will use, the match count, and whether it fell back
   - the actionability checks: attached, visible, stable, enabled, receives pointer
   - the network state: GraphQL requests in flight and the last ones finished
   - the values it will type (sensitive values shown as •••)

   The target element is outlined on the page.
4. Controls:

| Button | Effect |
|---|---|
| **Step ▸** | Run only the next step, then pause |
| **Continue ▶** | Run until the next **breakpoint** (⏸ on a step card; set it with **⏸ Pause here** in the card) |
| **Pause** | Pause before the next step |
| **Skip step** | Do not run the paused or failed step |
| **Retry** | Run the failed step again |
| **Stop** | End the run |

5. Options in the run panel (top of the **Steps** tab). The run log is under **Run log**, collapsed by default. Past runs, including failed and interrupted ones, are on the **Logs** tab (see "Run logs on disk" below):
   - **Pause before every step:** off by default. Can be switched during a run (sent with `run:mode`).
   - **Highlight target:** flashes the element before each action. Can also be switched during a run.
   - Self-heal timing is in **Settings → Self-heal** (`settings.selfHeal`, default 1500 ms head start for the main selector and 3000 ms extra for the others). The executor reports `healMs`; it is in the run log entry.
6. **Test this step** (on a step card, under ▸) runs one step against the page as it is now, without running the earlier steps. This is useful for checking one selector, for example the dialog Submit while the dialog is open.
7. **When a step fails**, the run pauses with the error and each candidate's match count. Use **⌖ Pick element on page to repair**, then click the right element in the page. The step is updated and the run continues.

**Checkpoints** still appear in debug mode before destructive clicks. Choose Continue, Skip the next action, or Stop.

---

## 5. Inspecting the extension in Chrome DevTools

| Part | How to open DevTools | What you see |
|---|---|---|
| **Service worker** (runner, router, storage) | `chrome://extensions` → Saber → **Inspect views: service worker** | Runner errors (`[smart-recorder] …` warnings), network commands, `chrome.storage` |
| **Side panel** | Right-click inside the side panel → **Inspect** | UI errors, panel state |
| **Content script** (recorder, executor, overlay) | DevTools of the **target page** → Console → context dropdown (top-left) → **Saber** | Recorder and executor logs, `document` access |
| **Main-world network hook** | DevTools of the target page, **top** context | `window.__smartRecorderNetHook === true` when injected |
| **Phase 0 spike panel** | Open `chrome-extension://<extension-id>/spike.html` | Raw event log and replay probes |

### Useful console snippets

Run these in the **service worker** or **side panel** console.

Show flows, settings and the current UI state:

```js
chrome.storage.local.get(null).then(console.log); chrome.storage.session.get("ui").then((r) => console.log(r.ui));
```

Show the last run's log:

```js
chrome.storage.session.get("ui").then((r) => console.table(r.ui.run?.log));
```

Clear all extension data (flows, settings, run logs). **This cannot be undone:**

```js
chrome.storage.local.clear(); chrome.storage.session.clear();
```

Run this in the **target page**, Saber context, to check that GraphQL operations are seen:

```js
window.addEventListener("message", (e) => e.data?.source === "smart-recorder/net" && console.log(e.data.kind, e.data.ops));
```

### Breakpoints in source

Bundles include inline source maps. In DevTools **Sources**:
- the service worker shows `src/background/*.ts`
- the target page's content-script context shows `src/content/*.ts`

Set breakpoints there.

---

## 6. Automated tests

| Command | What it runs |
|---|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm run test:unit` | Vitest: selector engine, detectors, flow model, CSV, templates, PII rules, exporter |
| `npm run test:coverage` | Unit tests plus a coverage gate (≥90% statements and lines on `src/selector`) |
| `npx playwright test tests/spike/engine-browser.spec.ts` | Selector engine in real Chromium (speed, `getByRole` cross-check) |
| `npm run test:e2e` | Record, replay, groups, canvas, capture, run logs, site access, SPA waits, speed, checkpoints. Each spec serves its own pages from `tests/fixtures/pages` |
| `npm run check` | All of the above in order |

Run one test file with a **visible browser**:

```bash
HEADED=1 npx playwright test tests/e2e/groups.spec.ts
```

Run one test by name:

```bash
npx playwright test tests/e2e/groups.spec.ts -g "Find step on hover"
```

Step through a test in the Playwright Inspector:

```bash
PWDEBUG=1 npx playwright test tests/e2e/groups.spec.ts -g "Save group"
```

### How the e2e harness loads the extension

Each spec:
- starts a small local HTTP server for `tests/fixtures/pages`
- launches Chromium with `--load-extension=dist`
- opens a test page in one tab and the side panel page (`sidepanel.html`) in **its own window**
- drives both with Playwright

`tests/e2e/helpers.ts` holds the shared helpers (panel state, run control).

The tests read extension state with `chrome.storage` from the panel page. Evidence (flows, run logs, results CSV, probe output) is written to `reports/e2e/`.

### Known test-environment issues

| Symptom | Cause | Handling |
|---|---|---|
| Typing into the app is very slow in tests | Chrome throttles timers in **background tabs** | The harness opens the panel in its own window and passes `--disable-background-timer-throttling` and related flags |
| `dist/ missing` | Not built | `npm run build` |
| SPA wait tests | `tests/e2e/spa-settle.spec.ts` uses `tests/fixtures/pages/spa.html`: the URL changes at once and the content 600 ms later. It fails if the runner does not wait for the page to settle | — |
| Site-access tests | `tests/e2e/site-access.spec.ts` serves the lab page as `http://shop.test` (`--host-resolver-rules`). Playwright cannot click Chrome's permission prompt, so the "granted" case uses a copy of `dist/` with the grant in its manifest | — |
| Panel says "No target tab" after the extension was idle | Before the fix (see CHANGELOG, Unreleased), Chrome stopping the idle service worker erased the target | Fixed: the target and recording are restored from session storage. Covered by `tests/e2e/target-recovery.spec.ts` |
| Selector fixtures need a change | `tests/fixtures/forms/create-order-*.html` are generated | Edit and run `python3 scripts/gen-selector-fixtures.py tests/fixtures/forms` |

---

## 7. Testing on a non-localhost site (for example staging)

1. Open the site in the active tab. The panel shows **Allow on this site** and **Allow on all sites**. You can also use the **Settings → Site access** switch, or **Where this flow may run → Grant access**. Chrome asks for permission once.
2. The extension registers its scripts for that origin and injects them into tabs that are already open.
3. Check that the host is **not** on the **production denylist**. Runs there are always blocked.

> Do not run flows that create data against production.
> Check with the app's owners which staging records are safe to use before running creation flows.

---

## 8. Production denylist through Chrome policy (administrators)

The extension reads `prodDenylist` (an array of host strings) from `chrome.storage.managed`. The schema is in `dist/managed_schema.json`. Users cannot remove these entries.

- Deliver it with Chrome enterprise policy `3rdparty → extensions → <extension-id> → prodDenylist`, for example through Google Admin or a macOS configuration profile.
- Check it at `chrome://policy`, then in the side panel under **Settings → Production denylist**. Entries show **managed by admin**.
- **Not verified:** this policy path has not been tested with a real enterprise policy. The automated tests cover the local denylist only.

---

## 9. Package a build for testers

```bash
npm run package
```

This writes `releases/smart-recorder-<version>.zip`. Test-only bundles (`spike.*`, `selector-engine.js`) are left out. The command fails if `dist/` is older than `src/` or if the manifest and `package.json` versions differ. Testers unzip it and load it with **Load unpacked** (§2).

## Run logs on disk

- Runs are kept in `chrome.storage.local` under `runs` (an array, newest last, at most 50). The live run is in `chrome.storage.session` under `ui.run`, which Chrome clears when it closes.
- `background/store.ts` writes the live run to `runs` from `publish()`: at most once a second while it is `running`, and at once on any other status (failed, paused, done, stopped). All writes to `runs` go through one queue (`editRuns`), so a save and a delete never undo each other. On a quota error the oldest runs are dropped.
- Old runs are purged (`logRetentionDays`) when a run starts and when the worker starts.
- Read them from the panel's DevTools console:

```js
(await chrome.storage.local.get("runs")).runs.map((r) => [r.flowName, r.status, new Date(r.startedAt).toLocaleString(), r.log.length])
```

- Test: `tests/e2e/run-logs.spec.ts` closes Chrome and opens it again on the same profile.
