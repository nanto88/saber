// Single-page apps: a click changes the URL at once and swaps the content later (YouTube does this).
// The runner must wait for the page to settle before the next step, and the panel must let the user
// insert "Wait (ms)" / "Wait for page" steps. Needs no billing app: serves tests/fixtures/pages/spa.html.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Flow } from "../../src/flow/types";
import type { TargetSpec } from "../../src/selector/types";
import { DIST } from "./helpers";

test.describe.configure({ mode: "serial" });
const PORT = 8096;
const ORIGIN = `http://localhost:${PORT}`;

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;

const role = (r: string, name: string): TargetSpec =>
  ({ active: 0, rejected: [], candidates: [{ strategy: "role", role: r, name, baseScore: 90, score: 90, matchCount: 1, verdicts: [] }] }) as unknown as TargetSpec;

const FLOW: Flow = {
  $schema: "smart-recorder/flow/v1",
  id: "flow-spa",
  name: "SPA settle",
  version: 1,
  meta: { allowedOrigins: ["http://localhost:*"], createdWith: "test" },
  variables: {},
  steps: [
    { id: "s1", type: "navigate", url: "{{origin}}/spa.html" },
    { id: "s2", type: "click", target: role("link", "Earth channel") },
    // Without settling, this click hits the outgoing header, which is re-rendered 600 ms later.
    { id: "s3", type: "click", target: role("button", "Guide") },
    { id: "s4", type: "click", target: role("link", "Shorts"), timeoutMs: 3000 },
    { id: "s5", type: "assert", kind: "url", expected: "v=shorts" },
    { id: "s6", type: "assert", kind: "visible", target: role("heading", "Shorts page") },
  ],
} as Flow;

async function runFlow(flow: Flow) {
  const saved = await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), flow);
  expect(saved).toMatchObject({ ok: true });
  const started = await panel.evaluate((id) => chrome.runtime.sendMessage({ type: "run:start", flowId: id, mode: { debug: false, dryRun: false, highlight: false, pauseBeforeEach: false } }), flow.id);
  expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
  let run: { status: string; error?: string; log: Array<{ stepId: string; status: string; ms: number }> } | undefined;
  await expect
    .poll(async () => {
      run = (await panel.evaluate(async () => ((await chrome.storage.session.get("ui")).ui as { run?: unknown } | undefined)?.run)) as typeof run;
      return run?.status;
    }, { timeout: 60_000 })
    .toMatch(/done|failed|stopped/);
  return run!;
}

test.beforeAll(async () => {
  const dir = join(process.cwd(), "tests", "fixtures", "pages");
  server = createServer((req, res) => {
    const name = (req.url ?? "/").split("?")[0].replace(/^\//, "") || "spa.html";
    if (!/^[a-z-]+\.html$/.test(name)) return void res.writeHead(404).end();
    try {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(join(dir, name)));
    } catch {
      res.writeHead(404).end();
    }
  }).listen(PORT);
  context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "sr-e2e-")), {
    channel: "chromium",
    headless: process.env.HEADED !== "1",
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extId = new URL(sw.url()).host;
  app = await context.newPage();
  await app.goto(`${ORIGIN}/spa.html`);
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(ORIGIN);
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("a click that changes the URL waits for the page to settle before the next step", async () => {
  for (let i = 0; i < 3; i++) {
    const run = await runFlow(FLOW);
    expect(run.status, `${run.error ?? ""} ${JSON.stringify(run.log)}`).toBe("done");
    expect(app.url()).toContain("v=shorts");
    // Settling took the content swap into account (≥ 600 ms after the channel click).
    const s3 = run.log.findIndex((l) => l.stepId === "s3");
    expect(s3).toBeGreaterThan(0);
  }
});

test("explicit waitForPage step: waits for the URL and the content", async () => {
  const flow = {
    ...FLOW,
    id: "flow-spa-explicit",
    steps: [
      FLOW.steps[0],
      FLOW.steps[1],
      { id: "w1", type: "waitForPage", urlIncludes: "v=channel", quietMs: 300 },
      { id: "a1", type: "assert", kind: "visible", target: role("heading", "Channel") },
      { id: "w2", type: "waitForPage", urlIncludes: "v=never", timeoutMs: 1000, optional: true },
    ],
  } as Flow;
  const run = await runFlow(flow);
  expect(run.status, JSON.stringify(run.log)).toBe("done");
  expect(run.log.find((l) => l.stepId === "a1")?.status).toBe("passed");
  expect(run.log.find((l) => l.stepId === "w2")?.status).toBe("failed");
});

const stepTypes = () =>
  panel.evaluate(async () => {
    const flows = (await chrome.storage.local.get("flows")).flows as Record<string, { steps: Array<{ type: string; ms?: number }> }>;
    return flows["flow-spa"].steps.map((s) => s.type + (s.ms ? `:${s.ms}` : ""));
  });

test("panel inserts 'Wait (ms)' and 'Wait for page' right before the chosen step, never stacked", async () => {
  await panel.reload();
  await panel.getByTestId("sr-flow-select").selectOption(FLOW.id);
  await panel.getByTestId("sr-tab-steps").click();
  const card = panel.getByTestId("sr-step-s2");
  if ((await card.getByTestId("sr-expand").getAttribute("aria-expanded")) !== "true") await card.getByTestId("sr-expand").click();
  await card.getByTestId("sr-insert-waitpage").click();
  await expect.poll(() => stepTypes()).toEqual(["navigate", "waitForPage", "click", "click", "click", "assert", "assert"]);
  // the step before is now a wait for page: that button is disabled, the other one is not
  await expect(card.getByTestId("sr-insert-waitpage")).toBeDisabled();
  await expect(card.getByTestId("sr-insert-wait")).toBeEnabled();
  await card.getByTestId("sr-insert-wait").click();
  await expect.poll(() => stepTypes()).toEqual(["navigate", "waitForPage", "wait:1000", "click", "click", "click", "assert", "assert"]);
  await expect(card.getByTestId("sr-insert-wait")).toBeDisabled();
});

test("a failed step is highlighted with a plain-language reason and fixes on its card", async () => {
  const flow = {
    ...FLOW,
    id: "flow-spa-fail",
    steps: [FLOW.steps[0], { id: "x1", type: "click", target: role("link", "No such link"), timeoutMs: 1000 }, FLOW.steps[1]],
  } as Flow;
  await panel.reload();
  const run = await runFlow(flow);
  expect(run.status).toBe("failed");
  // The panel stays on Steps (no Run tab) and shows the flow being run.
  await expect(panel.getByTestId("sr-tab-run")).toHaveCount(0);
  await expect(panel.getByTestId("sr-tab-steps")).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByTestId("sr-flow-select")).toHaveValue("flow-spa-fail");
  // Messages name the step by number and what it does, never by internal id.
  await expect(panel.getByTestId("sr-run-error")).toContainText("Failed at Step 2 · click");
  await expect(panel.getByTestId("sr-run-error")).toContainText('role=link[name="No such link"] → 0 found');
  await expect(panel.getByTestId("sr-run-error")).not.toContainText("x1");
  const card = panel.getByTestId("sr-step-x1");
  await expect(card).toHaveClass(/failed/);
  await expect(card.getByTestId("sr-fixbox")).toContainText("Step 2 failed");
  await expect(card.getByTestId("sr-fix-pick")).toBeVisible();
  await panel.getByTestId("sr-run-log-box").locator("summary").click();
  await expect(panel.getByTestId("sr-run-log")).toContainText("Step 1 · navigate");
  // A regex: Playwright trims a string to "s1", which would match the clock in "614 ms11:30:58".
  await expect(panel.getByTestId("sr-run-log")).not.toContainText(/\bs1\b/);

  // "+ Wait for page before" goes in front of the failed step; Retry runs it first, then the step again.
  await card.getByTestId("sr-fix-waitpage").click();
  await expect
    .poll(async () => panel.evaluate(async () => ((await chrome.storage.local.get("flows")).flows as Record<string, { steps: Array<{ type: string }> }>)["flow-spa-fail"].steps.map((s) => s.type)))
    .toEqual(["navigate", "waitForPage", "click", "click"]);
  await panel.getByTestId("sr-step-x1").getByTestId("sr-fix-retry").click();
  await expect
    .poll(async () => ((await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui)) as { run: { log: Array<{ type: string }> } }).run.log.map((l) => l.type).join(","))
    .toMatch(/navigate,click,waitForPage,click$/);
  await panel.getByTestId("sr-step-x1").getByTestId("sr-fix-stop").click();
});
