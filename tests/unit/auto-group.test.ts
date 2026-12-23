// Auto group: stages by submit and page, subgroups by form section. Invented hosts, ids and values only.
import { describe, expect, it } from "vitest";
import { autoGroup, pageName, sectionOf, submitName } from "../../src/flow/auto-group";
import type { Flow, Step } from "../../src/flow/types";

const PAGE = "{{origin}}/shop/orders/new";
/** a step whose CSS candidate is anchored on a section, like a recorded one */
const at = (id: string, type: string, css: string, extra: Record<string, unknown> = {}, active: Record<string, unknown> = { strategy: "label", value: id }): Step => ({
  id, type, page: PAGE, ...extra,
  target: { active: 0, rejected: [], candidates: [{ ...active, baseScore: 80, score: 80, matchCount: 1, verdicts: [] }, { strategy: "css", value: css, baseScore: 30, score: 30, matchCount: 1, verdicts: [] }] },
}) as unknown as Step;
const sec = (name: string, rest = "> div > input") => `[data-testid="order-form-${name}"] ${rest}`;
const button = (id: string, text: string, css: string) => at(id, "click", css, {}, { strategy: "role", role: "button", name: text });
const blur = (id: string) => at(id, "click", '[id="vue-app"] > div', {}, { strategy: "testid", value: "order-form" });
const check = (id: string): Step => ({ id, type: "checkpoint", message: "Continue?", page: PAGE }) as Step;
const flowOf = (steps: Step[], groups?: Flow["groups"]): Flow => ({ $schema: "smart-recorder/flow/v1", id: "f", name: "F", version: 1, meta: { allowedOrigins: ["https://shop.example.test"] }, variables: {}, steps, ...(groups ? { groups } : {}) }) as Flow;
const ids = () => { let n = 0; return () => `g${++n}`; };
const ranges = (f: Flow) => (f.groups ?? []).filter((g) => !f.groups!.some((x) => x.parent === g.id)).map((g) => {
  const m = f.steps.map((s, i) => (s.group === g.id ? i + 1 : 0)).filter(Boolean);
  return `${g.name}:${m[0]}-${m[m.length - 1]}`;
});

describe("auto group", () => {
  it("reads the section, a submit button and a page name", () => {
    expect(sectionOf(at("a", "fill", sec("customer")))).toBe("order-form-customer");
    expect(sectionOf(at("a", "fill", '[id="vs2__combobox"] > input'))).toBeNull();
    expect(sectionOf(at("a", "fill", '[id="app"] > div > a'))).toBeNull();
    expect(sectionOf(at("a", "fill", '[id="item-picker"] > input'))).toBe("item-picker");
    expect(submitName(button("b", "Save & Approve", sec("footer")))).toBe("Save & Approve");
    expect(submitName(button("b", "Search", sec("footer")))).toBeNull();
    expect(submitName(button("b", "Confirm", sec("footer")))).toBeNull();
    expect(pageName("{{origin}}/admin/client/orders/new")).toBe("Orders new");
    expect(pageName("{{origin}}/orders/123/edit")).toBe("Orders edit");
  });

  it("a form like the PI form: stages end after each submit, one subgroup per section; a modal and stray ids join their section", () => {
    const f = flowOf([
      { ...at("s1", "click", '[id="app"] > main > a', {}, { strategy: "role", role: "link", name: "New order" }), page: "{{origin}}/shop/orders" } as Step,
      at("s2", "click", sec("type", "> select")), at("s3", "selectOption", sec("type", "> select"), { option: "New" }),
      at("s4", "fill", sec("dates")),
      at("s5", "selectOption", '[data-testid="order-form"] > div > table > tbody > tr > td > select', { option: "Plan A" }),
      at("s6", "selectOption", '[id="vs2__combobox"] > input', { option: "Plan A - flat" }),
      at("s7", "fill", '[data-testid="order-form"] > div > table > tbody > tr > td:nth-of-type(8) > input', { value: "0" }),
      blur("s8"),
      at("s9", "fill", sec("customer"), { value: "Acme Test" }),
      button("s10", "Select", sec("sales-paper", "> button")),
      at("s11", "fill", '[id="so-select-modal"] > div > input', { value: "123" }),
      check("s12"),
      button("s13", "Confirm", '[id="modal-so___BV_modal_footer_"] > button'),
      at("s14", "click", sec("sales-paper")),
      at("s15", "fill", sec("notes", "> textarea"), { value: "test" }),
      check("s16"), button("s17", "Save & Approve", sec("actions", "> button")),
      at("s18", "fill", sec("customer"), { value: "Acme Test 2" }), blur("s19"), at("s20", "fill", sec("customer"), { value: "x" }),
      check("s21"), blur("s22"), button("s23", "Save & Approve", sec("actions", "> button")), blur("s24"),
    ]);
    const r = autoGroup(f, ids());
    expect(r.made.map((m) => m.name)).toEqual(["Shop orders", "Orders new → Save & Approve", "Orders new #2 → Save & Approve"]);
    expect(ranges(r.flow)).toEqual([
      "Shop orders:1-1",
      "Type:2-3", "Dates:4-4", "Order form (table):5-8", "Customer:9-9", "Sales paper:10-14", "Notes:15-15", "Save & Approve:16-17",
      "Customer:18-20", "Save & Approve:21-24",
    ]);
    // subgroups under their stage; a one-section stage has none
    const g = (n: string) => r.flow.groups!.find((x) => x.name === n)!;
    expect(r.flow.groups!.filter((x) => x.parent === g("Orders new → Save & Approve").id)).toHaveLength(7);
    expect(r.flow.groups!.some((x) => x.parent === g("Shop orders").id)).toBe(false);
  });

  it("keeps groups already made, keeps blocks whole, starts a stage at a navigate, and says when there is nothing to group", () => {
    const f = flowOf([
      at("a1", "fill", sec("customer"), { group: "mine" }),
      { id: "n1", type: "navigate", url: "{{origin}}/shop/cart" } as Step,
      at("a2", "fill", sec("customer"), { page: "{{origin}}/shop/cart" }),
      { id: "r1", type: "repeat", times: 2, page: "{{origin}}/shop/cart" } as unknown as Step,
      at("a3", "fill", sec("notes"), { page: "{{origin}}/shop/cart" }),
      button("a4", "Save", sec("actions")),
      { id: "r2", type: "end" } as Step,
      at("a5", "fill", sec("notes"), { page: "{{origin}}/shop/cart" }),
    ], [{ id: "mine", name: "Mine" }]);
    const r = autoGroup(f, ids());
    expect(r.flow.steps[0].group).toBe("mine");
    expect(r.flow.groups![0]).toEqual({ id: "mine", name: "Mine" });
    // the repeat block (r1..r2) is one section: a submit inside it does not split it
    const grp = (id: string) => r.flow.steps.find((s) => s.id === id)!.group;
    expect(new Set(["r1", "a3", "a4", "r2"].map(grp)).size).toBe(1);
    expect(r.made.map((m) => m.name)).toEqual(["Shop cart"]);
    expect(() => autoGroup(r.flow)).toThrow(/Every step is in a group already/);
  });
});
