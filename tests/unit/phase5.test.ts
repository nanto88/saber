// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { describeLocator, generateTarget, resolveTarget } from "../../src/selector";
import { flowToPlaywright, locatorCode } from "../../src/flow/playwright";
import { mutationNames } from "../../src/shared/graphql";
import type { Flow } from "../../src/flow/types";

describe("shadow DOM (P5-8)", () => {
  it("generates and resolves selectors for elements inside open shadow roots", () => {
    const d = new JSDOM(`<main><x-field id="host"></x-field><button>Outside</button></main>`).window.document;
    const root = d.getElementById("host")!.attachShadow({ mode: "open" });
    root.innerHTML = `<label for="inner">Shadow field</label><input id="inner" placeholder="Type here" data-testid="shadow-input"><button>Go</button>`;
    const opts = { isVisible: () => true };
    for (const el of [root.querySelector("input")!, root.querySelector("button")!]) {
      const spec = generateTarget(el, opts);
      expect(spec.candidates.length).toBeGreaterThan(1);
      for (let i = 0; i < spec.candidates.length; i++) {
        const r = resolveTarget({ ...spec, active: i }, d, opts);
        if (spec.candidates[i].strategy === "xpath") continue; // XPath cannot cross shadow roots
        expect(r.ok && r.el === el, describeLocator(spec.candidates[i])).toBe(true);
      }
    }
    const input = generateTarget(root.querySelector("input")!, opts);
    expect(describeLocator(input.candidates[0])).toBe('testid="shadow-input"');
    expect(input.candidates.find((c) => c.strategy === "label")?.value).toBe("Shadow field");
  });
});

describe("GraphQL mutation detection", () => {
  it("names only mutation documents", () => {
    expect(mutationNames(JSON.stringify({ operationName: "CreateOrder", query: "mutation CreateOrder { x }" }))).toEqual(["CreateOrder"]);
    expect(mutationNames(JSON.stringify([{ operationName: "Apps", query: "query Apps { a }" }, { operationName: "Void", query: "  mutation Void { v }" }]))).toEqual(["Void"]);
    expect(mutationNames("not json")).toEqual([]);
  });
});

describe("Playwright export (P5-1..P5-4)", () => {
  const T = (c: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ active: 0, rejected: [], candidates: [{ baseScore: 90, score: 90, verdicts: [], matchCount: 1, ...c }], ...extra });
  const flow: Flow = {
    $schema: "smart-recorder/flow/v1",
    id: "f",
    name: "Create order",
    version: 3,
    meta: { allowedOrigins: ["http://localhost:*"] },
    variables: { memo: { type: "string", default: "Hi `there` ${x}" }, token: { type: "string", sensitive: true } },
    dataset: { columns: ["subscriptionId"] },
    steps: [
      { id: "s0", type: "forEachRow", onError: "skip-row" },
      { id: "s1", type: "navigate", url: "{{origin}}/billing/create?id={{subscriptionId}}" },
      { id: "s2", type: "waitForNetwork", ops: ["Apps", "Salespersons"] },
      { id: "s3", type: "fill", target: T({ strategy: "testid", value: "memo-input", inner: "textbox" }), value: "{{memo}} {{token}}" },
      { id: "s4", type: "setDate", target: T({ strategy: "placeholder", value: "Select date" }), value: "{{today+7d}}" },
      { id: "s5", type: "selectOption", target: T({ strategy: "placeholder", value: "Select apps" }), option: "Jurnal" },
      { id: "s6", type: "checkpoint", message: "Create?" },
      { id: "s7", type: "click", target: T({ strategy: "role", role: "button", name: "Submit", scope: [{ strategy: "role", role: "dialog", name: "Submit order?" }] }) },
      { id: "s8", type: "assert", kind: "url", expected: "/\\/orders\\/\\d+/" },
      { id: "s9", type: "extract", variable: "piNumber", from: "url", pattern: "/orders/(\\d+)" },
      { id: "s10", type: "end" },
    ],
  } as Flow;
  const code = flowToPlaywright(flow, { setup: "await page.addInitScript(() => {});" });

  it("maps strategies to Playwright locators, including scope chains and nth", () => {
    expect(locatorCode(flow.steps[3].type === "fill" ? flow.steps[3].target : (null as never))).toBe('page.getByTestId("memo-input").getByRole("textbox")');
    expect(code).toContain('page.getByRole("dialog", { name: "Submit order?", exact: true }).getByRole("button", { name: "Submit", exact: true }).click()');
    expect(locatorCode(T({ strategy: "text", value: "Go", nth: 2 }) as never, false)).toBe('page.getByText("Go", { exact: true }).nth(2)');
  });
  it("never exports the engine's Label strategy as getByLabel (Pixel aria-label differs)", () => {
    const both = { active: 0, rejected: [], candidates: [
      { strategy: "label", value: "Sales quotation no.", baseScore: 85, score: 85, verdicts: [], matchCount: 1 },
      { strategy: "placeholder", value: "Select sales quotation no.", baseScore: 80, score: 80, verdicts: [], matchCount: 1 },
    ] } as never;
    expect(locatorCode(both, false)).toBe('page.getByPlaceholder("Select sales quotation no.", { exact: true })');
    const only = { active: 0, rejected: [], candidates: [{ strategy: "label", value: "Memo", baseScore: 85, score: 85, verdicts: [], matchCount: 1 }] } as never;
    expect(locatorCode(only, false)).toBe('page.locator("xpath=//*[@id=(//label[starts-with(normalize-space(.), \\"Memo\\")]/@for)]")');
  });
  it("locates steps recorded inside an iframe through frameLocator", () => {
    const t = T({ strategy: "testid", value: "frame-name" }) as never;
    expect(locatorCode(t, false, "http://localhost:8099/frame.html")).toBe(String.raw`page.frameLocator("iframe[src$=\"frame.html\"]").getByTestId("frame-name")`);
  });
  it("awaits only required ops (mutations) around the action; queries become a comment", () => {
    expect(code).toContain("// queries seen after this step (not awaited): Apps, Salespersons");
    expect(code).toContain('await page.goto(`${origin}/billing/create?id=${vars["subscriptionId"]}`);');
    const withMutation = flowToPlaywright({ ...flow, steps: [{ id: "c", type: "click", target: flow.steps[7].type === "click" ? flow.steps[7].target : (null as never) }, { id: "w", type: "waitForNetwork", ops: ["CreateOrder", "OrderDetail"], required: ["CreateOrder"] }] } as Flow);
    expect(withMutation).toContain('await Promise.all([waitOp(page, "CreateOrder"), page.getByRole("dialog"');
  });
  it("keeps secrets in env, checkpoints as comments, dates via srDate, loops over ROWS", () => {
    expect(code).toContain('"token": process.env.SR_TOKEN ?? "",');
    expect(code).toContain('"memo": "Hi `there` ${x}",');
    expect(code).toContain("// CHECKPOINT s6: Create?");
    expect(code).toContain('${srDate("today+7d")}');
    expect(code).toContain("for (const [index, row] of ROWS.entries()) {");
    expect(code).toContain("await page.addInitScript(() => {});");
    expect(code).toContain('await expect(page).toHaveURL(new RegExp("\\\\/orders\\\\/\\\\d+", ""));');
  });
});
