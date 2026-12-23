// Phase 7: the flow canvas in the real extension.
// - ⤢ opens the canvas in a tab next to the page under test; the page stays the target.
// - Drag a step into a group; a group into a group (subgroup); a group with subgroups is refused.
// - Shift-click + ⌘G groups; a gap is refused. Alt+← moves a step by keyboard.
// - P7-20: a step's value and its {{variable}} are edited in the inspector, in the right scope.
// - D6: a save from an old version is refused. P7-19: read-only while recording into the flow.
// - ▶ Run from the canvas runs on the page; a saved flow dragged from the sidebar is stacked.
// - Back to panel closes the tab.
// Invented values only.
import { test, expect, chromium, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, uiState } from "./helpers";

test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);
const PORT = 8093;
const LOCAL = `http://localhost:${PORT}`;
const ID = "canvas-flow";

let server: Server;
let context: BrowserContext;
let app: Page;
let panel: Page;
let canvas: Page;

type G = { id: string; name: string; parent?: string; source?: { flowId: string }; variables?: Record<string, { type: string; default?: string; sensitive?: boolean }> };
type F = { id: string; name: string; version: number; groups?: G[]; variables: Record<string, { type: string; default?: string; sensitive?: boolean }>; steps: Array<{ id: string; type: string; value?: string; group?: string }> };
const flows = () => panel.evaluate(async () => ((await chrome.storage.local.get("flows")).flows ?? {}) as Record<string, F>);
const send = (msg: unknown) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<{ ok: boolean; error?: string }>;
const tid = (value: string) => ({ active: 0, rejected: [], candidates: [{ strategy: "testid", value, baseScore: 100, score: 100, matchCount: 1, verdicts: [] }] });
const fill = (id: string, value: string, group?: string) => ({ id, type: "fill", target: tid("plain-input"), value, ...(group ? { group } : {}) });
const order = async () => (await flows())[ID].steps.map((s) => s.id).join(",");

/** Login (a, b) · New order › Fill form (c, d) › Submit (e) · f ungrouped. qty belongs to New order. */
const fixture = (version: number) => ({
  $schema: "smart-recorder/flow/v1", id: ID, name: "Canvas flow", version, meta: { allowedOrigins: [LOCAL] },
  variables: { memo: { type: "string", default: "hi" }, pw: { type: "string", sensitive: true } },
  groups: [
    { id: "g1", name: "Login" },
    { id: "g2", name: "New order", variables: { qty: { type: "number", default: "1" } } },
    { id: "g3", name: "Fill form", parent: "g2" },
    { id: "g4", name: "Submit", parent: "g2" },
  ],
  steps: [fill("a", "one", "g1"), fill("b", "{{pw}}", "g1"), fill("c", "{{qty}}", "g3"), fill("d", "x{{qty}} {{memo}}", "g3"), fill("e", "five", "g4"), fill("f", "six")],
});

/** Puts the fixture back (a newer version, so the canvas shows it). */
async function reset() {
  // back to the original flow if an edit opened a copy "(edited)"
  if (new URL(canvas.url()).searchParams.get("flow") !== ID) {
    const u = new URL(canvas.url());
    u.searchParams.set("flow", ID);
    await canvas.goto(u.toString());
    await expect(canvas.locator("#cv-title")).toHaveText("Canvas flow");
  }
  const cur = (await flows())[ID]?.version ?? 0;
  expect(await send({ type: "flow:save", flow: fixture(cur + 5) })).toMatchObject({ ok: true });
  await expect(canvas.getByTestId("cv-sync")).toHaveText(`Saved · v${cur + 5}`);
  await canvas.getByTestId("cv-fit").click();
  // clear the selection: click empty canvas (Esc with nothing selected closes the window)
  const vp = (await canvas.locator("#vp").boundingBox())!;
  await canvas.mouse.click(vp.x + vp.width - 20, vp.y + 20);
}

const box = async (l: Locator) => (await l.boundingBox())!;
/** The trash, bottom centre of the canvas (shown while dragging). */
async function trashPoint() {
  const vp = await box(canvas.locator("#vp"));
  return { x: vp.x + vp.width / 2, y: vp.y + vp.height - 38 };
}
/** Drags with the mouse in small steps, like a person (pointer events). */
async function drag(from: Locator, to: { x: number; y: number }, at?: { dx?: number; dy?: number }) {
  const b = await box(from);
  await canvas.mouse.move(b.x + (at?.dx ?? b.width / 2), b.y + (at?.dy ?? b.height / 2));
  await canvas.mouse.down();
  await canvas.mouse.move(b.x + b.width / 2 + 12, b.y + b.height / 2 + 12, { steps: 3 });
  await canvas.mouse.move(to.x, to.y, { steps: 12 });
}
const drop = () => canvas.mouse.up();
/** Point in the gap between two step nodes (the drop spot inside their shared group). */
async function between(a: string, b: string) {
  const A = await box(canvas.getByTestId(`cv-step-${a}`));
  const B = await box(canvas.getByTestId(`cv-step-${b}`));
  return { x: (A.x + A.width + B.x) / 2, y: A.y + A.height / 2 };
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
  expect(await send({ type: "flow:save", flow: fixture(1) })).toMatchObject({ ok: true });
  await panel.getByTestId("sr-flow-select").selectOption(ID);
});
test.afterAll(async () => {
  await context?.close();
  server?.close();
});

test("⤢ opens the canvas in a tab next to the page; the page under test stays the target", async () => {
  const targetBefore = (await uiState(panel)).target?.tabId;
  [canvas] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().includes("/canvas.html?flow=")),
    panel.getByTestId("sr-open-canvas").click(),
  ]);
  await canvas.waitForLoadState();
  expect(new URL(canvas.url()).searchParams.get("flow")).toBe(ID);
  await expect(canvas.getByTestId("cv-step-a")).toBeVisible();
  await expect(canvas.locator(".node")).toHaveCount(6);
  await expect(canvas.locator(".frame")).toHaveCount(4);
  await expect(canvas.getByTestId("cv-fail")).toHaveCount(0);
  await expect(canvas).toHaveTitle("Saber canvas · Canvas flow");
  await expect(panel.getByTestId("sr-canvas-open")).toContainText("open in the canvas tab");
  // D1: the canvas is an extension page, never the target
  await canvas.bringToFront();
  await panel.evaluate(() => chrome.runtime.sendMessage({ type: "state:get" }));
  expect((await uiState(panel)).target?.tabId).toBe(targetBefore);
  // a tab in the page's window, right after it
  const [cv, pg] = await panel.evaluate(async (t) => { const all = await chrome.tabs.query({}); const c = all.find((x) => x.url?.includes("/canvas.html"))!; const p = all.find((x) => x.id === t)!; return [{ w: c.windowId, i: c.index }, { w: p.windowId, i: p.index }]; }, targetBefore);
  expect(cv).toEqual({ w: pg.w, i: pg.i + 1 });
  // D2: ⤢ again brings the same tab to the front, no second one
  await panel.getByTestId("sr-open-canvas").click();
  await panel.waitForTimeout(500);
  expect(context.pages().filter((p) => p.url().includes("/canvas.html")).length).toBe(1);
});

test("drag a step into a group; the panel's flow changes too", async () => {
  await reset();
  await drag(canvas.getByTestId("cv-step-f"), await between("a", "b"));
  await expect(canvas.locator("#caret")).toBeVisible();
  await drop();
  await expect.poll(order).toBe("a,f,b,c,d,e");
  expect((await flows())[ID].steps.find((s) => s.id === "f")!.group).toBe("g1");
  await expect(canvas.getByTestId("cv-toast")).toContainText("Moved step 6 to place 2 (Login)");
  // Undo puts it back, as a new saved version
  await canvas.getByTestId("cv-toast-undo").click();
  await expect.poll(order).toBe("a,b,c,d,e,f");
});

test("a group dropped into a group becomes its subgroup; a group with subgroups is refused with the reason", async () => {
  await reset();
  await drag(canvas.getByTestId("cv-group-head-g4"), await between("a", "b"), { dx: 30, dy: 6 });
  await drop();
  await expect.poll(async () => (await flows())[ID].groups!.find((g) => g.id === "g4")!.parent).toBe("g1");
  expect(await order()).toBe("a,e,b,c,d,f");

  const before = await order();
  const v = (await flows())[ID].version;
  await drag(canvas.getByTestId("cv-group-head-g2"), await between("a", "e"), { dx: 30, dy: 6 });
  await expect(canvas.getByTestId("cv-why")).toContainText("has subgroups");
  await drop();
  await expect(canvas.getByTestId("cv-toast")).toContainText("has subgroups");
  await canvas.waitForTimeout(300);
  expect(await order()).toBe(before);
  expect((await flows())[ID].version).toBe(v);
});

test("shift-click two steps and ⌘G makes a group; a gap is refused; Alt+← moves a step", async () => {
  await reset();
  // c and d are in the subgroup Fill form: a group there would be a third level
  await canvas.getByTestId("cv-step-c").click({ modifiers: ["Shift"] });
  await canvas.getByTestId("cv-step-d").click({ modifiers: ["Shift"] });
  await canvas.keyboard.press("ControlOrMeta+g");
  await expect(canvas.getByTestId("cv-toast")).toContainText("already in a subgroup");

  await canvas.keyboard.press("Escape");
  await canvas.getByTestId("cv-step-a").click({ modifiers: ["Shift"] });
  await canvas.getByTestId("cv-step-f").click({ modifiers: ["Shift"] });
  await canvas.getByTestId("cv-group-selected").click();
  await expect(canvas.getByTestId("cv-toast")).toContainText("follow each other");

  // f alone (no group) becomes a new top-level group, named on the right
  await canvas.keyboard.press("Escape");
  await canvas.getByTestId("cv-step-f").click();
  await expect(canvas.getByTestId("cv-group-selected")).toHaveText("Group (1)");
  await canvas.keyboard.press("ControlOrMeta+g");
  // saved in this flow (no copy), and Undo takes it back
  await expect.poll(async () => (await flows())[ID].groups!.length).toBe(5);
  expect(new URL(canvas.url()).searchParams.get("flow")).toBe(ID);
  const made = (await flows())[ID].groups!.find((g) => !["g1", "g2", "g3", "g4"].includes(g.id))!;
  expect(made.parent).toBeUndefined();
  expect((await flows())[ID].steps.find((s) => s.id === "f")!.group).toBe(made.id);
  await expect(canvas.getByTestId("cv-group-name")).toBeFocused();
  await canvas.getByTestId("cv-group-name").fill("Wrap up");
  await canvas.getByTestId("cv-group-name").press("Enter");
  await expect.poll(async () => (await flows())[ID].groups!.find((g) => g.id === made.id)!.name).toBe("Wrap up");
  await canvas.locator("#vp").click({ position: { x: 5, y: 5 } });
  await canvas.keyboard.press("ControlOrMeta+z");
  await canvas.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await flows())[ID].groups!.length).toBe(4);
  expect(Object.values(await flows()).some((x) => x.name.includes("(edited"))).toBe(false);

  // keyboard path for a drag
  await reset();
  await canvas.getByTestId("cv-step-f").click();
  await canvas.getByTestId("cv-step-f").focus();
  await canvas.keyboard.press("Alt+ArrowLeft");
  await expect.poll(async () => (await flows())[ID].steps.find((s) => s.id === "f")!.group).toBe("g2");
});

test("clicking a group lists its steps on the right; a step in the list is shown on the canvas, even inside a collapsed subgroup", async () => {
  await reset();
  await canvas.getByTestId("cv-collapse-g3").click();
  await expect(canvas.getByTestId("cv-step-c")).toHaveCount(0);
  await canvas.getByTestId("cv-group-head-g2").click();
  const list = canvas.getByTestId("cv-group-steps");
  await expect(list.locator("li")).toHaveCount(3);
  await expect(list.locator("li").first()).toContainText("› Fill form");
  await expect(canvas.getByTestId("cv-group-step-e")).toContainText("5");
  await canvas.getByTestId("cv-group-step-c").click();
  await expect(canvas.getByTestId("cv-step-c")).toBeVisible();
  await expect(canvas.getByTestId("cv-step-c")).toHaveAttribute("aria-pressed", "true");
  await expect(canvas.locator("#insp h3")).toHaveText("Step 3 · fill");
});

test("P7-20: the inspector edits a step's value, and a {{variable}} in its own scope", async () => {
  await reset();
  await canvas.getByTestId("cv-step-c").click();
  const insp = canvas.getByTestId("cv-inspector");
  await expect(insp.getByTestId("cv-value-input")).toHaveValue("{{qty}}");
  await expect(insp.getByTestId("cv-var-qty")).toContainText('group "New order" variable · number');
  await expect(insp.getByTestId("cv-var-qty")).toContainText("Also changes steps 4");
  await insp.getByTestId("cv-var-input-qty").fill("4");
  await insp.getByTestId("cv-var-input-qty").press("Enter");
  await expect.poll(async () => (await flows())[ID].groups!.find((g) => g.id === "g2")!.variables!.qty.default).toBe("4");
  expect((await flows())[ID].variables.qty).toBeUndefined();
  // a number variable refuses text
  await insp.getByTestId("cv-var-input-qty").fill("four");
  await insp.getByTestId("cv-var-input-qty").press("Enter");
  await expect(canvas.getByTestId("cv-toast")).toContainText("qty is a number");
  expect((await flows())[ID].groups!.find((g) => g.id === "g2")!.variables!.qty.default).toBe("4");

  // a flow variable from a step in a subgroup
  await canvas.getByTestId("cv-step-d").click();
  await insp.getByTestId("cv-var-input-memo").fill("hello");
  await insp.getByTestId("cv-var-input-memo").press("Enter");
  await expect.poll(async () => (await flows())[ID].variables.memo.default).toBe("hello");

  // a sensitive variable: no field, nothing stored
  await canvas.getByTestId("cv-step-b").click();
  await expect(insp.getByTestId("cv-var-pw")).toContainText("sensitive: never stored");
  await expect(insp.getByTestId("cv-var-input-pw")).toHaveCount(0);

  // a plain value
  await canvas.getByTestId("cv-step-f").click();
  await insp.getByTestId("cv-value-input").fill("seven");
  await insp.getByTestId("cv-value-input").press("Enter");
  await expect.poll(async () => (await flows())[ID].steps.find((s) => s.id === "f")!.value).toBe("seven");
  await expect(canvas.getByTestId("cv-step-f")).toContainText("seven");
  // two fields in a row, without leaving the inspector: both are saved (the second builds on the first)
  await canvas.getByTestId("cv-step-d").click();
  await insp.getByTestId("cv-value-input").fill("y{{qty}} {{memo}}");
  await insp.getByTestId("cv-var-input-memo").fill("both kept");
  await insp.getByTestId("cv-var-input-memo").press("Enter");
  await expect.poll(async () => (await flows())[ID].variables.memo.default).toBe("both kept");
  expect((await flows())[ID].steps.find((s) => s.id === "d")!.value).toBe("y{{qty}} {{memo}}");
});

test("D6: a save that started from an older version is refused, and nothing is lost", async () => {
  await reset();
  const cur = (await flows())[ID];
  const stale = { ...cur, name: "From an old window", version: cur.version + 1 };
  const r = await send({ type: "flow:save", flow: stale, baseVersion: cur.version - 1 });
  expect(r.ok).toBe(false);
  expect(r.error).toContain("changed in another window");
  expect((await flows())[ID].name).toBe("Canvas flow");
  // the panel's own save path: its copy is current, so it saves
  expect(await send({ type: "flow:save", flow: { ...cur, version: cur.version + 1 }, baseVersion: cur.version })).toMatchObject({ ok: true });
});

test("P7-19: read-only while recording into this flow; editing comes back after Stop", async () => {
  await reset();
  expect(await send({ type: "rec:start", flowId: ID })).toMatchObject({ ok: true });
  await expect(canvas.getByTestId("cv-readonly")).toBeVisible();
  const before = await order();
  await drag(canvas.getByTestId("cv-step-f"), await between("a", "b"));
  await drop();
  await canvas.getByTestId("cv-step-c").click();
  await expect(canvas.getByTestId("cv-value-input")).toBeDisabled();
  await expect(canvas.getByTestId("cv-run")).toBeDisabled();
  expect(await order()).toBe(before);
  expect(await send({ type: "rec:stop" })).toMatchObject({ ok: true });
  await expect(canvas.getByTestId("cv-readonly")).toHaveCount(0);
  await expect(canvas.getByTestId("cv-value-input")).toBeEnabled();
});

test("▶ Run from the canvas runs on the page and shows each step's status", async () => {
  await reset();
  // pw is sensitive with no value: give the run one through a plain step instead
  const f = (await flows())[ID];
  expect(await send({ type: "flow:save", flow: { ...f, version: f.version + 1, steps: f.steps.filter((s) => s.id !== "b") }, baseVersion: f.version })).toMatchObject({ ok: true });
  await expect(canvas.locator(".node")).toHaveCount(5);
  const target = (await uiState(panel)).target?.tabId;
  await canvas.getByTestId("cv-run").click();
  await expect(canvas.getByTestId("cv-run-done")).toBeVisible({ timeout: 60_000 });
  await expect(canvas.getByTestId("cv-step-f")).toHaveAttribute("data-st", "ok");
  await expect(app.getByTestId("plain-input")).toHaveValue("six");
  expect((await uiState(panel)).target?.tabId).toBe(target);
});

test("a saved flow dragged from the sidebar is stacked as a group (a copy), with the variable check", async () => {
  await reset();
  const logout = { $schema: "smart-recorder/flow/v1", id: "logout", name: "Logout", version: 3, meta: { allowedOrigins: [LOCAL] }, variables: {}, steps: [fill("l1", "bye"), fill("l2", "bye again")] };
  const quote = { $schema: "smart-recorder/flow/v1", id: "quote", name: "Quote", version: 2, meta: { allowedOrigins: [LOCAL] }, variables: { memo: { type: "number", default: "2" } }, steps: [fill("q1", "{{memo}}")] };
  for (const x of [logout, quote]) expect(await send({ type: "flow:save", flow: x })).toMatchObject({ ok: true });
  await expect(canvas.getByTestId("cv-piece-logout")).toBeVisible();

  const last = await box(canvas.getByTestId("cv-step-f"));
  await drag(canvas.getByTestId("cv-piece-logout"), { x: last.x + last.width + 20, y: last.y + last.height / 2 });
  await drop();
  await expect.poll(async () => (await flows())[ID].steps.length).toBe(8);
  const f = (await flows())[ID];
  const g = f.groups!.find((x) => x.name === "Logout")!;
  expect(g.source).toMatchObject({ flowId: "logout" });
  expect(f.steps.slice(-2).every((s) => s.group === g.id)).toBe(true);

  // Quote has its own memo (a number): the dialog says it stays separate, then Stack
  await canvas.getByTestId("cv-fit").click(); // Logout is a new row at the bottom
  const end = await box(canvas.getByTestId(`cv-group-${g.id}`));
  await drag(canvas.getByTestId("cv-piece-quote"), { x: end.x + end.width + 12, y: end.y + 30 });
  await drop();
  await expect(canvas.getByTestId("cv-stack")).toContainText("memo");
  await canvas.getByTestId("cv-stack-confirm").click();
  await expect.poll(async () => (await flows())[ID].groups!.some((x) => x.name === "Quote")).toBe(true);
  const q = (await flows())[ID];
  const qg = q.groups!.find((x) => x.name === "Quote")!;
  expect(qg.variables?.memo).toMatchObject({ type: "number" });
  expect(q.variables.memo).toMatchObject({ type: "string" });
  // Undo takes the stack back
  await canvas.getByTestId("cv-toast-undo").click();
  await expect.poll(async () => (await flows())[ID].groups!.some((x) => x.name === "Quote")).toBe(false);
});

test("Not connected shows the dropped flow's groups and steps; a group, then one step are dragged in; Undo puts a piece back; the trash removes the rest", async () => {
  await reset();
  const bundle = { $schema: "smart-recorder/flow/v1", id: "bundle", name: "Bundle", version: 1, meta: { allowedOrigins: [LOCAL] }, variables: {},
    groups: [{ id: "b1", name: "Open menu" }, { id: "b2", name: "Close menu" }], steps: [fill("x1", "m1", "b1"), fill("x2", "m2", "b2"), fill("x3", "m3", "b2")] };
  expect(await send({ type: "flow:save", flow: bundle })).toMatchObject({ ok: true });
  const v = (await flows())[ID].version;
  // make room under the flow, then drop away from the line
  await canvas.getByTestId("cv-fit").click();
  await canvas.locator("#cv-zoom-out").click();
  await canvas.locator("#cv-zoom-out").click();
  const vp = await box(canvas.locator("#vp"));
  await drag(canvas.getByTestId("cv-piece-bundle"), { x: vp.x + vp.width / 2, y: vp.y + vp.height - 60 });
  await expect(canvas.locator("#caret")).toBeHidden();
  await drop();
  await expect(canvas.getByTestId("cv-drafts")).toContainText("Not connected");
  for (const id of ["all", "g-b1", "g-b2", "s-x1", "s-x2", "s-x3"]) await expect(canvas.getByTestId(`cv-draft-bundle-${id}`)).toBeVisible();
  await canvas.waitForTimeout(300);
  expect((await flows())[ID].version).toBe(v); // nothing saved

  // the group "Open menu" into the line after f
  await canvas.getByTestId("cv-fit").click();
  let f = await box(canvas.getByTestId("cv-step-f"));
  await drag(canvas.getByTestId("cv-draft-bundle-g-b1"), { x: f.x + f.width + 14, y: f.y + f.height / 2 });
  await expect(canvas.locator("#caret")).toBeVisible();
  await drop();
  await expect.poll(async () => (await flows())[ID].groups!.some((g) => g.name === "Open menu")).toBe(true);
  expect(new URL(canvas.url()).searchParams.get("flow")).toBe(ID); // saved here, no copy
  expect((await flows())[ID].groups!.find((g) => g.name === "Open menu")?.source).toMatchObject({ flowId: "bundle", groupId: "b1" });
  await expect(canvas.getByTestId("cv-draft-bundle-g-b1")).toHaveCount(0);
  await expect(canvas.getByTestId("cv-draft-bundle-s-x1")).toHaveCount(0);
  // Undo: the group leaves the flow and comes back to Not connected
  await canvas.getByTestId("cv-toast-undo").click();
  await expect.poll(async () => (await flows())[ID].groups!.some((g) => g.name === "Open menu")).toBe(false);
  await expect(canvas.getByTestId("cv-draft-bundle-g-b1")).toBeVisible();

  // one step (x3, in "Close menu") into the line: it lands as a step, not a group
  await canvas.getByTestId("cv-fit").click();
  f = await box(canvas.getByTestId("cv-step-f"));
  await drag(canvas.getByTestId("cv-draft-bundle-s-x3"), { x: f.x + f.width + 14, y: f.y + f.height / 2 });
  await drop();
  await expect.poll(async () => (await flows())[ID].steps.length).toBe(7);
  const fl = (await flows())[ID];
  expect(fl.steps.at(-1)).toMatchObject({ type: "fill", value: "m3" });
  expect(fl.steps.at(-1)!.group).toBeUndefined();
  expect(fl.groups!.length).toBe(4);
  await expect(canvas.getByTestId("cv-draft-bundle-s-x3")).toHaveCount(0);
  await expect(canvas.getByTestId("cv-draft-bundle-s-x2")).toBeVisible();

  // trash: one step row, then the rest of the card
  await drag(canvas.getByTestId("cv-draft-bundle-s-x2"), await trashPoint());
  await expect(canvas.getByTestId("cv-trash")).toHaveClass(/over/);
  await drop();
  await expect(canvas.getByTestId("cv-draft-bundle-s-x2")).toHaveCount(0);
  await drag(canvas.getByTestId("cv-draft-bundle-all"), await trashPoint());
  await drop();
  await expect(canvas.getByTestId("cv-drafts")).toHaveCount(0);
  await expect(canvas.getByTestId("cv-trash")).toBeHidden();

  // trash on the flow: a step, then a group with its steps; Undo brings the group back
  await drag(canvas.getByTestId("cv-step-f"), await trashPoint());
  await drop();
  await expect.poll(async () => (await flows())[ID].steps.some((s) => s.id === "f")).toBe(false);
  await expect(canvas.getByTestId("cv-toast")).toContainText("Deleted 1 step");
  await drag(canvas.getByTestId("cv-group-head-g1"), await trashPoint(), { dx: 30, dy: 6 });
  await drop();
  await expect.poll(async () => (await flows())[ID].groups!.some((g) => g.id === "g1")).toBe(false);
  expect((await flows())[ID].steps.some((s) => s.id === "a" || s.id === "b")).toBe(false);
  await canvas.getByTestId("cv-toast-undo").click();
  await expect.poll(async () => (await flows())[ID].groups!.some((g) => g.id === "g1")).toBe(true);
  expect((await flows())[ID].steps.slice(0, 2).map((s) => s.id).join(",")).toBe("a,b");
});

test("search finds a group, a selector or a value; Enter shows the next match", async () => {
  await reset();
  const q = canvas.getByTestId("cv-search");
  await canvas.keyboard.press("/");
  await expect(q).toBeFocused();
  await q.fill("five");
  await expect(canvas.getByTestId("cv-search-count")).toHaveText("1 found");
  await expect(canvas.getByTestId("cv-step-e")).toHaveClass(/hit/);
  await expect(canvas.getByTestId("cv-step-a")).toHaveClass(/dim/);
  await q.press("Enter");
  await expect(canvas.getByTestId("cv-step-e")).toHaveAttribute("aria-pressed", "true");
  await expect(canvas.getByTestId("cv-search-count")).toHaveText("1 of 1 found");

  await q.fill("plain-input");
  await expect(canvas.getByTestId("cv-search-count")).toHaveText("6 found");
  await q.fill("fill form");
  await expect(canvas.getByTestId("cv-group-g3")).toHaveClass(/hit/);
  await q.press("Enter");
  await expect(canvas.locator("#insp h3")).toHaveText("Group · level 2");
  await q.fill("nothing like this");
  await expect(canvas.getByTestId("cv-search-count")).toHaveText("Nothing found");
  await q.press("Escape");
  await expect(q).toHaveValue("");
  await expect(canvas.locator(".node.dim")).toHaveCount(0);
});

test("clicking a saved flow in the sidebar opens it on the canvas", async () => {
  await reset();
  await canvas.getByTestId("cv-piece-logout").click();
  await expect(canvas).toHaveURL(/flow=logout/);
  await expect(canvas).toHaveTitle("Saber canvas · Logout");
  await expect(canvas.locator(".node")).toHaveCount(2);
  // the open flow stays in the sidebar, highlighted, and cannot be dragged
  const me = canvas.getByTestId("cv-piece-logout");
  await expect(me).toHaveClass(/current/);
  await expect(me).toHaveAttribute("aria-current", "true");
  await expect(canvas.getByTestId(`cv-piece-${ID}`)).not.toHaveClass(/current/);
  const v = (await flows()).logout.version;
  const last = await box(canvas.locator(".node").last());
  await drag(me, { x: last.x + last.width + 20, y: last.y + last.height / 2 });
  await expect(canvas.locator("#caret")).toBeHidden();
  await drop();
  await canvas.waitForTimeout(300);
  expect((await flows()).logout.version).toBe(v);
  await expect(canvas).toHaveURL(/flow=logout/);
});

test("Back to panel closes the canvas tab", async () => {
  await Promise.all([canvas.waitForEvent("close"), canvas.getByTestId("cv-back").click()]);
  await expect(panel.getByTestId("sr-canvas-open")).toHaveCount(0);
});
