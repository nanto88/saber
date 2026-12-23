// Run logs survive closing Chrome: the log is saved while the run goes (not only at the end), so a
// run left on a failure, or cut off mid-run, can be read in the Logs tab after Chrome opens again.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, REPORTS } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);
const PORT = 8097;
const ORIGIN = `http://localhost:${PORT}`;
const PROFILE = mkdtempSync(join(tmpdir(), "sr-e2e-logs-"));

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;

const role = (r: string, name: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "role", role: r, name, baseScore: 90, score: 90, matchCount: 1, verdicts: [] }] });
const base = { $schema: "smart-recorder/flow/v1", version: 1, meta: { allowedOrigins: ["http://localhost:*"] }, variables: {} };
const FAIL = { ...base, id: "flow-log-fail", name: "Log fail", steps: [
  { id: "a1", type: "navigate", url: "{{origin}}/lab.html" },
  { id: "a2", type: "click", target: role("button", "Shadow apply") },
  { id: "a3", type: "click", target: role("button", "No such button"), timeoutMs: 1000 },
] };
const PASS = { ...base, id: "flow-log-pass", name: "Log pass", steps: [{ id: "b1", type: "navigate", url: "{{origin}}/lab.html" }, { id: "b2", type: "wait", ms: 10 }] };
const LONG = { ...base, id: "flow-log-long", name: "Log long", steps: [
  { id: "c1", type: "navigate", url: "{{origin}}/lab.html" },
  { id: "c2", type: "wait", ms: 10 },
  { id: "c3", type: "wait", ms: 10 },
] };

type Stored = Array<{ runId: string; flowId: string; status: string; log: unknown[] }>;
const stored = () => panel.evaluate(async () => ((await chrome.storage.local.get("runs")).runs ?? []) as Stored);
const send = (msg: unknown) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);

/** Starts Chrome on the same profile each time, so chrome.storage.local carries over (session does not). */
async function openChrome() {
  context = await chromium.launchPersistentContext(PROFILE, {
    channel: "chromium",
    headless: process.env.HEADED !== "1",
    viewport: { width: 1000, height: 700 },
    acceptDownloads: true,
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extId = new URL(sw.url()).host;
  app = context.pages()[0] ?? (await context.newPage());
  await app.goto(`${ORIGIN}/lab.html`);
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(ORIGIN);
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
  await openChrome();
  for (const f of [FAIL, PASS, LONG]) expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("a failed run is saved while it waits on the failure, and shows live in the Logs tab", async () => {
  await panel.getByTestId("sr-flow-select").selectOption(PASS.id);
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/done/, { timeout: 60_000 });
  await expect.poll(async () => (await stored()).find((r) => r.flowId === PASS.id)?.status).toBe("done");

  await panel.getByTestId("sr-flow-select").selectOption(FAIL.id);
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/failed/, { timeout: 60_000 });
  // Saved at once on the failure, before anyone presses Retry/Skip/Stop.
  await expect.poll(async () => (await stored()).find((r) => r.flowId === FAIL.id)?.status).toBe("failed");

  await panel.getByTestId("sr-tab-logs").click();
  await expect(panel.getByTestId("sr-tab-logs")).toContainText("Logs (2)");
  await expect(panel.getByTestId("sr-logs")).toContainText("failed · live");
  await expect(panel.getByTestId("sr-logs")).not.toContainText("Log pass"); // this flow only
  await panel.getByTestId("sr-logs-all").check();
  await expect(panel.getByTestId("sr-logs")).toContainText("Log pass");
  // A live run cannot be deleted; its detail links back to the run.
  const live = (await stored()).find((r) => r.flowId === FAIL.id)!;
  await panel.getByTestId(`sr-log-item-${live.runId}`).click();
  await expect(panel.getByTestId("sr-log-goto-run")).toBeVisible();
  await expect(panel.getByTestId("sr-log-delete")).toHaveCount(0);
  await panel.getByTestId("sr-logs-back").click();
});

test("log filters by level and step type, and lines are coloured per field", async () => {
  await panel.getByTestId("sr-tab-logs").click();
  await panel.getByTestId("sr-logs-all").check();
  const failed = (await stored()).find((r) => r.flowId === FAIL.id)! as unknown as { runId: string; log: { type: string }[] };
  await panel.getByTestId(`sr-log-item-${failed.runId}`).click();
  const lines = panel.getByTestId("sr-log-lines");
  const total = failed.log.length;
  await expect(panel.getByTestId("sr-log-count")).toHaveText(`${total} of ${total} lines`);
  // Level: only failed lines remain, and a level with none shows the empty note.
  await panel.getByTestId("sr-log-level").selectOption("failed");
  await expect(lines.locator("div.passed")).toHaveCount(0);
  await expect(lines.locator("div.failed").first()).toBeVisible();
  await expect(lines.locator(".lg-lvl").first()).toHaveCSS("color", "rgb(242, 73, 92)");
  await panel.getByTestId("sr-log-level").selectOption("skipped");
  await expect(panel.getByTestId("sr-log-none")).toBeVisible();
  // Step type: one type only.
  await panel.getByTestId("sr-log-level").selectOption("all");
  const type = failed.log[0].type;
  await panel.getByTestId("sr-log-type").selectOption(type);
  await expect(lines.locator(".lg-step")).toHaveCount(failed.log.filter((l) => l.type === type).length);
  await panel.getByTestId("sr-log-type").selectOption("all");
  await expect(lines.locator(".lg-time").first()).toBeVisible();
  await panel.getByTestId("sr-logs-back").click();
});

test("after Chrome closes and opens again, the failed run's log is on the Steps and Logs tabs", async () => {
  await context.close(); // Chrome closed while the run waits on the failure
  await openChrome();
  expect((await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui as { run?: unknown } | undefined))?.run ?? null).toBeNull();

  await panel.getByTestId("sr-flow-select").selectOption(FAIL.id);
  const last = panel.getByTestId("sr-last-run");
  await expect(last).toContainText("Last run: failed");
  await expect(last).toContainText("failed at Step 3 · click");
  await panel.getByTestId("sr-last-run-log").click();

  await expect(panel.getByTestId("sr-log-status")).toHaveText("failed");
  await expect(panel.getByTestId("sr-log-note")).toContainText("waiting on this failure");
  await expect(panel.getByTestId("sr-log-error")).toContainText("Failed at Step 3 · click");
  await expect(panel.getByTestId("sr-log-error")).toContainText('role=button[name="No such button"] → 0 found');
  const lines = panel.getByTestId("sr-log-lines");
  await expect(lines).toContainText("✓ Step 1 · navigate");
  await expect(lines).toContainText('✓ Step 2 · click · role=button[name="Shadow apply"]');
  await expect(lines).toContainText("✕ Step 3 · click");
  await panel.setViewportSize({ width: 420, height: 760 });
  await panel.screenshot({ path: join(REPORTS, "run-logs-detail.png") });

  const [dl] = await Promise.all([panel.waitForEvent("download"), panel.getByTestId("sr-log-export-csv").click()]);
  const csvPath = join(REPORTS, "run-log.csv");
  await dl.saveAs(csvPath);
  const csv = readFileSync(csvPath, "utf8").trim().split(/\r?\n/);
  expect(csv[0]).toBe("#,time,group,step,status,ms,row,page,page after,selector,self-healed,error");
  expect(csv).toHaveLength(4);
  expect(csv[3]).toMatch(/^3,.*,failed,/);
  expect(csv[3]).toContain("element not found");
  expect(csv[1]).toContain(",/lab.html,"); // the page each step ran on

  const [jdl] = await Promise.all([panel.waitForEvent("download"), panel.getByTestId("sr-log-export-json").click()]);
  const json = JSON.parse(readFileSync(await jdl.path(), "utf8"));
  expect(json).toMatchObject({ flowId: FAIL.id, status: "failed" });
  expect(json.log).toHaveLength(3);
});

test("a run cut off mid-way by closing Chrome shows as interrupted, with the steps it got through", async () => {
  // A 60 s pause after each step keeps the run in the middle while Chrome closes.
  const started = await send({ type: "run:start", flowId: LONG.id, mode: { debug: false, dryRun: false, highlight: false, pauseBeforeEach: false, stepDelayMs: 60_000 } });
  expect(started).toMatchObject({ ok: true });
  await expect.poll(async () => (await stored()).find((r) => r.flowId === LONG.id)?.log.length ?? 0, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await context.close();
  await openChrome();

  await panel.getByTestId("sr-flow-select").selectOption(LONG.id);
  await expect(panel.getByTestId("sr-last-run")).toContainText("Last run: interrupted");
  await panel.getByTestId("sr-last-run-log").click();
  await expect(panel.getByTestId("sr-log-status")).toHaveText("interrupted");
  await expect(panel.getByTestId("sr-log-note")).toContainText("closed before this run ended");
  await expect(panel.getByTestId("sr-log-lines")).toContainText("✓ Step 1 · navigate");
  await expect(panel.getByTestId("sr-log-lines")).not.toContainText("Step 3");
});

test("delete one log, then all of them", async () => {
  await panel.getByTestId("sr-logs-back").click();
  await panel.getByTestId("sr-logs-all").check();
  await expect(panel.locator('[data-testid^="sr-log-item-"]')).toHaveCount(3);
  await panel.screenshot({ path: join(REPORTS, "run-logs-list.png") });
  const first = (await stored()).find((r) => r.flowId === PASS.id)!;
  await panel.getByTestId(`sr-log-item-${first.runId}`).click();
  await panel.getByTestId("sr-log-delete").click();
  await panel.getByTestId("sr-confirm-ok").click();
  await expect(panel.locator('[data-testid^="sr-log-item-"]')).toHaveCount(2);
  expect((await stored()).map((r) => r.flowId)).not.toContain(PASS.id);

  await panel.getByTestId("sr-logs-clear").click();
  await panel.getByTestId("sr-confirm-cancel").click(); // Cancel keeps them
  await expect(panel.locator('[data-testid^="sr-log-item-"]')).toHaveCount(2);
  await panel.getByTestId("sr-logs-clear").click();
  await panel.getByTestId("sr-confirm-ok").click();
  await expect(panel.getByTestId("sr-logs-empty")).toBeVisible();
  expect(await stored()).toEqual([]);
});
