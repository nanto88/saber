// Regression: the panel showed "No target tab" and Record stayed disabled when
//  (a) the extension was (re)loaded after the app tab was opened (no content script in the tab), or
//  (b) Chrome stopped the idle service worker, which wiped the in-memory target.
// Needs no billing app: serves tests/fixtures/pages/lab.html on localhost.
import { test, expect, chromium, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST } from "./helpers";

test.describe.configure({ mode: "serial" });
const PORT = 8098;
const DEBUG_PORT = 9338;
const LAB = `http://localhost:${PORT}/lab.html`;

let server: Server;
let context: BrowserContext;
let app: Page;

const newestWorker = async (ctx: BrowserContext, old?: Worker) => {
  for (let i = 0; i < 100; i++) {
    const w = ctx.serviceWorkers().find((s) => s !== old && s.url().endsWith("/background.js"));
    if (w) return w;
    await new Promise((r) => setTimeout(r, 100));
  }
  return ctx.waitForEvent("serviceworker");
};

let extId = "";

/** Opens the panel in its own window (like the real side panel, the app tab stays active). */
async function openPanel(): Promise<Page> {
  const cdp = await context.newCDPSession(app);
  const [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await cdp.detach();
  await panel.waitForLoadState();
  return panel;
}

async function recordOneClick(panel: Page) {
  await panel.getByTestId("sr-flow-select").selectOption("").catch(() => undefined);
  await panel.getByTestId("sr-record").click();
  await expect(panel.getByTestId("sr-recording")).toBeVisible();
  await app.bringToFront();
  await app.getByRole("button", { name: "Shadow apply" }).click();
  await expect
    .poll(async () => {
      const ui = (await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui)) as { recording?: { flowId: string } };
      const flows = (await panel.evaluate(async () => (await chrome.storage.local.get("flows")).flows ?? {})) as Record<string, { steps: Array<{ type: string }> }>;
      return flows[ui.recording?.flowId ?? ""]?.steps.some((s) => s.type === "click") ?? false;
    })
    .toBe(true);
  await panel.getByTestId("sr-stop").click();
  await expect(panel.getByTestId("sr-recording")).toBeHidden();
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
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, `--remote-debugging-port=${DEBUG_PORT}`],
  });
  extId = new URL((await newestWorker(context)).url()).host;
  app = await context.newPage();
  await app.goto(LAB);
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

/** Stops the extension's service worker, as Chrome does after ~30 s idle; proves the restart. */
async function stopWorker() {
  const sw = await newestWorker(context);
  await sw.evaluate(() => ((globalThis as { __alive?: boolean }).__alive = true));
  const targets = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()) as Array<{ id: string; type: string; url: string }>;
  const t = targets.find((x) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${extId}/`));
  expect(t, "extension service worker target").toBeTruthy();
  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/close/${t?.id}`);
  // The old instance is gone; whatever messages it next (panel, content script) starts a fresh one.
  await expect.poll(() => sw.evaluate(() => 1).then(() => "alive", () => "gone")).toBe("gone");
}

test("(a) tab opened earlier, worker restarted with nothing stored: panel finds the tab and Record works", async () => {
  // Extension reload = stored target gone + worker restarted. (chrome.runtime.reload itself disables
  // an unpacked extension under automation, so the two effects are reproduced separately.)
  const sw = await newestWorker(context);
  await sw.evaluate(() => chrome.storage.session.clear());
  await stopWorker();
  const panel = await openPanel();
  await expect(panel.getByTestId("sr-target")).toContainText(`Target: http://localhost:${PORT}`);
  // The re-injection path used for tabs without a live content script must be allowed on localhost.
  const injected = await (await newestWorker(context)).evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "http://localhost/*" });
    await chrome.scripting.executeScript({ target: { tabId: tab.id as number, allFrames: true }, files: ["content.js"] });
    return true;
  });
  expect(injected).toBe(true);
  await recordOneClick(panel);
  await panel.close();
});

test("(b) worker stopped while recording: target and recording come back", async () => {
  const panel = await openPanel();
  await expect(panel.getByTestId("sr-target")).toContainText(`Target: http://localhost:${PORT}`);
  await panel.getByTestId("sr-flow-select").selectOption("").catch(() => undefined);
  await panel.getByTestId("sr-record").click();
  await expect(panel.getByTestId("sr-recording")).toBeVisible();
  await stopWorker();
  await app.bringToFront();
  await app.getByRole("button", { name: "Shadow apply" }).click();
  await expect
    .poll(async () => {
      const ui = (await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui)) as { recording?: { flowId: string } };
      const flows = (await panel.evaluate(async () => (await chrome.storage.local.get("flows")).flows ?? {})) as Record<string, { steps: Array<{ type: string }> }>;
      return flows[ui.recording?.flowId ?? ""]?.steps.some((s) => s.type === "click") ?? false;
    })
    .toBe(true);
  await panel.getByTestId("sr-stop").click();
  await expect(panel.getByTestId("sr-recording")).toBeHidden();
  await panel.close();
});

test("(c) no web tab at all: Record explains what to do instead of doing nothing", async () => {
  await app.goto("about:blank");
  const panel = await openPanel();
  await panel.getByTestId("sr-record").click();
  await expect(panel.getByTestId("sr-error")).toContainText("open the page to record");
  await expect(panel.getByTestId("sr-find-target")).toBeVisible();
  await panel.getByTestId("sr-find-target").click();
  await expect(panel.getByTestId("sr-error")).toContainText("open the page to record");
  // Loading the app page sets the target by itself; the button goes away.
  await app.goto(LAB);
  await expect(panel.getByTestId("sr-target")).toContainText(`Target: http://localhost:${PORT}`);
  await expect(panel.getByTestId("sr-find-target")).toBeHidden();
});
