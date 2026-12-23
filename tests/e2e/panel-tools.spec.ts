// Panel tools: no Debug / Dry run buttons (debugging is part of every run), Import / Export menus with
// Playwright import, flow delete with an in-panel confirmation, the page URL of each step, and
// self-heal (fallback selector) with its timing.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, REPORTS, runToEnd, startRun } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);
const PORT = 8098;
const ORIGIN = `http://localhost:${PORT}`;

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;

type Run = { status: string; log: Array<{ stepId: string; status: string; url?: string; urlAfter?: string; drift?: boolean; healMs?: number; usedCandidate?: number }> };
type FlowLike = { id: string; name: string; steps: Array<{ id: string; type: string; breakpoint?: boolean }>; groups?: Array<{ id: string; name: string }> };
const flows = () => panel.evaluate(async () => ((await chrome.storage.local.get("flows")).flows ?? {}) as Record<string, FlowLike>);
const send = (msg: unknown) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const tid = (value: string, score = 100) => ({ strategy: "testid", value, baseScore: score, score, matchCount: 1, verdicts: [] });
const role = (r: string, name: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "role", role: r, name, baseScore: 90, score: 90, matchCount: 1, verdicts: [] }] });
const base = { $schema: "smart-recorder/flow/v1", version: 1, meta: { allowedOrigins: ["http://localhost:*"] }, variables: {} };

const SPA = { ...base, id: "flow-urls", name: "URLs", steps: [
  { id: "u1", type: "navigate", url: "{{origin}}/spa.html" },
  { id: "u2", type: "click", target: role("link", "Earth channel"), page: "{{origin}}/spa.html" },
  { id: "u3", type: "click", target: role("button", "Guide") },
] };
// The main selector (testid "renamed-input") is gone; the second one still finds the field.
const HEAL = { ...base, id: "flow-heal", name: "Heal", steps: [
  { id: "h1", type: "navigate", url: "{{origin}}/lab.html" },
  { id: "h2", type: "fill", value: "healed", target: { active: 0, rejected: [], candidates: [tid("renamed-input"), tid("plain-input", 80)] } },
] };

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
    acceptDownloads: true,
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extId = new URL(sw.url()).host;
  app = await context.newPage();
  await app.goto(`${ORIGIN}/lab.html`);
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(ORIGIN);
  for (const f of [SPA, HEAL]) expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("the header shows the installed version from the manifest", async () => {
  const manifest = JSON.parse(readFileSync(join(DIST, "manifest.json"), "utf8")) as { version: string };
  await expect(panel.getByTestId("sr-version")).toHaveText(`v${manifest.version}`);
  await expect(panel.getByTestId("sr-version")).toHaveAttribute("title", `Saber version ${manifest.version}`);
});

test("no Debug or Dry run buttons; a breakpoint is a 'Pause here' option and pauses a normal run", async () => {
  await panel.getByTestId("sr-flow-select").selectOption(SPA.id);
  await expect(panel.getByTestId("sr-debug")).toHaveCount(0);
  await expect(panel.getByTestId("sr-dryrun")).toHaveCount(0);
  await expect(panel.getByTestId("sr-pause-each")).not.toBeChecked();
  const card = panel.getByTestId("sr-step-u3");
  await expect(card.getByTestId("sr-bp")).toHaveCount(0); // inside the card body, not a bare circle
  await card.getByTestId("sr-expand").click();
  await card.getByTestId("sr-bp").check();
  await expect(card.getByTestId("sr-bp-badge")).toBeVisible();
  await expect.poll(async () => (await flows())[SPA.id].steps[2].breakpoint).toBe(true);

  await startRun(panel);
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/paused/, { timeout: 60_000 });
  await expect(panel.getByTestId("sr-pause-reason")).toContainText("breakpoint on Step 3");
  await panel.getByTestId("sr-continue").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/done/, { timeout: 60_000 });
  await card.getByTestId("sr-bp").uncheck();
});

test("each step shows its page; the run log shows where it ran and where the page went", async () => {
  // Before any run of a flow: the planned page, from the navigate step before it.
  await panel.getByTestId("sr-flow-select").selectOption(HEAL.id);
  await expect(panel.getByTestId("sr-step-h1").getByTestId("sr-step-page")).toHaveText("🌐 goes to /lab.html");
  await expect(panel.getByTestId("sr-step-h2").getByTestId("sr-step-page")).toHaveText("🌐 on /lab.html");
  await panel.getByTestId("sr-flow-select").selectOption(SPA.id);
  await startRun(panel);
  const s = await runToEnd(panel, 60_000);
  const log = (s.run as unknown as Run).log;
  expect(log.find((l) => l.stepId === "u1")?.url).toBe("/spa.html");
  const click = log.find((l) => l.stepId === "u2")!;
  expect(click.url).toBe("/spa.html");
  expect(click.urlAfter).toBe("/spa.html?v=channel");
  expect(log.find((l) => l.stepId === "u3")?.url).toBe("/spa.html?v=channel");
  await expect(panel.getByTestId("sr-step-u2").getByTestId("sr-step-page")).toHaveText("🌐 ran on /spa.html → /spa.html?v=channel");
  await panel.getByTestId("sr-run-log-box").locator("summary").click();
  await expect(panel.getByTestId("sr-run-log")).toContainText("Step 2 · click");
  await expect(panel.getByTestId("sr-run-log")).toContainText("· → /spa.html?v=channel");
  await expect(panel.getByTestId("sr-run-log")).toContainText("Step 3 · click · role=button[name=\"Guide\"] ·");
});

test("self-heal: the main selector gets a head start, the fallback is used and the notice says so with its time", async () => {
  await panel.getByTestId("sr-flow-select").selectOption(HEAL.id);
  await startRun(panel);
  const s = await runToEnd(panel, 60_000);
  const step = (s.run as unknown as Run).log.find((l) => l.stepId === "h2")!;
  expect(step).toMatchObject({ status: "passed", drift: true, usedCandidate: 1 });
  expect(step.healMs!).toBeGreaterThanOrEqual(1400); // default head start 1.5 s
  expect(step.healMs!).toBeLessThan(3000);
  await expect(app.getByTestId("plain-input")).toHaveValue("healed");
  const drift = panel.getByTestId("sr-step-h2").getByTestId("sr-drift");
  await expect(drift).toContainText("Self-healed.");
  await expect(drift).toContainText("instead of Test-id after 1.");
  await panel.setViewportSize({ width: 420, height: 760 });
  await panel.getByTestId("sr-step-h2").getByTestId("sr-expand").click();
  await panel.screenshot({ path: join(REPORTS, "panel-selfheal-card.png") });
  await panel.getByTestId("sr-step-h2").getByTestId("sr-expand").click();
  await panel.getByTestId("sr-run-log-box").locator("summary").click();
  await expect(panel.getByTestId("sr-run-log")).toContainText("(self-healed after 1.");

  // Settings: no head start → the fallback is used at once.
  await panel.getByTestId("sr-tab-settings").click();
  await panel.getByTestId("sr-heal-after").fill("0");
  await panel.getByTestId("sr-heal-after").blur();
  await expect.poll(async () => panel.evaluate(async () => ((await chrome.storage.local.get("settings")).settings as { selfHeal?: { afterMs: number } }).selfHeal?.afterMs)).toBe(0);
  await panel.getByTestId("sr-tab-steps").click();
  await startRun(panel);
  const s2 = await runToEnd(panel, 60_000);
  expect((s2.run as unknown as Run).log.find((l) => l.stepId === "h2")!.healMs!).toBeLessThan(600);
});

test("self-heal extra time: a step whose element never appears waits the extra time, and the error says so", async () => {
  const flow = { ...base, id: "flow-heal-miss", name: "Heal miss", steps: [
    { id: "m1", type: "navigate", url: "{{origin}}/lab.html" },
    { id: "m2", type: "click", timeoutMs: 1000, target: { active: 0, rejected: [], candidates: [tid("gone-1"), tid("gone-2", 80)] } },
  ] };
  expect(await send({ type: "flow:save", flow })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-tab-settings").click();
  await panel.getByTestId("sr-heal-extra").fill("2000");
  await panel.getByTestId("sr-heal-extra").blur();
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-flow-select").selectOption(flow.id);
  await startRun(panel);
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/failed/, { timeout: 60_000 });
  await expect(panel.getByTestId("sr-run-error")).toContainText(/element not found after 1 s \(\+2(\.\d)? s self-heal\)/);
  await panel.getByTestId("sr-stop-run").click();
});

test("Import and Export are menus; a Playwright test imports as a flow that runs", async () => {
  await expect(panel.getByTestId("sr-export")).toHaveCount(0); // closed menu
  await panel.getByTestId("sr-export-menu").click();
  await expect(panel.getByTestId("sr-export")).toHaveText("Flow JSON (.json)");
  await expect(panel.getByTestId("sr-export-pw")).toHaveText("Playwright test (.spec.ts)");
  await panel.screenshot({ path: join(REPORTS, "panel-export-menu.png") });
  await panel.locator("h3, body").first().click({ position: { x: 5, y: 5 } }); // a click elsewhere closes it
  await expect(panel.getByTestId("sr-export")).toHaveCount(0);

  const spec = join(REPORTS, "imported-from-playwright.spec.ts");
  writeFileSync(spec, [
    "import { test, expect } from '@playwright/test';",
    "",
    "test('Lab from Playwright', async ({ page }) => {",
    `  await page.goto('${ORIGIN}/lab.html');`,
    "  await page.getByTestId('plain-input').fill('from playwright');",
    "  await page.getByTestId('shadow-note').fill('Beta');",
    "  await page.getByRole('button', { name: 'Shadow apply' }).click();",
    "  await expect(page.getByTestId('shadow-result')).toHaveText('shadow: Beta');",
    "  console.log('not a page action');",
    "});",
    "",
  ].join("\n"));
  await panel.getByTestId("sr-import-menu").click();
  await expect(panel.getByTestId("sr-import-pw")).toBeVisible();
  await panel.getByTestId("sr-import-pw-file").setInputFiles(spec);
  const summary = panel.getByTestId("sr-import-summary");
  await expect(summary).toContainText("5 steps");
  await expect(summary).toContainText(`Runs only on: ${ORIGIN}`);
  await expect(summary).toContainText("Read from a Playwright test");
  await expect(panel.getByTestId("sr-import-notes")).toContainText("1 line skipped or changed");
  await panel.getByTestId("sr-import-confirm").click();
  await expect(panel.getByTestId("sr-flow-select").locator("option:checked")).toHaveText("Lab from Playwright");
  await startRun(panel);
  const s = await runToEnd(panel, 60_000);
  expect(s.run!.status).toBe("done");
  await expect(app.getByTestId("plain-input")).toHaveValue("from playwright");
  await expect(app.getByTestId("shadow-result")).toHaveText("shadow: Beta");
});

test("deleting a flow asks inside the panel; Cancel keeps it", async () => {
  const id = (await panel.getByTestId("sr-flow-select").inputValue())!;
  await panel.getByTestId("sr-delete-flow").click();
  await expect(panel.getByTestId("sr-confirm")).toContainText('Delete "Lab from Playwright" (5 steps)?');
  await panel.getByTestId("sr-confirm-cancel").click();
  await expect(panel.getByTestId("sr-confirm")).toHaveCount(0);
  expect(Object.keys(await flows())).toContain(id);
  await panel.getByTestId("sr-delete-flow").click();
  await panel.getByTestId("sr-confirm-ok").click();
  await expect.poll(async () => Object.keys(await flows())).not.toContain(id);
});

test("Copy flow JSON puts the flow on the clipboard; Paste flow JSON reviews it and saves it back (one flow or a list)", async () => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await panel.getByTestId("sr-flow-select").selectOption(HEAL.id);
  await panel.getByTestId("sr-export-menu").click();
  await panel.getByTestId("sr-export-copy").click();
  await expect(panel.getByTestId("sr-copied")).toContainText('Copied "Heal" as JSON (2 steps)');
  const copied = await panel.evaluate(() => navigator.clipboard.readText());
  const parsed = JSON.parse(copied);
  expect(parsed).toMatchObject({ id: HEAL.id, name: "Heal" });
  expect(parsed.steps.map((s: { id: string }) => s.id)).toEqual(["h1", "h2"]);

  // gone, then pasted back
  await panel.getByTestId("sr-delete-flow").click();
  await panel.getByTestId("sr-confirm-ok").click();
  await expect.poll(async () => Object.keys(await flows())).not.toContain(HEAL.id);

  await panel.getByTestId("sr-import-menu").click();
  await panel.getByTestId("sr-import-paste").click();
  const box = panel.getByTestId("sr-paste");
  await box.getByTestId("sr-paste-ok").click();
  await expect(box.getByTestId("sr-paste-error")).toContainText("Paste the flow JSON first");
  await box.getByTestId("sr-paste-text").fill("{ not json");
  await box.getByTestId("sr-paste-ok").click();
  await expect(box.getByTestId("sr-paste-error")).toContainText("This is not JSON");
  await box.getByTestId("sr-paste-text").fill(copied);
  await box.getByTestId("sr-paste-ok").click();
  await expect(box).toHaveCount(0);
  await expect(panel.getByTestId("sr-import-summary")).toContainText("2 steps");
  await panel.getByTestId("sr-import-confirm").click();
  await expect.poll(async () => (await flows())[HEAL.id]?.steps.map((s) => s.id)).toEqual(["h1", "h2"]);
  await expect(panel.getByTestId("sr-flow-select").locator("option:checked")).toHaveText("Heal");

  // a list of flows: each is reviewed in turn
  const list = [{ ...parsed, id: "flow-paste-a", name: "Paste A" }, { ...parsed, id: "flow-paste-b", name: "Paste B" }];
  await panel.getByTestId("sr-import-menu").click();
  await panel.getByTestId("sr-import-paste").click();
  await panel.getByTestId("sr-paste-text").fill(JSON.stringify(list));
  await panel.getByTestId("sr-paste-ok").click();
  await expect(panel.getByTestId("sr-import-progress")).toContainText("File 1 of 2 · pasted flow 1");
  await panel.getByTestId("sr-import-confirm").click();
  await expect(panel.getByTestId("sr-import-progress")).toContainText("File 2 of 2 · pasted flow 2");
  await panel.getByTestId("sr-import-confirm").click();
  await expect.poll(async () => Object.keys(await flows())).toEqual(expect.arrayContaining(["flow-paste-a", "flow-paste-b"]));
});

test("rename a flow in place: the ✎ button swaps the selector for a name field", async () => {
  const done = panel.getByTestId("sr-import-done-close");
  if (await done.count()) await done.click();
  await panel.getByTestId("sr-flow-select").selectOption("flow-urls");
  await expect(panel.getByTestId("sr-flow-name")).toHaveCount(0); // no second field taking room
  const checked = panel.getByTestId("sr-flow-select").locator("option:checked");

  // Esc cancels and brings the selector back
  await panel.getByTestId("sr-rename-flow").click();
  const name = panel.getByTestId("sr-flow-name");
  await expect(name).toBeFocused();
  await expect(panel.getByTestId("sr-flow-select")).toHaveCount(0);
  await name.fill("Discarded");
  await name.press("Escape");
  await expect(checked).toHaveText("URLs");

  // Enter saves
  await panel.getByTestId("sr-rename-flow").click();
  await name.fill("URLs renamed");
  await name.press("Enter");
  await expect(checked).toHaveText("URLs renamed");
  await expect.poll(async () => (await flows())["flow-urls"]?.name).toBe("URLs renamed");

  // leaving the field saves too; an empty name keeps the old one
  await panel.getByTestId("sr-rename-flow").click();
  await name.fill("   ");
  await panel.getByTestId("sr-tab-steps").click();
  await expect(checked).toHaveText("URLs renamed");
  await panel.getByTestId("sr-rename-flow").click();
  await name.fill("URLs");
  await panel.getByTestId("sr-tab-steps").click();
  await expect.poll(async () => (await flows())["flow-urls"]?.name).toBe("URLs");
});

test("the chosen-steps bar names a group only on ✎: no field until asked, default name without it", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("flow-heal");
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-select-h1").click();
  const bar = panel.getByTestId("sr-group-bar");
  await expect(bar.getByTestId("sr-group-name")).toHaveCount(0);
  await bar.getByTestId("sr-group-name-edit").click();
  await expect(bar.getByTestId("sr-group-name")).toBeFocused();
  await bar.getByTestId("sr-group-name").fill("Never used");
  await bar.getByTestId("sr-group-name").press("Escape"); // closes the field: back to the default name
  await expect(bar.getByTestId("sr-group-name")).toHaveCount(0);
  await bar.getByTestId("sr-group-selected").click();
  await expect.poll(async () => (await flows())["flow-heal"]?.groups?.map((g) => g.name)).toEqual(["Group 1"]);
});
