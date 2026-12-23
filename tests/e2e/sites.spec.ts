// A flow made on one site, run on another: the run box offers "Allow on this site too", the
// Variables tab shows and edits the site {{origin}} stands for and the flow's sites, a navigate to a
// site outside the list fails clearly, and values the run needs (passwords from the recording) are
// asked for in the run box and never stored.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, runToEnd, startRun, uiState } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);
const PORT = 8099 + 2;
const LOCAL = `http://localhost:${PORT}`;
const OTHER = `http://127.0.0.1:${PORT}`; // a different site (origin) for the browser
const SECRET = "Not-A-Real-Pass-456";

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;

type FlowLike = { meta: { allowedOrigins: string[] }; variables: Record<string, { default?: string }> };
const flows = () => panel.evaluate(async () => ((await chrome.storage.local.get("flows")).flows ?? {}) as Record<string, FlowLike>);
const send = (msg: unknown) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const tid = (value: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "testid", value, baseScore: 100, score: 100, matchCount: 1, verdicts: [] }] });
const flow = (id: string, steps: unknown[], extra: Record<string, unknown> = {}) => ({ $schema: "smart-recorder/flow/v1", id, name: id, version: 1, meta: { allowedOrigins: [OTHER] }, variables: {}, steps, ...extra });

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
  app = await context.newPage();
  await app.goto(`${LOCAL}/lab.html`);
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(LOCAL);
  const flowsToSave = [
    flow("on-other", [{ id: "a1", type: "fill", target: tid("plain-input"), value: "allowed here now" }]),
    flow("opens-local", [{ id: "b1", type: "navigate", url: `${LOCAL}/lab.html` }]),
    flow("later-other", [{ id: "e1", type: "navigate", url: "{{origin}}/lab.html" }, { id: "e2", type: "navigate", url: `${OTHER}/lab.html` }], { meta: { allowedOrigins: [LOCAL] } }),
    flow("needs-pw", [{ id: "c1", type: "navigate", url: "{{origin}}/lab.html" }, { id: "c2", type: "fill", target: tid("password-input"), value: "{{password4}}" }], { variables: { password4: { type: "string", sensitive: true, required: true } }, meta: { allowedOrigins: [OTHER, LOCAL] } }),
    flow("fixed-site", [{ id: "d1", type: "navigate", url: "{{origin}}/lab.html" }, { id: "d2", type: "fill", target: tid("plain-input"), value: "on the fixed site" }]),
  ];
  for (const f of flowsToSave) expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("tab on another site: the run box says so and 'Allow on this site too' fixes it", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("on-other");
  const notice = panel.getByTestId("sr-origin-mismatch");
  await expect(notice).toContainText(`set to run on ${OTHER}`);
  await expect(notice).toContainText(`now run on ${LOCAL} (the open tab)`);
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-error")).toContainText(`but the open tab is ${LOCAL}. Press "Allow on this site too"`);
  await notice.getByTestId("sr-allow-flow-here").click();
  await expect.poll(async () => (await flows())["on-other"].meta.allowedOrigins).toEqual([OTHER, LOCAL]);
  await expect(notice).toHaveCount(0);
  await startRun(panel);
  expect((await runToEnd(panel, 60_000)).run!.status).toBe("done");
  await expect(app.getByTestId("plain-input")).toHaveValue("allowed here now");
});

test("a navigate to a site outside the flow's list: refused before the run (first step) or fails at the step", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("opens-local");
  await panel.getByTestId("sr-run").click();
  // It would open the open tab's own site, which is not allowed: refused before the run, with the fix.
  await expect(panel.getByTestId("sr-error")).toContainText(`This flow is set to run on ${OTHER}, but the open tab is ${LOCAL}`);

  await panel.getByTestId("sr-flow-select").selectOption("later-other");
  await startRun(panel);
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/failed/, { timeout: 60_000 });
  await expect(panel.getByTestId("sr-run-error")).toContainText("Failed at Step 2 · navigate");
  await expect(panel.getByTestId("sr-run-error")).toContainText(`this step opens ${OTHER}, which is not in the flow's sites (${LOCAL})`);
  await panel.getByTestId("sr-stop-run").click();
});

test("values the run needs are asked for in the run box, used, and not stored unless kept", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("needs-pw");
  const box = panel.getByTestId("sr-needed-values");
  await expect(box).toContainText("password4");
  await expect(box.getByTestId("sr-needval-password4")).toHaveAttribute("type", "password");
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-error")).toContainText("Values needed for this run: password4. Passwords and personal data are kept only when you choose Keep");
  await box.getByTestId("sr-needval-password4").fill(SECRET);
  await box.getByTestId("sr-needval-password4").blur();
  await expect(box).toHaveCount(0);
  await startRun(panel);
  expect((await runToEnd(panel, 60_000)).run!.status).toBe("done");
  await expect(app.getByTestId("password-input")).toHaveValue(SECRET);
  const stored = await panel.evaluate(async () => JSON.stringify({ l: await chrome.storage.local.get(null), s: await chrome.storage.session.get(null) }));
  expect(stored).not.toContain(SECRET);
});

test("Variables tab: origin is shown and editable; a fixed site is used for {{origin}}", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("fixed-site");
  await expect(panel.getByTestId("sr-origin-mismatch")).toContainText(`now run on ${LOCAL}`); // {{origin}} = the tab
  await panel.getByTestId("sr-tab-data").click();
  const site = panel.getByTestId("sr-site-vars");
  await expect(site.getByTestId("sr-origin-now")).toHaveText(`{{origin}} in steps is now ${LOCAL} (the open tab's site).`);
  await expect(site.getByTestId("sr-v-origins")).toContainText(OTHER);
  // A path after the site is dropped; the site becomes {{origin}} for this flow.
  await site.getByTestId("sr-origin-fixed").fill(`${OTHER}/some/page?x=1`);
  await site.getByTestId("sr-origin-fixed").blur();
  await expect.poll(async () => (await flows())["fixed-site"].variables.origin?.default).toBe(OTHER);
  await expect(site.getByTestId("sr-origin-now")).toHaveText(`{{origin}} in steps is now ${OTHER} (fixed for this flow).`);
  // Add a site by hand in the same place.
  await site.getByTestId("sr-v-new-origin").fill("https://staging.example.test/login");
  await site.getByTestId("sr-v-add-origin").click();
  await expect.poll(async () => (await flows())["fixed-site"].meta.allowedOrigins).toEqual([OTHER, "https://staging.example.test"]);

  await panel.getByTestId("sr-tab-steps").click();
  await expect(panel.getByTestId("sr-origin-mismatch")).toHaveCount(0); // starts by opening the fixed site
  await startRun(panel);
  expect((await runToEnd(panel, 60_000)).run!.status).toBe("done");
  expect(app.url()).toBe(`${OTHER}/lab.html`);
  await expect(app.getByTestId("plain-input")).toHaveValue("on the fixed site");

  await panel.getByTestId("sr-tab-data").click();
  await site.getByTestId("sr-origin-auto").click();
  await expect.poll(async () => (await flows())["fixed-site"].variables.origin).toBeUndefined();
});

test("recording a password: named after the field, kept only after Keep, used by the next run, Forget removes it", async () => {
  const EMAIL = "someone@fake-mail.test";
  const dump = () => panel.evaluate(async () => JSON.stringify({ l: await chrome.storage.local.get(null), s: await chrome.storage.session.get(null) }));
  const keptOf = async (id: string) => Object.keys(((await panel.evaluate(() => chrome.storage.local.get("kept"))).kept as Record<string, object> | undefined)?.[id] ?? {});
  await app.goto(`${LOCAL}/lab.html`);
  await expect(panel.getByTestId("sr-target")).toContainText(LOCAL);
  await panel.getByTestId("sr-flow-select").selectOption("");
  await panel.getByTestId("sr-record").click();
  await expect(panel.getByTestId("sr-recording")).toBeVisible();
  const id = (await uiState(panel)).recording!.flowId;
  await app.bringToFront();
  await app.getByTestId("password-input").fill(SECRET);
  await app.getByTestId("email-input").fill(EMAIL);
  await panel.bringToFront();
  await panel.getByTestId("sr-stop").click();

  // The steps use variables named after the fields; nothing typed is in the flow.
  const steps = (await flows())[id] as unknown as { steps: Array<{ type: string; value?: string }> };
  expect(steps.steps.filter((s) => s.type === "fill").map((s) => s.value)).toEqual(["{{password}}", "{{email}}"]);
  // Asked to keep them; while waiting for the answer they are encrypted (not in storage as text).
  const box = panel.getByTestId("sr-keep-values");
  await expect(box.getByTestId("sr-keep-password")).toBeChecked();
  await expect(box.getByTestId("sr-keep-email")).toBeChecked();
  expect(await dump()).not.toContain(SECRET);
  expect(await dump()).not.toContain(EMAIL);
  await box.getByTestId("sr-keep-email").uncheck();
  await expect(box.getByTestId("sr-keep-ok")).toHaveText("Keep 1 of 2");
  await box.getByTestId("sr-keep-ok").click();
  await expect(box).toHaveCount(0);
  await expect.poll(() => keptOf(id)).toEqual(["password"]);
  const after = await dump();
  expect(after).not.toContain(SECRET);
  expect(after).not.toContain(EMAIL);
  expect(after).not.toContain('"typed":{"' + id); // the unkept e-mail was dropped

  // Next run: the kept password is filled without asking; the e-mail is asked for.
  await app.getByTestId("password-input").fill("");
  await panel.getByTestId("sr-tab-steps").click();
  const need = panel.getByTestId("sr-needed-values");
  await expect(need.getByTestId("sr-needval-email")).toBeVisible();
  await expect(need.getByTestId("sr-needval-password")).toHaveCount(0);
  await need.getByTestId("sr-needval-email").fill(EMAIL);
  await need.getByTestId("sr-needval-email").blur();
  await startRun(panel);
  expect((await runToEnd(panel, 60_000)).run!.status).toBe("done");
  await expect(app.getByTestId("password-input")).toHaveValue(SECRET);
  await expect(app.getByTestId("email-input")).toHaveValue(EMAIL);
  expect(await dump()).not.toContain(SECRET);

  // Forget (with confirmation): the run asks for the password again.
  await panel.getByTestId("sr-tab-data").click();
  await expect(panel.getByTestId("sr-kept-password")).toContainText("kept on this computer");
  await panel.getByTestId("sr-forget-password").click();
  await panel.getByTestId("sr-confirm-ok").click();
  await expect.poll(() => keptOf(id)).toEqual([]);
  await expect(panel.getByTestId("sr-notkept-password")).toBeVisible();
  await panel.getByTestId("sr-tab-steps").click();
  await expect(panel.getByTestId("sr-needval-password")).toBeVisible();
});
