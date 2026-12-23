// JSON import / export (P2-18, P2-19) and origin rules (P2-9, P5-10).
import type { TargetSpec } from "../selector/types";
import { hasPii, maskText } from "../shared/sanitize";
import { groupTree, scopeFlow, varLabel } from "./groups";
import { collectVars } from "./template";
import { TARGET_STEPS, type Flow } from "./types";
import { validateFlow, type Problem } from "./validate";

export interface ImportSummary {
  name: string;
  steps: number;
  origins: string[];
  checkpoints: number;
  sensitiveVariables: string[];
  /** sensitive variables that carried a value in the file; the value was dropped */
  strippedValues: string[];
  /** literal values in the file that looked like personal data; they were masked on import */
  piiLiterals: Array<{ stepId: string; field: string }>;
  undefinedVariables: string[];
  targetSteps: number;
  migratedFrom?: string;
  /** "Create order › Fill form" lines (Phase 6) */
  groups?: string[];
}

/** Drops selector candidates whose values carry personal data (they would store it). */
export function scrubTarget(t: TargetSpec): TargetSpec {
  const dirty = (c: { value?: string; name?: string; scope?: Array<{ value?: string; name?: string }> }) =>
    [c.value, c.name, ...(c.scope ?? []).flatMap((s) => [s.value, s.name])].some((v) => typeof v === "string" && hasPii(v));
  const candidates = t.candidates.filter((c) => !dirty(c));
  if (candidates.length === t.candidates.length && !t.rejected.some(dirty)) return t;
  const activeKept = candidates.indexOf(t.candidates[t.active]);
  return { active: Math.max(0, activeKept), candidates: candidates.length ? candidates : t.candidates.map((c) => ({ ...c, value: c.value && maskText(c.value), name: c.name && maskText(c.name) })), rejected: t.rejected.filter((r) => !dirty(r)) };
}

/** Masks personal-data patterns left in literal step text (outside {{variables}}) and targets. */
export function scrubPii(flow: Flow): Flow {
  const steps = flow.steps.map((s) => {
    const o = { ...s } as Record<string, unknown>;
    for (const k of ["value", "option", "typed", "expected", "message", "url", "label"]) {
      if (typeof o[k] === "string" && hasPii(o[k] as string)) o[k] = maskText(o[k] as string);
    }
    if (o.target) o.target = scrubTarget(o.target as TargetSpec);
    return o as unknown as Flow["steps"][number];
  });
  return { ...flow, steps };
}

/** Removes every value that must not leave the browser: sensitive variable defaults. */
export function stripSensitive(flow: Flow): { flow: Flow; stripped: string[] } {
  const stripped: string[] = [];
  const variables = Object.fromEntries(
    Object.entries(flow.variables).map(([k, v]) => {
      if (v.sensitive && v.default !== undefined) {
        stripped.push(k);
        const { default: _drop, ...rest } = v;
        return [k, rest];
      }
      return [k, v];
    }),
  );
  const groups = flow.groups?.map((g) => {
    if (!g.variables) return g;
    const vars = Object.fromEntries(Object.entries(g.variables).map(([k, v]) => {
      if (!v.sensitive || v.default === undefined) return [k, v];
      stripped.push(`${g.name}.${k}`);
      const { default: _drop, ...rest } = v;
      return [k, rest];
    }));
    return { ...g, variables: vars };
  });
  return { flow: scrubPii({ ...flow, variables, ...(groups ? { groups } : {}) }), stripped };
}

export function exportFlowJson(flow: Flow): string {
  return JSON.stringify(stripSensitive(flow).flow, null, 2) + "\n";
}

const BUILTINS = new Set(["origin", "i", "row"]);

export function summarize(input: Flow, stripped: string[] = [], migratedFrom?: string): ImportSummary {
  // group variables count as defined; they are shown as "Group.name"
  const flow = scopeFlow(input);
  const piiLiterals: ImportSummary["piiLiterals"] = [];
  for (const s of flow.steps) {
    for (const field of ["value", "option", "typed", "expected"] as const) {
      const v = (s as unknown as Record<string, unknown>)[field];
      if (typeof v === "string" && maskText(v) !== v) piiLiterals.push({ stepId: s.id, field });
    }
  }
  const used = collectVars(flow.steps);
  const columns = new Set(flow.dataset ? flow.dataset.columns.map((c) => flow.dataset?.mapping?.[c] ?? c) : []);
  const extracted = new Set(flow.steps.flatMap((s) => (s.type === "extract" || s.type === "setVar" || s.type === "prompt" ? [s.variable] : [])));
  return {
    name: flow.name,
    steps: flow.steps.length,
    origins: flow.meta.allowedOrigins,
    checkpoints: flow.steps.filter((s) => s.type === "checkpoint").length,
    sensitiveVariables: Object.entries(flow.variables).filter(([, v]) => v.sensitive).map(([k]) => varLabel(input, k)),
    strippedValues: stripped,
    piiLiterals,
    undefinedVariables: [...used].filter((v) => !(v in flow.variables) && !columns.has(v) && !extracted.has(v) && !BUILTINS.has(v)).map((v) => varLabel(input, v)),
    targetSteps: flow.steps.filter((s) => TARGET_STEPS.has(s.type)).length,
    migratedFrom,
    ...(input.groups?.length ? { groups: groupTree(input).flatMap(({ group, subs }) => [group.name, ...subs.map((x) => `${group.name} › ${x.name}`)]) } : {}),
  };
}

export type ImportResult = { ok: true; flow: Flow; summary: ImportSummary } | { ok: false; problems: Problem[] };

/** Parse + validate + strip sensitive values. Nothing is saved until the user confirms the summary. */
export function importFlowJson(text: string): ImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, problems: [{ path: "$", message: `not valid JSON: ${e instanceof Error ? e.message : e}` }] };
  }
  const v = validateFlow(raw);
  if (!v.ok) return v;
  const { flow, stripped } = stripSensitive(v.flow);
  // Report what the file carried before masking, so the user knows what was removed.
  return { ok: true, flow, summary: { ...summarize(flow, stripped, v.migratedFrom), piiLiterals: summarize(v.flow).piiLiterals } };
}

/** "http://localhost:*" style matching; exact origin otherwise. */
export function originAllowed(origin: string, allowed: string[]): boolean {
  return allowed.some((pattern) => {
    if (pattern === origin) return true;
    if (!pattern.endsWith(":*")) return false;
    const base = pattern.slice(0, -2);
    return origin === base || (origin.startsWith(`${base}:`) && /^\d+$/.test(origin.slice(base.length + 1)));
  });
}

/** Host-only matching with "*." subdomain wildcard for the production denylist. */
export function hostDenied(origin: string, denylist: string[]): string | null {
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return null;
  }
  for (const d of denylist) {
    const h = d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
    if (!h) continue;
    if (h.startsWith("*.") ? host === h.slice(2) || host.endsWith(h.slice(1)) : host === h) return d;
  }
  return null;
}

/** "https://meet.google.com/abc" -> "https://meet.google.com"; anything that is not http(s) -> null. */
export function toOrigin(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** The site {{origin}} stands for: a fixed site set on the flow (variable "origin"), or the tab's site. */
export function runOrigin(flow: Flow, tabOrigin: string, runVars: Record<string, string> = {}): { origin: string; fixed: boolean } {
  const fixed = toOrigin(runVars.origin) ?? toOrigin(flow.variables.origin?.default);
  return fixed ? { origin: fixed, fixed: true } : { origin: tabOrigin, fixed: false };
}

/** Message for a tab whose site is not in the flow's list, with where to fix it. */
export function originMismatch(flow: Flow, tabOrigin: string) {
  return `This flow is set to run on ${flow.meta.allowedOrigins.join(", ")}, but the open tab is ${tabOrigin}. Press "Allow on this site too" in the run box, or edit the sites under Variables & data → Site.`;
}
