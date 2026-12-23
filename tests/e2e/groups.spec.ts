// Phase 6: step groups, flow / group variables and stacking, in the real extension.
// - Record with "Save group & continue": a password typed in a group becomes that group's variable;
//   it is kept encrypted under the group key and used by the next run.
// - Group selected, a subgroup, and a third level refused.
// - Stack a saved flow: a linked variable with another type blocks until Rename; Undo.
// - Run with a skipped group, Run group, Run from here; the log shows skipped steps.
// - Import several files at once: review each, skip a bad one, then stack them into a new flow.
// - A panel error closes with ✕.
// - ▶ Run during a run restarts it; Test step keeps a live run; Stop after a worker restart.
// - Find step on hover: page outline, panel scrolls to the step (collapsed group, shared element, shadow root).
// - Group panels: ⇄ moves a step to a group / out / a new group; drag a step onto a group or a step.
// - + Add group: an empty panel, renamed in place, filled by its own Pick / + Add step and by a drop.
// - Hover a step card: its element is outlined in the page; not on this page: the card offers Open page.
// - ⚡ Auto group: groups by Save and form section; Undo restores the flow; Keep keeps it.
// Invented values only.
import { test, expect, chromium, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, runToEnd, startRun, uiState } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);
const PORT = 8091;
const LOCAL = `http://localhost:${PORT}`;
const SECRET = "Not-A-Real-Group-Pass-789";

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;

type G = { id: string; name: string; parent?: string; source?: { flowId: string }; variables?: Record<string, { type: string; sensitive?: boolean; default?: string }> };
type F = { id: string; name: string; version: number; groups?: G[]; variables: Record<string, { type: string; sensitive?: boolean; default?: string }>; steps: Array<{ id: string; type: string; value?: string; group?: string }> };
const flows = () => panel.evaluate(async () => ((await chrome.storage.local.get("flows")).flows ?? {}) as Record<string, F>);
const send = (msg: unknown) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const dump = () => panel.evaluate(async () => JSON.stringify({ l: await chrome.storage.local.get(null), s: await chrome.storage.session.get(null) }));
const keptOf = async (id: string) => Object.keys(((await panel.evaluate(() => chrome.storage.local.get("kept"))).kept as Record<string, object> | undefined)?.[id] ?? {});
const tid = (value: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "testid", value, baseScore: 100, score: 100, matchCount: 1, verdicts: [] }] });
const flow = (id: string, name: string, steps: unknown[], extra: Record<string, unknown> = {}) => ({ $schema: "smart-recorder/flow/v1", id, name, version: 1, meta: { allowedOrigins: [LOCAL] }, variables: {}, steps, ...extra });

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
    viewport: { width: 1000, height: 900 },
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
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("Save group & continue: two groups; the password becomes the group's variable, kept under its key and used by the run", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("");
  await panel.getByTestId("sr-record").click();
  await expect(panel.getByTestId("sr-recording")).toBeVisible();
  const id = (await uiState(panel)).recording!.flowId;
  await app.bringToFront();
  await app.getByTestId("plain-input").fill("first part");
  await app.getByTestId("plain-input").blur();
  await panel.bringToFront();
  await expect(panel.getByTestId("sr-rec-pending")).toContainText("not saved in a group yet");
  await panel.getByTestId("sr-recgroup-name-edit").click();
  await panel.getByTestId("sr-recgroup-name").fill("Open and note");
  await panel.getByTestId("sr-save-group").click();
  await expect.poll(async () => (await flows())[id].groups?.map((g) => g.name)).toEqual(["Open and note"]);
  await expect(panel.getByTestId("sr-rec-pending")).toContainText("go into the next group");

  await app.bringToFront();
  await app.getByTestId("password-input").fill(SECRET);
  await app.getByTestId("password-input").blur();
  await panel.bringToFront();
  await expect(panel.getByTestId("sr-save-group")).toBeEnabled();
  await panel.getByTestId("sr-recgroup-name-edit").click();
  await panel.getByTestId("sr-recgroup-name").fill("Sign in");
  await panel.getByTestId("sr-save-group").click();
  await expect.poll(async () => (await flows())[id].groups?.map((g) => g.name)).toEqual(["Open and note", "Sign in"]);
  await panel.getByTestId("sr-stop").click();

  const f = (await flows())[id];
  const signIn = f.groups!.find((g) => g.name === "Sign in")!;
  // decision 6: the password belongs to the group it was typed in
  expect(Object.keys(signIn.variables ?? {})).toEqual(["password"]);
  expect(signIn.variables!.password).toMatchObject({ type: "string", sensitive: true });
  expect(f.variables.password).toBeUndefined();
  expect(f.steps.find((s) => s.value === "{{password}}")!.group).toBe(signIn.id);
  expect(f.steps.every((s) => s.group)).toBe(true);
  // the keep box names it with its group; nothing typed is in storage as text
  const box = panel.getByTestId("sr-keep-values");
  await expect(box).toContainText("Sign in.password");
  expect(await dump()).not.toContain(SECRET);
  await box.getByTestId("sr-keep-ok").click();
  await expect.poll(() => keptOf(id)).toEqual([`${signIn.id}.password`]);
  expect(await dump()).not.toContain(SECRET);

  // the Steps tab shows both groups; the next run uses the kept value
  await panel.getByTestId("sr-tab-steps").click();
  await expect(panel.getByTestId(`sr-group-name-${signIn.id}`)).toHaveValue(/Sign in/);
  await expect(panel.getByTestId("sr-needed-values")).toHaveCount(0);
  await app.getByTestId("password-input").fill("");
  await startRun(panel);
  expect((await runToEnd(panel, 60_000)).run!.status).toBe("done");
  await expect(app.getByTestId("password-input")).toHaveValue(SECRET);
  // the log names the group
  const log = (await uiState(panel)).run!.log;
  expect(log.find((l) => l.type === "fill" && l.group === "Sign in")).toBeTruthy();
  // the Variables tab lists it in the group's section
  await panel.getByTestId("sr-tab-data").click();
  await expect(panel.getByTestId(`sr-var-section-${signIn.id}`)).toContainText('Group "Sign in"');
  await expect(panel.getByTestId(`sr-kept-${signIn.id}.password`)).toContainText("kept on this computer");
});

test("Group selected makes a group and a subgroup; a third level is refused with the reason", async () => {
  const steps = ["a", "b", "c"].map((x) => ({ id: `gs-${x}`, type: "fill", target: tid("plain-input"), value: x }));
  expect(await send({ type: "flow:save", flow: flow("gsel", "Group select", steps) })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("gsel");
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-select-gs-a").click();
  await panel.getByTestId("sr-select-gs-c").click({ modifiers: ["Shift"] });
  await expect(panel.getByTestId("sr-group-selected")).toHaveText("Group selected (3)");
  await panel.getByTestId("sr-group-name-edit").click();
  await panel.getByTestId("sr-group-name").fill("Outer");
  await panel.getByTestId("sr-group-selected").click();
  await expect.poll(async () => (await flows()).gsel.groups?.map((g) => g.name)).toEqual(["Outer"]);
  const outer = (await flows()).gsel.groups![0].id;

  await panel.getByTestId("sr-select-gs-b").click();
  await panel.getByTestId("sr-group-name-edit").click();
  await panel.getByTestId("sr-group-name").fill("Inner");
  await panel.getByTestId("sr-group-selected").click();
  await expect.poll(async () => (await flows()).gsel.groups?.find((g) => g.name === "Inner")?.parent).toBe(outer);
  await expect(panel.getByTestId(`sr-group-${outer}`).getByRole("textbox", { name: "Subgroup name" })).toHaveValue("Inner");

  await panel.getByTestId("sr-select-gs-b").click();
  await panel.getByTestId("sr-group-name-edit").click();
  await panel.getByTestId("sr-group-name").fill("Deeper");
  await panel.getByTestId("sr-group-selected").click();
  await expect(panel.getByTestId("sr-error")).toContainText("2 levels");
  expect((await flows()).gsel.groups).toHaveLength(2);

  // collapse hides the steps; the header stays
  await panel.getByTestId(`sr-group-toggle-${outer}`).click();
  await expect(panel.getByTestId("sr-step-gs-a")).toHaveCount(0);
  await expect(panel.getByTestId(`sr-group-name-${outer}`)).toBeVisible();
  await panel.getByTestId(`sr-group-toggle-${outer}`).click();
  await expect(panel.getByTestId("sr-step-gs-a")).toBeVisible();
});

test("Stack is done in the canvas: the panel's ⧉ Open canvas opens it on this flow", async () => {
  const target = flow("stack-target", "Target", [{ id: "t1", type: "navigate", url: "{{origin}}/lab.html" }]);
  expect(await send({ type: "flow:save", flow: target })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("stack-target");
  await expect(panel.getByTestId("sr-stack-menu")).toHaveCount(0);
  const [cv] = await Promise.all([
    panel.context().waitForEvent("page", (p) => p.url().includes("/canvas.html?flow=stack-target")),
    panel.getByTestId("sr-stack-canvas").click(),
  ]);
  await cv.waitForLoadState();
  await expect(cv.locator("#palette")).toBeVisible();
  await cv.close();
});

test("Run with groups: Skip a group, Run group, Run from here; the log shows the skipped steps", async () => {
  const f = flow("run-groups", "Run groups", [
    { id: "r1", type: "navigate", url: "{{origin}}/lab.html", group: "ga" },
    { id: "r2", type: "fill", target: tid("plain-input"), value: "from A", group: "ga" },
    { id: "r3", type: "fill", target: tid("plain-input"), value: "from B {{note}}", group: "gb" },
    { id: "r4", type: "fill", target: tid("email-input"), value: "c@fake-mail.test", group: "gc" },
  ], { groups: [{ id: "ga", name: "A" }, { id: "gb", name: "B", variables: { note: { type: "string", default: "b-only" } } }, { id: "gc", name: "C" }] });
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("run-groups");
  await panel.getByTestId("sr-tab-steps").click();

  // Skip B: A and C run; B's step is logged as skipped
  await app.getByTestId("plain-input").fill("");
  await panel.getByTestId("sr-group-skip-gb").check();
  await expect(panel.getByTestId("sr-run-skipped")).toContainText("Skipped this run: B");
  await startRun(panel);
  let s = await runToEnd(panel, 60_000);
  expect(s.run!.status).toBe("done");
  await expect(app.getByTestId("plain-input")).toHaveValue("from A");
  expect(s.run!.log.filter((l) => l.status === "skipped").map((l) => l.stepId)).toEqual(["r3"]);
  // ▶ Run (the whole flow) marks each group that ran: A and C passed, B (skipped) has no mark
  await expect(panel.getByTestId("sr-group-result-ga")).toHaveText("✓ Passed");
  await expect(panel.getByTestId("sr-group-gc")).toHaveClass(/passed/);
  await expect(panel.getByTestId("sr-group-result-gb")).toHaveCount(0);
  await panel.getByTestId("sr-group-skip-gb").uncheck();

  // Run group B only: its group variable is used
  await startRun(panel, "sr-group-run-gb");
  s = await runToEnd(panel, 60_000);
  expect(s.run!.status).toBe("done");
  await expect(app.getByTestId("plain-input")).toHaveValue("from B b-only");
  expect(s.run!.log.filter((l) => l.status === "passed").map((l) => l.stepId)).toEqual(["r3"]);
  // ▶ Run group marks that group
  await expect(panel.getByTestId("sr-group-result-gb")).toHaveText("✓ Passed");
  await expect(panel.getByTestId("sr-group-result-ga")).toHaveCount(0);

  // Run from C
  await startRun(panel, "sr-group-runfrom-gc");
  s = await runToEnd(panel, 60_000);
  expect(s.run!.log.filter((l) => l.status === "passed").map((l) => l.stepId)).toEqual(["r4"]);
  expect(s.run!.log.filter((l) => l.status === "skipped").map((l) => l.stepId)).toEqual(["r1", "r2", "r3"]);

  // a failure names the group path
  expect(await send({ type: "flow:save", flow: { ...f, version: (await flows())["run-groups"].version + 1, steps: [...f.steps.slice(0, 3), { id: "r4", type: "fill", target: tid("missing-input"), value: "x", group: "gc", timeoutMs: 500 }] } })).toMatchObject({ ok: true });
  await startRun(panel, "sr-group-run-gc");
  await expect(panel.getByTestId("sr-run-error")).toContainText("Failed at C › Step 4 · fill", { timeout: 30_000 });
  await expect(panel.getByTestId("sr-group-result-gc")).toHaveText("✕ Failed");
  await expect(panel.getByTestId("sr-group-gc")).toHaveClass(/failed/);
  await panel.getByTestId("sr-stop-run").click();

  // move a group with the keyboard menu
  await panel.getByTestId("sr-group-menu-gc").click();
  await panel.getByTestId("sr-group-up-gc").click();
  await expect.poll(async () => (await flows())["run-groups"].steps.map((x) => x.id)).toEqual(["r1", "r2", "r4", "r3"]);
});

test("clicking a group's header lights it in yellow and outlines its elements in the page; a second click turns it off", async () => {
  const f = flow("lit-groups", "Lit groups", [
    { id: "k1", type: "navigate", url: "{{origin}}/lab.html", group: "ka" },
    { id: "k2", type: "fill", target: tid("plain-input"), value: "x", group: "ka" },
    { id: "k3", type: "fill", target: tid("email-input"), value: "y", group: "ka" },
    { id: "k4", type: "fill", target: tid("missing-input"), value: "z", group: "kb" },
  ], { groups: [{ id: "ka", name: "Form" }, { id: "kb", name: "Other" }] });
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await app.goto(`${LOCAL}/lab.html`);
  await panel.getByTestId("sr-flow-select").selectOption("lit-groups");
  await panel.getByTestId("sr-tab-steps").click();
  const boxes = () => app.evaluate(() => document.getElementById("sr-overlay-host")?.shadowRoot?.querySelectorAll(".box.group").length ?? 0);

  await panel.getByTestId("sr-group-count-ka").click();
  await expect(panel.getByTestId("sr-group-ka")).toHaveClass(/lit/);
  await expect(panel.getByTestId("sr-group-lit-ka")).toContainText("2 of 2 elements on this page");
  await expect.poll(boxes).toBe(2);
  // they stay until turned off (not a 2.5 s flash)
  await app.waitForTimeout(3000);
  expect(await boxes()).toBe(2);

  // another group: its element is not on this page
  await panel.getByTestId("sr-group-count-kb").click();
  await expect(panel.getByTestId("sr-group-ka")).not.toHaveClass(/lit/);
  await expect(panel.getByTestId("sr-group-lit-kb")).toContainText("0 of 1 element on this page · 1 not shown now");
  await expect.poll(boxes).toBe(0);

  // clicking the name field renames, it does not light; a second click on the header turns it off
  await panel.getByTestId("sr-group-count-ka").click();
  await expect.poll(boxes).toBe(2);
  await panel.getByTestId("sr-group-name-ka").click();
  await expect(panel.getByTestId("sr-group-ka")).toHaveClass(/lit/);
  await panel.getByTestId("sr-group-count-ka").click();
  await expect(panel.getByTestId("sr-group-lit-ka")).toHaveCount(0);
  await expect.poll(boxes).toBe(0);
});

test("every variable change is saved: quick edits in a row, typing without leaving the field, 🔒 off, type, delete, add", async () => {
  const f = flow("vars-save", "Vars save", [
    { id: "v1", type: "fill", target: tid("plain-input"), value: "{{alpha}} {{beta}}" },
  ], { variables: { alpha: { type: "string" }, beta: { type: "string", sensitive: true } } });
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("vars-save");
  await panel.getByTestId("sr-tab-data").click();
  const stored = async () => (await flows())["vars-save"].variables;

  // a default, then at once "req": both are kept (the second edit builds on the first)
  await panel.getByTestId("sr-var-default-alpha").fill("first");
  await panel.getByTestId("sr-var-req-alpha").check();
  await expect.poll(async () => (await stored()).alpha).toMatchObject({ default: "first", required: true });

  // typing without leaving the field is saved after a short pause
  await panel.getByTestId("sr-var-default-alpha").fill("typed only");
  await expect.poll(async () => (await stored()).alpha.default, { timeout: 5000 }).toBe("typed only");
  await expect(panel.getByTestId("sr-var-default-alpha")).toBeFocused();

  // 🔒 off is saved (it used to stay sensitive), then the type
  await panel.getByTestId("sr-sensitive-beta").uncheck();
  await expect.poll(async () => (await stored()).beta.sensitive).toBeUndefined();
  await panel.getByTestId("sr-var-type-beta").selectOption("number");
  await expect.poll(async () => (await stored()).beta.type).toBe("number");

  // add, then delete
  await panel.getByTestId("sr-newvar").fill("gamma");
  await panel.getByTestId("sr-addvar").click();
  await expect.poll(async () => Object.keys(await stored())).toContain("gamma");
  await panel.getByTestId("sr-var-delete-gamma").click();
  await expect.poll(async () => Object.keys(await stored())).not.toContain("gamma");
  // nothing went missing on the way, and no save was refused
  expect((await stored()).alpha).toMatchObject({ default: "typed only", required: true });
  await expect(panel.getByTestId("sr-error")).toHaveCount(0);
});

test("Import several files: each is reviewed in turn, a bad one is skipped, then Stack into a new flow; Stop keeps what was imported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-multi-"));
  const write = (name: string, body: unknown) => { const p = join(dir, name); writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body)); return p; };
  const login = write("login.flow.json", flow("multi-login", "Login", [{ id: "l1", type: "navigate", url: "{{origin}}/lab.html" }]));
  const broken = write("broken.flow.json", "{}");
  const pi = write("pi.flow.json", flow("multi-pi", "Create order", [{ id: "c1", type: "fill", target: tid("plain-input"), value: "multi" }]));

  await panel.getByTestId("sr-import-file").setInputFiles([login, broken, pi]);
  const review = panel.getByTestId("sr-import-review");
  await expect(review.getByTestId("sr-import-progress")).toHaveText("File 1 of 3 · login.flow.json");
  await review.getByTestId("sr-import-confirm").click();
  await expect(review.getByTestId("sr-import-progress")).toHaveText("File 2 of 3 · broken.flow.json");
  await expect(review.getByTestId("sr-import-problems")).toBeVisible();
  await review.getByTestId("sr-import-close").click(); // "Skip this file"
  await expect(review.getByTestId("sr-import-progress")).toHaveText("File 3 of 3 · pi.flow.json");
  await review.getByTestId("sr-import-confirm").click();

  const done = panel.getByTestId("sr-import-done");
  await expect(done).toContainText("Imported 2 of 3 files");
  await expect(done.getByTestId("sr-import-done-list")).toHaveText("LoginCreate order");
  await done.getByTestId("sr-import-stack").click();
  const dlg = panel.getByTestId("sr-stack");
  await expect(dlg.getByTestId("sr-stack-pick-multi-login")).toBeChecked();
  await expect(dlg.getByTestId("sr-stack-pick-multi-pi")).toBeChecked();
  await expect(dlg.getByTestId("sr-stack-tree")).toContainText("Login");
  await dlg.getByTestId("sr-stack-ok").click();
  await expect(dlg).toHaveCount(0);
  await expect(panel.getByTestId("sr-flow-select").locator("option:checked")).toHaveText("Stack: Login + Create order");
  const all = await flows();
  const made = Object.values(all).find((x) => x.name === "Stack: Login + Create order")!;
  expect(made.groups!.map((g) => g.name)).toEqual(["Login", "Create order"]);
  expect(made.steps.map((s) => s.group)).toEqual(made.groups!.map((g) => g.id));
  expect(all["multi-login"].steps).toHaveLength(1); // the imported flows stay as they are

  // Stop importing part-way: the first file stays imported, the rest are not.
  const a = write("a.flow.json", flow("multi-a", "Only A", [{ id: "a1", type: "navigate", url: "{{origin}}/lab.html" }]));
  const b = write("b.flow.json", flow("multi-b", "Not B", [{ id: "b1", type: "navigate", url: "{{origin}}/lab.html" }]));
  await panel.getByTestId("sr-import-file").setInputFiles([a, b]);
  await review.getByTestId("sr-import-confirm").click();
  await expect(review.getByTestId("sr-import-progress")).toHaveText("File 2 of 2 · b.flow.json");
  await review.getByTestId("sr-import-stop").click();
  await expect(done).toContainText("Imported 1 of 2 files");
  await expect(done.getByTestId("sr-import-stack")).toHaveCount(0);
  await done.getByTestId("sr-import-done-close").click();
  await expect(done).toHaveCount(0);
  const after = await flows();
  expect(Object.keys(after)).toContain("multi-a");
  expect(Object.keys(after)).not.toContain("multi-b");
});

test("an error in the panel has a ✕ that closes it", async () => {
  await panel.getByTestId("sr-flow-select").selectOption("stack-target");
  await panel.getByTestId("sr-tab-data").click();
  await panel.getByTestId("sr-newvar").fill("origin");
  await panel.getByTestId("sr-addvar").click();
  await expect(panel.getByTestId("sr-error")).toContainText("origin is set under Site");
  await panel.getByTestId("sr-error-close").click();
  await expect(panel.getByTestId("sr-error")).toHaveCount(0);
  await panel.getByTestId("sr-tab-steps").click();
});

test("▶ Run during a run starts again from step 1; Test step keeps the live run; Stop after the worker restarts does not get stuck", async () => {
  const f = flow("restart-run", "Restart run", [
    { id: "x1", type: "navigate", url: "{{origin}}/lab.html" },
    { id: "x2", type: "fill", target: tid("plain-input"), value: "again" },
  ]);
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("restart-run");
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-pause-each").check();
  const first = await startRun(panel);
  await expect.poll(async () => (await uiState(panel)).run?.status).toBe("paused");

  // Test step during the paused run: the run stays live (it used to vanish from the panel).
  expect(await send({ type: "step:test", flowId: "restart-run", stepId: "x2", vars: {} })).toMatchObject({ ok: true });
  expect(await send({ type: "run:cmd", cmd: "step" })).toMatchObject({ ok: true }); // the next update reaches the panel
  await expect.poll(async () => (await uiState(panel)).run?.pc ?? -1).toBe(1);
  expect((await uiState(panel)).run).toMatchObject({ runId: first, status: "paused" });
  await expect(panel.getByTestId("sr-stop-run")).toBeVisible();

  // ▶ Run again: the old run is stopped and a new one starts at step 1.
  await expect(panel.getByTestId("sr-run")).toHaveText("↻ Run again");
  const second = await startRun(panel);
  expect(second).not.toBe(first);
  await expect.poll(async () => (await uiState(panel)).run?.status).toBe("paused");
  expect((await uiState(panel)).run?.pc).toBe(0);
  const runs = await panel.evaluate(async () => ((await chrome.storage.local.get("runs")).runs ?? []) as Array<{ runId: string; status: string }>);
  expect(runs.find((r) => r.runId === first)?.status).toBe("stopped");

  // The worker restarts mid-run (Chrome stopped it): Stop answers OK and the panel shows no live run.
  const cdp = await context.newCDPSession(panel);
  await cdp.send("ServiceWorker.enable").catch(() => undefined);
  await cdp.send("ServiceWorker.stopAllWorkers");
  expect(await send({ type: "run:cmd", cmd: "stop" })).toMatchObject({ ok: true });
  await expect.poll(async () => (await uiState(panel)).run?.status ?? "none").not.toMatch(/running|paused/);
  await expect(panel.getByTestId("sr-run")).toHaveText("▶ Run");
  await panel.getByTestId("sr-pause-each").uncheck();
});

test("Find step on hover: the page outlines the element, the panel opens its group and flashes the step; shared elements list every step; always on (no checkbox)", async () => {
  const f = flow("hover-find", "Hover find", [
    { id: "h1", type: "fill", target: tid("plain-input"), value: "one" },
    { id: "h2", type: "assert", kind: "visible", target: tid("plain-input") },
    { id: "h3", type: "fill", target: tid("email-input"), value: "x@fake-mail.test", group: "gh" },
    { id: "h4", type: "fill", target: tid("shadow-note"), value: "note" },
  ], { groups: [{ id: "gh", name: "Contact" }] });
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("hover-find");
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-group-toggle-gh").click(); // collapse Contact
  await expect(panel.getByTestId("sr-step-h3")).toHaveCount(0);

  await app.bringToFront();
  await app.goto(`${LOCAL}/lab.html`);
  const tag = app.locator("#sr-overlay-host .tag");
  // A step inside a collapsed group: the page shows its label, the panel opens the group and flashes the card.
  await expect(async () => {
    await app.mouse.move(0, 0);
    await app.getByTestId("email-input").hover();
    await expect(tag).toContainText("Contact › Step 3 · fill", { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(panel.getByTestId("sr-step-h3")).toHaveClass(/hover-hit/);
  // the yellow hover style, as for a lit group
  await expect(app.locator("#sr-overlay-host .box.group")).toHaveCount(1);
  await expect(tag).toHaveClass(/group/);

  // One element, two steps: both are named; Next moves to the second.
  await app.getByTestId("plain-input").hover();
  await expect(tag).toContainText("Steps 1, 2");
  await expect(panel.getByTestId("sr-hover-hit")).toContainText("used by steps 1, 2 · showing step 1");
  await panel.getByTestId("sr-hover-next").click();
  await expect(panel.getByTestId("sr-hover-hit")).toContainText("showing step 2");

  // Inside a shadow root.
  await app.getByTestId("shadow-note").hover();
  await expect(tag).toContainText("Step 4 · fill");
  await expect(panel.getByTestId("sr-step-h4")).toHaveClass(/hover-hit/);

  // always on: there is no checkbox to turn it off
  await expect(panel.getByTestId("sr-hoverfind")).toHaveCount(0);
});

test("Find step on hover is the panel's: closing the panel clears the outline and hovering no longer draws one, even after a reload; reopening turns it back on", async () => {
  // the flow from the test above is still open in the panel
  await app.bringToFront();
  const box = app.locator("#sr-overlay-host .box");
  await expect(async () => {
    await app.mouse.move(0, 0);
    await app.getByTestId("email-input").hover();
    await expect(box).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });

  const url = panel.url();
  await panel.close();
  await expect(box).toHaveCount(0);
  await app.mouse.move(0, 0);
  await app.getByTestId("email-input").hover();
  await app.waitForTimeout(800);
  await expect(box).toHaveCount(0);
  // a reload asks the worker for hover targets again: none while no panel is open
  await app.reload();
  await app.getByTestId("email-input").hover();
  await app.waitForTimeout(800);
  await expect(app.locator("#sr-overlay-host .box")).toHaveCount(0);

  // reopen the panel for the tests that follow; the open flow comes back and so does hover-find
  const cdp = await context.newCDPSession(app);
  [panel] = await Promise.all([context.waitForEvent("page", (p) => p.url() === url), cdp.send("Target.createTarget", { url, newWindow: true })]);
  await panel.waitForLoadState();
  await expect(panel.getByTestId("sr-target")).toContainText(LOCAL);
  await panel.getByTestId("sr-flow-select").selectOption("hover-find");
  await app.bringToFront();
  await expect(async () => {
    await app.mouse.move(0, 0);
    await app.getByTestId("email-input").hover();
    await expect(app.locator("#sr-overlay-host .box")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await app.mouse.move(0, 0);
});

test("Group panels: ⇄ moves a step to another group, out of it or into a new group; drag onto a group or a step; a group variable blocks a move", async () => {
  const f = flow("move-steps", "Move steps", [
    { id: "m1", type: "fill", target: tid("plain-input"), value: "one" },
    { id: "m2", type: "fill", target: tid("plain-input"), value: "two" },
    { id: "m3", type: "fill", target: tid("plain-input"), value: "{{qty}}", group: "ga" },
    { id: "m4", type: "fill", target: tid("plain-input"), value: "four", group: "gb" },
    { id: "m5", type: "fill", target: tid("plain-input"), value: "five" },
  ], { groups: [{ id: "ga", name: "Login", variables: { qty: { type: "number", default: "1" } } }, { id: "gb", name: "Create order" }] });
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("move-steps");
  await panel.getByTestId("sr-tab-steps").click();
  const order = async () => (await flows())["move-steps"].steps.map((s) => `${s.id}:${s.group ?? "-"}`).join(" ");
  // the steps of a group sit inside its panel
  await expect(panel.getByTestId("sr-group-ga").getByTestId("sr-step-m3")).toBeVisible();

  // refused: m3 uses Login's variable qty
  await panel.getByTestId("sr-move-m3").click();
  await panel.getByTestId("sr-move-m3-to-gb").click();
  await expect(panel.getByTestId("sr-error")).toContainText('uses qty, a variable of group "Login"');
  await panel.getByTestId("sr-error-close").click();
  expect(await order()).toBe("m1:- m2:- m3:ga m4:gb m5:-");

  // ⇄ → Login: the step goes to the end of that group
  await panel.getByTestId("sr-move-m1").click();
  await expect(panel.getByTestId("sr-move-m1-to-ga")).toBeEnabled();
  await panel.getByTestId("sr-move-m1-to-ga").click();
  await expect.poll(order).toBe("m2:- m3:ga m1:ga m4:gb m5:-");
  await expect(panel.getByTestId("sr-group-ga").getByTestId("sr-step-m1")).toBeVisible();

  // drag onto a group panel: at its end
  await panel.getByTestId("sr-drag-m2").dragTo(panel.getByTestId("sr-group-ga").locator(".grp-head"));
  await expect.poll(order).toBe("m3:ga m1:ga m2:ga m4:gb m5:-");
  // drag onto a step: before it, in its group
  await panel.getByTestId("sr-drag-m1").dragTo(panel.getByTestId("sr-step-m4"));
  await expect.poll(order).toBe("m3:ga m2:ga m1:gb m4:gb m5:-");
  await expect(panel.getByTestId("sr-group-gb").getByTestId("sr-step-m1")).toBeVisible();

  // ⇄ → New group…, and Take out of a group
  panel.once("dialog", (d) => void d.accept("Checkout"));
  await panel.getByTestId("sr-move-m5").click();
  await panel.getByTestId("sr-move-m5-new").click();
  await expect.poll(async () => (await flows())["move-steps"].groups?.map((g) => g.name)).toEqual(["Login", "Create order", "Checkout"]);
  const checkout = (await flows())["move-steps"].groups!.find((g) => g.name === "Checkout")!.id;
  await expect(panel.getByTestId(`sr-group-${checkout}`).getByTestId("sr-step-m5")).toBeVisible();
  await panel.getByTestId("sr-move-m4").click();
  await panel.getByTestId("sr-move-m4-none").click();
  await expect.poll(order).toBe(`m3:ga m2:ga m1:gb m4:- m5:${checkout}`);
  // m4 now sits between the panels, outside any group
  await expect(panel.getByTestId("sr-group-gb").getByTestId("sr-step-m4")).toHaveCount(0);
  // show / hide a group's steps: ▸/▾; Collapse all / Expand all
  await panel.getByTestId("sr-group-toggle-gb").click();
  await expect(panel.getByTestId("sr-step-m1")).toHaveCount(0);
  await expect(panel.getByTestId("sr-group-count-gb")).toHaveText("1 step");
  await panel.getByTestId("sr-group-toggle-gb").click();
  await expect(panel.getByTestId("sr-step-m1")).toBeVisible();
  await panel.getByTestId("sr-collapse-all").click();
  for (const id of ["m3", "m2", "m1", "m5"]) await expect(panel.getByTestId(`sr-step-${id}`)).toHaveCount(0);
  await expect(panel.getByTestId("sr-step-m4")).toBeVisible();
  // a collapsed group still takes a dropped step
  await panel.getByTestId("sr-drag-m4").dragTo(panel.getByTestId("sr-group-ga"));
  await expect.poll(order).toBe(`m3:ga m2:ga m4:ga m1:gb m5:${checkout}`);
  await expect(panel.getByTestId("sr-step-m4")).toBeVisible(); // its group opens to show where it went
  await panel.getByTestId("sr-expand-all").click();
  await expect(panel.getByTestId("sr-step-m5")).toBeVisible();
  if (process.env.SR_SHOTS) {
    await panel.screenshot({ path: process.env.SR_SHOTS + "/group-panels.png", fullPage: true });
    await panel.setViewportSize({ width: 420, height: 800 });
    await panel.getByTestId("sr-move-m1").click();
    await panel.screenshot({ path: process.env.SR_SHOTS + "/group-panels-420.png", fullPage: true });
    await panel.keyboard.press("Escape");
    await panel.setViewportSize({ width: 1000, height: 700 });
  }
});

test("+ Add group: an empty panel at the end, named in place; its own Pick and + Add step fill it; a dropped step joins it; an empty group is deleted without asking", async () => {
  const f = flow("add-group", "Add group", [
    { id: "a1", type: "fill", target: tid("plain-input"), value: "one" },
    { id: "a2", type: "fill", target: tid("plain-input"), value: "two" },
  ]);
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("add-group");
  await panel.getByTestId("sr-tab-steps").click();
  // no groups yet: steps are added below the list; the selection bar shows only while steps are chosen
  await expect(panel.getByTestId("sr-pick-add")).toBeVisible();
  await expect(panel.getByTestId("sr-group-bar")).toHaveCount(0);
  await panel.getByTestId("sr-select-a1").click();
  await expect(panel.getByTestId("sr-group-bar")).toContainText("1 step chosen");
  await panel.getByTestId("sr-select-clear").click();
  await expect(panel.getByTestId("sr-group-bar")).toHaveCount(0);

  // + Add group: an empty panel whose title has the focus; type a name, Enter saves it
  await panel.getByTestId("sr-add-group").click();
  await expect.poll(async () => (await flows())["add-group"].groups?.length).toBe(1);
  const gid = (await flows())["add-group"].groups![0].id;
  const title = panel.getByTestId(`sr-group-name-${gid}`);
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Group 1");
  await expect(panel.getByTestId(`sr-group-empty-${gid}`)).toBeVisible();
  await expect(panel.getByTestId(`sr-group-run-${gid}`)).toBeDisabled();
  await title.fill("Checkout");
  await title.press("Enter");
  await expect.poll(async () => (await flows())["add-group"].groups![0].name).toBe("Checkout");
  // Esc undoes a half-typed name
  await title.fill("Nope");
  await title.press("Escape");
  await expect(title).toHaveValue("Checkout");
  // with groups, Pick / + Add step live in each panel
  await expect(panel.getByTestId("sr-pick-add")).toHaveCount(0);

  // + Add step in the panel: at the end of that group
  panel.once("dialog", (d) => void d.accept("wait"));
  await panel.getByTestId(`sr-group-addstep-${gid}`).click();
  await expect.poll(async () => (await flows())["add-group"].steps.map((s) => `${s.type}:${s.group ?? "-"}`).join(" ")).toBe(`fill:- fill:- wait:${gid}`);
  await expect(panel.getByTestId(`sr-group-empty-${gid}`)).toHaveCount(0);

  // ⌖ Pick to add step in the panel: the picked element becomes a step of that group
  await panel.getByTestId(`sr-group-action-${gid}`).selectOption("click");
  await panel.getByTestId(`sr-group-pick-${gid}`).click();
  await expect.poll(async () => (await uiState(panel)).picking).not.toBeNull();
  await app.bringToFront();
  await app.getByTestId("plain-input").click();
  await expect.poll(async () => (await flows())["add-group"].steps.map((s) => `${s.type}:${s.group ?? "-"}`).join(" ")).toBe(`fill:- fill:- wait:${gid} click:${gid}`);
  await panel.bringToFront();

  // a second empty panel takes a dragged step
  await panel.getByTestId("sr-add-group").click();
  await expect.poll(async () => (await flows())["add-group"].groups?.length).toBe(2);
  const g2 = (await flows())["add-group"].groups![1].id;
  await panel.getByTestId(`sr-group-name-${g2}`).press("Enter");
  // the new, empty group is offered in every step's ⇄ list
  await panel.getByTestId("sr-move-a1").click();
  await expect(panel.getByTestId(`sr-move-a1-to-${g2}`)).toHaveText("Group 2");
  await expect(panel.getByTestId(`sr-move-a1-to-${gid}`)).toHaveText("Checkout");
  await panel.keyboard.press("Escape");
  await panel.getByTestId(`sr-group-toggle-${gid}`).click(); // both ends of the drag on screen
  await panel.getByTestId("sr-drag-a1").dragTo(panel.getByTestId(`sr-group-empty-${g2}`));
  await expect.poll(async () => (await flows())["add-group"].steps.map((s) => s.group ?? "-").join(" ")).toBe(`- ${gid} ${gid} ${g2}`);
  // emptied again, the panel stays; deleting an empty group does not ask
  await panel.getByTestId("sr-move-a1").click();
  await panel.getByTestId(`sr-move-a1-to-${gid}`).click();
  await expect(panel.getByTestId(`sr-group-empty-${g2}`)).toBeVisible();
  await panel.getByTestId(`sr-group-menu-${g2}`).click();
  await panel.getByTestId(`sr-group-delete-${g2}`).click();
  await expect.poll(async () => (await flows())["add-group"].groups?.map((g) => g.id)).toEqual([gid]);
  if (process.env.SR_SHOTS) {
    await panel.getByTestId("sr-add-group").click();
    await panel.setViewportSize({ width: 420, height: 900 });
    await panel.screenshot({ path: process.env.SR_SHOTS + "/add-group-420.png", fullPage: true });
    await panel.setViewportSize({ width: 1000, height: 700 });
    await panel.keyboard.press("Enter"); // leave the new title, or the panel holds its redraw
  }
});

test("Hover a step card: its element is outlined in the page until the pointer leaves; a step of another page says so and Open page goes there", async () => {
  const f = flow("card-hover", "Card hover", [
    { id: "c1", type: "fill", target: tid("plain-input"), value: "one", page: "{{origin}}/lab.html" },
    { id: "c2", type: "fill", target: tid("frame-name"), value: "two", page: "{{origin}}/frame.html" },
    { id: "c3", type: "wait", ms: 10 },
  ]);
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await app.goto(`${LOCAL}/lab.html`);
  await panel.getByTestId("sr-flow-select").selectOption("card-hover");
  await panel.getByTestId("sr-tab-steps").click();
  const tag = app.locator("#sr-overlay-host .tag");
  const away = () => panel.getByTestId("sr-flow-select").hover();

  // on this page: outlined with the step's label while the pointer is on the card
  await panel.getByTestId("sr-step-c1").hover();
  await expect(tag).toContainText("Step 1 · fill");
  await expect(app.locator("#sr-overlay-host .box")).toHaveCount(1);
  await expect(app.locator("#sr-overlay-host .box.group")).toHaveCount(1);
  await expect(tag).toHaveClass(/group/);
  await away();
  await expect(tag).toHaveCount(0);

  // a step with no target outlines nothing
  await panel.getByTestId("sr-step-c3").hover();
  await app.waitForTimeout(400);
  await expect(tag).toHaveCount(0);

  // another page: the card says where it runs; Open page goes there, then the hover outlines it
  await panel.getByTestId("sr-step-c2").hover();
  await expect(panel.getByTestId("sr-hover-miss-c2")).toContainText("Not on this page. It runs on /frame.html.");
  await panel.getByTestId("sr-open-page-c2").click();
  await expect.poll(() => app.url()).toBe(`${LOCAL}/frame.html`);
  await expect(panel.getByTestId("sr-hover-miss-c2")).toHaveCount(0);
  await away();
  await expect(async () => {
    await away();
    await panel.getByTestId("sr-step-c2").hover();
    await expect(tag).toContainText("Step 2 · fill", { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await away();
  await expect(tag).toHaveCount(0);
  await expect(panel.getByTestId("sr-hover-miss-c2")).toHaveCount(0);

  await app.goto(`${LOCAL}/lab.html`);
});

test("⚡ Auto group: a group per Save, a subgroup per form section; Undo puts every step back; Keep keeps the groups", async () => {
  const at = (id: string, type: string, css: string, extra: Record<string, unknown> = {}, active: Record<string, unknown> = { strategy: "label", value: id }) => ({
    id, type, page: "{{origin}}/lab.html", ...extra,
    target: { active: 0, rejected: [], candidates: [{ ...active, baseScore: 80, score: 80, matchCount: 1, verdicts: [] }, { strategy: "css", value: css, baseScore: 30, score: 30, matchCount: 1, verdicts: [] }] },
  });
  const save = (id: string) => at(id, "click", '[data-testid="order-form-actions"] > button', {}, { strategy: "role", role: "button", name: "Save" });
  const steps = [
    at("u1", "fill", '[data-testid="order-form-customer"] > input', { value: "Acme Test" }),
    at("u2", "fill", '[data-testid="order-form-customer"] > input', { value: "Acme" }),
    at("u3", "fill", '[data-testid="order-form-notes"] > textarea', { value: "note" }),
    { id: "u4", type: "checkpoint", message: "Continue?", page: "{{origin}}/lab.html" },
    save("u5"),
    at("u6", "fill", '[data-testid="order-form-customer"] > input', { value: "again" }),
    save("u7"),
  ];
  expect(await send({ type: "flow:save", flow: flow("auto-group", "Auto group", steps) })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption("auto-group");
  await panel.getByTestId("sr-tab-steps").click();
  const before = JSON.stringify((await flows())["auto-group"].steps);
  const shape = async () => { const f = (await flows())["auto-group"]; return f.steps.map((s) => (f.groups ?? []).find((g) => g.id === s.group)?.name ?? "-").join(" | "); };

  await panel.getByTestId("sr-auto-group").click();
  await expect.poll(shape).toBe("Customer | Customer | Notes | Save | Save | Customer | Save");
  const f1 = (await flows())["auto-group"];
  expect(f1.groups!.filter((g) => !g.parent).map((g) => g.name)).toEqual(["Lab.html → Save", "Lab.html #2 → Save"]);
  await expect(panel.getByTestId("sr-undo-box")).toContainText("Auto group made 2 groups and 5 subgroups");
  await expect(panel.getByTestId("sr-auto-group")).toBeDisabled(); // nothing left to group
  // rename one while reviewing, then Undo: the flow is back exactly as before
  const notes = f1.groups!.find((g) => g.name === "Notes")!.id;
  await panel.getByTestId(`sr-group-name-${notes}`).fill("Remarks");
  await panel.getByTestId(`sr-group-name-${notes}`).press("Enter");
  await expect.poll(shape).toContain("Remarks");
  await expect(panel.getByTestId("sr-undo-box")).toBeVisible(); // stays while you review
  await panel.getByTestId("sr-undo").click();
  await expect.poll(async () => JSON.stringify((await flows())["auto-group"].steps)).toBe(before);
  expect((await flows())["auto-group"].groups ?? []).toEqual([]);
  await expect(panel.getByTestId("sr-undo-box")).toHaveCount(0);

  // again, then Keep: the groups stay and the Undo box goes
  await panel.getByTestId("sr-auto-group").click();
  await expect.poll(shape).toContain("Customer");
  await panel.getByTestId("sr-undo-keep").click();
  await expect(panel.getByTestId("sr-undo-box")).toHaveCount(0);
  expect((await flows())["auto-group"].groups).toHaveLength(7);
  if (process.env.SR_SHOTS) {
    await panel.setViewportSize({ width: 420, height: 900 });
    await panel.screenshot({ path: process.env.SR_SHOTS + "/auto-group-420.png", fullPage: true });
    await panel.setViewportSize({ width: 1000, height: 700 });
  }
});

test("hover card: on the step's page but its element is not shown yet; it names the step that opens it and runs it", async () => {
  const f = flow("reveal", "Reveal", [
    { id: "r0", type: "navigate", url: `${LOCAL}/reveal.html` },
    { id: "r1", type: "click", target: tid("add-so") },
    { id: "r2", type: "fill", target: tid("so-search"), value: "test" },
  ]);
  expect(await send({ type: "flow:save", flow: f })).toMatchObject({ ok: true });
  await app.goto(`${LOCAL}/reveal.html`);
  await panel.getByTestId("sr-flow-select").selectOption("reveal");
  await panel.getByTestId("sr-tab-steps").click();
  await panel.getByTestId("sr-step-r2").hover();
  const card = panel.getByTestId("sr-hover-miss-r2");
  await expect(card).toContainText("On this page, but its element is not shown right now.");
  await expect(card).toContainText('It likely appears after step 2 (click');
  await expect(card).not.toContainText("Not on this page");
  await panel.getByTestId("sr-reveal-run-r2").click();
  await expect(app.getByTestId("so-search")).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(app.locator("#sr-overlay-host .tag")).toContainText("Step 3 · fill");
  await panel.getByTestId("sr-flow-select").hover();
  await app.goto(`${LOCAL}/lab.html`);
});
