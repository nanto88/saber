// Strict validation for imported / stored flows (P2-7, P2-19, P2-20). Unknown step types fail.
import { SpecError, specFromJSON } from "../selector/serialize";
import type { TargetSpec } from "../selector/types";
import { groupProblems } from "./groups";
import { buildProgram, StructureError } from "./program";
import { FLOW_SCHEMA, STEP_TYPES, type Flow, type Group, type Step, type VariableDef } from "./types";

export interface Problem {
  path: string;
  message: string;
}

export type ValidateResult = { ok: true; flow: Flow; migratedFrom?: string } | { ok: false, problems: Problem[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VAR_TYPES = new Set(["string", "number", "date", "bool", "list"]);

/** Older shapes -> v1. Today only accepts v1; the hook exists for future versions (P2-20). */
export function migrate(raw: Record<string, unknown>): { data: Record<string, unknown>; from?: string } {
  if (raw.$schema === FLOW_SCHEMA) return { data: raw };
  if (raw.$schema === undefined && Array.isArray(raw.steps)) return { data: { ...raw, $schema: FLOW_SCHEMA }, from: "unversioned" };
  return { data: raw };
}

export function validateFlow(input: unknown): ValidateResult {
  const problems: Problem[] = [];
  const add = (path: string, message: string) => problems.push({ path, message });
  if (!isObj(input)) return { ok: false, problems: [{ path: "$", message: "must be a JSON object" }] };
  const { data, from } = migrate(input);

  if (data.$schema !== FLOW_SCHEMA) add("$schema", `must be "${FLOW_SCHEMA}" (got ${JSON.stringify(data.$schema)})`);
  if (typeof data.id !== "string" || !data.id) add("id", "must be a non-empty string");
  if (typeof data.name !== "string" || !data.name) add("name", "must be a non-empty string");
  if (!Number.isInteger(data.version) || (data.version as number) < 1) add("version", "must be an integer ≥ 1");

  const meta = data.meta;
  const origins: string[] = [];
  if (!isObj(meta) || !Array.isArray(meta.allowedOrigins) || !meta.allowedOrigins.length) add("meta.allowedOrigins", "must list at least one origin");
  else
    meta.allowedOrigins.forEach((o, i) => {
      if (typeof o !== "string" || !/^https?:\/\/[^/\s]+$/.test(o)) add(`meta.allowedOrigins[${i}]`, "must be an origin like https://host or http://localhost:*");
      else origins.push(o);
    });

  const parseVars = (raw: unknown, at: string): Record<string, VariableDef> => {
    const out: Record<string, VariableDef> = {};
    if (raw !== undefined && !isObj(raw)) add(at, "must be an object");
    for (const [name, def] of Object.entries(isObj(raw) ? raw : {})) {
      const p = `${at}.${name}`;
      if (!VAR_NAME.test(name)) add(p, "name must be letters, digits or _ and not start with a digit");
      if (!isObj(def) || !VAR_TYPES.has(def.type as string)) {
        add(`${p}.type`, "must be string, number, date, bool or list");
        continue;
      }
      if (def.default !== undefined && typeof def.default !== "string") add(`${p}.default`, "must be a string");
      out[name] = {
        type: def.type as VariableDef["type"],
        ...(typeof def.default === "string" ? { default: def.default } : {}),
        ...(def.required === true ? { required: true } : {}),
        ...(def.sensitive === true ? { sensitive: true } : {}),
        ...(typeof def.description === "string" ? { description: def.description } : {}),
      };
    }
    return out;
  };
  const variables = parseVars(data.variables, "variables");

  // Step groups (Phase 6): optional; older builds drop them and still run the steps.
  const groups: Group[] = [];
  if (data.groups !== undefined && !Array.isArray(data.groups)) add("groups", "must be an array");
  (Array.isArray(data.groups) ? data.groups : []).forEach((g, i) => {
    const p = `groups[${i}]`;
    if (!isObj(g)) return add(p, "must be an object");
    if (typeof g.id !== "string" || !g.id) add(`${p}.id`, "must be a non-empty string");
    if (typeof g.name !== "string" || !g.name.trim()) add(`${p}.name`, "must be a non-empty string");
    if (g.parent !== undefined && (typeof g.parent !== "string" || !g.parent)) add(`${p}.parent`, "must be a group id");
    const src = g.source;
    if (src !== undefined && (!isObj(src) || typeof src.flowId !== "string" || !Number.isInteger(src.version))) add(`${p}.source`, "must be { flowId, version }");
    const vars = g.variables === undefined ? undefined : parseVars(g.variables, `${p}.variables`);
    groups.push({
      id: String(g.id),
      name: String(g.name ?? ""),
      ...(typeof g.parent === "string" ? { parent: g.parent } : {}),
      ...(isObj(src) && typeof src.flowId === "string" && Number.isInteger(src.version) ? { source: { flowId: src.flowId, version: src.version as number, ...(typeof src.groupId === "string" ? { groupId: src.groupId } : {}) } } : {}),
      ...(vars && Object.keys(vars).length ? { variables: vars } : {}),
    });
  });

  if (data.dataset !== undefined) {
    const ds = data.dataset;
    if (!isObj(ds) || !Array.isArray(ds.columns) || ds.columns.some((c) => typeof c !== "string")) add("dataset.columns", "must be an array of strings");
  }

  const steps: Step[] = [];
  if (!Array.isArray(data.steps) || !data.steps.length) add("steps", "must be a non-empty array");
  else {
    const ids = new Set<string>();
    data.steps.forEach((s, i) => {
      const p = `steps[${i}]`;
      if (!isObj(s)) return add(p, "must be an object");
      if (typeof s.id !== "string" || !s.id) add(`${p}.id`, "must be a non-empty string");
      else if (ids.has(s.id)) add(`${p}.id`, `duplicate step id "${s.id}"`);
      else ids.add(s.id);
      if (!STEP_TYPES.has(s.type as Step["type"])) return add(`${p}.type`, `unknown step type ${JSON.stringify(s.type)}`);
      const str = (k: string, required = true) => {
        if (s[k] === undefined && !required) return;
        if (typeof s[k] !== "string" || (required && s[k] === "")) add(`${p}.${k}`, "must be a non-empty string");
      };
      const target = (k = "target", required = true): TargetSpec | undefined => {
        if (s[k] === undefined && !required) return undefined;
        try {
          return specFromJSON(s[k], `${p}.${k}`);
        } catch (e) {
          if (e instanceof SpecError) add(e.path, e.problem);
          else add(`${p}.${k}`, String(e));
          return undefined;
        }
      };
      const out: Record<string, unknown> = { ...s };
      switch (s.type) {
        case "navigate":
          str("url");
          break;
        case "click": case "dblclick": case "hover": case "scroll": case "waitFor": case "upload":
          out.target = target();
          if (s.type === "upload") str("fileName");
          if (s.type === "waitFor" && !["visible", "hidden", "attached", "detached"].includes(s.state as string)) add(`${p}.state`, "must be visible, hidden, attached or detached");
          break;
        case "check":
          out.target = target();
          if (typeof s.checked !== "boolean") add(`${p}.checked`, "must be true or false");
          break;
        case "fill": case "type":
          out.target = target();
          if (typeof s.value !== "string") add(`${p}.value`, "must be a string");
          break;
        case "press":
          str("key");
          out.target = target("target", false);
          break;
        case "selectOption":
          out.target = target();
          str("option");
          break;
        case "setDate":
          out.target = target();
          str("value");
          break;
        case "wait":
          if (!Number.isFinite(s.ms) || (s.ms as number) < 0 || (s.ms as number) > 600_000) add(`${p}.ms`, "must be 0..600000");
          break;
        case "waitForPage":
          if (s.urlIncludes !== undefined && typeof s.urlIncludes !== "string") add(`${p}.urlIncludes`, "must be a string");
          if (s.quietMs !== undefined && (!Number.isFinite(s.quietMs) || (s.quietMs as number) < 0 || (s.quietMs as number) > 60_000)) add(`${p}.quietMs`, "must be 0..60000");
          break;
        case "waitForNetwork":
          if (s.ops !== undefined && (!Array.isArray(s.ops) || s.ops.some((o) => typeof o !== "string"))) add(`${p}.ops`, "must be an array of operation names");
          if (s.required !== undefined && (!Array.isArray(s.required) || s.required.some((o) => typeof o !== "string"))) add(`${p}.required`, "must be an array of operation names");
          break;
        case "assert":
          if (!["visible", "hidden", "text", "value", "url", "count"].includes(s.kind as string)) add(`${p}.kind`, "must be visible, hidden, text, value, url or count");
          if (s.kind !== "url") out.target = target();
          break;
        case "extract":
          str("variable");
          if (!/^(text|value|url|attr:[\w-]+)$/.test(String(s.from))) add(`${p}.from`, "must be text, value, url or attr:<name>");
          if (s.from !== "url") out.target = target();
          if (s.pattern !== undefined) {
            try {
              new RegExp(String(s.pattern));
            } catch {
              add(`${p}.pattern`, "is not a valid regular expression");
            }
          }
          break;
        case "setVar":
          str("variable");
          if (typeof s.value !== "string") add(`${p}.value`, "must be a string");
          break;
        case "prompt":
          str("variable");
          str("message");
          break;
        case "checkpoint":
          str("message");
          if (s.scope !== undefined && s.scope !== "once" && s.scope !== "each") add(`${p}.scope`, "must be once or each");
          break;
        case "if": {
          const c = s.condition;
          if (!isObj(c) || !["exists", "equals", "url"].includes(c.kind as string)) add(`${p}.condition`, "must be exists, equals or url");
          else if (c.kind === "exists") {
            try {
              out.condition = { kind: "exists", target: specFromJSON(c.target, `${p}.condition.target`) };
            } catch (e) {
              if (e instanceof SpecError) add(e.path, e.problem);
              else add(`${p}.condition.target`, String(e));
            }
          }
          break;
        }
        case "repeat":
          if (!Number.isInteger(s.times) || (s.times as number) < 1 || (s.times as number) > 1000) add(`${p}.times`, "must be 1..1000");
          break;
        case "forEachRow":
          if (s.onError !== undefined && !["stop", "skip-row", "retry-once"].includes(s.onError as string)) add(`${p}.onError`, "must be stop, skip-row or retry-once");
          break;
      }
      if (s.timeoutMs !== undefined && (!Number.isFinite(s.timeoutMs) || (s.timeoutMs as number) < 0 || (s.timeoutMs as number) > 600_000)) add(`${p}.timeoutMs`, "must be 0..600000");
      if (s.page !== undefined && (typeof s.page !== "string" || s.page.length > 2048)) add(`${p}.page`, "must be a URL text (at most 2048 characters)");
      if (s.group !== undefined && (typeof s.group !== "string" || !s.group)) add(`${p}.group`, "must be a group id");
      steps.push(out as unknown as Step);
    });
    try {
      // Use the raw list so indices in messages match the file.
      buildProgram(data.steps.filter(isObj) as unknown as Step[]);
    } catch (e) {
      if (e instanceof StructureError) add("steps", e.message);
      else throw e;
    }
    if (!problems.length) for (const [path, message] of groupProblems(steps, groups)) add(path, message);
  }

  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    migratedFrom: from,
    flow: {
      $schema: FLOW_SCHEMA,
      id: data.id as string,
      name: data.name as string,
      version: data.version as number,
      meta: { ...(meta as Flow["meta"]), allowedOrigins: origins },
      variables,
      ...(isObj(data.dataset) ? { dataset: data.dataset as unknown as Flow["dataset"] } : {}),
      ...(groups.length ? { groups } : {}),
      steps,
    },
  };
}
