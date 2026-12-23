// Phase 7: flow canvas model code. Layout, drop spots (F7.4), whole-group moves, the "at" move,
// and editing a step's value / its variable (P7-20). Invented data only.
import { describe, expect, it } from "vitest";
import { dropSlots, edges, layoutFlow, nearestSlot, rowOf, SIZE, tree, type Slot } from "../../src/flow/canvas-layout";
import { GroupError, groupProblems, moveGroupTo, moveStepTo, unitIds } from "../../src/flow/groups";
import { setStepValue, setVarDefault, sharedBy, valueOf, valueVars } from "../../src/flow/step-value";
import type { Flow, Step } from "../../src/flow/types";

const target = { active: 0, rejected: [], candidates: [{ strategy: "testid", value: "qty-input", inner: "textbox", baseScore: 100, score: 100, verdicts: [], matchCount: 1 }] };
const fill = (id: string, value: string, group?: string): Step => ({ id, type: "fill", target, value, ...(group ? { group } : {}) }) as unknown as Step;
const nav = (id: string, group?: string): Step => ({ id, type: "navigate", url: "{{origin}}/x", ...(group ? { group } : {}) }) as Step;
const flowOf = (over: Partial<Flow>): Flow => ({
  $schema: "smart-recorder/flow/v1", id: "f", name: "F", version: 1, meta: { allowedOrigins: ["https://a.example.test"] }, variables: {}, steps: [nav("s1")], ...over,
}) as Flow;

/** Login › (s1, s2) · Create order › Fill form (s3, s4) › Submit (s5) · s6 ungrouped. */
const sample = (): Flow => flowOf({
  variables: { memo: { type: "string", default: "Test" }, email: { type: "string", sensitive: true } },
  groups: [
    { id: "g1", name: "Login" },
    { id: "g2", name: "Create order", variables: { qty: { type: "number", default: "1" } } },
    { id: "g3", name: "Fill form", parent: "g2" },
    { id: "g4", name: "Submit", parent: "g2" },
  ],
  steps: [nav("s1", "g1"), fill("s2", "{{email}}", "g1"), fill("s3", "{{qty}}", "g3"), fill("s4", "Memo {{memo}} x{{qty}}", "g3"), nav("s5", "g4"), fill("s6", "{{qty}}")],
});
const ids = (f: Flow) => f.steps.map((s) => s.id).join(",");
const at = (slots: Slot[], k: number, g: string | null) => slots.find((s) => s.at === k && s.group === g);

describe("layoutFlow", () => {
  it("puts each top-level group on its own row, rows going down in run order; left to right inside a row", () => {
    const f = sample();
    const L = layoutFlow(f);
    // rows: Login · Create order · s6
    expect(L.rows).toHaveLength(3);
    const row = (id: string) => L.rows.indexOf(rowOf(L, L.nodes[id])!);
    expect(f.steps.map((s) => row(s.id))).toEqual([0, 0, 1, 1, 1, 2]);
    for (let i = 1; i < f.steps.length; i++) {
      const a = L.nodes[f.steps[i - 1].id], b = L.nodes[f.steps[i].id];
      if (row(f.steps[i].id) === row(f.steps[i - 1].id)) expect(b.x).toBeGreaterThan(a.x);
      else expect(b.y).toBeGreaterThan(a.y + a.h);
    }
    // each row starts at the left margin, and rows do not overlap
    for (const r of L.rows) expect(Math.min(...Object.values(L.nodes).filter((n) => rowOf(L, n) === r).map((n) => n.x))).toBeLessThanOrEqual(SIZE.LEFT + 2 * SIZE.PAD);
    for (let i = 1; i < L.rows.length; i++) expect(L.rows[i].y).toBeGreaterThanOrEqual(L.rows[i - 1].y + L.rows[i - 1].h + SIZE.ROWGAP);
    expect(L.height).toBeGreaterThan(L.rows[2].y + L.rows[2].h);
    for (const fr of L.frames) {
      for (const s of f.steps.filter((x) => (x.group === fr.groupId) || (fr.groupId === "g2" && (x.group === "g3" || x.group === "g4")))) {
        const n = L.nodes[s.id];
        expect(n.x).toBeGreaterThanOrEqual(fr.x);
        expect(n.x + n.w).toBeLessThanOrEqual(fr.x + fr.w);
        expect(n.y).toBeGreaterThanOrEqual(fr.y + SIZE.HEAD);
      }
    }
    expect(L.frames.map((x) => [x.groupId, x.depth])).toEqual([["g1", 0], ["g2", 0], ["g3", 1], ["g4", 1]]);
    expect(tree(f).map((i) => (i.kind === "group" ? i.group.name : i.step.id))).toEqual(["Login", "Create order", "s6"]);
  });

  it("a collapsed group is one box; its steps share it and one line goes in and out", () => {
    const f = sample();
    const L = layoutFlow(f, new Set(["g2"]));
    expect(L.frames.find((x) => x.groupId === "g2")).toMatchObject({ collapsed: true, count: 3 });
    expect(L.frames.some((x) => x.groupId === "g3")).toBe(false);
    expect(L.nodes.s3.hidden && L.nodes.s5.hidden).toBe(true);
    expect(edges(f, L).map((e) => `${e.fromId}>${e.toId}`)).toEqual(["s1>s2", "s2>s3", "s5>s6"]);
  });

  it("draws a bar under an if / repeat block and shows empty groups after the steps", () => {
    const f = flowOf({
      groups: [{ id: "g9", name: "Later" }],
      steps: [nav("s1"), { id: "r", type: "repeat", times: 2 } as Step, nav("s2"), { id: "e", type: "end" } as Step],
    });
    const L = layoutFlow(f);
    expect(L.blocks).toEqual([expect.objectContaining({ openId: "r", endId: "e", kind: "repeat", level: 0 })]);
    expect(L.frames).toEqual([expect.objectContaining({ groupId: "g9", empty: true })]);
    expect(L.frames[0].y).toBeGreaterThan(L.blocks[0].y);
  });

  it("a block that spans two rows gets one bar piece in each row", () => {
    const f = flowOf({
      groups: [{ id: "g1", name: "A" }],
      steps: [{ id: "r", type: "repeat", times: 2 } as Step, nav("s1"), nav("s2", "g1"), { id: "e", type: "end" } as Step],
    });
    const L = layoutFlow(f);
    expect(L.rows).toHaveLength(3);
    expect(L.blocks).toHaveLength(3);
    expect(L.blocks.map((b) => b.y)).toEqual([...L.blocks.map((b) => b.y)].sort((a, b) => a - b));
    expect(L.blocks[0].x).toBe(L.nodes.r.x);
    expect(L.blocks[2].x + L.blocks[2].w).toBe(L.nodes.e.x + L.nodes.e.w);
  });
});

describe("dropSlots (F7.4)", () => {
  it("never offers a spot that splits a group (R2)", () => {
    const f = sample();
    const slots = dropSlots(f, layoutFlow(f), { kind: "step", ids: ["s6"] });
    // between s3 and s4 (both in Fill form): only inside Fill form
    expect(slots.filter((s) => s.at === 3).map((s) => s.group)).toEqual(["g3"]);
    // between s4 (Fill form) and s5 (Submit): in Create order, Fill form or Submit, never outside Create order
    expect(slots.filter((s) => s.at === 4).map((s) => s.group).sort()).toEqual(["g2", "g3", "g4"]);
    // between Login and Create order: top level, end of Login, start of Create order or of Fill form
    expect([...new Set(slots.filter((s) => s.at === 2).map((s) => s.group))].sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["g1", "g2", "g3", null]);
    // Login and Create order are on different rows: the top-level spot is at the end of the first and the start of the second
    const top = slots.filter((s) => s.at === 2 && s.group === null);
    expect(top).toHaveLength(2);
    expect(top[1].y).toBeGreaterThan(top[0].y + top[0].h);
  });

  it("refuses a group inside a subgroup, and a group with subgroups inside any group (R1)", () => {
    const f = sample();
    const L = layoutFlow(f);
    const login = dropSlots(f, L, { kind: "group", groupId: "g1" });
    expect(at(login, 1, "g3")?.bad).toMatch(/inside a subgroup/);
    expect(at(login, 0, "g2")?.bad).toBeUndefined();
    const createPi = dropSlots(f, L, { kind: "group", groupId: "g2" });
    expect(createPi.filter((s) => s.group === "g1").every((s) => /has subgroups/.test(s.bad ?? ""))).toBe(true);
    expect(createPi.filter((s) => s.group === null).every((s) => !s.bad)).toBe(true);
    // a step may go anywhere
    expect(dropSlots(f, L, { kind: "step", ids: ["s1"] }).some((s) => s.bad)).toBe(false);
  });

  it("offers no spot inside a collapsed group, and one spot inside an empty group", () => {
    const f = { ...sample(), groups: [...sample().groups!, { id: "g5", name: "Empty" }] };
    const slots = dropSlots(f, layoutFlow(f, new Set(["g2"])), { kind: "step", ids: ["s6"] });
    expect(slots.some((s) => ["g2", "g3", "g4"].includes(s.group ?? ""))).toBe(false);
    expect(slots.filter((s) => s.group === "g5")).toEqual([expect.objectContaining({ at: 5 })]);
  });

  it("nearestSlot picks the closest spot, prefers a valid one, and gives up far away", () => {
    const slots: Slot[] = [
      { at: 0, group: null, level: 0, x: 100, y: 0, h: 60 },
      { at: 1, group: "g", level: 1, x: 110, y: 0, h: 60, bad: "no" },
    ];
    expect(nearestSlot(slots, { x: 108, y: 20 })?.at).toBe(0);
    expect(nearestSlot(slots, { x: 900, y: 20 })).toBeNull();
  });
});

describe("moves the canvas makes", () => {
  it("moveStepTo {at, group}: lands exactly there; a no-op returns the same flow", () => {
    const f = sample();
    const out = moveStepTo(f, "s6", { at: 2, group: "g1" });
    expect(ids(out)).toBe("s1,s2,s6,s3,s4,s5");
    expect(out.steps[2].group).toBe("g1");
    expect(moveStepTo(f, "s3", { at: 2, group: "g3" })).toBe(f);
    expect(groupProblems(out.steps, out.groups!)).toEqual([]);
  });

  it("moveStepTo {at, group}: a step using a group variable cannot leave the group's scope", () => {
    expect(() => moveStepTo(sample(), "s3", { at: 0, group: null })).toThrow(/uses qty, a variable of group "Create order"/);
  });

  it("moveStepTo moves a whole block by its first step", () => {
    const f = flowOf({ steps: [nav("a"), { id: "r", type: "repeat", times: 2 } as Step, nav("b"), { id: "e", type: "end" } as Step] });
    expect(unitIds(f, "r")).toEqual(["r", "b", "e"]);
    expect(ids(moveStepTo(f, "r", { at: 0, group: null }))).toBe("r,b,e,a");
    expect(() => unitIds(f, "e")).toThrow(GroupError);
  });

  it("moveGroupTo: reorders at the top level and makes a subgroup (its variables join the parent)", () => {
    const f = { ...sample(), groups: sample().groups!.map((g) => (g.id === "g1" ? { ...g, variables: { pin: { type: "string" as const, default: "0000" } } } : g)) };
    const after = moveGroupTo(f, "g1", 4, null);
    expect(ids(after)).toBe("s3,s4,s5,s6,s1,s2");
    const sub = moveGroupTo(f, "g1", 0, "g2");
    expect(ids(sub)).toBe("s1,s2,s3,s4,s5,s6");
    expect(sub.groups!.find((g) => g.id === "g1")).toMatchObject({ parent: "g2" });
    expect(sub.groups!.find((g) => g.id === "g1")!.variables).toBeUndefined();
    expect(sub.groups!.find((g) => g.id === "g2")!.variables).toMatchObject({ pin: { default: "0000" }, qty: { default: "1" } });
  });

  it("moveGroupTo refuses a third level, a group with subgroups, and taking a parent's variable away", () => {
    const f = sample();
    expect(() => moveGroupTo(f, "g1", 3, "g3")).toThrow(/inside a subgroup/);
    expect(() => moveGroupTo(f, "g2", 0, "g1")).toThrow(/has subgroups/);
    expect(() => moveGroupTo(f, "g3", 0, null)).toThrow(/uses qty, a variable of group "Create order"/);
    // Submit uses no Create order variable: it may leave and become a top-level group
    const out = moveGroupTo(f, "g4", 5, null);
    expect(out.groups!.find((g) => g.id === "g4")!.parent).toBeUndefined();
    expect(ids(out)).toBe("s1,s2,s3,s4,s6,s5");
  });
});

describe("step value and its variable (P7-20)", () => {
  it("reads the variables a value uses, from the scope a run reads them", () => {
    const f = sample();
    const s4 = f.steps[3];
    expect(valueOf(s4)).toBe("Memo {{memo}} x{{qty}}");
    expect(valueVars(f, s4)).toEqual([
      { name: "memo", scope: null, scopeName: "Flow", def: { type: "string", default: "Test" } },
      { name: "qty", scope: "g2", scopeName: "Create order", def: { type: "number", default: "1" } },
    ]);
    // s6 is outside Create order: its {{qty}} is not defined in its scope
    expect(valueVars(f, f.steps[5])).toEqual([{ name: "qty", scope: null, scopeName: "Flow" }]);
    expect(valueOf(nav("x"))).toBeNull();
  });

  it("editing a {{variable}} changes its default for every step in that scope only", () => {
    const f = sample();
    const out = setVarDefault(f, "g2", "qty", "3");
    expect(out.groups!.find((g) => g.id === "g2")!.variables!.qty.default).toBe("3");
    expect(sharedBy(out, "g2", "qty")).toEqual([3, 4]);
    expect(out.steps).toBe(f.steps);
    expect(setVarDefault(f, null, "memo", "")).toMatchObject({ variables: { memo: { type: "string" } } });
    expect("default" in setVarDefault(f, null, "memo", "").variables.memo).toBe(false);
  });

  it("refuses sensitive variables, a bad number and an unknown variable", () => {
    const f = sample();
    expect(() => setVarDefault(f, null, "email", "x")).toThrow(/sensitive/);
    expect(() => setVarDefault(f, "g2", "qty", "three")).toThrow(/is a number/);
    expect(() => setVarDefault(f, null, "qty", "1")).toThrow(/not a variable of the flow/);
  });

  it("setStepValue changes the text; a step that fills nothing is refused", () => {
    const f = sample();
    expect(setStepValue(f, "s3", "5").steps[2]).toMatchObject({ value: "5" });
    expect(setStepValue(f, "s3", "{{qty}}")).toBe(f);
    const sel = flowOf({ steps: [{ id: "o", type: "selectOption", target, option: "Jurnal" } as unknown as Step] });
    expect(setStepValue(sel, "o", "Talenta").steps[0]).toMatchObject({ option: "Talenta" });
    expect(() => setStepValue(f, "s1", "x")).toThrow(/fills in no value/);
  });
});

describe("hover card: on the step's page, which earlier step shows its element", () => {
  it("samePage compares origin and path only", async () => {
    const { samePage } = await import("../../src/flow/describe-step");
    expect(samePage("https://a.example.test/admin/new?x=1", "https://a.example.test/admin/new#top")).toBe(true);
    expect(samePage("https://a.example.test/admin/new/", "https://a.example.test/admin/new")).toBe(true);
    expect(samePage("https://a.example.test/admin/new", "https://a.example.test/admin/list")).toBe(false);
    expect(samePage("https://a.example.test/x", "https://b.example.test/x")).toBe(false);
    expect(samePage("/x", "https://a.example.test/x")).toBe(false);
  });

  it("revealer: the nearest earlier step that acts on the same page; none after a navigate", async () => {
    const { revealer } = await import("../../src/flow/describe-step");
    const click = (id: string) => ({ id, type: "click", target }) as unknown as Step;
    const wait = (id: string) => ({ id, type: "waitForNetwork" }) as Step;
    const f = flowOf({ steps: [nav("n"), click("open"), wait("w"), fill("search", "test"), nav("n2"), fill("other", "x")] });
    expect(revealer(f, "search")?.id).toBe("open");
    expect(revealer(f, "other")).toBeNull();
    expect(revealer(f, "open")).toBeNull();
    expect(revealer(f, "n")).toBeNull();
    // a step recorded on another page does not count
    const g = flowOf({ steps: [{ ...click("elsewhere"), page: "{{origin}}/a" } as Step, { ...fill("here", "x"), page: "{{origin}}/b" } as Step] });
    expect(revealer(g, "here")).toBeNull();
  });
});
