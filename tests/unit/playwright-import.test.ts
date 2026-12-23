import { describe, expect, it } from "vitest";
import { flowToPlaywright } from "../../src/flow/playwright";
import { importPlaywright, playwrightToFlow } from "../../src/flow/playwright-import";
import type { Flow, Step } from "../../src/flow/types";
import type { TargetSpec } from "../../src/selector/types";

const active = (s: Step) => {
  const t = (s as { target?: TargetSpec }).target;
  return t ? t.candidates[t.active] : undefined;
};

describe("Playwright import", () => {
  it("reads a Playwright codegen file: goto, locators, actions, expects; skips the rest with a note", () => {
    const code = `
import { test, expect } from '@playwright/test';

test('search videos', async ({ page }) => {
  await page.goto('https://shop.test/');
  await page.getByPlaceholder('Search').click();
  await page.getByPlaceholder('Search').fill('lofi');
  await page.getByPlaceholder('Search').press('Enter');
  await page.getByRole('link', { name: 'Shorts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Shorts page' })).toBeVisible();
  await page.locator('#results .item').first().click();
  await page.frameLocator('iframe[src$="frame.html"]').getByTestId('frame-save').click();
  await page.getByLabel('Remember me').check();
  await page.locator('[name="country"]').selectOption('ID');
  await page.waitForTimeout(500);
  await page.waitForURL('**/watch**');
  await expect(page).toHaveURL(/v=shorts/);
  await expect(page.getByTestId('count')).toHaveText('3 results');
  await page.keyboard.press('Escape');
  const title = await page.title();
  console.log(title);
});`;
    const { flow, notes } = playwrightToFlow(code);
    expect(flow.name).toBe("search videos");
    expect(flow.meta.allowedOrigins).toEqual(["https://shop.test"]);
    expect(flow.steps.map((s) => s.type)).toEqual(["navigate", "click", "fill", "press", "click", "assert", "click", "click", "check", "selectOption", "wait", "waitForPage", "assert", "assert", "press"]);
    const [nav, , fill, , shorts, heading, first, frame, check, sel] = flow.steps;
    expect(nav).toMatchObject({ url: "{{origin}}/" });
    expect(fill).toMatchObject({ value: "lofi" });
    expect(active(fill)).toMatchObject({ strategy: "placeholder", value: "Search" });
    expect(active(shorts)).toMatchObject({ strategy: "role", role: "link", name: "Shorts" });
    expect(heading).toMatchObject({ kind: "visible" });
    expect(active(first)).toMatchObject({ strategy: "css", value: "#results .item", nth: 0 });
    expect(frame).toMatchObject({ frame: { url: "*/frame.html" } });
    expect(active(frame)).toMatchObject({ strategy: "testid", value: "frame-save" });
    expect(check).toMatchObject({ checked: true });
    expect(active(sel)).toMatchObject({ strategy: "name", value: "country" });
    expect(flow.steps[11]).toMatchObject({ urlIncludes: "**/watch**" });
    expect(flow.steps[12]).toMatchObject({ kind: "url", expected: "/v=shorts/" });
    expect(flow.steps[13]).toMatchObject({ kind: "text", expected: "3 results" });
    expect(flow.steps[14]).toMatchObject({ key: "Escape" });
    expect(notes.join("\n")).toMatch(/line 20: .*skipped/);
    expect(notes.join("\n")).toMatch(/line 21: .*console.*skipped/);
  });

  it("round-trips our own export: steps, selectors, variables and network waits come back", () => {
    const T = (value: string): TargetSpec => ({ active: 0, rejected: [], candidates: [{ strategy: "testid", value, baseScore: 100, score: 100, verdicts: [], matchCount: 1 }] });
    const R = (role: string, name: string): TargetSpec => ({ active: 0, rejected: [], candidates: [{ strategy: "role", role, name, baseScore: 90, score: 90, verdicts: [], matchCount: 1 }] });
    const flow: Flow = {
      $schema: "smart-recorder/flow/v1", id: "rt", name: "Round trip", version: 3, meta: { allowedOrigins: ["http://localhost:*"] },
      variables: { memo: { type: "string", default: "hello" }, pw: { type: "string", sensitive: true } },
      steps: [
        { id: "a", type: "navigate", url: "{{origin}}/billing/create?id={{memo}}" },
        { id: "b", type: "fill", target: T("memo-input"), value: "{{memo}} {{today+1d|D MMM YYYY}}" },
        { id: "c", type: "fill", target: T("password-input"), value: "{{pw}}" },
        { id: "d", type: "click", target: R("button", "Submit") },
        { id: "e", type: "waitForNetwork", ops: ["CreatePI"], required: ["CreatePI"] },
        { id: "f", type: "selectOption", target: T("apps-select"), option: "Talenta", optionMatch: "prefix" },
        { id: "g", type: "wait", ms: 250 },
        { id: "h", type: "waitForPage", urlIncludes: "done" },
        { id: "i", type: "assert", kind: "text", target: T("status"), expected: "Saved" },
        { id: "j", type: "upload", target: T("file"), fileName: "contract.pdf" },
      ],
    };
    const r = importPlaywright(flowToPlaywright(flow), { defaultOrigin: "http://localhost:8082" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const back = r.flow;
    expect(back.name).toBe("Round trip");
    expect(back.meta.allowedOrigins).toEqual(["http://localhost:8082"]);
    expect(back.variables).toEqual({ memo: { type: "string", default: "hello" }, pw: { type: "string", sensitive: true } });
    expect(back.steps.map((s) => s.type)).toEqual(["navigate", "fill", "fill", "click", "waitForNetwork", "selectOption", "wait", "waitForPage", "assert", "upload"]);
    expect(back.steps[0]).toMatchObject({ url: "{{origin}}/billing/create?id={{memo}}" });
    expect(back.steps[1]).toMatchObject({ value: "{{memo}} {{today+1d|D MMM YYYY}}" });
    expect(back.steps[2]).toMatchObject({ value: "{{pw}}" });
    expect(active(back.steps[3])).toMatchObject({ strategy: "role", role: "button", name: "Submit" });
    expect(back.steps[4]).toMatchObject({ ops: ["CreatePI"], required: ["CreatePI"] });
    expect(back.steps[5]).toMatchObject({ option: "Talenta", optionMatch: "prefix" });
    expect(back.steps[7]).toMatchObject({ urlIncludes: "done" });
    expect(back.steps[8]).toMatchObject({ kind: "text", expected: "Saved" });
    expect(back.steps[9]).toMatchObject({ fileName: "contract.pdf" });
  });

  it("explains a file with no steps instead of importing an empty flow", () => {
    const r = importPlaywright("import { test } from '@playwright/test';\nconst x = 1;\n");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems[0].message).toContain("no Playwright steps found");
  });

  it("never runs the file's code", () => {
    (globalThis as { pwned?: boolean }).pwned = false;
    playwrightToFlow("test('x', async ({ page }) => { globalThis.pwned = true; await page.goto('/a'); });", { defaultOrigin: "http://localhost:1" });
    expect((globalThis as { pwned?: boolean }).pwned).toBe(false);
  });
});
