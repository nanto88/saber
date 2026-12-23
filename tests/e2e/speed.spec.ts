// Run speed: Fast / Normal / Slow / Very slow / Custom ms pause after each step. The pause can be
// changed while a run is going, and Pause/Stop end it at once. The choice is remembered.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, runToEnd, startRun } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);
const PORT = 8094;
const ORIGIN = `http://localhost:${PORT}`;

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;
let extId = "";

const FLOW = {
  $schema: "smart-recorder/flow/v1",
  id: "flow-speed",
  name: "Speed demo",
  version: 1,
  meta: { allowedOrigins: ["http://localhost:*"] },
  variables: {},
  steps: [
    { id: "p1", type: "navigate", url: "{{origin}}/lab.html" },
    { id: "p2", type: "wait", ms: 10 },
    { id: "p3", type: "wait", ms: 10 },
    { id: "p4", type: "wait", ms: 10 },
  ],
};

type Log = Array<{ stepId: string; status: string; t: number }>;
const run = () => panel.evaluate(async () => ((await chrome.storage.session.get("ui")).ui as { run?: { status: string; log: Log; mode: { stepDelayMs?: number } } }).run);
/** Time between the end of one wait step and the end of the next (pause + 10 ms wait + messaging). */
const gaps = (log: Log) => log.filter((l) => l.stepId !== "p1").map((l, i, a) => (i ? l.t - a[i - 1].t : 0)).slice(1);

/** Starts a NEW run (waits for a new run id, not the previous run's "done") and waits for its end. */
async function runAndWait() {
  await startRun(panel);
  const s = await runToEnd(panel, 60_000);
  expect(s.run!.status).toBe("done");
  expect(s.run!.log.length, "every step ran").toBe(FLOW.steps.length);
  return (await run())!;
}

test.beforeAll(async () => {
  const dir = join(process.cwd(), "tests", "fixtures", "pages");
  server = createServer((req, res) => {
    const name = (req.url ?? "/").split("?")[0].replace(/^\//, "") || "lab.html";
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
    viewport: { width: 1000, height: 700 },
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  extId = new URL(sw.url()).host;
  app = await context.newPage();
  await app.goto(`${ORIGIN}/lab.html`);
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(ORIGIN);
  expect(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), FLOW)).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("flow-speed");
  await panel.getByTestId("sr-pause-each").uncheck();
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("Fast is the default and adds no pause", async () => {
  await expect(panel.getByTestId("sr-speed")).toHaveValue("fast");
  await expect(panel.getByTestId("sr-step-delay")).toHaveCount(0);
  const r = await runAndWait();
  expect(Math.max(...gaps(r.log))).toBeLessThan(700);
});

test("Slow waits 1.5 s after each step", async () => {
  await panel.getByTestId("sr-speed").selectOption("slow");
  const r = await runAndWait();
  expect(r.mode.stepDelayMs).toBe(1500);
  for (const g of gaps(r.log)) expect(g).toBeGreaterThanOrEqual(1500);
  for (const g of gaps(r.log)) expect(g).toBeLessThan(2500);
});

test("Custom takes a value in ms, kept within 0..60000", async () => {
  await panel.getByTestId("sr-speed").selectOption("custom");
  await panel.getByTestId("sr-step-delay").fill("800");
  await panel.getByTestId("sr-step-delay").blur();
  const r = await runAndWait();
  expect(r.mode.stepDelayMs).toBe(800);
  for (const g of gaps(r.log)) expect(g).toBeGreaterThanOrEqual(800);
  for (const g of gaps(r.log)) expect(g).toBeLessThan(1500);
  await panel.getByTestId("sr-step-delay").fill("999999");
  await panel.getByTestId("sr-step-delay").blur();
  await expect(panel.getByTestId("sr-step-delay")).toHaveValue("60000");
});

test("changing the speed during a run applies at once; Pause ends the wait", async () => {
  // 60 s per step (from the test above): without the live change this run would take minutes.
  await expect(panel.getByTestId("sr-step-delay")).toHaveValue("60000");
  await startRun(panel);
  await expect.poll(async () => (await run())?.log.length ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
  const t0 = Date.now();
  await panel.getByTestId("sr-speed").selectOption("fast");
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/done/, { timeout: 10_000 });
  expect(Date.now() - t0).toBeLessThan(5000);

  await panel.getByTestId("sr-speed").selectOption("very-slow");
  await startRun(panel);
  await expect.poll(async () => (await run())?.log.length ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
  const t1 = Date.now();
  await panel.getByTestId("sr-pause").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/paused/, { timeout: 5_000 });
  expect(Date.now() - t1).toBeLessThan(2000);
  await panel.getByTestId("sr-stop-run").click();
});

test("the chosen speed is remembered when the panel opens again", async () => {
  await panel.getByTestId("sr-speed").selectOption("normal");
  await panel.reload();
  await expect(panel.getByTestId("sr-speed")).toHaveValue("normal");
});
