// Auto group: put the ungrouped steps of a flow into groups by page, submit and form section.
// - A stage ends after a submit-like click (Save, Submit, Approve, Login, Next …) or when the page changes.
// - Inside a stage, a subgroup per form section: the data-testid (or a stable id) the step's selectors
//   are anchored on. A modal visited from a section and left again joins that section.
// - Steps with no section of their own: a click on the form itself (to leave a field) and unstable ids
//   join the section before; a checkpoint joins the step it asks about.
// - Blocks (if / repeat / for each row) stay whole. Groups already made are left as they are.
// Pure: callers save the returned flow (and keep the old one for Undo).
import { groupProblems } from "./groups";
import { newId, type Flow, type Group, type Step } from "./types";

export const SUBMIT_WORDS = /^(save|submit|approve|create|update|login|log in|sign in|next|continue|finish|done|send|pay|place order|publish|register)\b/i;
/** ids the app generates per render (vs2__combobox, modal___BV_modal_footer_, ember123): not a section */
const UNSTABLE_ID = /\d|__/;
const ROOT_IDS = new Set(["app", "vue-app", "root", "__next", "main"]);
const OPENERS = new Set(["if", "repeat", "forEachRow"]);

type Cand = { strategy: string; value?: string; name?: string; inner?: string };
type TStep = Step & { target?: { active: number; candidates: Cand[] }; page?: string };

export interface AutoGroupResult {
  flow: Flow;
  /** level-1 groups made, with their subgroups */
  made: Array<{ name: string; steps: number; subs: Array<{ name: string; steps: number }> }>;
}

/** The section a step's selectors are anchored on: `[data-testid="x"] > …` or `[id="x"] > …` in its CSS candidate. */
export function sectionOf(s: Step): string | null {
  const t = (s as TStep).target;
  if (!t) return null;
  for (const c of t.candidates) {
    if (c.strategy !== "css" || !c.value) continue;
    const m = /^\[data-testid="([^"]+)"\]/.exec(c.value) ?? /^\[id="([^"]+)"\]/.exec(c.value);
    if (!m) return null;
    const key = m[1];
    if (c.value.startsWith("[id=") && (UNSTABLE_ID.test(key) || ROOT_IDS.has(key))) return null;
    return key;
  }
  return null;
}

/** A click on a container itself (its testid, no inner control): used to leave a field, not a field of its own. */
function isBlur(s: Step) {
  const t = (s as TStep).target;
  if (s.type !== "click" || !t) return false;
  const a = t.candidates[t.active];
  return a?.strategy === "testid" && !a.inner && t.candidates.some((c) => c.strategy === "css" && /^\[id="[^"]+"\] > div$/.test(c.value ?? ""));
}

/** "Save & Approve" when the step clicks a submit-like button. */
export function submitName(s: Step): string | null {
  const t = (s as TStep).target;
  if (s.type !== "click" || !t) return null;
  for (const c of t.candidates) {
    const text = c.strategy === "role" ? c.name : c.strategy === "text" ? c.value : undefined;
    if (text && SUBMIT_WORDS.test(text.trim())) return text.trim();
  }
  return null;
}

const pathOf = (u?: string) => {
  if (!u) return "";
  try { return new URL(u.replace(/\{\{\s*origin\s*\}\}/g, "https://x.invalid")).pathname; } catch { return u; }
};

/** "/admin/client/orders/new" → "Orders new"; ids and numbers left out. */
export function pageName(u?: string) {
  const parts = pathOf(u).split("/").filter((p) => p && !/\d/.test(p) && p !== "admin");
  const name = parts.slice(-2).join(" ").replace(/[_-]+/g, " ").trim();
  return name ? name[0].toUpperCase() + name.slice(1) : "Page";
}

function sectionNames(keys: string[]) {
  // the prefix most sections share ("order-create-") says nothing: leave it out
  const count = new Map<string, number>();
  for (const k of new Set(keys)) {
    const p = k.split("-").slice(0, 2).join("-");
    if (k.split("-").length > 2) count.set(p, (count.get(p) ?? 0) + 1);
  }
  const [prefix, n] = [...count.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  return (k: string) => {
    const rest = n >= 2 && k.startsWith(`${prefix}-`) ? k.slice(prefix.length + 1) : k;
    const words = rest.replace(/[_-]+/g, " ").trim();
    return words ? words[0].toUpperCase() + words.slice(1) : k;
  };
}

interface Run { key: string; name: string; from: number; to: number }

/**
 * Groups every run of ungrouped steps. Throws when there is nothing to group. Group ids come from
 * `id()` (tests pass a counter).
 */
export function autoGroup(flow: Flow, id: () => string = () => newId("g")): AutoGroupResult {
  const steps = flow.steps;
  const runs: Array<[number, number]> = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].group) continue;
    const a = i;
    while (i + 1 < steps.length && !steps[i + 1].group) i++;
    runs.push([a, i]);
  }
  if (!runs.length) throw new Error("Every step is in a group already: Ungroup some first to auto group them.");

  // blockOf[i]: the first step of the outermost block step i is in (itself for that first step), or -1
  const blockOf: number[] = [];
  let open = -1;
  let d = 0;
  steps.forEach((s, i) => {
    if (OPENERS.has(s.type)) { if (d === 0) open = i; d++; blockOf[i] = open; return; }
    blockOf[i] = d > 0 ? open : -1;
    if (s.type === "end" && d > 0 && --d === 0) open = -1;
  });
  const inBlockAfter = (i: number) => blockOf[i + 1] >= 0 && blockOf[i + 1] <= i; // step i+1 is inside a block that began by step i

  const allKeys = steps.map(sectionOf).filter((k): k is string => !!k);
  const nameOf = sectionNames(allKeys);
  const groups: Group[] = [...(flow.groups ?? [])];
  const out = steps.map((s) => ({ ...s }) as Step);
  const made: AutoGroupResult["made"] = [];
  const pageCount = new Map<string, number>();

  for (const [a, b] of runs) {
    // 1. a section key per step
    const key: Array<string | null> = [];
    const submit: Array<string | null> = [];
    for (let i = a; i <= b; i++) {
      submit[i] = submitName(steps[i]);
      key[i] = isBlur(steps[i]) ? null : sectionOf(steps[i]);
    }
    // steps with no section: a checkpoint takes the next step's, anything else the one before
    for (let i = a; i <= b; i++) if (key[i] === null && steps[i].type !== "checkpoint") key[i] = i > a ? key[i - 1] : null;
    for (let i = b; i >= a; i--) if (key[i] === null && steps[i].type === "checkpoint") key[i] = i < b ? key[i + 1] : null;
    for (let i = a; i <= b; i++) if (key[i] === null) key[i] = i > a ? key[i - 1] : null;
    for (let i = b; i >= a; i--) if (key[i] === null) key[i] = i < b ? key[i + 1] : "";
    // a submit click, with the checkpoints and leave-the-field clicks around it, is a section of its own
    for (let i = a; i <= b; i++) {
      if (!submit[i]) continue;
      const k = `submit:${i}`;
      key[i] = k;
      for (let j = i - 1; j >= a && (steps[j].type === "checkpoint" || isBlur(steps[j])); j--) key[j] = k;
      for (let j = i + 1; j <= b && isBlur(steps[j]); j++) key[j] = k;
    }
    // a block stays whole: its steps take the section of its first step
    for (let i = a; i <= b; i++) if (blockOf[i] >= a && blockOf[i] !== i) key[i] = key[blockOf[i]];

    // 2. stages: end after a submit section, or when the page changes
    const stages: Array<[number, number]> = [];
    let start = a;
    for (let i = a; i <= b; i++) {
      const endHere = i === b
        || (key[i]!.startsWith("submit:") && key[i + 1] !== key[i])
        || (!inBlockAfter(i) && pathOf((steps[i + 1] as TStep).page) !== "" && pathOf((steps[i] as TStep).page) !== "" && pathOf((steps[i + 1] as TStep).page) !== pathOf((steps[i] as TStep).page))
        || (!inBlockAfter(i) && steps[i + 1].type === "navigate");
      if (endHere && (i === b || !inBlockAfter(i))) { stages.push([start, i]); start = i + 1; }
    }

    for (const [sa, sb] of stages) {
      // 3. runs of one section; A, modal, A → A; neighbours with the same name merge
      let secs: Run[] = [];
      for (let i = sa; i <= sb; i++) {
        const k = key[i]!;
        const last = secs[secs.length - 1];
        if (last && last.key === k) last.to = i;
        else secs.push({ key: k, name: k.startsWith("submit:") ? submit[Number(k.slice(7))]! : k ? nameOf(k) : "Steps", from: i, to: i });
      }
      // fields in a table (line items and the like) say so
      for (const sec of secs) {
        if (sec.key.startsWith("submit:")) continue;
        const css = steps.slice(sec.from, sec.to + 1).flatMap((x) => (x as TStep).target?.candidates ?? []).filter((c) => c.strategy === "css").map((c) => c.value ?? "");
        if (css.some((v) => / > table\b| > tbody\b/.test(v)) && !/table/i.test(sec.name)) sec.name += " (table)";
      }
      for (let changed = true; changed; ) {
        changed = false;
        for (let j = 0; j + 2 < secs.length; j++) {
          if (secs[j].key === secs[j + 2].key && !secs[j].key.startsWith("submit:") && (/modal|dialog/i.test(secs[j + 1].key) || secs[j + 1].from === secs[j + 1].to)) {
            secs.splice(j, 3, { ...secs[j], to: secs[j + 2].to });
            changed = true;
            break;
          }
        }
        for (let j = 0; j + 1 < secs.length; j++) {
          if (secs[j].name === secs[j + 1].name && !secs[j].key.startsWith("submit:")) {
            secs.splice(j, 2, { ...secs[j], to: secs[j + 1].to });
            changed = true;
            break;
          }
        }
      }
      secs = secs.filter((x) => x.to >= x.from);

      // 4. a group per stage, a subgroup per section (none when the stage is one section)
      const page = pageName((steps[sa] as TStep).page ?? (steps[sa].type === "navigate" ? (steps[sa] as Extract<Step, { type: "navigate" }>).url : undefined));
      const nth = (pageCount.get(page) ?? 0) + 1;
      pageCount.set(page, nth);
      const sub = secs.find((x) => x.key.startsWith("submit:"));
      const top: Group = { id: id(), name: `${page}${nth > 1 ? ` #${nth}` : ""}${sub && secs.length > 1 ? ` → ${sub.name}` : ""}` };
      groups.push(top);
      const entry = { name: top.name, steps: sb - sa + 1, subs: [] as Array<{ name: string; steps: number }> };
      if (secs.length === 1) {
        for (let i = sa; i <= sb; i++) out[i] = { ...out[i], group: top.id } as Step;
      } else {
        for (const sec of secs) {
          const g: Group = { id: id(), name: sec.name, parent: top.id };
          groups.push(g);
          entry.subs.push({ name: g.name, steps: sec.to - sec.from + 1 });
          for (let i = sec.from; i <= sec.to; i++) out[i] = { ...out[i], group: g.id } as Step;
        }
      }
      made.push(entry);
    }
  }

  const result = { ...flow, groups, steps: out };
  const p = groupProblems(result.steps, result.groups);
  if (p.length) throw new Error(`Auto group could not keep the flow valid: ${p[0][1]}`);
  return { flow: result, made };
}
