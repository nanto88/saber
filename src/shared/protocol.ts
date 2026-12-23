// Messages between side panel, background (runner) and content scripts for Phases 2–5.
import type { RunSelection } from "../flow/groups";
import type { Condition, Flow, Step, VariableDef } from "../flow/types";
import type { TargetSpec } from "../selector/types";

/** Port the side panel keeps open to the background; its disconnect means the panel closed. */
export const PANEL_PORT = "sr-panel";

export interface SiteRules {
  allow?: string[];
  deny?: string[];
  learned?: string[];
  disabledPatterns?: string[];
}

export interface ExecOpts {
  dryRun?: boolean;
  highlight?: boolean;
  since: number;
  timeoutMs?: number;
  /** the typed value comes from a sensitive variable: the field is blurred in step captures */
  sensitive?: boolean;
  /** self-heal timing (Settings): main selector alone first, extra time for the others */
  heal?: { afterMs: number; extraMs: number };
}

export type ContentCmd =
  | { type: "ping" }
  | { type: "rec:state"; recording: boolean }
  | { type: "rules:set"; rules: SiteRules }
  | { type: "exec"; step: Step; opts: ExecOpts }
  | { type: "inspect"; step: Step }
  | { type: "highlight"; target?: TargetSpec; label?: string; ms?: number; scroll?: boolean; yellow?: boolean }
  /** a group's elements, outlined in yellow until cleared (empty items: clear); they follow scrolling */
  | { type: "highlight:group"; items: Array<{ target: TargetSpec; label: string }> }
  | { type: "count"; target: TargetSpec }
  | { type: "pick"; message: string }
  | { type: "pick:cancel" }
  | { type: "stability:read"; targets: Array<{ stepId: string; target: TargetSpec }> }
  | { type: "condition"; condition: Condition }
  | { type: "annotate"; target?: TargetSpec; highlight: boolean; showSelector: boolean; tone?: "" | "bad"; note?: string }
  | { type: "annotate:clear" }
  | { type: "settle"; quietMs?: number; timeoutMs?: number; urlIncludes?: string }
  | { type: "hoverfind:set"; targets: HoverTarget[] | null };

/** A step's selector for Find step on hover: index is the step number shown in the panel. */
export interface HoverTarget {
  stepId: string;
  index: number;
  label: string;
  target: TargetSpec;
  /** origin + pathname of the frame the step runs in; absent for the top page */
  frameUrl?: string;
}

export interface PickResult {
  cancelled?: boolean;
  spec?: TargetSpec;
  optionText?: string;
  isOption?: boolean;
  isTextField?: boolean;
  frameUrl?: string;
}

export interface StabilityRead {
  stepId: string;
  found: boolean;
  /** current value of each machine attribute candidate on the resolved element */
  attrs: Array<{ index: number; strategy: string; stored: string; current: string | null }>;
}

export type CaptureMode = "off" | "images" | "video" | "both" | "chrono" | "chrono-group";

export type RunMode = {
  /** no longer used: breakpoints, Pause and Step work in every run (kept so older callers still type-check) */
  debug?: boolean;
  dryRun: boolean;
  highlight: boolean;
  pauseBeforeEach: boolean;
  /** step evidence: a screenshot per step, offered as images (.zip), a video (.webm) and/or one chronophotograph (.png, optionally split by group) at the end */
  capture?: CaptureMode;
  /** outline the step's element in the screenshot */
  annotateHighlight?: boolean;
  /** extra pause after each step, so people can follow the run (0 = full speed, at most 60000) */
  stepDelayMs?: number;
};

/** One step screenshot, kept in the service worker's memory only (never in storage). */
export interface StepCapture {
  stepId: string;
  /** "Step 3 · click · role=button[name="Search"]" */
  label: string;
  status: "passed" | "failed" | "skipped" | "pending" | "end";
  ms?: number;
  /** selector actually used, when "show selector" is on */
  locator?: string;
  error?: string;
  at: number;
  /** data:image/jpeg;base64,… */
  image: string;
}

/** Commands from the side panel to the background. */
export type PanelCmd =
  | { type: "state:get" }
  | { type: "rec:start"; flowId?: string; groupId?: string }
  | { type: "rec:stop" }
  /** baseVersion: the version this edit started from; the save is refused when the stored flow is
   * newer (another window saved it first, Phase 7 D6). Left out: no check (imports, new flows). */
  | { type: "flow:save"; flow: Flow; baseVersion?: number }
  | { type: "flow:delete"; flowId: string }
  | { type: "run:start"; flowId: string; mode: RunMode; vars?: Record<string, string>; rows?: Array<Record<string, string>>; select?: RunSelection }
  | { type: "run:cmd"; cmd: "step" | "continue" | "pause" | "stop" | "skip" | "retry" }
  /** skipRest with continue: later checkpoints in this run continue without asking */
  | { type: "run:checkpoint"; answer: "continue" | "stop" | "skip"; skipRest?: boolean }
  /** turn "don't ask again for this run" off (or on) while the run goes */
  | { type: "run:autoContinue"; on: boolean }
  | { type: "run:prompt"; value: string | null }
  | { type: "run:captures"; runId: string }
  /** change run options while the run goes: speed, pause before every step, highlight */
  | { type: "run:mode"; patch: Partial<Pick<RunMode, "stepDelayMs" | "pauseBeforeEach" | "highlight">> }
  /** delete one saved run log, or all of them */
  | { type: "runs:delete"; runId?: string }
  | { type: "step:test"; flowId: string; stepId: string; vars?: Record<string, string> }
  | { type: "step:highlight"; flowId: string; stepId: string }
  /** pointer on a step card: outline its element in the page until stepId is null */
  | { type: "step:hover"; flowId: string; stepId: string | null }
  /** a group panel clicked: outline every element its steps use in the page (null: clear) */
  | { type: "group:highlight"; flowId: string; groupId: string | null }
  /** Find step on hover: the flow whose selectors to watch in the target tab, or null to stop. */
  | { type: "hoverfind"; flowId: string | null }
  | { type: "step:count"; flowId: string; stepId: string }
  | { type: "pick:start"; flowId: string; stepId?: string; purpose: "set" | "add" | "repair"; action?: Step["type"]; groupId?: string }
  | { type: "pick:cancel" }
  | { type: "stability:probe"; flowId: string }
  | { type: "origin:grant"; origin: string }
  | { type: "origin:revoke"; origin: string }
  /** after a recording: keep these typed values (encrypted, this computer only); the others are dropped */
  | { type: "values:keep"; flowId: string; names: string[] }
  /** keep values typed in the panel for a flow's sensitive variables */
  | { type: "values:save"; flowId: string; values: Record<string, string> }
  /** remove kept values (all of the flow's when names is left out) */
  | { type: "values:forget"; flowId: string; names?: string[] }
  /** a variable changed scope (Phase 6): kept and waiting values follow it to the new key */
  | { type: "values:rename"; flowId: string; keys: Record<string, string> }
  /** stacking: copy kept values the person ticked to the stacked flow (encrypted again) */
  | { type: "values:copy"; toFlowId: string; items: Array<{ fromFlowId: string; from: string; to: string }> }
  /** while recording: the steps since the last group become a group ("Save group & continue") */
  | { type: "rec:group"; name?: string };

export interface RecStepMsg {
  type: "rec:step";
  step: Step;
  mode: "append" | "replaceLast";
  newVariables?: Record<string, VariableDef>;
  /** typed into password / personal-data fields, by variable (never stored unless the person keeps it) */
  typed?: Record<string, string>;
}

export interface StepRunLog {
  stepId: string;
  type: string;
  status: "passed" | "failed" | "skipped";
  ms: number;
  strategy?: string;
  locator?: string;
  usedCandidate?: number;
  drift?: boolean;
  error?: string;
  row?: number;
  /** page the step ran on (path for the run's own origin), and where it was after, if that changed */
  url?: string;
  urlAfter?: string;
  /** self-heal: ms until another selector found the element (with drift) */
  healMs?: number;
  /** group path, "Create order › Fill form" (Phase 6) */
  group?: string;
  t: number;
}

export interface RunView {
  runId: string;
  flowId: string;
  flowName: string;
  status: "running" | "paused" | "checkpoint" | "prompt" | "failed" | "done" | "stopped";
  mode: RunMode;
  pc: number;
  stepId?: string;
  row?: { index: number; total: number };
  pauseReason?: string;
  checkpoint?: { message: string; stepId: string };
  /** the person ticked "Don't ask again for this run": checkpoints continue without asking */
  autoContinue?: boolean;
  prompt?: { message: string; variable: string; sensitive: boolean };
  inspector?: {
    stepId: string;
    found: boolean;
    locator?: string;
    strategy?: string;
    usedCandidate?: number;
    drift?: boolean;
    counts: Array<{ index: number; count: number }>;
    checks?: Record<string, boolean | string>;
    net: { inflight: string[]; recent: string[] };
    values?: Record<string, string>;
  };
  error?: string;
  log: StepRunLog[];
  results?: Array<Record<string, string>>;
  /** number of step captures held in memory for this run */
  captures?: number;
  /** why capturing stopped (e.g. permission missing); the run itself goes on */
  captureError?: string;
  startedAt: number;
  endedAt?: number;
}

export interface UiState {
  recording: {
    flowId: string;
    /** recording into this group (● Record into this group) */
    groupId?: string;
    /** index of the first step not yet in a saved group (Save group & continue) */
    from?: number;
    /** sensitive variables made while recording since `from` */
    newVars?: string[];
  } | null;
  target: { tabId: number; origin: string; url: string } | null;
  run: RunView | null;
  picking: { flowId: string; stepId?: string; purpose: string } | null;
  lastPick?: { flowId: string; stepId: string; at: number };
  probe?: { flowId: string; at: number; changes: Array<{ stepId: string; strategy: string; stored: string; current: string | null }>; learned: string[] };
  message?: { level: "info" | "error"; text: string; at: number };
  /** origin of the active tab the extension may not touch yet; the panel offers to grant it */
  needsAccess?: string | null;
  /** a recording stopped with typed passwords / personal data: ask whether to keep them (names only) */
  keepAsk?: { flowId: string; names: string[] } | null;
}
