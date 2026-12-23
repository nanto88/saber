// Step evidence: a screenshot per step, annotated (element outline and/or selector), password and
// sensitive fields blurred, downloaded as images (.zip), a step video (.webm) or one chronophotograph
// (.png), with the saved path shown after each export and in Settings → Downloads.
// Chrome's permission prompt cannot be clicked by Playwright, so the extension copy already holds
// <all_urls>; the panel's own request() then answers at once without a prompt.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { cpSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, REPORTS } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);
const PORT = 8093;
const ORIGIN = `http://localhost:${PORT}`;
const SECRET = "Not-A-Real-Pass-123";

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;

const role = (r: string, name: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "role", role: r, name, baseScore: 90, score: 90, matchCount: 1, verdicts: [] }] });
const testid = (v: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "testid", value: v, baseScore: 100, score: 100, matchCount: 1, verdicts: [] }] });
const FLOW = {
  $schema: "smart-recorder/flow/v1",
  id: "flow-capture",
  name: "Capture demo",
  version: 1,
  meta: { allowedOrigins: ["http://localhost:*"] },
  variables: { pw: { type: "string", sensitive: true } },
  steps: [
    { id: "c1", type: "navigate", url: "{{origin}}/lab.html" },
    { id: "c2", type: "fill", target: testid("password-input"), value: "{{pw}}" },
    { id: "c3", type: "fill", target: testid("plain-input"), value: "visible note" },
    { id: "c4", type: "click", target: role("button", "Shadow apply") },
    { id: "c5", type: "wait", ms: 100 },
  ],
};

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
  const dist = mkdtempSync(join(tmpdir(), "sr-dist-"));
  cpSync(DIST, dist, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
  manifest.host_permissions = [...manifest.host_permissions, "<all_urls>"];
  writeFileSync(join(dist, "manifest.json"), JSON.stringify(manifest, null, 2));
  context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "sr-e2e-")), {
    channel: "chromium",
    headless: process.env.HEADED !== "1",
    viewport: { width: 1000, height: 700 },
    acceptDownloads: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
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
  expect(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), FLOW)).toMatchObject({ ok: true });
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("capture each step: images (.zip) and video (.webm), annotated, sensitive field blurred", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("flow-capture");
  await panel.getByTestId("sr-capture").selectOption("both");
  await expect(panel.getByTestId("sr-capture-highlight")).toBeChecked();
  await panel.getByTestId("sr-tab-data").click();
  await panel.getByTestId("sr-runval-pw").fill(SECRET);
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/done/, { timeout: 60_000 });
  await expect(panel.getByTestId("sr-capture-error")).toHaveCount(0);

  // One capture per step plus the final one; the selector used is recorded when "Highlight element" is on.
  const caps = (await panel.evaluate(async () => {
    const run = ((await chrome.storage.session.get("ui")).ui as { run: { runId: string } }).run;
    return (await chrome.runtime.sendMessage({ type: "run:captures", runId: run.runId })).value;
  })) as Array<{ label: string; status: string; locator?: string; image: string }>;
  expect(caps.map((c) => c.label.split(" · ").slice(0, 2).join(" · "))).toEqual(["Step 1 · navigate", "Step 2 · fill", "Step 3 · fill", "Step 4 · click", "Step 5 · wait", expect.stringContaining("finished")]);
  expect(caps.slice(0, 5).every((c) => c.status === "passed")).toBe(true);
  expect(caps[3].locator).toBe('role=button[name="Shadow apply"]');
  expect(caps.every((c) => c.image.startsWith("data:image/jpeg;base64,"))).toBe(true);
  // Captures never reach chrome.storage, and the secret is not in any stored state.
  const stored = await panel.evaluate(async () => JSON.stringify({ l: await chrome.storage.local.get(null), s: await chrome.storage.session.get(null) }));
  expect(stored).not.toContain("data:image");
  expect(stored).not.toContain(SECRET);
  // The password field was marked for blurring (and the annotation layer was removed afterwards).
  expect(await app.getByTestId("password-input").getAttribute("data-sr-sensitive")).toBe("");
  expect(await app.evaluate(() => !!document.getElementById("sr-capture-blur"))).toBe(false);

  const [zipDl] = await Promise.all([panel.waitForEvent("download"), panel.getByTestId("sr-download-images").click()]);
  const zipPath = join(REPORTS, "capture-steps.zip");
  await zipDl.saveAs(zipPath);
  const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
  expect(listing).toMatch(/001-Step-1-navigate.*-passed\.png/);
  expect(listing).toMatch(/004-Step-4-click.*-passed\.png/);
  expect(listing).toMatch(/6 files/);
  execFileSync("unzip", ["-tq", zipPath]); // CRCs valid

  const [vidDl] = await Promise.all([panel.waitForEvent("download", { timeout: 60_000 }), panel.getByTestId("sr-download-video").click()]);
  const vidPath = join(REPORTS, "capture-steps.webm");
  await vidDl.saveAs(vidPath);
  const head = readFileSync(vidPath).subarray(0, 4).toString("hex");
  expect(head).toBe("1a45dfa3"); // EBML / WebM
  expect(statSync(vidPath).size).toBeGreaterThan(10_000);
});

test("chronophotograph: every step in one PNG, and the saved path is shown", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("flow-capture");
  await panel.getByTestId("sr-capture").selectOption("chrono");
  await panel.getByTestId("sr-tab-data").click();
  await panel.getByTestId("sr-runval-pw").fill(SECRET);
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/done/, { timeout: 60_000 });
  // Only the chronophotograph is offered in this mode.
  await expect(panel.getByTestId("sr-download-images")).toHaveCount(0);
  await expect(panel.getByTestId("sr-download-video")).toHaveCount(0);

  // Record what the panel asks Chrome for (Playwright stores downloads under GUID names in its own
  // folder, so the name and folder have to be checked on the request and the reported item).
  await panel.evaluate(() => {
    const w = window as unknown as { srAsked: chrome.downloads.DownloadOptions[] };
    w.srAsked = [];
    const real = chrome.downloads.download.bind(chrome.downloads);
    (chrome.downloads as { download: typeof real }).download = ((o: chrome.downloads.DownloadOptions) => (w.srAsked.push(o), real(o))) as typeof real;
  });
  const asked = () => panel.evaluate(() => (window as unknown as { srAsked: chrome.downloads.DownloadOptions[] }).srAsked.map((o) => o.filename));

  const [dl] = await Promise.all([panel.waitForEvent("download", { timeout: 60_000 }), panel.getByTestId("sr-download-chrono").click()]);
  expect(await asked()).toEqual([expect.stringMatching(/^Capture-demo-\d{4}-\d{2}-\d{6}-chronophotograph\.png$/)]);
  const file = join(REPORTS, "capture-chronophotograph.png");
  await dl.saveAs(file);
  const png = readFileSync(file);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  // 6 frames (5 steps + end) in a 3 × 2 grid under the title band: wider than one capture, and tall.
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect(width).toBeGreaterThan(1000);
  expect(height).toBeGreaterThan(400);

  // The full path Chrome saved it to is shown after the export, with a way to open its folder.
  const item = await panel.evaluate(async () => (await chrome.downloads.search({ orderBy: ["-startTime"], limit: 1 }))[0]);
  expect(item.state).toBe("complete");
  await expect(panel.getByTestId("sr-saved-path")).toHaveText(item.filename);
  await expect(panel.getByTestId("sr-saved-show")).toBeVisible();

  // Settings → Downloads shows the folder learned from that export, and the subfolder setting.
  await panel.getByTestId("sr-tab-settings").click();
  const savedDir = item.filename.replace(/[\\/][^\\/]+$/, "");
  await expect(panel.getByTestId("sr-download-dir")).toHaveText(savedDir);
  await panel.getByTestId("sr-download-subfolder").fill("../Saber evidence");
  await panel.getByTestId("sr-download-subfolder").press("Tab");
  await expect(panel.getByTestId("sr-download-dir")).toHaveText(`${savedDir}/Saber evidence`);
  // Every export goes through the same path: Flow JSON lands in the subfolder, and its path is shown.
  await panel.getByTestId("sr-export-menu").click();
  await Promise.all([panel.waitForEvent("download"), panel.getByTestId("sr-export").click()]);
  expect((await asked()).at(-1)).toBe("Saber evidence/flow-capture.flow.json");
  await expect(panel.getByTestId("sr-saved-path")).toHaveText(/^(\/|[A-Z]:\\)\S/);
  await panel.getByTestId("sr-download-subfolder").fill("");
  await panel.getByTestId("sr-download-subfolder").press("Tab");
  await panel.getByTestId("sr-tab-steps").click();
});

test("chronophotograph of a 25-step run: one image, every frame at full captured size", async () => {
  const steps = [FLOW.steps[0], ...Array.from({ length: 24 }, (_, i) => (i % 2 ? { id: `w${i}`, type: "wait", ms: 50 } : { id: `p${i}`, type: "fill", target: testid("plain-input"), value: `note ${i + 1}` }))];
  const flow = { ...FLOW, id: "flow-capture-long", name: "Long run", variables: {}, steps };
  expect(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), flow)).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("flow-capture-long");
  await panel.getByTestId("sr-capture").selectOption("chrono");
  const runOf = () => panel.evaluate(async () => ((await chrome.storage.session.get("ui")).ui as { run?: { runId: string; status: string } }).run);
  const prev = (await runOf())?.runId;
  await panel.getByTestId("sr-run").click();
  // wait for this run (not the previous test's finished one) to finish
  await expect.poll(async () => { const r = await runOf(); return r && r.runId !== prev ? r.status : ""; }, { timeout: 120_000 }).toBe("done");
  const caps = (await panel.evaluate(async () => {
    const run = ((await chrome.storage.session.get("ui")).ui as { run: { runId: string } }).run;
    return (await chrome.runtime.sendMessage({ type: "run:captures", runId: run.runId })).value;
  })) as Array<{ image: string }>;
  expect(caps.length).toBe(26); // 25 steps + end
  const frameW = await panel.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return i.width; }, caps[0].image);

  const [dl] = await Promise.all([panel.waitForEvent("download", { timeout: 120_000 }), panel.getByTestId("sr-download-chrono").click()]);
  const file = join(REPORTS, "capture-chronophotograph-25.png");
  await dl.saveAs(file);
  const png = readFileSync(file);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  // 26 frames, near-square grid, no downscaling: the sheet is several full frames wide.
  const cols = Math.round((width - 12) / (frameW + 12));
  expect(width).toBe(cols * frameW + (cols + 1) * 12);
  expect(cols).toBeGreaterThanOrEqual(4);
  expect(height / width).toBeGreaterThan(0.6);
  expect(height / width).toBeLessThan(1.6);
});

test("chronophotograph by group: one PNG with a section per group", async () => {
  const groups = [{ id: "gLogin", name: "Login" }, { id: "gForm", name: "Fill form" }, { id: "gNote", name: "Note", parent: "gForm" }];
  const steps = [
    { ...FLOW.steps[0], group: "gLogin" },
    { id: "g2", type: "fill", target: testid("plain-input"), value: "one", group: "gForm" },
    { id: "g3", type: "fill", target: testid("plain-input"), value: "two", group: "gNote" },
    { id: "g4", type: "wait", ms: 50 },
  ];
  const flow = { ...FLOW, id: "flow-capture-groups", name: "Grouped run", variables: {}, groups, steps };
  expect(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), flow)).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("flow-capture-groups");

  // Both chronophotograph options carry the star; no recommendation notice is shown.
  await panel.getByTestId("sr-capture").selectOption("images");
  await expect(panel.getByTestId("sr-capture-recommend")).toHaveCount(0);
  await expect(panel.getByTestId("sr-capture").locator("option[value=chrono]")).toContainText("★");
  await expect(panel.getByTestId("sr-capture").locator("option[value=chrono-group]")).toContainText("★");
  await panel.getByTestId("sr-capture").selectOption("chrono-group");
  await expect(panel.getByTestId("sr-capture")).toHaveValue("chrono-group");
  const runOf = () => panel.evaluate(async () => ((await chrome.storage.session.get("ui")).ui as { run?: { runId: string; status: string } }).run);
  const prev = (await runOf())?.runId;
  await panel.getByTestId("sr-run").click();
  await expect.poll(async () => { const r = await runOf(); return r && r.runId !== prev ? r.status : ""; }, { timeout: 120_000 }).toBe("done");
  await expect(panel.getByTestId("sr-download-chrono")).toHaveCount(0);
  const [dl] = await Promise.all([panel.waitForEvent("download", { timeout: 120_000 }), panel.getByTestId("sr-download-chrono-group").click()]);
  const file = join(REPORTS, "capture-chronophotograph-by-group.png");
  await dl.saveAs(file);
  const png = readFileSync(file);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  // 3 group sections + "Not in a group" (wait + end): each starts a new row, so the sheet is taller than wide.
  expect(png.readUInt32BE(20)).toBeGreaterThan(png.readUInt32BE(16));
  // Group names are written inside their own bands: the right half of the title band stays empty
  // (dark), and the first group band (just under the title) has white text in it.
  const pixels = await panel.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const x = c.getContext("2d")!;
    x.drawImage(img, 0, 0);
    const white = (x0: number, y0: number, w: number, h: number) => { const d = x.getImageData(x0, y0, w, h).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] > 200 && d[i + 2] > 200) n++; return n; };
    return { titleRight: white(img.width / 2, 0, img.width / 2 - 1, 60), firstBand: white(12, 76, img.width - 24, 34) };
  }, png.toString("base64"));
  expect(pixels.titleRight).toBe(0);
  expect(pixels.firstBand).toBeGreaterThan(50);
  await expect(panel.getByTestId("sr-saved-path")).toBeVisible();
});

test("the Saber logo and name link to the website", async () => {
  const brand = panel.getByTestId("sr-brand");
  await expect(brand).toHaveAttribute("href", "https://saber.kantongstudio.com");
  await expect(brand).toHaveAttribute("target", "_blank");
  await expect(brand).toContainText("Saber");
});

test("capture off: no captures and no download buttons", async () => {
  await panel.getByTestId("sr-capture").selectOption("off");
  await expect(panel.getByTestId("sr-capture-highlight")).toHaveCount(0);
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/done|failed/, { timeout: 60_000 });
  await expect(panel.getByTestId("sr-evidence")).toHaveCount(0);
});

test("a failed step is captured with status failed and its reason", async () => {
  const flow = { ...FLOW, id: "flow-capture-fail", steps: [FLOW.steps[0], { id: "f1", type: "click", target: role("button", "No such button"), timeoutMs: 1000 }] };
  expect(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), flow)).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("flow-capture-fail");
  await panel.getByTestId("sr-capture").selectOption("images");
  await panel.getByTestId("sr-run").click();
  await expect(panel.getByTestId("sr-run-status")).toHaveText(/failed/, { timeout: 60_000 });
  // Downloads are offered while the run waits on the failure, so the evidence can be shared at once.
  await expect(panel.getByTestId("sr-download-images")).toBeVisible();
  const caps = (await panel.evaluate(async () => {
    const run = ((await chrome.storage.session.get("ui")).ui as { run: { runId: string } }).run;
    return (await chrome.runtime.sendMessage({ type: "run:captures", runId: run.runId })).value;
  })) as Array<{ label: string; status: string; error?: string }>;
  const failed = caps.filter((c) => c.status === "failed");
  expect(failed.length).toBeGreaterThan(0);
  expect(failed[0].label).toContain("Step 2 · click");
  expect(failed[0].error).toContain("element not found");
  await panel.getByTestId("sr-stop-run").click();
});
