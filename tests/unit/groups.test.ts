import { describe, expect, it } from "vitest";
import {
  deleteGroupWithSteps, groupAsFlow, GroupError, groupPath, addGroup, emptyGroups, groupEnd, makeGroup, makeSubgroup, moveGroup, moveStep, moveStepTo, moveVariable, prune,
  planStack, renameVars, scopeFlow, selectSteps, ungroup, varLabel,
} from "../../src/flow/groups";
import { exportFlowJson, importFlowJson } from "../../src/flow/io";
import { flowToPlaywright } from "../../src/flow/playwright";
import { importPlaywright } from "../../src/flow/playwright-import";
import { stepLabel } from "../../src/flow/describe-step";
import { validateFlow } from "../../src/flow/validate";
import type { Flow, Step } from "../../src/flow/types";

// Invented data only: placeholder hosts and values.
const target = { active: 0, rejected: [], candidates: [{ strategy: "testid", value: "qty-input", inner: "textbox", baseScore: 100, score: 100, verdicts: [], matchCount: 1 }] };
const fill = (id: string, value: string, group?: string): Step => ({ id, type: "fill", target, value, ...(group ? { group } : {}) }) as unknown as Step;
const nav = (id: string, group?: string): Step => ({ id, type: "navigate", url: "{{origin}}/x", ...(group ? { group } : {}) }) as Step;
const flowOf = (over: Partial<Flow>): Flow => ({
  $schema: "smart-recorder/flow/v1", id: "f", name: "F", version: 1, meta: { allowedOrigins: ["https://a.example.test"] }, variables: {}, steps: [nav("s1")], ...over,
}) as Flow;
let n = 0;
const ids = (p: string) => `${p}${++n}`;
const problems = (f: unknown) => { const r = validateFlow(f); return r.ok ? [] : r.problems.map((p) => p.message); };

/** Create order: two subgroups; qty is a group variable; piNumber is extracted into the flow. */
const createPi = (): Flow => flowOf({
  id: "create-order", name: "Create order",
  variables: { piNumber: { type: "string" }, memo: { type: "string", default: "Test" } },
  groups: [
    { id: "g1", name: "Login" },
    { id: "g2", name: "Create order", variables: { qty: { type: "number", default: "1" } } },
    { id: "g3", name: "Fill form", parent: "g2" },
    { id: "g4", name: "Submit", parent: "g2" },
  ],
  steps: [
    nav("s1", "g1"),
    fill("s2", "{{qty}}", "g3"),
    fill("s3", "{{memo}}", "g3"),
    { id: "s4", type: "extract", variable: "piNumber", from: "url", group: "g4" } as Step,
  ],
});

describe("group structure (R1, R2, decision 5)", () => {
  it("accepts a grouped flow and keeps groups through validation and JSON export / import", () => {
    const r = validateFlow(createPi());
    expect(r.ok).toBe(true);
    const back = importFlowJson(exportFlowJson(createPi()));
    expect(back.ok && back.flow.groups?.map((g) => g.id)).toEqual(["g1", "g2", "g3", "g4"]);
    expect(back.ok && back.flow.steps[1].group).toBe("g3");
    expect(back.ok && back.summary.groups).toEqual(["Login", "Create order", "Create order › Fill form", "Create order › Submit"]);
    // a group variable counts as defined
    expect(back.ok && back.summary.undefinedVariables).toEqual([]);
  });
  it("refuses a third level", () => {
    const f = createPi();
    f.groups!.push({ id: "g5", name: "Deep", parent: "g3" });
    f.steps[2] = { ...f.steps[2], group: "g5" };
    expect(problems(f).join()).toMatch(/third level/);
  });
  it("refuses a group whose steps do not follow each other", () => {
    const f = flowOf({ groups: [{ id: "a", name: "A" }], steps: [nav("s1", "a"), nav("s2"), nav("s3", "a")] });
    expect(problems(f).join()).toMatch(/must follow each other/);
  });
  it("refuses a group that cuts a block in two", () => {
    const f = flowOf({ groups: [{ id: "a", name: "A" }], steps: [{ id: "r", type: "repeat", times: 2, group: "a" } as Step, nav("s2", "a"), { id: "e", type: "end" } as Step] });
    expect(problems(f).join()).toMatch(/hold whole blocks/);
    // a whole block inside a group, and a whole group inside a block, are fine
    expect(problems(flowOf({ groups: [{ id: "a", name: "A" }], steps: [{ id: "r", type: "repeat", times: 2, group: "a" } as Step, nav("s2", "a"), { id: "e", type: "end", group: "a" } as Step] }))).toEqual([]);
    expect(problems(flowOf({ groups: [{ id: "a", name: "A" }], steps: [{ id: "r", type: "repeat", times: 2 } as Step, nav("s2", "a"), { id: "e", type: "end" } as Step] }))).toEqual([]);
  });
  it("refuses subgroup variables, reserved group variables and unknown groups", () => {
    const f = createPi();
    f.groups![2].variables = { x: { type: "string" } };
    expect(problems(f).join()).toMatch(/only top-level groups have variables/);
    const g = createPi();
    g.groups![0].variables = { origin: { type: "string" } };
    expect(problems(g).join()).toMatch(/cannot be a group variable/);
    expect(problems(flowOf({ steps: [nav("s1", "nope")] })).join()).toMatch(/unknown group/);
  });
  it("labels steps with their group path", () => {
    const f = createPi();
    expect(groupPath(f, f.steps[1])).toEqual(["Create order", "Fill form"]);
    expect(groupPath(f, f.steps[0])).toEqual(["Login"]);
  });
});

describe("variable scopes (S2–S6)", () => {
  it("turns group variables into group keys in that group's steps only", () => {
    const f = createPi();
    f.steps.push(fill("s5", "{{qty}}"));
    f.variables.qty = { type: "string", default: "flow" };
    const s = scopeFlow(f);
    expect((s.steps[1] as { value: string }).value).toBe("{{g2.qty}}");
    expect((s.steps[2] as { value: string }).value).toBe("{{memo}}"); // flow variable
    expect((s.steps[4] as { value: string }).value).toBe("{{qty}}"); // outside the group: the flow's qty
    expect(s.variables["g2.qty"]).toEqual({ type: "number", default: "1" });
    expect(s.variables.qty.default).toBe("flow");
    expect(varLabel(f, "g2.qty")).toBe("Create order.qty");
    expect(varLabel(f, "memo")).toBe("memo");
  });
  it("renames every place a variable appears, including what a step sets", () => {
    const steps: Step[] = [
      { id: "a", type: "extract", variable: "qty", from: "url" },
      { id: "b", type: "if", condition: { kind: "equals", variable: "qty", value: "{{qty|x}}" } },
      { id: "c", type: "navigate", url: "{{origin}}/{{ qty }}?d={{today}}" },
    ] as Step[];
    const out = steps.map((s) => renameVars(s, { qty: "g2.qty" }));
    expect(out[0]).toMatchObject({ variable: "g2.qty" });
    expect(out[1]).toMatchObject({ condition: { variable: "g2.qty", value: "{{g2.qty|x}}" } });
    expect(out[2]).toMatchObject({ url: "{{origin}}/{{ g2.qty }}?d={{today}}" });
  });
  it("maps a dataset column to the group variable of the forEachRow's group", () => {
    const f = flowOf({
      groups: [{ id: "a", name: "Rows", variables: { qty: { type: "string" } } }],
      dataset: { columns: ["qty", "memo"] },
      steps: [{ id: "r", type: "forEachRow", group: "a" } as Step, fill("f1", "{{qty}}", "a"), { id: "e", type: "end", group: "a" } as Step],
    });
    expect(scopeFlow(f).dataset?.mapping).toEqual({ qty: "a.qty" });
  });
  it("moves a variable between the flow and a group, and refuses when a step outside uses it", () => {
    const f = createPi();
    const toFlow = moveVariable(f, "qty", "g2", null);
    expect(toFlow.flow.variables.qty).toBeDefined();
    expect(toFlow.flow.groups!.find((g) => g.id === "g2")!.variables).toBeUndefined();
    expect(toFlow.keys).toEqual({ "g2.qty": "qty" });
    expect(() => moveVariable(f, "memo", null, "g1")).toThrow(/used outside "Login"/);
    expect(moveVariable(f, "memo", null, "g2").keys).toEqual({ memo: "g2.memo" });
  });
});

describe("run selection (P6-12, P6-13)", () => {
  it("runs from a group, only a group, or without skipped groups", () => {
    const f = createPi();
    expect(selectSteps(f, { from: "g2" }).flow.steps.map((s) => s.id)).toEqual(["s2", "s3", "s4"]);
    expect(selectSteps(f, { only: "g4" }).flow.steps.map((s) => s.id)).toEqual(["s4"]);
    const r = selectSteps(f, { skip: ["g1", "g4"] });
    expect(r.flow.steps.map((s) => s.id)).toEqual(["s2", "s3"]);
    expect(r.skipped.map((s) => s.id)).toEqual(["s1", "s4"]);
  });
  it("refuses to cut a block, or to skip everything", () => {
    const f = flowOf({ groups: [{ id: "a", name: "A" }], steps: [{ id: "r", type: "repeat", times: 2 } as Step, nav("s2", "a"), { id: "e", type: "end" } as Step] });
    expect(() => selectSteps(f, { only: "a" })).not.toThrow();
    const g = flowOf({ groups: [{ id: "a", name: "A" }], steps: [{ id: "r", type: "repeat", times: 2 } as Step, nav("s1", "a"), nav("s2"), { id: "e", type: "end" } as Step] });
    expect(() => selectSteps(g, { from: "a" })).toThrow(/cut an if \/ repeat/);
    expect(() => selectSteps(createPi(), { skip: ["g1", "g2"] })).toThrow(/every step is skipped/);
  });
});

describe("editing groups (P6-2..P6-4, P6-7)", () => {
  it("groups ungrouped steps, makes a subgroup inside a group, and refuses a third level", () => {
    const f = flowOf({ steps: [nav("s1"), nav("s2"), nav("s3")] });
    const g = makeGroup(f, ["s1", "s2"], "Login", "gA");
    expect(g.steps.map((s) => s.group)).toEqual(["gA", "gA", undefined]);
    const sub = makeGroup(g, ["s2"], "Inner", "gB");
    expect(sub.groups!.find((x) => x.id === "gB")!.parent).toBe("gA");
    expect(() => makeGroup(sub, ["s2"], "Deeper")).toThrow(/2 levels/);
    expect(() => makeGroup(f, ["s1", "s3"], "X")).toThrow(/follow each other/);
  });
  it("wraps whole groups as subgroups and moves their variables to the new group", () => {
    const f = flowOf({ groups: [{ id: "a", name: "A", variables: { v: { type: "string" } } }], steps: [nav("s1", "a"), nav("s2")] });
    const w = makeGroup(f, ["s1", "s2"], "Both", "w");
    expect(w.groups!.find((x) => x.id === "a")).toMatchObject({ parent: "w" });
    expect(w.groups!.find((x) => x.id === "w")!.variables).toEqual({ v: { type: "string" } });
    expect(() => makeGroup(f, ["s2", "s1"].slice(0, 1), "x")).not.toThrow();
  });
  it("ungroups (variables go to the flow) and deletes with steps", () => {
    const u = ungroup(createPi(), "g2");
    expect(u.flow.variables.qty).toBeDefined();
    expect(u.keys).toEqual({ "g2.qty": "qty" });
    expect(u.flow.groups!.find((g) => g.id === "g3")!.parent).toBeUndefined();
    const clash = createPi();
    clash.variables.qty = { type: "string" };
    expect(() => ungroup(clash, "g2")).toThrow(/already has a different qty/);
    const d = deleteGroupWithSteps(createPi(), "g2");
    expect(d.flow.steps.map((s) => s.id)).toEqual(["s1"]);
    expect(d.forget).toEqual(["g2.qty"]);
  });
  it("moves groups and steps with the keyboard: a step joins the next group first", () => {
    const f = createPi();
    expect(moveGroup(f, "g4", -1).steps.map((s) => s.id)).toEqual(["s1", "s4", "s2", "s3"]);
    expect(() => moveGroup(f, "g3", -1)).toThrow(/already first/);
    expect(moveGroup(f, "g1", 1).steps.map((s) => s.id)).toEqual(["s2", "s3", "s4", "s1"]);
    // s3 is last in Fill form: down leaves the subgroup (into Create order), then joins Submit, then swaps
    const once = moveStep(f, "s3", 1);
    expect(once.steps.map((s) => [s.id, s.group])).toEqual([["s1", "g1"], ["s2", "g3"], ["s3", "g2"], ["s4", "g4"]]);
    const twice = moveStep(once, "s3", 1);
    expect(twice.steps[2]).toMatchObject({ id: "s3", group: "g4" });
    expect(moveStep(twice, "s3", 1).steps.map((s) => s.id)).toEqual(["s1", "s2", "s4", "s3"]);
    // and up again: out of Submit into Create order
    expect(moveStep(twice, "s3", -1).steps[2]).toMatchObject({ id: "s3", group: "g2" });
  });
  it("moves a step to any group, out of its group, before a step, or into a new group", () => {
    const f = flowOf({
      groups: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "b1", name: "B1", parent: "b" }],
      steps: [nav("s1", "a"), nav("s2", "a"), nav("s3", "b"), nav("s4", "b1"), nav("s5")],
    });
    const order = (x: Flow) => x.steps.map((s) => [s.id, s.group ?? "-"].join(":"));
    // into a group: after its last step (subgroups included)
    expect(order(moveStepTo(f, "s1", { group: "b" }))).toEqual(["s2:a", "s3:b", "s4:b1", "s1:b", "s5:-"]);
    expect(order(moveStepTo(f, "s5", { group: "b1" }))).toEqual(["s1:a", "s2:a", "s3:b", "s4:b1", "s5:b1"]);
    // out of its group: right after its top-level group
    expect(order(moveStepTo(f, "s1", { group: null }))).toEqual(["s2:a", "s1:-", "s3:b", "s4:b1", "s5:-"]);
    expect(order(moveStepTo(f, "s4", { group: null }))).toEqual(["s1:a", "s2:a", "s3:b", "s4:-", "s5:-"]);
    // before a step: joins that step's group
    expect(order(moveStepTo(f, "s5", { before: "s2" }))).toEqual(["s1:a", "s5:a", "s2:a", "s3:b", "s4:b1"]);
    expect(moveStepTo(f, "s5", { before: "s5" })).toBe(f);
    expect(moveStepTo(f, "s5", { group: null })).toBe(f);
    // a new group; the emptied group stays as an empty panel
    const ng = moveStepTo(moveStepTo(f, "s1", { newGroup: "Login", id: "n" }), "s2", { group: "n" });
    expect(order(ng)).toEqual(["s1:n", "s2:n", "s3:b", "s4:b1", "s5:-"]);
    expect(ng.groups!.map((g) => g.id)).toEqual(["a", "b", "b1", "n"]);
    expect(emptyGroups(ng).map((g) => g.id)).toEqual(["a"]);
    expect(() => moveStepTo(f, "s1", { group: "gone" })).toThrow(/no longer/);
  });
  it("+ Add group makes an empty panel that stays; steps moved into it go to the end (or after its parent group)", () => {
    const f = flowOf({ groups: [{ id: "a", name: "A" }], steps: [nav("s1", "a"), nav("s2")] });
    const e = addGroup(f, "  Checkout ", "e");
    expect(e.groups!.at(-1)).toEqual({ id: "e", name: "Checkout" });
    expect(addGroup(f, " ", "x").groups!.at(-1)!.name).toBe("Group 2");
    expect(emptyGroups(e).map((g) => g.id)).toEqual(["e"]);
    expect(groupEnd(e, "e")).toBe(2);
    expect(groupEnd(e, "a")).toBe(1);
    // an empty subgroup takes new steps after its parent group
    const sub = { ...e, groups: [...e.groups!, { id: "es", name: "Sub", parent: "a" }] };
    expect(groupEnd(sub, "es")).toBe(1);
    expect(moveStepTo(sub, "s2", { group: "es" }).steps.map((s) => `${s.id}:${s.group}`)).toEqual(["s1:a", "s2:es"]);
    const filled = moveStepTo(e, "s1", { group: "e" });
    expect(filled.steps.map((s) => `${s.id}:${s.group ?? "-"}`)).toEqual(["s2:-", "s1:e"]);
    expect(filled.groups!.map((g) => g.id)).toEqual(["a", "e"]);
    // prune drops only subgroups whose parent is gone
    expect(prune({ ...e, groups: [...e.groups!, { id: "o", name: "Orphan", parent: "gone" }] }).groups!.map((g) => g.id)).toEqual(["a", "e"]);
  });
  it("moves a whole block from its first step, refuses its inner end, and keeps group variables in scope", () => {
    const block: Step[] = [
      { id: "r1", type: "repeat", times: 2 } as unknown as Step,
      fill("r2", "x"),
      { id: "r3", type: "end" } as Step,
    ];
    const f = flowOf({ groups: [{ id: "a", name: "A" }], steps: [nav("s1", "a"), ...block, nav("s2")] });
    expect(moveStepTo(f, "r1", { group: "a" }).steps.map((s) => [s.id, s.group ?? "-"].join(":"))).toEqual(["s1:a", "r1:a", "r2:a", "r3:a", "s2:-"]);
    expect(() => moveStepTo(f, "r3", { group: "a" })).toThrow(/by its first step/);
    const pi = createPi();
    expect(() => moveStepTo(pi, "s2", { group: "g1" })).toThrow(/uses qty, a variable of group "Create order"/);
    // inside the same top-level group the variable stays in scope
    expect(moveStepTo(pi, "s2", { group: "g4" }).steps.find((s) => s.id === "s2")!.group).toBe("g4");
  });
  it("makes a neighbouring group a subgroup, and saves a group as its own flow", () => {
    const f = flowOf({ groups: [{ id: "a", name: "A" }, { id: "b", name: "B", variables: { v: { type: "string" } } }], steps: [nav("s1", "a"), nav("s2", "b")] });
    const m = makeSubgroup(f, "b", "a");
    expect(m.groups!.find((g) => g.id === "a")!.variables).toEqual({ v: { type: "string" } });
    const saved = groupAsFlow(createPi(), "g2", "new");
    expect(saved.steps.map((s) => s.id)).toEqual(["s2", "s3", "s4"]);
    expect(saved.groups!.map((g) => g.name)).toEqual(["Fill form", "Submit"]);
    expect(Object.keys(saved.variables).sort()).toEqual(["memo", "piNumber", "qty"]);
    expect(validateFlow(saved).ok).toBe(true);
  });
});

describe("stacking saved steps (F6.3, F6.4)", () => {
  const login = (): Flow => flowOf({ id: "login", name: "Login", version: 7, variables: { email: { type: "string", sensitive: true }, password: { type: "string", sensitive: true } }, steps: [nav("l1"), fill("l2", "{{email}}"), fill("l3", "{{password}}")] });
  const approve = (): Flow => flowOf({
    id: "approve", name: "Approve", meta: { allowedOrigins: ["https://approve.example.test"] },
    variables: { piNumber: { type: "string" }, qty: { type: "string" } },
    steps: [nav("a1"), fill("a2", "{{piNumber}}"), fill("a3", "{{qty}}")],
  });
  const empty = (): Flow => flowOf({ id: "t", name: "Target", steps: [nav("t1")] });

  it("a saved flow without groups becomes one group; one with groups brings them as subgroups", () => {
    n = 0;
    const p = planStack(empty(), [{ flow: login() }, { flow: createPi() }], { position: { kind: "end" }, ids, nest: { 1: "group" } });
    expect(p.tree).toEqual(["Login  ← new", "Create order  ← new", "├ Login  ← new", "└ Create order  ← new"]);
    expect(p.flow.groups!.find((g) => g.name === "Login" && !g.parent)!.source).toEqual({ flowId: "login", version: 7 });
    expect(validateFlow(p.flow).ok).toBe(true);
    // never 3 levels: Create order's own subgroups were flattened into its groups
    expect(p.flow.groups!.every((g) => !g.parent || !p.flow.groups!.find((x) => x.id === g.parent)!.parent)).toBe(true);
    expect(p.twoLevels).toEqual([false, true]);
  });
  it("side by side keeps the saved flow's groups as they are", () => {
    n = 0;
    const p = planStack(empty(), [{ flow: createPi() }], { position: { kind: "end" }, ids });
    expect(p.tree).toEqual(["Login  ← new", "Create order  ← new", "├ Fill form  ← new", "└ Submit  ← new"]);
    // its qty stays a variable of its Create order group; flow variables only that group uses join it
    const g = p.flow.groups!.find((x) => x.name === "Create order")!;
    expect(g.variables).toEqual({ qty: { type: "number", default: "1" }, memo: { type: "string", default: "Test" } });
    // piNumber is extracted: it goes to the flow (S4), so later groups can use it
    expect(p.flow.variables.piNumber).toEqual({ type: "string" });
  });
  it("chains a value from one stacked piece to the next (Create order extracts, Approve uses)", () => {
    n = 0;
    const p = planStack(empty(), [{ flow: createPi() }, { flow: approve() }], { position: { kind: "end" }, ids });
    const link = p.rows.find((r) => r.name === "piNumber" && r.piece === 1)!;
    expect(link.kind === "link" || link.kind === "shared").toBe(true);
    expect(p.open).toBe(0);
    const s = scopeFlow(p.flow);
    expect(s.steps.find((x) => x.type === "extract")).toMatchObject({ variable: "piNumber" });
    expect(s.steps.some((x) => (x as { value?: string }).value === "{{piNumber}}")).toBe(true);
  });
  it("keeps same-named variables separate, and links a needed value to the flow", () => {
    n = 0;
    const t = createPi();
    const p = planStack(t, [{ flow: approve() }], { position: { kind: "end" }, ids });
    const byName = Object.fromEntries(p.rows.map((r) => [`${r.kind}:${r.name}`, r]));
    expect(byName["link:piNumber"].choice).toBe("link");
    expect(byName["separate:qty"]).toBeDefined(); // number in Create order, string in Approve: no conflict
    expect(p.open).toBe(0);
    const ap = p.flow.groups!.find((g) => g.name === "Approve")!;
    expect(ap.variables).toEqual({ qty: { type: "string" } });
    expect(p.flow.variables.piNumber).toEqual({ type: "string" });
    expect(p.sitesAdded).toEqual(["https://approve.example.test"]);
    // a run passes Create order's extracted value to Approve: both steps use the flow's piNumber
    const s = scopeFlow(p.flow);
    expect(s.steps.find((x) => x.type === "extract")).toMatchObject({ variable: "piNumber" });
    expect(s.steps.filter((x) => (x as { value?: string }).value === "{{piNumber}}")).toHaveLength(1);
    expect(s.steps.filter((x) => (x as { value?: string }).value?.endsWith(".qty}}"))).toHaveLength(2);
  });
  it("blocks a linked variable with another type until the person chooses; Rename rewrites the copied steps", () => {
    n = 0;
    const t = flowOf({ id: "t", variables: { qty: { type: "number" } }, steps: [nav("t1"), { id: "t2", type: "setVar", variable: "qty", value: "2" } as Step] });
    const needs = flowOf({ id: "p", name: "Create order", variables: { qty: { type: "string" } }, steps: [fill("p1", "{{qty}}")] });
    const p = planStack(t, [{ flow: needs }], { position: { kind: "end" }, ids });
    const conflict = p.rows.find((r) => r.kind === "conflict")!;
    expect(conflict.blocking).toBe(true);
    expect(p.open).toBe(1);
    n = 0;
    const r = planStack(t, [{ flow: needs }], { position: { kind: "end" }, ids }, { [conflict.id]: "rename" });
    expect(r.open).toBe(0);
    expect(r.flow.variables.createOrder_qty).toEqual({ type: "string" });
    expect((r.flow.steps.at(-1) as { value: string }).value).toBe("{{createOrder_qty}}");
    expect(needs.steps[0]).toMatchObject({ value: "{{qty}}" }); // the saved flow is not changed
  });
  it("makes both sensitive by default when only one side is", () => {
    n = 0;
    const t = flowOf({ id: "t", variables: { email: { type: "string" } }, steps: [nav("t1")] });
    const p = planStack(t, [{ flow: login() }], { position: { kind: "end" }, ids });
    const sens = p.rows.find((r) => r.id.endsWith(":sens"))!;
    expect(sens.choice).toBe("sensitive");
    expect(p.open).toBe(0);
    expect(p.flow.variables.email).toEqual({ type: "string", sensitive: true });
  });
  it("stacked inside a group: one subgroup, variables join that group, never 3 levels", () => {
    n = 0;
    const p = planStack(createPi(), [{ flow: createPi() }], { position: { kind: "inside", groupId: "g2" }, ids });
    const inner = p.flow.groups!.filter((g) => g.parent === "g2").map((g) => g.name);
    expect(inner).toEqual(["Fill form", "Submit", "Create order"]);
    expect(p.rows.find((r) => r.name === "qty")?.kind).toBe("shared");
    expect(validateFlow(p.flow).ok).toBe(true);
  });
  it("offers kept values (unticked) and copies them under the new key only when ticked", () => {
    n = 0;
    const opts = { position: { kind: "end" } as const, ids, keptKeys: (id: string) => (id === "login" ? ["password"] : []) };
    const p = planStack(empty(), [{ flow: login() }], opts);
    const row = p.rows.find((r) => r.kind === "kept")!;
    expect(row.choice).toBe("");
    expect(p.kept).toEqual([]);
    n = 0;
    const q = planStack(empty(), [{ flow: login() }], opts, { [row.id]: "copy" });
    const gid = q.flow.groups![0].id;
    expect(q.kept).toEqual([{ fromFlowId: "login", from: "password", to: `${gid}.password` }]);
  });
  it("asks about a different origin and keeps this flow's by default", () => {
    n = 0;
    const saved = login();
    saved.variables.origin = { type: "string", default: "https://other.example.test" };
    const p = planStack(empty(), [{ flow: saved }], { position: { kind: "end" }, ids });
    expect(p.rows.find((r) => r.kind === "origin")!.choice).toBe("target");
    expect(p.flow.variables.origin).toBeUndefined();
  });
  it("stacks one group of a saved flow after a group", () => {
    n = 0;
    const p = planStack(createPi(), [{ flow: createPi(), groupId: "g1" }], { position: { kind: "after", groupId: "g1" }, ids });
    expect(p.flow.steps.map((s) => (s.group === "g1" ? "old-login" : p.flow.groups!.find((g) => g.id === s.group)?.name))).toEqual(["old-login", "Login", "Fill form", "Fill form", "Submit"]);
  });
  it("is refused with a clear reason for a bad position", () => {
    expect(() => planStack(createPi(), [{ flow: login() }], { position: { kind: "inside", groupId: "g3" } })).toThrow(GroupError);
  });
});

describe("export and import with groups (P6-15, P6-17)", () => {
  it("labels a step with its group path", () => {
    expect(stepLabel(createPi(), "s2")).toMatch(/^Create order › Fill form › Step 2 · fill/);
    expect(stepLabel(flowOf({}), "s1")).toMatch(/^Step 1 · navigate/);
  });
  it("writes nested test.step blocks and group variables as vars[\"Group.name\"]", () => {
    const code = flowToPlaywright(createPi());
    expect(code).toContain('await test.step("Login", async () => {');
    expect(code).toContain('await test.step("Create order", async () => {');
    expect(code).toContain('    await test.step("Fill form", async () => {');
    expect(code).toContain('"Create order.qty": "1",');
    expect(code).toContain('${vars["Create order.qty"]}');
    // balanced: every test.step is closed
    expect(code.match(/test\.step\(/g)!.length).toBe(code.match(/^\s*\}\);$/gm)!.length - 1);
  });
  it("reads test.step back into the same groups and group variables", () => {
    // (extract steps are not read back from Playwright, so Submit also gets a fill)
    const f = createPi();
    f.steps.splice(3, 0, fill("s3b", "{{memo}}", "g4"));
    const r = importPlaywright(flowToPlaywright(f), { defaultOrigin: "https://a.example.test" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const names = r.flow.groups!.map((g) => `${g.parent ? "  " : ""}${g.name}`);
    expect(names).toEqual(["Login", "Create order", "  Fill form", "  Submit"]);
    const cp = r.flow.groups!.find((g) => g.name === "Create order")!;
    expect(cp.variables).toEqual({ qty: { type: "string", default: "1" } });
    const qtyStep = r.flow.steps.find((x) => (x as { value?: string }).value === "{{qty}}")!;
    expect(groupPath(r.flow, qtyStep)).toEqual(["Create order", "Fill form"]);
  });
  it("flattens a third test.step level, with a note", () => {
    const code = `import { test } from "@playwright/test";
test("t", async ({ page }) => {
  await test.step("A", async () => {
    await test.step("B", async () => {
      await test.step("C", async () => {
        await page.goto("https://a.example.test/x");
      });
    });
  });
});`;
    const r = importPlaywright(code);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(groupPath(r.flow, r.flow.steps[0])).toEqual(["A", "B"]);
    expect(r.notes.join()).toMatch(/third level/);
  });
});
