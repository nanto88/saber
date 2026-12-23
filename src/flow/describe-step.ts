// Human-readable step descriptions for the panel, run logs and error messages. Users never see
// step ids: they see "Step 3 · click · button "Search"".
import { describeLocator } from "../selector/resolve";
import type { TargetSpec } from "../selector/types";
import { groupPath } from "./groups";
import type { Flow, Step } from "./types";

const targetOf = (s: Step): TargetSpec | undefined => (s as { target?: TargetSpec }).target;

export function summary(s: Step): string {
  const t = targetOf(s);
  const loc = t ? describeLocator(t.candidates[t.active]) : "";
  switch (s.type) {
    case "navigate": return s.url;
    case "fill": case "type": return `${loc} = ${s.value}`;
    case "selectOption": return `${loc} → "${s.option}"`;
    case "setDate": return `${loc} = ${s.value}`;
    case "check": return `${loc} → ${s.checked ? "checked" : "unchecked"}`;
    case "press": return `key ${s.key}`;
    case "wait": return `${s.ms} ms`;
    case "waitForPage": return `page settled${s.urlIncludes ? `, URL contains "${s.urlIncludes}"` : ""}${s.quietMs ? ` (quiet ${s.quietMs} ms)` : ""}`;
    case "waitForNetwork": return s.ops?.length ? `${s.ops.length} GraphQL op${s.ops.length > 1 ? "s" : ""}: ${s.ops.join(", ")}` : "network idle";
    case "checkpoint": return s.message;
    case "assert": return `${s.kind}${s.expected ? ` "${s.expected}"` : ""}${loc ? ` · ${loc}` : ""}`;
    case "extract": return `${s.variable} ← ${s.from}${s.pattern ? ` /${s.pattern}/` : ""}`;
    case "setVar": return `${s.variable} = ${s.value}`;
    case "prompt": return `${s.variable}: ${s.message}`;
    case "repeat": return `${s.times} times`;
    case "forEachRow": return `each dataset row · on error: ${s.onError ?? "stop"}`;
    case "if": return s.condition.kind === "equals" ? `${s.condition.variable} = ${s.condition.value}` : s.condition.kind === "url" ? `url ~ ${s.condition.pattern}` : "element exists";
    case "upload": return `${loc} ← ${s.fileName}`;
    default: return loc;
  }
}

/** 1-based position of the step in the flow, or 0 when it is not there. */
export const stepNumber = (flow: Pick<Flow, "steps">, stepId: string) => flow.steps.findIndex((s) => s.id === stepId) + 1;

/** "Step 3 · click · button "Search"" — what a person can find in the step list. In a group:
 * "Create order › Fill form › Step 7 · fill · …". */
export function stepLabel(flow: Pick<Flow, "steps" | "groups">, stepOrId: Step | string): string {
  const step = typeof stepOrId === "string" ? flow.steps.find((s) => s.id === stepOrId) : stepOrId;
  if (!step) return typeof stepOrId === "string" ? `step ${stepOrId}` : "step";
  const n = stepNumber(flow, step.id);
  const what = summary(step);
  const path = groupPath(flow, step);
  return `${path.length ? `${path.join(" › ")} › ` : ""}Step ${n || "?"} · ${step.type}${what ? ` · ${what.length > 80 ? `${what.slice(0, 77)}…` : what}` : ""}`;
}

const NO_PAGE = new Set(["if", "else", "end", "repeat", "forEachRow"]);

/**
 * The page each step is expected to run on: the last navigate before it, or the page the step was
 * recorded on (which follows link clicks). Navigate steps map to the URL they go to.
 */
export function pagePlan(steps: Step[]): Map<string, string> {
  const out = new Map<string, string>();
  let cur = "";
  for (const s of steps) {
    if (s.type === "navigate") cur = s.url;
    else if (s.page) cur = s.page;
    if (cur && !NO_PAGE.has(s.type)) out.set(s.id, cur);
  }
  return out;
}

/** "{{origin}}/billing/list?x=1" → "/billing/list?x=1"; other URLs lose only "https://". */
export function shortUrl(u: string) {
  return u.replace(/^\{\{origin\}\}/, "").replace(/^https?:\/\//, "") || "/";
}

/** True when two URLs are the same page: same origin and path (the query and hash may differ). */
export function samePage(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

/** Steps that change what a page shows: opening a menu, a dialog, a tab or a dropdown. */
const ACTS = new Set<Step["type"]>(["click", "dblclick", "hover", "press", "selectOption", "check", "fill", "type", "setDate", "upload"]);

/**
 * The earlier step that most likely makes this step's element appear, on the same page: the
 * nearest step before it that acts on the page (a click that opens a dialog, a dropdown...).
 * Null when a navigate (or another page) comes first: then the element should be there on load.
 */
export function revealer(flow: Pick<Flow, "steps">, stepId: string): Step | null {
  const i = flow.steps.findIndex((s) => s.id === stepId);
  if (i <= 0) return null;
  const pages = pagePlan(flow.steps);
  const page = pages.get(stepId);
  for (let k = i - 1; k >= 0; k--) {
    const s = flow.steps[k];
    if (s.type === "navigate") return null;
    if (page && pages.has(s.id) && pages.get(s.id) !== page) return null;
    if (ACTS.has(s.type)) return s;
  }
  return null;
}
