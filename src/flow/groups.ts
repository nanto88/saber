// Step groups, variable scopes and stacking (Phase 6).
// - Groups: at most 2 levels; a group's steps follow each other; groups and blocks nest.
// - Scopes: a variable belongs to the flow or to one level-1 group. A step looks up its level-1
//   group first, then the flow. At run time group variables become keys "<groupId>.<name>".
// - Stacking copies saved steps into a flow as groups, after a variable check.
// Everything here is pure: callers save the returned flow.
import { buildProgram, StructureError } from "./program";
import { collectVars } from "./template";
import { toVarName } from "./var-name";
import { newId, type Flow, type Group, type Step, type VariableDef } from "./types";

export class GroupError extends Error {}

const RESERVED = new Set(["origin", "i", "row"]);
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---- lookups ------------------------------------------------------------------------------------
export const groupById = (flow: Pick<Flow, "groups">, id?: string): Group | undefined => (id ? flow.groups?.find((g) => g.id === id) : undefined);
/** The level-1 group a group id belongs to (itself, or its parent). */
export const topOf = (flow: Pick<Flow, "groups">, id?: string): string | undefined => {
  const g = groupById(flow, id);
  return g ? (g.parent ?? g.id) : undefined;
};
/** True when the step is in group `gid` (directly, or through one of its subgroups). */
export const inGroup = (flow: Pick<Flow, "groups">, step: Step, gid: string) => !!step.group && (step.group === gid || groupById(flow, step.group)?.parent === gid);
/** ["Create order", "Fill form"] for a step in a subgroup. */
export function groupPath(flow: Pick<Flow, "groups">, step: Pick<Step, "group">): string[] {
  const g = groupById(flow, step.group);
  if (!g) return [];
  const p = groupById(flow, g.parent);
  return p ? [p.name, g.name] : [g.name];
}
/** First and last index of a group's steps (subgroups included), or null when it has none. */
export function groupRange(flow: Pick<Flow, "groups" | "steps">, gid: string): [number, number] | null {
  let a = -1;
  let b = -1;
  flow.steps.forEach((s, i) => {
    if (!inGroup(flow, s, gid)) return;
    if (a < 0) a = i;
    b = i;
  });
  return a < 0 ? null : [a, b];
}
/** Level-1 groups in step order, each with its subgroups in step order. */
export function groupTree(flow: Pick<Flow, "groups" | "steps">): Array<{ group: Group; subs: Group[] }> {
  const seen: string[] = [];
  for (const s of flow.steps) {
    const t = topOf(flow, s.group);
    if (t && !seen.includes(t)) seen.push(t);
  }
  return seen.map((id) => {
    const subs: string[] = [];
    for (const s of flow.steps) {
      const g = groupById(flow, s.group);
      if (g?.parent === id && !subs.includes(g.id)) subs.push(g.id);
    }
    return { group: groupById(flow, id)!, subs: subs.map((x) => groupById(flow, x)!) };
  });
}

/** Variables a list of steps sets (extract, setVar, prompt). */
export const producedVars = (steps: Step[]) => new Set(steps.flatMap((s) => (s.type === "extract" || s.type === "setVar" || s.type === "prompt" ? [s.variable] : [])));
/** Variables a list of steps reads ({{x}} anywhere, and `if x = …`). */
export function usedVars(steps: Step[]): Set<string> {
  const out = collectVars(steps);
  for (const s of steps) if (s.type === "if" && s.condition.kind === "equals") out.add(s.condition.variable);
  return out;
}

// ---- structure --------------------------------------------------------------------------------
/** Problems with a flow's groups (R1, R2, decision 5), as [path, message]. Empty when valid. */
export function groupProblems(steps: Step[], groups: Group[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const byId = new Map<string, Group>();
  groups.forEach((g, i) => {
    if (byId.has(g.id)) out.push([`groups[${i}].id`, `duplicate group id "${g.id}"`]);
    byId.set(g.id, g);
  });
  groups.forEach((g, i) => {
    if (g.parent === undefined) return;
    const p = byId.get(g.parent);
    if (!p || p.id === g.id) out.push([`groups[${i}].parent`, `unknown parent group "${g.parent}"`]);
    else if (p.parent !== undefined) out.push([`groups[${i}].parent`, `"${g.name}" would be a third level: groups nest at most 2 levels (group › subgroup)`]);
    if (g.variables && Object.keys(g.variables).length) out.push([`groups[${i}].variables`, `"${g.name}" is a subgroup: only top-level groups have variables (a subgroup uses its group's)`]);
  });
  groups.forEach((g, i) => {
    for (const name of Object.keys(g.variables ?? {})) {
      if (!VAR_NAME.test(name)) out.push([`groups[${i}].variables.${name}`, "name must be letters, digits or _ and not start with a digit"]);
      else if (RESERVED.has(name)) out.push([`groups[${i}].variables.${name}`, `"${name}" is built in or belongs to the flow; it cannot be a group variable`]);
    }
  });
  steps.forEach((s, i) => {
    if (s.group !== undefined && !byId.has(s.group)) out.push([`steps[${i}].group`, `unknown group "${s.group}"`]);
  });
  if (out.length) return out;
  const flow = { groups, steps };
  // R2: each group's steps follow each other; groups and if / repeat / forEachRow blocks nest.
  const blocks: Array<[number, number, string]> = [];
  try {
    const seen = new Set<object>();
    for (const b of buildProgram(steps).blockAt.values()) if (!seen.has(b)) { seen.add(b); blocks.push([b.open, b.end, b.kind]); }
  } catch (e) {
    if (!(e instanceof StructureError)) throw e;
  }
  for (const g of groups) {
    const r = groupRange(flow, g.id);
    if (!r) continue;
    for (let i = r[0]; i <= r[1]; i++) {
      if (!inGroup(flow, steps[i], g.id)) {
        out.push(["steps", `the steps of group "${g.name}" must follow each other (step ${i + 1} is not in it)`]);
        break;
      }
    }
    const [a, b] = r;
    for (const [o, e, kind] of blocks) {
      const disjoint = b < o || e < a;
      const groupInBlock = o < a && b < e;
      const blockInGroup = a <= o && e <= b;
      if (!disjoint && !groupInBlock && !blockInGroup) out.push(["steps", `group "${g.name}" and the ${kind} block at step ${o + 1} overlap: a group must hold whole blocks`]);
    }
  }
  return out;
}

const assertValid = (flow: Flow) => {
  const p = groupProblems(flow.steps, flow.groups ?? []);
  if (p.length) throw new GroupError(p[0][1]);
  try {
    buildProgram(flow.steps);
  } catch (e) {
    if (e instanceof StructureError) throw new GroupError(e.message);
    throw e;
  }
  return flow;
};

/**
 * Drops subgroups whose parent is gone. A group with no steps stays: it is a panel the person made
 * (+ Add group) or emptied, and only "Delete group" removes it.
 */
export function prune(flow: Flow): Flow {
  if (!flow.groups) return flow;
  const ids = new Set(flow.groups.map((g) => g.id));
  const groups = flow.groups.filter((g) => !g.parent || ids.has(g.parent));
  return groups.length === flow.groups.length ? flow : { ...flow, groups };
}

/** Groups that hold no step yet, in the order they were made (shown after the steps). */
export const emptyGroups = (flow: Pick<Flow, "groups" | "steps">): Group[] =>
  (flow.groups ?? []).filter((g) => !flow.steps.some((s) => inGroup(flow, s, g.id)));

/** Where a new step of group `gid` goes: after its last step; an empty group: after its parent group, or at the end. */
export function groupEnd(flow: Pick<Flow, "groups" | "steps">, gid: string): number {
  const r = groupRange(flow, gid);
  if (r) return r[1] + 1;
  const p = groupById(flow, gid)?.parent;
  const pr = p ? groupRange(flow, p) : null;
  return pr ? pr[1] + 1 : flow.steps.length;
}

/** "+ Add group": a new, empty top-level group (a panel to fill). */
export function addGroup(flow: Flow, name: string, id = newId("g")): Flow {
  return { ...flow, groups: [...cloneGroups(flow), { id, name: name.trim() || `Group ${(flow.groups?.length ?? 0) + 1}` }] };
}

// ---- variable names in steps --------------------------------------------------------------------
const TOKEN = /\{\{(\s*)([^}|]+?)(\s*(?:\|[^}]*)?)\}\}/g;
const renameText = (s: string, map: Record<string, string>) => s.replace(TOKEN, (m, a: string, n: string, rest: string) => (map[n] ? `{{${a}${map[n]}${rest}}}` : m));
function renameDeep<T>(v: T, map: Record<string, string>): T {
  if (typeof v === "string") return renameText(v, map) as T;
  if (Array.isArray(v)) return v.map((x) => renameDeep(x, map)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renameDeep(x, map)])) as T;
  return v;
}
/** Renames variables everywhere in a step: {{a}} in every text and the variable a step sets. */
export function renameVars<T extends Step>(step: T, map: Record<string, string>): T {
  if (!Object.keys(map).length) return step;
  const out = renameDeep(step, map) as T & { variable?: string; condition?: { kind: string; variable?: string } };
  if (typeof out.variable === "string" && map[out.variable]) out.variable = map[out.variable];
  if (out.condition?.kind === "equals" && out.condition.variable && map[out.condition.variable]) out.condition = { ...out.condition, variable: map[out.condition.variable] };
  return out;
}

// ---- scopes ---------------------------------------------------------------------------------------
export const scopedKey = (gid: string, name: string) => `${gid}.${name}`;

/**
 * The flow as the runner sees it: every group variable becomes "<groupId>.<name>" in its group's
 * steps, in `variables` and in the dataset mapping. Flows without group variables come back as is.
 */
export function scopeFlow(flow: Flow, keyOf: (g: Group, name: string) => string = (g, n) => scopedKey(g.id, n)): Flow {
  const scoped = (flow.groups ?? []).filter((g) => !g.parent && g.variables && Object.keys(g.variables).length);
  if (!scoped.length) return flow;
  const maps = new Map(scoped.map((g) => [g.id, Object.fromEntries(Object.keys(g.variables!).map((n) => [n, keyOf(g, n)]))]));
  const variables = { ...flow.variables };
  for (const g of scoped) for (const [n, def] of Object.entries(g.variables!)) variables[keyOf(g, n)] = def;
  const steps = flow.steps.map((s) => {
    const m = maps.get(topOf(flow, s.group) ?? "");
    return m ? renameVars(s, m) : s;
  });
  let dataset = flow.dataset;
  const rows = flow.steps.find((s) => s.type === "forEachRow");
  const m = rows && maps.get(topOf(flow, rows.group) ?? "");
  if (dataset && m) {
    const mapping = { ...(dataset.mapping ?? {}) };
    for (const c of dataset.columns) {
      const to = mapping[c] ?? c;
      if (m[to]) mapping[c] = m[to];
    }
    dataset = { ...dataset, mapping };
  }
  return { ...flow, variables, steps, ...(dataset ? { dataset } : {}) };
}

/** "g2.qty" -> "Create order.qty" for people; flow variables stay as they are. */
export function varLabel(flow: Pick<Flow, "groups">, key: string): string {
  const m = /^(.+)\.([A-Za-z_]\w*)$/.exec(key);
  const g = m && groupById(flow, m[1]);
  return g ? `${g.name}.${m![2]}` : key;
}

/** Where a variable a step uses lives: its level-1 group (when that group has it) or the flow. */
export function scopeOf(flow: Flow, step: Step, name: string): string | null {
  const t = topOf(flow, step.group);
  return t && groupById(flow, t)?.variables?.[name] ? t : null;
}

const sameDef = (a: VariableDef, b: VariableDef) => a.type === b.type && (a.default ?? "") === (b.default ?? "") && !!a.sensitive === !!b.sensitive;

/**
 * Moves a variable between the flow (null) and a level-1 group. Returns the new flow and the
 * run-time key change (for kept values). Refused when a step outside the group uses it.
 */
export function moveVariable(flow: Flow, name: string, from: string | null, to: string | null): { flow: Flow; keys: Record<string, string> } {
  if (from === to) return { flow, keys: {} };
  const groups = (flow.groups ?? []).map((g) => ({ ...g, variables: g.variables ? { ...g.variables } : undefined }));
  const variables = { ...flow.variables };
  const src = from ? groups.find((g) => g.id === from)?.variables : variables;
  const def = src?.[name];
  if (!def) throw new GroupError(`${name} is not there.`);
  const dest = to ? groups.find((g) => g.id === to && !g.parent) : null;
  if (to && !dest) throw new GroupError("Variables can only belong to a top-level group.");
  if (to) {
    const outside = flow.steps.filter((s) => !inGroup(flow, s, to) && (usedVars([s]).has(name) || producedVars([s]).has(name)) && scopeOf(flow, s, name) === from);
    if (outside.length) throw new GroupError(`${name} is used outside "${dest!.name}" (step ${outside.map((s) => flow.steps.indexOf(s) + 1).join(", ")}). Move those steps into the group first, or keep it a flow variable.`);
  }
  const target = to ? (dest!.variables ??= {}) : variables;
  if (target[name] && !sameDef(target[name], def)) throw new GroupError(`${to ? `"${dest!.name}"` : "The flow"} already has a different ${name}. Rename one of them first.`);
  delete src![name];
  target[name] = def;
  for (const g of groups) if (g.variables && !Object.keys(g.variables).length) delete g.variables;
  const key = (scope: string | null) => (scope ? scopedKey(scope, name) : name);
  return { flow: { ...flow, variables, groups }, keys: { [key(from)]: key(to) } };
}

// ---- runs -------------------------------------------------------------------------------------------
export interface RunSelection {
  /** start at this group's first step */
  from?: string;
  /** run only this group */
  only?: string;
  /** leave these groups out (this run only) */
  skip?: string[];
}

/** The steps a run with this selection executes, and the ones it leaves out. */
export function selectSteps(flow: Flow, sel: RunSelection = {}): { flow: Flow; skipped: Step[] } {
  const skip = sel.skip ?? [];
  if (!sel.from && !sel.only && !skip.length) return { flow, skipped: [] };
  for (const id of [sel.from, sel.only, ...skip]) if (id && !groupById(flow, id)) throw new GroupError("That group is no longer in the flow.");
  const start = sel.from ? groupRange(flow, sel.from)?.[0] ?? 0 : 0;
  const kept: Step[] = [];
  const skipped: Step[] = [];
  flow.steps.forEach((s, i) => {
    const keep = i >= start && (!sel.only || inGroup(flow, s, sel.only)) && !skip.some((g) => inGroup(flow, s, g));
    (keep ? kept : skipped).push(s);
  });
  if (!kept.length) throw new GroupError("Nothing left to run: every step is skipped.");
  try {
    buildProgram(kept);
  } catch (e) {
    if (e instanceof StructureError) throw new GroupError(`This part cannot run on its own: it would cut an if / repeat / forEachRow block in two (${e.message}).`);
    throw e;
  }
  return { flow: { ...flow, steps: kept }, skipped };
}

// ---- editing groups -------------------------------------------------------------------------------
const cloneGroups = (flow: Flow) => (flow.groups ?? []).map((g) => ({ ...g, ...(g.variables ? { variables: { ...g.variables } } : {}) }));

/**
 * "Group selected": the chosen steps (next to each other) become a group. Inside one group they
 * become a subgroup. Whole top-level groups without subgroups may be wrapped: they become
 * subgroups and their variables move to the new group.
 */
export function makeGroup(flow: Flow, stepIds: string[], name: string, id = newId("g")): Flow {
  const idx = stepIds.map((x) => flow.steps.findIndex((s) => s.id === x)).filter((i) => i >= 0).sort((a, b) => a - b);
  if (!idx.length) throw new GroupError("Select the steps to group first.");
  if (idx.some((v, k) => k && v !== idx[k - 1] + 1)) throw new GroupError("Select steps that follow each other.");
  const sel = idx.map((i) => flow.steps[i]);
  const tops = new Set(sel.map((s) => topOf(flow, s.group)));
  const groups = cloneGroups(flow);
  const g: Group = { id, name: name.trim() || "Group" };
  let steps = flow.steps;
  if (tops.size === 1 && [...tops][0]) {
    // inside one top-level group: a subgroup
    const parent = [...tops][0]!;
    if (sel.some((s) => s.group !== parent)) throw new GroupError("These steps are already in a subgroup: groups nest at most 2 levels.");
    const r = groupRange(flow, parent)!;
    if (idx[0] === r[0] && idx[idx.length - 1] === r[1]) throw new GroupError("That is the whole group already.");
    g.parent = parent;
    steps = steps.map((s) => (stepIds.includes(s.id) ? { ...s, group: id } : s));
  } else {
    // ungrouped steps and whole top-level groups
    const wrapped = [...tops].filter((t): t is string => !!t);
    for (const t of wrapped) {
      const r = groupRange(flow, t)!;
      const gt = groups.find((x) => x.id === t)!;
      if (r[0] < idx[0] || r[1] > idx[idx.length - 1]) throw new GroupError(`Select all of "${gt.name}", or none of it.`);
      if (groups.some((x) => x.parent === t)) throw new GroupError(`"${gt.name}" has subgroups: putting it in a group would make 3 levels.`);
    }
    const vars: Record<string, VariableDef> = {};
    for (const t of wrapped) {
      const gt = groups.find((x) => x.id === t)!;
      for (const [n, d] of Object.entries(gt.variables ?? {})) {
        if (vars[n] && !sameDef(vars[n], d)) throw new GroupError(`Two of these groups have a different ${n}. Rename one first.`);
        vars[n] = d;
      }
      delete gt.variables;
      gt.parent = id;
    }
    if (Object.keys(vars).length) g.variables = vars;
    steps = steps.map((s) => (stepIds.includes(s.id) && !s.group ? { ...s, group: id } : s));
  }
  // keep the new group before its subgroups in the list (readability of the JSON only)
  return assertValid({ ...flow, groups: [...groups, g], steps });
}

export const renameGroup = (flow: Flow, gid: string, name: string): Flow => ({ ...flow, groups: cloneGroups(flow).map((g) => (g.id === gid ? { ...g, name: name.trim() || g.name } : g)) });

/** Ungroup: the steps stay where they are. Group variables move to the flow (keys returned). */
export function ungroup(flow: Flow, gid: string): { flow: Flow; keys: Record<string, string> } {
  const g = groupById(flow, gid);
  if (!g) throw new GroupError("That group is no longer in the flow.");
  const variables = { ...flow.variables };
  const keys: Record<string, string> = {};
  for (const [n, d] of Object.entries(g.variables ?? {})) {
    if (variables[n] && !sameDef(variables[n], d)) throw new GroupError(`The flow already has a different ${n}. Rename it in "${g.name}" first, then ungroup.`);
    variables[n] = d;
    keys[scopedKey(gid, n)] = n;
  }
  const groups = cloneGroups(flow).filter((x) => x.id !== gid).map((x) => (x.parent === gid ? (({ parent: _p, ...rest }) => rest)(x) : x));
  const steps = flow.steps.map((s) => (s.group === gid ? (g.parent ? { ...s, group: g.parent } : (({ group: _g, ...rest }) => rest as Step)(s)) : s));
  return { flow: assertValid({ ...flow, variables, groups, steps }), keys };
}

/** Delete a group with its steps (and subgroups). Returns the run-time keys of its variables. */
export function deleteGroupWithSteps(flow: Flow, gid: string): { flow: Flow; forget: string[] } {
  const g = groupById(flow, gid);
  if (!g) throw new GroupError("That group is no longer in the flow.");
  const steps = flow.steps.filter((s) => !inGroup(flow, s, gid));
  if (!steps.length) throw new GroupError("A flow needs at least one step: delete the flow instead.");
  const groups = cloneGroups(flow).filter((x) => x.id !== gid && x.parent !== gid);
  return { flow: assertValid({ ...flow, groups, steps }), forget: Object.keys(g.variables ?? {}).map((n) => scopedKey(gid, n)) };
}

/** Move a group up or down past its neighbour (a group or a step on the same level). */
export function moveGroup(flow: Flow, gid: string, dir: -1 | 1): Flow {
  const g = groupById(flow, gid);
  const r = g && groupRange(flow, gid);
  if (!g || !r) throw new GroupError("That group is no longer in the flow.");
  const at = dir < 0 ? r[0] - 1 : r[1] + 1;
  const n = flow.steps[at];
  if (!n || (g.parent && !inGroup(flow, n, g.parent))) throw new GroupError(dir < 0 ? "It is already first." : "It is already last.");
  // the neighbour unit: a sibling group (whole) or one step on this level
  const sib = g.parent ? (n.group !== g.parent ? n.group : undefined) : topOf(flow, n.group);
  const nr = sib ? groupRange(flow, sib)! : ([at, at] as [number, number]);
  const steps = [...flow.steps];
  const mine = steps.slice(r[0], r[1] + 1);
  const other = steps.slice(nr[0], nr[1] + 1);
  const lo = Math.min(r[0], nr[0]);
  steps.splice(lo, mine.length + other.length, ...(dir < 0 ? [...mine, ...other] : [...other, ...mine]));
  return assertValid({ ...flow, steps });
}

/** Make a top-level group a subgroup of the group right before or after it. */
export function makeSubgroup(flow: Flow, gid: string, parentId: string): Flow {
  const groups = cloneGroups(flow);
  const g = groups.find((x) => x.id === gid);
  const p = groups.find((x) => x.id === parentId);
  if (!g || !p || g.parent || p.parent || g.id === p.id) throw new GroupError("Choose another top-level group as the parent.");
  if (groups.some((x) => x.parent === gid)) throw new GroupError(`"${g.name}" has subgroups: it cannot become a subgroup (2 levels max).`);
  const r = groupRange(flow, gid)!;
  const pr = groupRange(flow, parentId)!;
  if (r[0] !== pr[1] + 1 && r[1] !== pr[0] - 1) throw new GroupError(`Move "${g.name}" next to "${p.name}" first.`);
  for (const [n, d] of Object.entries(g.variables ?? {})) {
    if (p.variables?.[n] && !sameDef(p.variables[n], d)) throw new GroupError(`"${p.name}" already has a different ${n}. Rename one first.`);
    p.variables = { ...(p.variables ?? {}), [n]: d };
  }
  delete g.variables;
  g.parent = parentId;
  return assertValid({ ...flow, groups });
}

/**
 * Move a step one place. Next to another group it joins that group first (one press), so a step
 * can go into and out of groups with the keyboard.
 */
export function moveStep(flow: Flow, stepId: string, dir: -1 | 1): Flow {
  const i = flow.steps.findIndex((s) => s.id === stepId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= flow.steps.length) return flow;
  const s = flow.steps[i];
  const n = flow.steps[j];
  const steps = [...flow.steps];
  if ((s.group ?? "") === (n.group ?? "")) [steps[i], steps[j]] = [n, s];
  else {
    // one press changes the group only: leaving a subgroup goes to its parent group first,
    // otherwise the step joins the neighbour's (innermost) group
    const sg = groupById(flow, s.group);
    const into = sg?.parent && inGroup(flow, n, sg.parent) ? sg.parent : n.group;
    const { group: _g, ...rest } = s;
    steps[i] = (into ? { ...rest, group: into } : rest) as Step;
  }
  return assertValid(prune({ ...flow, steps }));
}

/** Where "Move to group" and drag and drop put a step. */
export type StepDest =
  | { group: string | null } // at the end of that group; null: out of its group, right after it
  | { before: string } // before that step, joining its group
  | { newGroup: string; id?: string } // into a new top-level group
  | { at: number; group: string | null }; // flow canvas: at this index of the other steps, in this group (null: no group)

/** Ids of the steps that move with this one: the step, or its whole if / repeat / forEachRow block. */
export function unitIds(flow: Pick<Flow, "steps">, stepId: string): string[] {
  const i = flow.steps.findIndex((s) => s.id === stepId);
  if (i < 0) throw new GroupError("That step is no longer in the flow.");
  const [a, b] = unitAt(flow.steps, i);
  return flow.steps.slice(a, b + 1).map((s) => s.id);
}

/** The steps that move together: one step, or a whole if / repeat / forEachRow block from its first step. */
function unitAt(steps: Step[], i: number): [number, number] {
  const s = steps[i];
  if (s.type === "else" || s.type === "end") throw new GroupError(`Step ${i + 1} is part of a block: move the block by its first step (if / repeat / for each row).`);
  if (s.type !== "if" && s.type !== "repeat" && s.type !== "forEachRow") return [i, i];
  let depth = 0;
  for (let k = i; k < steps.length; k++) {
    const t = steps[k].type;
    if (t === "if" || t === "repeat" || t === "forEachRow") depth++;
    else if (t === "end" && --depth === 0) return [i, k];
  }
  throw new GroupError(`The block at step ${i + 1} has no end step.`);
}

/**
 * Move a step (or a whole block, from its first step) into a group, out of its group, before
 * another step, or into a new group. Refused when it would take a group variable away from it.
 */
export function moveStepTo(flow: Flow, stepId: string, dest: StepDest): Flow {
  const i = flow.steps.findIndex((s) => s.id === stepId);
  if (i < 0) throw new GroupError("That step is no longer in the flow.");
  const [a, b] = unitAt(flow.steps, i);
  const unit = flow.steps.slice(a, b + 1);
  const rest = [...flow.steps.slice(0, a), ...flow.steps.slice(b + 1)];
  const left = { groups: flow.groups, steps: rest };
  const s = flow.steps[i];
  let groups = cloneGroups(flow);
  let gid: string | undefined;
  let at: number;
  if ("at" in dest) {
    gid = dest.group ?? undefined;
    if (gid && !groupById(flow, gid)) throw new GroupError("That group is no longer in the flow.");
    at = Math.max(0, Math.min(dest.at, rest.length));
    if (at === a && (s.group ?? null) === (dest.group ?? null)) return flow;
  } else if ("before" in dest) {
    if (unit.some((u) => u.id === dest.before)) return flow;
    at = rest.findIndex((x) => x.id === dest.before);
    if (at < 0) throw new GroupError("That step is no longer in the flow.");
    gid = rest[at].group;
  } else if ("newGroup" in dest) {
    const g: Group = { id: dest.id ?? newId("g"), name: dest.newGroup.trim() || `Group ${groupTree(flow).length + 1}` };
    groups = [...groups, g];
    gid = g.id;
    const top = topOf(flow, s.group);
    const r = top ? groupRange(left, top) : null;
    at = r ? r[1] + 1 : a;
  } else {
    gid = dest.group ?? undefined;
    if (gid && !groupById(flow, gid)) throw new GroupError("That group is no longer in the flow.");
    if (!gid && !s.group) return flow;
    // into a group: after its last step (an empty group: see groupEnd); out of a group: right after its top-level group
    if (gid) at = groupEnd(left, gid);
    else {
      const r = groupRange(left, topOf(flow, s.group)!);
      at = r ? r[1] + 1 : a;
    }
  }
  // a step that uses its group's variable cannot leave that group's scope
  const from = groupById(flow, topOf(flow, s.group));
  const to = groups.find((g) => g.id === (groups.find((x) => x.id === gid)?.parent ?? gid));
  if (from && from.id !== to?.id) {
    const used = usedVars(unit);
    for (const [n, d] of Object.entries(from.variables ?? {})) {
      if (used.has(n) && !(to?.variables?.[n] && sameDef(to.variables[n], d))) {
        throw new GroupError(`Step ${i + 1} uses ${n}, a variable of group "${from.name}". Move ${n} to the flow first (Variables & data), then move the step.`);
      }
    }
  }
  const moved = unit.map((u) => {
    const { group: _g, ...plain } = u;
    return (gid ? { ...plain, group: gid } : plain) as Step;
  });
  const steps = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
  return assertValid(prune({ ...flow, groups, steps }));
}

/**
 * Flow canvas: move a whole group (its steps and subgroups) to index `at` of the other steps, as a
 * top-level group (parent null) or as a subgroup of `parent`. Keeps R1 (2 levels) and the
 * variable scopes: a new subgroup's variables join its parent (as makeSubgroup); a subgroup that
 * leaves its parent may not take that parent's variables with it.
 */
export function moveGroupTo(flow: Flow, gid: string, at: number, parent: string | null): Flow {
  const groups = cloneGroups(flow);
  const me = groups.find((x) => x.id === gid);
  const r = me && groupRange(flow, gid);
  if (!me || !r) throw new GroupError("That group is no longer in the flow.");
  const p = parent ? groups.find((x) => x.id === parent) : undefined;
  if (parent) {
    if (!p || p.id === gid) throw new GroupError("Choose another top-level group as the parent.");
    if (p.parent) throw new GroupError(`"${me.name}" can't go inside a subgroup: groups nest at most 2 levels.`);
    if (groups.some((x) => x.parent === gid)) throw new GroupError(`"${me.name}" has subgroups: it can't go inside another group (2 levels max).`);
  }
  const unit = flow.steps.slice(r[0], r[1] + 1);
  const rest = [...flow.steps.slice(0, r[0]), ...flow.steps.slice(r[1] + 1)];
  const pos = Math.max(0, Math.min(at, rest.length));
  if (pos === r[0] && (me.parent ?? null) === parent) return flow;
  if (!me.parent && p) {
    for (const [n, d] of Object.entries(me.variables ?? {})) {
      if (p.variables?.[n] && !sameDef(p.variables[n], d)) throw new GroupError(`"${p.name}" already has a different ${n}. Rename one first.`);
      p.variables = { ...(p.variables ?? {}), [n]: d };
    }
    delete me.variables;
  } else if (me.parent && me.parent !== parent) {
    const old = groups.find((x) => x.id === me.parent)!;
    const used = usedVars(unit);
    for (const [n, d] of Object.entries(old.variables ?? {})) {
      if (used.has(n) && !(p?.variables?.[n] && sameDef(p.variables[n], d))) {
        throw new GroupError(`"${me.name}" uses ${n}, a variable of group "${old.name}". Move ${n} to the flow first (Variables & data), then move the group.`);
      }
    }
  }
  if (parent) me.parent = parent;
  else delete me.parent;
  const steps = [...rest.slice(0, pos), ...unit, ...rest.slice(pos)];
  return assertValid(prune({ ...flow, groups, steps }));
}

/** "Save as flow": a separate saved flow from one group, with the variables its steps use. */
export function groupAsFlow(flow: Flow, gid: string, id: string): Flow {
  const g = groupById(flow, gid);
  if (!g) throw new GroupError("That group is no longer in the flow.");
  const steps = flow.steps.filter((s) => inGroup(flow, s, gid));
  const top = groupById(flow, topOf(flow, gid));
  const used = new Set([...usedVars(steps), ...producedVars(steps)]);
  const variables: Record<string, VariableDef> = {};
  for (const [n, d] of Object.entries(flow.variables)) if (used.has(n) || n === "origin") variables[n] = d;
  for (const [n, d] of Object.entries(top?.variables ?? {})) if (used.has(n)) variables[n] = d;
  // its subgroups become the new flow's groups
  const subs = (flow.groups ?? []).filter((x) => x.parent === gid).map(({ parent: _p, ...rest }) => rest);
  const out: Flow = {
    ...flow,
    id,
    name: g.name,
    version: 1,
    meta: { ...flow.meta, createdAt: new Date().toISOString(), updatedAt: undefined },
    variables,
    steps: steps.map((s) => (s.group === gid ? (({ group: _g, ...rest }) => rest as Step)(s) : s)),
    ...(subs.length ? { groups: subs } : {}),
  };
  if (!subs.length) delete out.groups;
  delete out.dataset;
  return assertValid(out);
}

// ---- stacking ---------------------------------------------------------------------------------------
export interface Piece {
  flow: Flow;
  /** one top-level group of the saved flow, or the whole flow */
  groupId?: string;
}
export type StackPosition = { kind: "end" } | { kind: "after"; groupId: string } | { kind: "inside"; groupId: string };
export interface StackOptions {
  position: StackPosition;
  /** per piece: "group" = one group (its groups become subgroups), "side" = its groups side by side */
  nest?: Record<number, "group" | "side">;
  /** names of the values kept for a flow, as run-time keys */
  keptKeys?: (flowId: string) => string[];
  ids?: (prefix: string) => string;
}
export type RowKind = "separate" | "hides" | "link" | "shared" | "conflict" | "overwrites" | "needs" | "origin" | "kept" | "renamed";
export interface StackRow {
  id: string;
  piece: number;
  name: string;
  kind: RowKind;
  text: string;
  /** possible answers; the first one is the default when `blocking` is false */
  choices?: Array<{ value: string; label: string }>;
  choice?: string;
  /** a conflict with no safe default: Stack waits for an answer */
  blocking?: boolean;
  /** suggested new name for "rename" */
  renameTo?: string;
}
export interface StackPlan {
  flow: Flow;
  rows: StackRow[];
  /** conflicts still waiting for an answer */
  open: number;
  tree: string[];
  sitesAdded: string[];
  /** kept values to copy: from flow + run-time key, to run-time key in the result */
  kept: Array<{ fromFlowId: string; from: string; to: string }>;
  /** whether each piece had 2 levels (the side-by-side / one-group question applies) */
  twoLevels: boolean[];
}

const prefixOf = (name: string) => toVarName(name) ?? "group";

interface Fragment {
  name: string;
  source: NonNullable<Group["source"]>;
  steps: Step[];
  groups: Group[];
  /** the piece's flow variables it uses */
  vars: Record<string, VariableDef>;
  origin?: string;
  /** old group id per new one (for kept values) */
  oldId: Record<string, string>;
  fromFlowId: string;
}

function fragmentOf(p: Piece, ids: (prefix: string) => string): Fragment {
  const f = p.flow;
  let steps = p.groupId ? f.steps.filter((s) => inGroup(f, s, p.groupId!)) : f.steps;
  if (!steps.length) throw new GroupError(`"${f.name}" has nothing to stack.`);
  let groups = p.groupId ? (f.groups ?? []).filter((g) => g.id === p.groupId || g.parent === p.groupId) : (f.groups ?? []);
  if (p.groupId) groups = groups.map((g) => (g.id === p.groupId ? (({ parent: _p, ...rest }) => rest)(g) : g));
  const gmap: Record<string, string> = {};
  const oldId: Record<string, string> = {};
  for (const g of groups) {
    gmap[g.id] = ids("g");
    oldId[gmap[g.id]] = g.id;
  }
  groups = groups.map((g) => ({ ...g, id: gmap[g.id], ...(g.parent ? { parent: gmap[g.parent] } : {}), ...(g.variables ? { variables: { ...g.variables } } : {}) }));
  steps = steps.map((s) => ({ ...s, id: ids("s"), ...(s.group ? { group: gmap[s.group] } : {}) }));
  const used = new Set([...usedVars(steps), ...producedVars(steps)]);
  const vars = Object.fromEntries(Object.entries(f.variables).filter(([n]) => n !== "origin" && (used.has(n) || !p.groupId)));
  const name = p.groupId ? groupById(f, p.groupId)!.name : f.name;
  return { name, source: { flowId: f.id, version: f.version, ...(p.groupId ? { groupId: p.groupId } : {}) }, steps, groups, vars, origin: f.variables.origin?.default, oldId, fromFlowId: f.id };
}

/**
 * Plans a stack: the flow it gives, and one row per variable question (F6.4). Call again with
 * the person's answers (`choices`, `renames`) until `open` is 0, then save `flow`.
 */
export function planStack(target: Flow, pieces: Piece[], opts: StackOptions, choices: Record<string, string> = {}, renames: Record<string, string> = {}): StackPlan {
  const make = opts.ids ?? ((p: string) => newId(p));
  const taken = new Set([...(target.groups ?? []).map((g) => g.id), ...target.steps.map((x) => x.id)]);
  const ids = (p: string) => {
    let x = make(p);
    while (taken.has(x)) x = make(p);
    taken.add(x);
    return x;
  };
  let flow: Flow = { ...target, variables: { ...target.variables }, groups: cloneGroups(target), steps: [...target.steps] };
  const rows: StackRow[] = [];
  const kept: StackPlan["kept"] = [];
  const twoLevels: boolean[] = [];
  const newGroups = new Set<string>();
  const sitesBefore = new Set(target.meta.allowedOrigins);
  const inside = opts.position.kind === "inside" ? groupById(target, opts.position.groupId) : undefined;
  if (opts.position.kind !== "end" && !groupById(target, opts.position.groupId)) throw new GroupError("That group is no longer in the flow.");
  if (inside?.parent) throw new GroupError("Stack inside a top-level group: a subgroup cannot hold another group.");
  if (opts.position.kind === "after" && groupById(target, opts.position.groupId)?.parent) throw new GroupError("Stack after a top-level group.");
  // pieces go one after the other, from here
  let at = opts.position.kind === "end" ? target.steps.length : groupRange(target, opts.position.groupId)![1] + 1;

  pieces.forEach((p, pi) => {
    const fr = fragmentOf(p, ids);
    const frTops = fr.groups.filter((g) => !g.parent);
    const hasSubs = fr.groups.some((g) => g.parent);
    twoLevels.push(hasSubs);
    const asOneGroup = !!p.groupId && fr.steps.every((s) => s.group) && frTops.length === 1;
    // S4: what the piece sets (extract, setVar, prompt) goes to the flow, so later groups can use it
    const frSets = producedVars(fr.steps);
    const shared = { scope: null, fresh: false };
    const nest = opts.nest?.[pi] ?? (hasSubs ? "side" : "group");
    // where each piece variable goes: a new group's scope, an existing group, or the flow
    type Dest = { scope: string | null; fresh: boolean };
    const varsIn: Array<{ from: string; name: string; def: VariableDef; dest: Dest }> = [];
    let wrapper: Group | null = null;

    if (inside) {
      // one subgroup of `inside`: the piece's groups are flattened; its variables join `inside`
      const sub: Group = { id: ids("g"), name: fr.name, parent: inside.id, source: fr.source };
      newGroups.add(sub.id);
      fr.steps = fr.steps.map((s) => ({ ...s, group: sub.id }));
      for (const [n, d] of Object.entries(fr.vars)) varsIn.push({ from: "", name: n, def: d, dest: frSets.has(n) ? shared : { scope: inside.id, fresh: false } });
      for (const g of fr.groups) for (const [n, d] of Object.entries(g.variables ?? {})) varsIn.push({ from: g.id, name: n, def: d, dest: { scope: inside.id, fresh: false } });
      fr.groups = [sub];
    } else if (asOneGroup) {
      const top = frTops[0];
      top.source = fr.source;
      newGroups.add(top.id);
      for (const g of fr.groups) newGroups.add(g.id);
      for (const [n, d] of Object.entries(fr.vars)) varsIn.push({ from: "", name: n, def: d, dest: frSets.has(n) ? shared : { scope: top.id, fresh: true } });
      for (const [n, d] of Object.entries(top.variables ?? {})) varsIn.push({ from: top.id, name: n, def: d, dest: { scope: top.id, fresh: true } });
      delete top.variables;
    } else if (!fr.groups.length || nest === "group") {
      // one group named after the piece; its groups become subgroups (deeper ones are flattened)
      wrapper = { id: ids("g"), name: fr.name, source: fr.source };
      newGroups.add(wrapper.id);
      const tops = new Set(frTops.map((g) => g.id));
      fr.steps = fr.steps.map((s) => ({ ...s, group: s.group ? (tops.has(s.group) ? s.group : fr.groups.find((g) => g.id === s.group)!.parent!) : wrapper!.id }));
      for (const [n, d] of Object.entries(fr.vars)) varsIn.push({ from: "", name: n, def: d, dest: frSets.has(n) ? shared : { scope: wrapper.id, fresh: true } });
      for (const g of frTops) for (const [n, d] of Object.entries(g.variables ?? {})) varsIn.push({ from: g.id, name: n, def: d, dest: { scope: wrapper.id, fresh: true } });
      fr.groups = [wrapper, ...frTops.map(({ variables: _v, ...g }) => ({ ...g, parent: wrapper!.id }))];
      for (const g of fr.groups) newGroups.add(g.id);
    } else {
      // side by side: the piece's groups keep their shape and variables
      for (const g of fr.groups) newGroups.add(g.id);
      if (frTops[0]) frTops[0].source = fr.source;
      for (const g of frTops) {
        for (const [n, d] of Object.entries(g.variables ?? {})) varsIn.push({ from: g.id, name: n, def: d, dest: { scope: g.id, fresh: true } });
        delete g.variables;
      }
      // a flow variable used by one of its groups only goes into that group; the others to the flow
      for (const [n, d] of Object.entries(fr.vars)) {
        const users = new Set(fr.steps.filter((s) => usedVars([s]).has(n) || producedVars([s]).has(n)).map((s) => (s.group ? (fr.groups.find((g) => g.id === s.group)?.parent ?? s.group) : "")));
        const only = users.size === 1 && !frSets.has(n) ? [...users][0] : "";
        varsIn.push({ from: "", name: n, def: d, dest: only ? { scope: only, fresh: true } : shared });
      }
    }

    // what this flow sets into flow variables before the stacked steps (a value to link to)
    const flowSets = new Set(flow.steps.slice(0, at).flatMap((s) => [...producedVars([s])].filter((n) => scopeOf(flow, s, n) === null)));
    const frGroups = fr.groups;

    const pieceSets = producedVars(fr.steps);
    const pieceUses = usedVars(fr.steps);
    const renameMap: Record<string, string> = {}; // per piece scope: old name -> new
    const destVars = new Map<string | null, Record<string, VariableDef>>();
    const put = (scope: string | null, name: string, def: VariableDef) => {
      if (!destVars.has(scope)) destVars.set(scope, {});
      destVars.get(scope)![name] = def;
    };
    const existing = (scope: string | null): Record<string, VariableDef> => (scope === null ? flow.variables : (flow.groups ?? []).find((g) => g.id === scope)?.variables ?? {});
    const anywhere = (name: string) => name in flow.variables || (flow.groups ?? []).some((g) => g.variables?.[name]);
    const keptFrom = opts.keptKeys?.(fr.fromFlowId) ?? [];

    for (const v of varsIn) {
      const rid = `${pi}:${v.from}:${v.name}`;
      let scope = v.dest.scope;
      let name = v.name;
      let def = v.def;
      const needs = pieceUses.has(name) && !pieceSets.has(name) && def.default === undefined && !RESERVED.has(name);
      if (v.dest.fresh) {
        const linkable = needs && (name in flow.variables || flowSets.has(name));
        if (linkable) {
          const c = choices[rid] ?? "link";
          rows.push({ id: rid, piece: pi, name, kind: "link", text: `"${fr.name}" uses ${name} but never sets it; this flow ${name in flow.variables ? "has" : "sets"} ${name}.`, choices: [{ value: "link", label: "Link to flow's" }, { value: "private", label: "Keep private" }], choice: c });
          if (c === "link") scope = null;
          else rows.push({ id: `${rid}:needs`, piece: pi, name, kind: "needs", text: `${name} stays private to "${fr.name}": the run asks for its value.` });
        } else if (anywhere(name)) {
          rows.push({ id: rid, piece: pi, name, kind: name in flow.variables ? "hides" : "separate", text: name in flow.variables ? `"${fr.name}" has its own ${name}; it hides the flow's ${name} there.` : `"${fr.name}" keeps its own ${name}, separate from the one in this flow.` });
        } else if (needs) {
          rows.push({ id: `${rid}:needs`, piece: pi, name, kind: "needs", text: `Nothing before "${fr.name}" sets ${name} and it has no default: the run asks for it.` });
        }
      }
      if (scope === null || !v.dest.fresh) {
        // a shared scope: the flow, or the group stacked into
        const ex = existing(scope)[name] ?? destVars.get(scope)?.[name];
        if (ex && !sameDef(ex, def)) {
          if (ex.type === def.type && !!ex.sensitive !== !!def.sensitive && (ex.default ?? "") === (def.default ?? "") ) {
            const c = choices[`${rid}:sens`] ?? "sensitive";
            rows.push({ id: `${rid}:sens`, piece: pi, name, kind: "conflict", text: `${name} is 🔒 sensitive ${ex.sensitive ? "here" : `in "${fr.name}"`} and plain ${ex.sensitive ? `in "${fr.name}"` : "here"}.`, choices: [{ value: "sensitive", label: "Make both 🔒" }, ...(v.dest.fresh ? [{ value: "private", label: "Keep private" }] : [{ value: "rename", label: "Rename" }])], choice: c, renameTo: renames[`${rid}:sens`] ?? `${prefixOf(fr.name)}_${name}` });
            if (c === "sensitive") {
              const { default: _d, ...rest } = ex;
              def = { ...rest, sensitive: true };
              put(scope, name, def);
              if (existing(scope)[name]) existing(scope)[name] = def;
            } else if (c === "private") scope = v.dest.scope;
            else {
              const to = freeVar(renames[`${rid}:sens`] ?? `${prefixOf(fr.name)}_${name}`, (n) => n in existing(scope) || !!destVars.get(scope)?.[n] || pieceUses.has(n));
              renameMap[name] = to;
              name = to;
            }
          } else {
            const c = choices[`${rid}:def`];
            const desc = (d: VariableDef) => `${d.sensitive ? "🔒 " : ""}${d.type}${d.default !== undefined && !d.sensitive ? `, default ${JSON.stringify(d.default)}` : ", no default"}`;
            rows.push({ id: `${rid}:def`, piece: pi, name, kind: "conflict", text: `${name}: ${desc(ex)} ${scope === null ? "in this flow" : "in this group"}, ${desc(def)} in "${fr.name}".`, choices: [{ value: "target", label: "Keep this flow's" }, { value: "piece", label: "Use the saved one's" }, ...(v.dest.fresh ? [{ value: "private", label: "Keep private" }] : []), { value: "rename", label: "Rename" }], choice: c, blocking: !c, renameTo: renames[`${rid}:def`] ?? `${prefixOf(fr.name)}_${name}` });
            if (c === "piece") {
              put(scope, name, def);
              if (existing(scope)[name]) existing(scope)[name] = def;
            } else if (c === "private") scope = v.dest.scope;
            else if (c === "rename") {
              const to = freeVar(renames[`${rid}:def`] ?? `${prefixOf(fr.name)}_${name}`, (n) => n in existing(scope) || !!destVars.get(scope)?.[n] || pieceUses.has(n));
              renameMap[name] = to;
              name = to;
            }
            // "target" (or no answer yet): the steps use the existing definition
          }
        } else if (ex) {
          rows.push({ id: rid, piece: pi, name, kind: "shared", text: `${name} is the same in both: shared.` });
        }
        if (scope === null && pieceSets.has(name) && producedVars(flow.steps).has(name)) rows.push({ id: `${rid}:over`, piece: pi, name, kind: "overwrites", text: `${name} is set in this flow and set again by "${fr.name}": the later value wins.` });
      }
      if (v.dest.fresh && scope === v.dest.scope) {
        const prev = destVars.get(scope)?.[name];
        if (prev && !sameDef(prev, def)) throw new GroupError(`"${fr.name}" has two different ${name} in its groups: bring its groups in side by side instead.`);
        put(scope, name, def);
      } else if (!existing(scope)[name] && !destVars.get(scope)?.[name]) put(scope, name, def);
      // kept (encrypted) value: copied only when ticked
      const fromKey = v.from ? scopedKey(fr.oldId[v.from] ?? v.from, v.name) : v.name;
      if (def.sensitive && keptFrom.includes(fromKey)) {
        const c = choices[`${rid}:kept`] ?? "";
        rows.push({ id: `${rid}:kept`, piece: pi, name, kind: "kept", text: `"${fr.name}" has a kept (encrypted) value of ${v.name}.`, choices: [{ value: "", label: "Leave it" }, { value: "copy", label: "Also use it here" }], choice: c });
        if (c === "copy") kept.push({ fromFlowId: fr.fromFlowId, from: fromKey, to: scope ? scopedKey(scope, name) : name });
      }
    }
    // origin: the flow keeps its own unless the person chooses the saved one's
    if (fr.origin && fr.origin !== target.variables.origin?.default) {
      const c = choices[`${pi}:origin`] ?? "target";
      rows.push({ id: `${pi}:origin`, piece: pi, name: "origin", kind: "origin", text: `"${fr.name}" runs on ${fr.origin}; this flow ${target.variables.origin?.default ? `runs on ${target.variables.origin.default}` : "uses the open tab's site"}.`, choices: [{ value: "target", label: "Keep this flow's" }, { value: "piece", label: "Use the saved one's" }], choice: c });
      if (c === "piece") flow.variables.origin = { type: "string", default: fr.origin };
    }

    // apply: renames in the piece's steps, variables to their scopes, steps and groups in place
    const steps = fr.steps.map((s) => renameVars(s, renameMap));
    for (const [scope, vars] of destVars) {
      if (scope === null) flow.variables = { ...flow.variables, ...vars };
      else {
        const g = frGroups.find((x) => x.id === scope) ?? (flow.groups ?? []).find((x) => x.id === scope);
        if (g) g.variables = { ...(g.variables ?? {}), ...vars };
      }
    }
    flow = { ...flow, groups: [...(flow.groups ?? []), ...frGroups], steps: [...flow.steps.slice(0, at), ...steps, ...flow.steps.slice(at)] };
    flow.meta = { ...flow.meta, allowedOrigins: [...new Set([...flow.meta.allowedOrigins, ...p.flow.meta.allowedOrigins])] };
    at += steps.length;
  });

  flow = assertValid(prune(flow));
  const tree = groupTree(flow).flatMap(({ group, subs }) => [
    `${group.name}${newGroups.has(group.id) ? "  ← new" : ""}`,
    ...subs.map((s, i) => `${i === subs.length - 1 ? "└" : "├"} ${s.name}${newGroups.has(s.id) ? "  ← new" : ""}`),
  ]);
  return {
    flow,
    rows,
    open: rows.filter((r) => r.blocking).length,
    tree,
    sitesAdded: flow.meta.allowedOrigins.filter((o) => !sitesBefore.has(o)),
    kept,
    twoLevels,
  };
}

function freeVar(name: string, taken: (n: string) => boolean): string {
  const base = VAR_NAME.test(name) && !RESERVED.has(name) ? name : "renamed";
  if (!taken(base)) return base;
  let i = 2;
  while (taken(`${base}${i}`)) i++;
  return `${base}${i}`;
}
