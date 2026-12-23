# Saber: smart browser recorder

Saber is a Chrome (Manifest V3) extension that records what you do in a web app and replays it as a **flow**. Its selector engine avoids random IDs and lets you choose how each step finds its element, so flows keep working after the app re-renders.

- Record clicks, typing, selects, dates and uploads; edit every step afterwards.
- Each step keeps several selectors (test-id, role + name, label, placeholder, text) ranked by stability; random framework ids are detected and rejected.
- Variables, CSV/JSON datasets and date expressions such as `{{today+7d}}`.
- Checkpoints before destructive clicks, pause-before-every-step debugging, run logs.
- Step groups and a flow canvas; export to a Playwright `.spec.ts`, import one back.
- Personal data typed while recording becomes a sensitive variable and is never stored in a flow.

| Folder | Contents |
|---|---|
| `src/` | Extension source: background, content script, main-world network hook, side panel, canvas, shared code |
| `src/selector` | Selector engine: candidates, random-id detectors, scope, scoring, resolver, JSON (de)serialisation |
| `tests/unit` | Vitest tests: PII masking, GraphQL parsing, element description, flows, groups, selector engine |
| `tests/e2e` | Playwright tests that load `dist/` as an extension and drive local test pages |
| `tests/spike` | The selector engine in real Chromium (speed and `getByRole` cross-check) |
| `tests/fixtures` | Local test pages and generated selector fixtures (`scripts/gen-selector-fixtures.py`) |
| `promo/` | The promo video kit |

Docs: [user guide](docs/user-guide.md) · [developer guide: run, debug and test as a Chrome extension](docs/developer-debug-guide.md) · [contributor guide](docs/contributor-guide.md) · [threat model](docs/threat-model.md) · [changelog](CHANGELOG.md)

## Commands

| Command | What it does |
|---|---|
| `npm install` | Installs the dev dependencies (Saber has no runtime dependencies) |
| `npm run build` | Bundles the extension into `dist/` |
| `npm run watch` | Rebuilds on every change |
| `npm run typecheck` | Runs `tsc --noEmit` |
| `npm run test:unit` | Runs the Vitest unit tests |
| `npm run test:coverage` | Runs unit tests with a coverage gate of 90% statements and lines on `src/selector` |
| `npm run test:spike` | Builds, then runs all Playwright tests (no external app needed) |
| `npm run check` | Runs typecheck, unit tests, coverage, build and the Playwright tests in order |
| `npm run package` | Builds a release zip into `releases/` |

## Load the extension in Chrome

1. Run `npm install` and `npm run build`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose `dist/`.
4. Open any web app on `localhost`, then click the toolbar icon to open the side panel. Other sites ask for access the first time.

Flows, settings and run logs stay in the browser's extension storage. Values that match personal-data patterns are masked, and password values are never stored in a flow.
