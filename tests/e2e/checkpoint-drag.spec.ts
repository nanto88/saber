// Checkpoint "Don't ask again for this run" and auto-scroll while dragging a step, in the real extension.
// - Ticking the box and pressing Continue lets every later checkpoint of the run pass without asking;
//   Skip is off while it is ticked; the next run asks again; "Ask again" turns it off mid-run.
// - Dragging a step near the bottom / top edge of the panel scrolls it, so a step can be dropped far away.
// Self-contained: serves tests/fixtures/pages itself (no external app). Invented values only.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, startRun, waitStatus } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);
const PORT = 8092;
const LOCAL = `http://localhost:${PORT}`;

let server: Server;
let context: BrowserContext;
let panel: Page;

const send = (msg: unknown) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const flows = () => panel.evaluate(async () => ((await chrome.storage.local.get("flows")).flows ?? {}) as Record<string, { steps: Array<{ id: string }> }>);
const tid = (value: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "testid", value, baseScore: 100, score: 100, matchCount: 1, verdicts: [] }] });
const flow = (id: string, name: string, steps: Array<Record<string, unknown>>) => ({ $schema: "smart-recorder/flow/v1", id, name, version: 1, meta: { allowedOrigins: [LOCAL] }, variables: {}, steps });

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
  const extId = new URL(sw.url()).host;
  const app = await context.newPage();
  await app.goto(`${LOCAL}/lab.html`);
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(LOCAL);
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("Checkpoint: 'Don't ask again for this run' continues later checkpoints; the next run asks again; 'Ask again' turns it off", async () => {
  const f = flow("cp-skip", "Checkpoint skip", [
    { id: "c1", type: "checkpoint", message: "Submit one?" },
    { id: "a", type: "setVar", variable: "a", value: "1" },
    { id: "c2", type: "checkpoint", message: "Submit two?" },
    { id: "b", type: "setVar", variable: "b", value: "2" },
    { id: "c3", type: "checkpoint", message: "Submit three?" },
  ]);
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("cp-skip");
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-pause-each").uncheck();

  // Run 1: tick the box at the first checkpoint, the other two pass without asking.
  await startRun(panel);
  await waitStatus(panel, ["checkpoint"], 15_000);
  await expect(panel.getByTestId("sr-checkpoint-message")).toHaveText("Submit one?");
  await expect(panel.getByTestId("sr-checkpoint-continue")).toHaveText("Continue");
  await panel.getByTestId("sr-checkpoint-skip-rest").check();
  await expect(panel.getByTestId("sr-checkpoint-continue")).toHaveText("Continue all");
  await expect(panel.getByTestId("sr-checkpoint-skip")).toBeDisabled();
  await panel.getByTestId("sr-checkpoint-continue").click();
  const done = await waitStatus(panel, ["done", "checkpoint", "failed"], 15_000);
  expect(done.run!.status).toBe("done");
  expect(done.run!.log.filter((l) => l.type === "checkpoint").map((l) => `${l.stepId}:${l.status}`)).toEqual(["c1:passed", "c2:passed", "c3:passed"]);

  // Run 2: asks again (the choice lasts one run); the box starts unticked.
  await startRun(panel);
  await waitStatus(panel, ["checkpoint"], 15_000);
  await expect(panel.getByTestId("sr-checkpoint-skip-rest")).not.toBeChecked();
  await panel.getByTestId("sr-checkpoint-stop").click();
  await waitStatus(panel, ["stopped", "failed", "done"], 15_000);

  // Run 3: tick, Continue, then "Ask again" while paused at a breakpoint: the next checkpoint asks.
  expect(await send({ type: "flow:save", flow: { ...f, version: 1, steps: f.steps.map((s) => (s.id === "a" ? { ...s, breakpoint: true } : s)) } })).toMatchObject({ ok: true });
  await startRun(panel);
  await waitStatus(panel, ["checkpoint"], 15_000);
  await panel.getByTestId("sr-checkpoint-skip-rest").check();
  await panel.getByTestId("sr-checkpoint-continue").click();
  const paused = await waitStatus(panel, ["paused"], 15_000);
  expect(paused.run!.stepId).toBe("a");
  await expect(panel.getByTestId("sr-auto-continue")).toBeVisible();
  await panel.getByTestId("sr-auto-continue-off").click();
  await expect(panel.getByTestId("sr-auto-continue")).toBeHidden();
  await panel.getByTestId("sr-continue").click();
  await waitStatus(panel, ["checkpoint"], 15_000);
  await expect(panel.getByTestId("sr-checkpoint-message")).toHaveText("Submit two?");
  await panel.getByTestId("sr-checkpoint-stop").click();
  await waitStatus(panel, ["stopped", "failed", "done"], 15_000);
});

test("Drag a step: near the bottom or top edge the panel scrolls, so the step can be dropped far away", async () => {
  const n = 60;
  const steps = Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, type: "fill", target: tid("plain-input"), value: `v${i + 1}` }));
  expect(await send({ type: "flow:save", flow: flow("long-flow", "Long flow", steps) })).toMatchObject({ ok: true });
  await panel.setViewportSize({ width: 480, height: 600 });
  await panel.getByTestId("sr-flow-select").selectOption("long-flow");
  await panel.getByTestId("sr-tab-steps").click();
  await expect(panel.getByTestId(`sr-step-s${n}`)).toBeAttached();
  const scrollY = () => panel.evaluate(() => window.scrollY);
  const maxY = () => panel.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  const order = async () => (await flows())["long-flow"].steps.map((s) => s.id);
  // Playwright's emulated mouse drag sometimes delivers no dragover at all, so the drag is driven with
  // DragEvents: dragstart on the handle, ONE dragover at the given height (the pointer then rests:
  // the scroll must keep going on its own), and drop / dragend on a step. Real drags: groups.spec.ts.
  const drag = (testid: string, y: number) =>
    panel.evaluate(([id, y]) => {
      const dt = new DataTransfer();
      (window as unknown as { __dt: DataTransfer }).__dt = dt;
      document.querySelector(`[data-testid="${id}"]`)!.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
      document.elementFromPoint(240, y)!.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: 240, clientY: y, dataTransfer: dt }));
    }, [testid, y] as const);
  const dropOn = (testid: string, handle: string) =>
    panel.evaluate(([id, handle]) => {
      const dt = (window as unknown as { __dt: DataTransfer }).__dt;
      const el = document.querySelector(`[data-testid="${id}"]`)!;
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2, dataTransfer: dt }));
      el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2, dataTransfer: dt }));
      document.querySelector(`[data-testid="${handle}"]`)!.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
    }, [testid, handle] as const);

  // Down: grab s1, rest 40px above the bottom edge (outside Chromium's own thin autoscroll strip):
  // the page scrolls to its end; drop on the last step.
  await panel.evaluate(() => window.scrollTo(0, 0));
  await drag("sr-drag-s1", 560);
  await expect.poll(scrollY, { timeout: 10_000 }).toBe(await maxY());
  await dropOn(`sr-step-s${n}`, "sr-drag-s1");
  await expect.poll(async () => (await order()).slice(-2).join(",")).toBe(`s1,s${n}`);
  // After the drop nothing scrolls any more.
  const end = await scrollY();
  await panel.evaluate(() => window.scrollTo(0, 1000));
  await panel.waitForTimeout(300);
  expect(await scrollY()).toBe(1000);
  expect(end).toBeGreaterThan(1500);

  // Up: grab the last step, rest 40px below the top edge: the page scrolls to the top; drop on s2.
  await panel.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await drag(`sr-drag-s${n}`, 40);
  await expect.poll(scrollY, { timeout: 10_000 }).toBe(0);
  await dropOn("sr-step-s2", `sr-drag-s${n}`);
  await expect.poll(async () => (await order()).slice(0, 2).join(",")).toBe(`s${n},s2`);

  // In the middle of the panel a drag does not scroll.
  await panel.evaluate(() => window.scrollTo(0, 1000));
  await drag("sr-drag-s5", 300);
  await panel.waitForTimeout(300);
  expect(await scrollY()).toBe(1000);
  await panel.evaluate(() => document.querySelector('[data-testid="sr-drag-s5"]')!.dispatchEvent(new DragEvent("dragend", { bubbles: true })));
});
