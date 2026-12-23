// The value a step types or picks (fill, type, setDate, selectOption) and the variables it uses
// (Phase 7, P7-20). Editing a value that is {{name}} changes that variable's default in its scope
// (the step's level-1 group, else the flow), so every step that uses it gets the new value.
// Pure: callers save the returned flow.
import { GroupError, groupById, scopeOf } from "./groups";
import { referencedVars } from "./template";
import type { Flow, Step, VariableDef } from "./types";

type ValueStep = Extract<Step, { type: "fill" | "type" | "setDate" | "selectOption" }>;

/** The field that holds the data a step fills in, or null for steps that fill nothing. */
export function valueField(step: Step): "value" | "option" | null {
  switch (step.type) {
    case "fill":
    case "type":
    case "setDate":
      return "value";
    case "selectOption":
      return "option";
    default:
      return null;
  }
}

export function valueOf(step: Step): string | null {
  const f = valueField(step);
  return f ? ((step as ValueStep as unknown as Record<string, unknown>)[f] as string) ?? "" : null;
}

/** Sets the step's value text (it may hold {{variables}}). */
export function setStepValue(flow: Flow, stepId: string, text: string): Flow {
  const i = flow.steps.findIndex((s) => s.id === stepId);
  if (i < 0) throw new GroupError("That step is no longer in the flow.");
  const f = valueField(flow.steps[i]);
  if (!f) throw new GroupError(`Step ${i + 1} fills in no value.`);
  if ((flow.steps[i] as unknown as Record<string, string>)[f] === text) return flow;
  const steps = [...flow.steps];
  steps[i] = { ...steps[i], [f]: text } as Step;
  return { ...flow, steps };
}

export interface ValueVar {
  name: string;
  /** level-1 group id that owns it, or null for the flow */
  scope: string | null;
  /** "Create order" or "Flow" */
  scopeName: string;
  /** undefined: no variable of that name (the run asks for it, or it comes from a loop or an extract) */
  def?: VariableDef;
}

/** The variables the step's value uses, each with the scope a run reads it from (S2). */
export function valueVars(flow: Flow, step: Step): ValueVar[] {
  const text = valueOf(step);
  if (text == null) return [];
  return [...new Set(referencedVars(text))].map((name) => {
    const scope = scopeOf(flow, step, name);
    const g = scope ? groupById(flow, scope) : undefined;
    const def = g ? g.variables?.[name] : flow.variables[name];
    return { name, scope, scopeName: g ? g.name : "Flow", ...(def ? { def } : {}) };
  });
}

/**
 * Sets a variable's default value in its scope. Refused for sensitive variables (their values are
 * never stored in the flow) and for a number variable given something that is not a number.
 */
export function setVarDefault(flow: Flow, scope: string | null, name: string, value: string): Flow {
  const g = scope ? groupById(flow, scope) : undefined;
  if (scope && (!g || g.parent)) throw new GroupError("That group is no longer in the flow.");
  const def = g ? g.variables?.[name] : flow.variables[name];
  if (!def) throw new GroupError(`${name} is not a variable of ${g ? `group "${g.name}"` : "the flow"}.`);
  if (def.sensitive) throw new GroupError(`${name} is 🔒 sensitive: its value is never stored in the flow. Enter it when the run starts, or keep it in Variables & data.`);
  if (def.type === "number" && value.trim() !== "" && !Number.isFinite(Number(value))) throw new GroupError(`${name} is a number: "${value}" is not a number.`);
  if (def.type === "bool" && value !== "" && value !== "true" && value !== "false") throw new GroupError(`${name} is true or false.`);
  if ((def.default ?? "") === value) return flow;
  const next: VariableDef = { ...def };
  if (value === "") delete next.default;
  else next.default = value;
  if (!g) return { ...flow, variables: { ...flow.variables, [name]: next } };
  return { ...flow, groups: (flow.groups ?? []).map((x) => (x.id === g.id ? { ...x, variables: { ...x.variables, [name]: next } } : x)) };
}

/** Steps (1-based numbers) whose value uses the same variable in the same scope: they all change. */
export function sharedBy(flow: Flow, scope: string | null, name: string): number[] {
  const out: number[] = [];
  flow.steps.forEach((s, i) => {
    const text = valueOf(s);
    if (text == null || !referencedVars(text).includes(name)) return;
    if ((scopeOf(flow, s, name) ?? null) === scope) out.push(i + 1);
  });
  return out;
}

