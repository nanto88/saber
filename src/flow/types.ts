// Flow model, schema v1. Serialised as JSON for import/export.
import type { TargetSpec } from "../selector/types";

export const FLOW_SCHEMA = "smart-recorder/flow/v1";

export type VariableType = "string" | "number" | "date" | "bool" | "list";

export interface VariableDef {
  type: VariableType;
  default?: string;
  required?: boolean;
  /** never persisted or exported; masked in logs */
  sensitive?: boolean;
  description?: string;
}

export interface FrameRef {
  /** origin + pathname of the frame document */
  url: string;
}

interface Base {
  id: string;
  label?: string;
  breakpoint?: boolean;
  timeoutMs?: number;
  /** step failure does not stop the run */
  optional?: boolean;
  frame?: FrameRef;
  /** page the step was recorded on, e.g. "{{origin}}/billing/list?page=2"; shown on the card, not used to run */
  page?: string;
  /** innermost group (Phase 6); a step in a subgroup is also in its parent group */
  group?: string;
}

export type Condition =
  | { kind: "exists"; target: TargetSpec }
  | { kind: "equals"; variable: string; value: string }
  | { kind: "url"; pattern: string };

export type AssertKind = "visible" | "hidden" | "text" | "value" | "url" | "count";

export type Step =
  | (Base & { type: "navigate"; url: string })
  | (Base & { type: "click" | "dblclick" | "hover" | "scroll"; target: TargetSpec })
  | (Base & { type: "check"; target: TargetSpec; checked: boolean })
  | (Base & { type: "fill" | "type"; target: TargetSpec; value: string })
  | (Base & { type: "press"; key: string; target?: TargetSpec })
  | (Base & { type: "selectOption"; target: TargetSpec; option: string; typed?: string; /** "prefix": personal data was removed from the recorded text */ optionMatch?: "exact" | "prefix" })
  | (Base & { type: "setDate"; target: TargetSpec; value: string; format?: string })
  | (Base & { type: "wait"; ms: number })
  /** Waits until the URL contains `urlIncludes` (if set) and the page stops changing for `quietMs`. */
  | (Base & { type: "waitForPage"; urlIncludes?: string; quietMs?: number })
  | (Base & { type: "waitFor"; target: TargetSpec; state: "visible" | "hidden" | "attached" | "detached" })
  | (Base & { type: "waitForNetwork"; ops?: string[]; idleMs?: number; /** mutations: never skipped */ required?: string[] })
  | (Base & { type: "assert"; kind: AssertKind; target?: TargetSpec; expected?: string })
  | (Base & { type: "extract"; variable: string; from: "text" | "value" | "url" | `attr:${string}`; target?: TargetSpec; pattern?: string })
  | (Base & { type: "setVar"; variable: string; value: string })
  | (Base & { type: "prompt"; variable: string; message: string; sensitive?: boolean })
  | (Base & { type: "checkpoint"; message: string; scope?: "once" | "each" })
  | (Base & { type: "if"; condition: Condition })
  | (Base & { type: "else" | "end" })
  | (Base & { type: "repeat"; times: number })
  | (Base & { type: "forEachRow"; onError?: "stop" | "skip-row" | "retry-once" })
  | (Base & { type: "upload"; target: TargetSpec; fileName: string });

export type StepType = Step["type"];

export const STEP_TYPES: ReadonlySet<StepType> = new Set<StepType>([
  "navigate", "click", "dblclick", "hover", "scroll", "check", "fill", "type", "press", "selectOption",
  "setDate", "wait", "waitForPage", "waitFor", "waitForNetwork", "assert", "extract", "setVar", "prompt", "checkpoint",
  "if", "else", "end", "repeat", "forEachRow", "upload",
]);

/** Step types that act on a target element. */
export const TARGET_STEPS: ReadonlySet<StepType> = new Set<StepType>([
  "click", "dblclick", "hover", "scroll", "check", "fill", "type", "selectOption", "setDate", "waitFor", "upload",
]);

export interface Dataset {
  columns: string[];
  /** column -> variable name; defaults to the same name */
  mapping?: Record<string, string>;
}

/**
 * A named run of steps that follow each other (Phase 6). Level 1 has no parent; level 2 (a
 * subgroup) has a level-1 parent. Only level-1 groups have variables of their own: a step uses its
 * level-1 group's variables first, then the flow's.
 */
export interface Group {
  id: string;
  name: string;
  parent?: string;
  /** stacked from a saved flow (a copy) */
  source?: { flowId: string; version: number; groupId?: string };
  variables?: Record<string, VariableDef>;
}

export interface Flow {
  $schema: typeof FLOW_SCHEMA;
  id: string;
  name: string;
  version: number;
  meta: {
    /** origins the flow may run on; "*" port wildcard allowed, e.g. http://localhost:* */
    allowedOrigins: string[];
    createdWith?: string;
    createdAt?: string;
    updatedAt?: string;
  };
  /** flow variables: seen by every step */
  variables: Record<string, VariableDef>;
  dataset?: Dataset;
  groups?: Group[];
  steps: Step[];
}

export const newId = (prefix = "s") => `${prefix}${Math.random().toString(36).slice(2, 8)}`;
