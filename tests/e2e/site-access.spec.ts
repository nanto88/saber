// Site access for non-localhost pages ("Saber has no access to https://…").
//  (a) A site that is not allowed yet: the panel names it and offers "Allow on this site" / "Allow on all sites".
//  (b) After "Allow on all sites": an already-open tab gets the scripts, and recording works there.
// Chrome's own permission prompt cannot be clicked by Playwright, so (b) runs a copy of dist/ whose
// manifest already holds the all-sites grant, then sends the same "origin:grant *" the button sends.
// Needs no billing app: serves tests/fixtures/pages/lab.html as http://shop.test (mapped to 127.0.0.1).
import { test, expect, chromium } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST } from "./helpers";

test.describe.configure({ mode: "serial" });
const PORT = 8097;
const SITE = `http://shop.test:${PORT}`;

let server: Server;

async function launchWith(dist: string) {
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "sr-e2e-")), {
    channel: "chromium",
    headless: process.env.HEADED !== "1",
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, `--host-resolver-rules=MAP shop.test 127.0.0.1`],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extId = new URL(sw.url()).host;
  const app = await context.newPage();
  await app.goto(`${SITE}/lab.html`);
  const cdp = await context.newCDPSession(app);
  const [panel] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().startsWith(`chrome-extension://${extId}/sidepanel.html`)),
    cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/sidepanel.html`, newWindow: true }),
  ]);
  await panel.waitForLoadState();
  return { context, app, panel };
}

test.beforeAll(() => {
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
});
test.afterAll(() => server?.close());

test("(a) site not allowed yet: the panel names it and offers both grants; Record explains", async () => {
  const { context, panel } = await launchWith(DIST);
  try {
    await expect(panel.getByTestId("sr-access")).toContainText(`not allowed on ${SITE}`);
    await expect(panel.getByTestId("sr-allow-site")).toBeVisible();
    await expect(panel.getByTestId("sr-allow-all")).toBeVisible();
    await panel.getByTestId("sr-record").click();
    await expect(panel.getByTestId("sr-error")).toContainText("Allow on all sites");
    await panel.getByTestId("sr-tab-settings").click();
    await expect(panel.getByTestId("sr-all-sites")).not.toBeChecked();
  } finally {
    await context.close();
  }
});

test("(b) after 'Allow on all sites': the open tab becomes the target and recording works", async () => {
  const dist = mkdtempSync(join(tmpdir(), "sr-dist-"));
  cpSync(DIST, dist, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
  manifest.host_permissions = [...manifest.host_permissions, "https://*/*", "http://*/*"];
  writeFileSync(join(dist, "manifest.json"), JSON.stringify(manifest, null, 2));

  const { context, app, panel } = await launchWith(dist);
  try {
    const r = await panel.evaluate(() => chrome.runtime.sendMessage({ type: "origin:grant", origin: "*" }));
    expect(r).toMatchObject({ ok: true });
    await expect(panel.getByTestId("sr-target")).toContainText(`Target: ${SITE}`);
    await expect(panel.getByTestId("sr-access")).toBeHidden();

    await panel.getByTestId("sr-flow-select").selectOption("").catch(() => undefined);
    await panel.getByTestId("sr-record").click();
    await expect(panel.getByTestId("sr-recording")).toBeVisible();
    await app.bringToFront();
    await app.getByRole("button", { name: "Shadow apply" }).click();
    await expect
      .poll(async () => {
        const ui = (await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui)) as { recording?: { flowId: string } };
        const flows = (await panel.evaluate(async () => (await chrome.storage.local.get("flows")).flows ?? {})) as Record<string, { meta: { allowedOrigins: string[] }; steps: Array<{ type: string }> }>;
        const f = flows[ui.recording?.flowId ?? ""];
        return f ? `${f.meta.allowedOrigins.join(",")} ${f.steps.some((s) => s.type === "click")}` : "";
      })
      .toBe(`${SITE} true`);
    await panel.getByTestId("sr-stop").click();

    // New pages on any site get the scripts at load (registered for all sites), once only.
    await app.reload();
    const count = await app.evaluate(() => (window as unknown as { __smartRecorderNetHook?: boolean }).__smartRecorderNetHook === true);
    expect(count).toBe(true);

    // Revoke from the panel: the registration goes away.
    const off = await panel.evaluate(() => chrome.runtime.sendMessage({ type: "origin:revoke", origin: "*" }));
    expect(off).toMatchObject({ ok: true });
    const ids = await panel.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id));
    expect(ids).not.toContain("iso_all");

    // Grants that overlap (the panel's grant and Chrome's permissions.onAdded fire together) used to
    // fail with "Duplicate script ID 'main_…'". Now each succeeds and the scripts are registered once.
    const many = await panel.evaluate(() => Promise.all([1, 2, 3].map(() => chrome.runtime.sendMessage({ type: "origin:grant", origin: "*" }))));
    for (const r2 of many) expect(r2).toMatchObject({ ok: true });
    const twice = await panel.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id).sort());
    expect(twice).toEqual(["iso_all", "main_all"]);
    expect(await panel.evaluate(() => chrome.runtime.sendMessage({ type: "origin:revoke", origin: "*" }))).toMatchObject({ ok: true });

    // Allowed site, but no scripts registered for it (granted in chrome://extensions, or a stale
    // registration): a navigate step used to wait 30 s for nothing. The runner now injects them.
    expect(await panel.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length)).toBe(0);
    const heal = {
      $schema: "smart-recorder/flow/v1", id: "flow-heal", name: "heal", version: 1, meta: { allowedOrigins: [SITE] }, variables: {},
      steps: [
        { id: "n1", type: "navigate", url: "{{origin}}/lab.html" },
        { id: "n2", type: "click", target: { active: 0, rejected: [], candidates: [{ strategy: "role", role: "button", name: "Shadow apply", baseScore: 90, score: 90, matchCount: 1, verdicts: [] }] } },
      ],
    };
    expect(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), heal)).toMatchObject({ ok: true });
    expect(await panel.evaluate(() => chrome.runtime.sendMessage({ type: "run:start", flowId: "flow-heal", mode: { debug: false, dryRun: false, highlight: false, pauseBeforeEach: false } }))).toMatchObject({ ok: true });
    await expect
      .poll(async () => ((await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui)) as { run?: { status: string; error?: string } }).run?.status, { timeout: 25_000 })
      .toBe("done");
  } finally {
    await context.close();
  }
});
