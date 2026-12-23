// Run orchestrator (P2-10..P2-17, P2-21..P2-26, P4-1..P4-14): interprets a flow against the target
// tab step by step. Sensitive values live only in this object's memory and are masked in every view.
import { stepLabel } from "../flow/describe-step";
import { hostDenied, originAllowed, originMismatch, runOrigin } from "../flow/io";
import { groupPath, scopeFlow, selectSteps, varLabel, type RunSelection } from "../flow/groups";
import { buildProgram, type Block } from "../flow/program";
import { collectVars, resolveDates, substituteDeep, TemplateError } from "../flow/template";
import { TARGET_STEPS, type Flow, type Step } from "../flow/types";
import type { RunMode, RunView, StepCapture, StepRunLog } from "../shared/protocol";
import { maskText } from "../shared/sanitize";
import { DEFAULT_SELF_HEAL, effectiveDenylist, getSettings, publish, saveRun, ui } from "./store";
import { frameFor, lastCommit, navigate, send, waitReady } from "./tab";

interface Outcome {
  ok: boolean;
  error?: string;
  ms: number;
  strategy?: string;
  locator?: string;
  usedCandidate?: number;
  drift?: boolean;
  healMs?: number;
  extracted?: { variable: string; value: string };
  condition?: boolean;
  found?: boolean;
  counts?: Array<{ index: number; count: number }>;
  checks?: Record<string, boolean | string>;
}

type Frame = { kind: "repeat"; block: Block; i: number; n: number } | { kind: "rows"; block: Block; i: number; rowFailed?: string };

const BUILTINS = new Set(["origin", "i", "row"]);
const STRUCTURAL = new Set(["if", "else", "end", "repeat", "forEachRow"]);

export class RunError extends Error {}

/** The flow as a run executes it: group variables as group keys, skipped groups left out. */
function prepare(flow: Flow, select?: RunSelection) {
  return selectSteps(scopeFlow(flow), select);
}

export class Runner {
  view: RunView;
  private program;
  /** the flow as saved: labels and step numbers come from it */
  private source: Flow;
  private flow: Flow;
  private vars: Record<string, string> = {};
  private sensitive = new Set<string>();
  /** Step screenshots for this run. Memory only: never written to chrome.storage (T13). */
  readonly captures: StepCapture[] = [];
  private lastCaptureAt = 0;
  private frames: Frame[] = [];
  private resumeAt = -1;
  private stepOnce = false;
  private toBreakpoint = false;
  private pauseRequested = false;
  private wake: ((cmd: string) => void) | null = null;
  private confirmedOnce = new Set<string>();
  private lastActionStart = Date.now();
  private retried = new Set<string>();

  constructor(
    flow: Flow,
    private tabId: number,
    private origin: string,
    mode: RunMode,
    vars: Record<string, string> = {},
    private rows: Array<Record<string, string>> = [],
    private select?: RunSelection,
  ) {
    this.source = flow;
    const { flow: prepared, skipped } = prepare(flow, select);
    flow = this.flow = prepared;
    this.program = buildProgram(flow.steps);
    for (const [k, v] of Object.entries(flow.variables)) {
      if (v.default !== undefined) this.vars[k] = v.default;
      if (v.sensitive) this.sensitive.add(k);
    }
    // {{origin}}: a fixed site set on the flow (Variables & data → Site), or the tab's site.
    Object.assign(this.vars, vars, { origin: runOrigin(flow, origin, vars).origin });
    this.view = {
      runId: `run-${Date.now().toString(36)}`,
      flowId: flow.id,
      flowName: flow.name,
      status: "running",
      mode,
      pc: 0,
      log: [],
      startedAt: Date.now(),
      ...(rows.length ? { results: [] } : {}),
    };
    // Groups left out of this run (Skip, Run from, Only group) show in the log as skipped.
    for (const s of skipped) this.log(s, { ok: true, ms: 0 }, "skipped");
  }

  private label(step: Step | string) {
    return stepLabel(this.source, typeof step === "string" ? step : step.id);
  }

  /** Pre-run checks (P2-9, P4-2, P5-10): origin allowed, not denylisted, variables defined. */
  async preflight() {
    // A flow that starts by opening a page does not act on the tab's current site, so that site need
    // not be allowed; every navigate is checked against the list (and the denylist) when it runs.
    const first = this.flow.steps.find((s) => !STRUCTURAL.has(s.type));
    const startsWithNavigate = first?.type === "navigate";
    const deny = await effectiveDenylist();
    // The site the run acts on first: the tab's, or the one the first navigate opens. Refuse before
    // the run starts, with the fix, rather than failing at step 1.
    let firstSite = this.origin;
    if (startsWithNavigate) {
      try {
        firstSite = new URL(substituteDeep((first as Extract<Step, { type: "navigate" }>).url, this.vars)).origin;
      } catch {
        firstSite = ""; // a missing variable is reported below; a bad URL fails at the step
      }
    }
    if (firstSite) {
      if (!originAllowed(firstSite, this.flow.meta.allowedOrigins))
        throw new RunError(firstSite === this.origin ? originMismatch(this.flow, this.origin) : `The flow starts by opening ${firstSite}, which is not in its sites (${this.flow.meta.allowedOrigins.join(", ")}). Add it under Variables & data → Site.`);
      const denied = hostDenied(firstSite, deny);
      if (denied) throw new RunError(`${firstSite} is on the production denylist (${denied}). Runs are blocked there.`);
    }
    const o = this.vars.origin;
    if (o !== this.origin) {
      if (!originAllowed(o, this.flow.meta.allowedOrigins)) throw new RunError(`The flow's site (origin) is ${o}, which is not in its list of sites. Add it under Variables & data → Site.`);
      const denied = hostDenied(o, deny);
      if (denied) throw new RunError(`${o} is on the production denylist (${denied}). Runs are blocked there.`);
    }
    const hasRows = this.flow.steps.some((s) => s.type === "forEachRow");
    if (hasRows && !this.rows.length) throw new RunError("This flow has a forEachRow block: load a dataset (CSV or JSON) first.");
    const provided = new Set([...Object.keys(this.vars), ...BUILTINS, ...(this.rows[0] ? Object.keys(this.rows[0]).map((c) => this.flow.dataset?.mapping?.[c] ?? c) : [])]);
    const produced = new Set(this.flow.steps.flatMap((s) => (s.type === "extract" || s.type === "setVar" || s.type === "prompt" ? [s.variable] : [])));
    const missing = [...collectVars(this.flow.steps)].filter((v) => !provided.has(v) && !produced.has(v));
    const secret = (v: string) => !!this.flow.variables[v]?.sensitive;
    const hint = (names: string[]) =>
      names.some(secret)
        ? " Passwords and personal data are kept only when you choose Keep: type them in the run box (\"Values for this run\") before pressing Run, or keep them under Variables & data."
        : " Set a value or a default on the Variables & data tab.";
    const named = (keys: string[]) => keys.map((k) => varLabel(this.source, k)).join(", ");
    if (missing.length) throw new RunError(`Values needed for this run: ${named(missing)}.${hint(missing)}`);
    const required = Object.entries(this.flow.variables).filter(([k, v]) => v.required && !(k in this.vars) && !provided.has(k) && !produced.has(k)).map(([k]) => k);
    if (required.length) throw new RunError(`Values needed for this run: ${named(required)}.${hint(required)}`);
  }

  // ---- commands from the side panel ---------------------------------------------------------
  command(cmd: "step" | "continue" | "pause" | "stop" | "skip" | "retry") {
    if (cmd === "pause") {
      this.pauseRequested = true;
      return;
    }
    if (cmd === "stop") return this.finish("stopped");
    if (!["paused", "failed"].includes(this.view.status)) return;
    if (cmd === "skip") {
      const s = this.flow.steps[this.view.pc];
      this.log(s, { ok: true, ms: 0 }, "skipped");
      this.view.pc = STRUCTURAL.has(s.type) ? (this.program.blockAt.get(this.view.pc)?.end ?? this.view.pc) + 1 : this.view.pc + 1;
      this.stepOnce = true;
      this.resumeAt = -1;
    } else {
      this.resumeAt = this.view.pc;
      this.stepOnce = cmd === "step";
      this.toBreakpoint = cmd === "continue";
    }
    this.view.status = "running";
    this.view.error = undefined;
    this.view.pauseReason = undefined;
    this.view.inspector = undefined;
    void publish();
    if (this.wake) this.wake(cmd);
    else if (!this.looping) void this.loop();
  }

  answerCheckpoint(answer: "continue" | "stop" | "skip", skipRest = false) {
    if (this.view.status !== "checkpoint" || !this.wake) return;
    // Only Continue can turn the questions off: Skip and Stop keep asking.
    if (answer === "continue" && skipRest) this.view.autoContinue = true;
    this.wake(`checkpoint:${answer}`);
  }

  /** "Don't ask again for this run" on or off. It never outlives the run. */
  setAutoContinue(on: boolean) {
    this.view.autoContinue = on || undefined;
    void publish();
  }

  answerPrompt(value: string | null) {
    if (this.view.status !== "prompt" || !this.wake) return;
    this.wake(value === null ? "prompt:cancel" : `prompt:${value}`);
  }

  /** Re-runs the failed / paused step after its target was repaired (P3-13). */
  /**
   * The user edited the flow during the run. Keep pointing at the same step (by id, not position);
   * if they inserted steps right before a paused or failed step (e.g. "+ Wait for page before"),
   * run those first on Retry/Continue.
   */
  replaceFlow(saved: Flow) {
    const oldIds = new Set(this.flow.steps.map((s) => s.id));
    let flow: Flow;
    try {
      flow = prepare(saved, this.select).flow;
    } catch {
      flow = scopeFlow(saved); // the skipped / chosen group was removed: run what is there
    }
    this.source = saved;
    this.flow = flow;
    this.program = buildProgram(flow.steps);
    const at = this.view.stepId ? flow.steps.findIndex((s) => s.id === this.view.stepId) : -1;
    if (at < 0) return;
    let pc = at;
    if (["paused", "failed"].includes(this.view.status)) while (pc > 0 && !oldIds.has(flow.steps[pc - 1].id)) pc--;
    if (this.resumeAt === this.view.pc) this.resumeAt = pc;
    this.view.pc = pc;
  }

  // ---- main loop ------------------------------------------------------------------------------
  private waitFor(): Promise<string> {
    return new Promise((r) => {
      this.wake = (c) => {
        this.wake = null;
        r(c);
      };
    });
  }

  /** Pauses before the current step. The waiter exists before anything is published. */
  private async pause(reason: string): Promise<string> {
    const waiter = this.waitFor();
    this.view.status = "paused";
    this.view.pauseReason = reason;
    this.stepOnce = false;
    this.toBreakpoint = false;
    this.pauseRequested = false;
    const step = this.flow.steps[this.view.pc];
    this.view.stepId = step?.id;
    if (step && TARGET_STEPS.has(step.type)) {
      try {
        const s = this.substituted(step);
        const frameId = await frameFor(this.tabId, s.frame?.url);
        const r = await send<Outcome & { net: { inflight: string[]; recent: string[] } }>(this.tabId, { type: "inspect", step: s }, frameId);
        this.view.inspector = {
          stepId: step.id,
          found: !!r.found,
          locator: r.locator,
          strategy: r.strategy,
          usedCandidate: r.usedCandidate,
          drift: r.drift,
          counts: r.counts ?? [],
          checks: r.checks,
          net: r.net,
          values: this.stepValues(step),
        };
      } catch (e) {
        this.view.inspector = { stepId: step.id, found: false, counts: [], net: { inflight: [], recent: [] }, values: this.stepValues(step) };
        this.view.error = e instanceof Error ? e.message : String(e);
      }
    } else if (step) {
      this.view.inspector = { stepId: step.id, found: true, counts: [], net: { inflight: [], recent: [] }, values: this.stepValues(step) };
    }
    await publish();
    return waiter;
  }

  /** Values a step will use, masked (P2-23). */
  private stepValues(step: Step): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of ["url", "value", "option", "typed", "expected", "message"] as const) {
      const v = (step as unknown as Record<string, unknown>)[k];
      if (typeof v !== "string") continue;
      const usesSensitive = [...collectVars(v)].some((x) => this.sensitive.has(x));
      try {
        out[k] = usesSensitive ? "•••" : maskText(substituteDeep(v, this.vars));
      } catch (e) {
        out[k] = e instanceof TemplateError ? `⚠ ${e.message}` : String(e);
      }
    }
    return out;
  }

  private substituted<T extends Step>(step: T): T {
    return substituteDeep(step, this.vars);
  }

  private looping = false;

  async loop() {
    if (this.looping) return;
    this.looping = true;
    try {
      await this.loopInner();
    } finally {
      this.looping = false;
    }
  }

  private async loopInner() {
    while (this.view.status === "running") {
      const pc = this.view.pc;
      if (pc >= this.flow.steps.length) return this.finish("done");
      const step = this.flow.steps[pc];
      this.view.stepId = step.id;

      const structural = STRUCTURAL.has(step.type);
      // Debugging is part of every run: breakpoints, "Pause before every step", Pause and Step.
      if (pc !== this.resumeAt && !structural) {
        if (step.breakpoint) {
          if ((await this.pause(`breakpoint on ${this.label(step)}`)) === "stop") return;
          continue;
        }
        if (this.stepOnce || this.pauseRequested || (this.view.mode.pauseBeforeEach && !this.toBreakpoint)) {
          if ((await this.pause(this.stepOnce ? "stepped" : this.pauseRequested ? "paused by you" : "before step")) === "stop") return;
          continue;
        }
      }
      this.resumeAt = -1;
      await publish();

      const stepStart = Date.now();
      const urlBefore = structural ? "" : await this.pageUrl();
      const outcome = await this.runStep(step, pc);
      if (!structural) await this.noteUrls(step, stepStart, urlBefore);
      if (this.view.status !== "running" && this.view.status !== "checkpoint" && this.view.status !== "prompt") return; // stopped meanwhile
      if (outcome === "jumped") continue;
      if (outcome === "stop") return this.finish("stopped");
      if (!outcome.ok) {
        const handled = await this.onFailure(step, pc, outcome);
        if (handled === "retry") continue;
        if (handled === "paused") return;
      }
      if (this.view.status === "running") this.view.pc = this.view.pc === pc ? pc + 1 : this.view.pc;
      await publish();
      if (!structural && this.view.pc < this.flow.steps.length) await this.pace();
    }
  }

  setMode(patch: Partial<Pick<RunMode, "stepDelayMs" | "pauseBeforeEach" | "highlight">>) {
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => ["stepDelayMs", "pauseBeforeEach", "highlight"].includes(k)));
    this.view.mode = { ...this.view.mode, ...clean };
    void publish();
  }

  private heal: { afterMs: number; extraMs: number } | null = null;
  /** Self-heal timing from Settings, read once per run. */
  private async healOptions() {
    if (!this.heal) {
      const h = (await getSettings()).selfHeal;
      const n = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(60_000, Math.max(0, v)) : d);
      this.heal = { afterMs: n(h?.afterMs, DEFAULT_SELF_HEAL.afterMs), extraMs: n(h?.extraMs, DEFAULT_SELF_HEAL.extraMs) };
    }
    return this.heal;
  }

  /** The tab's URL, short: path + query for the run's own origin, host + path otherwise. Masked. */
  private async pageUrl() {
    const url = await chrome.tabs.get(this.tabId).then((t) => t.url ?? "", () => "");
    try {
      const u = new URL(url);
      return maskText(u.origin === this.origin ? `${u.pathname}${u.search}` : `${u.host}${u.pathname}${u.search}`);
    } catch {
      return "";
    }
  }

  /** Adds where the step ran (and where the page went, if it moved) to the step's log line. */
  private async noteUrls(step: Step, since: number, before: string) {
    const entry = [...this.view.log].reverse().find((l) => l.stepId === step.id && l.t >= since);
    if (!entry) return;
    const after = await this.pageUrl();
    if (step.type === "navigate") {
      entry.url = after || before;
      return;
    }
    if (before) entry.url = before;
    if (after && after !== before) entry.urlAfter = after;
  }

  /** Run speed: waits `stepDelayMs` between steps. Pause and Stop end the wait at once. */
  private async pace() {
    const delay = () => Math.min(60_000, Math.max(0, Math.round(Number(this.view.mode.stepDelayMs) || 0)));
    const start = Date.now();
    let ping = start;
    // The delay is read on every tick, so a speed change during the wait takes effect at once.
    while (Date.now() < start + delay() && this.view.status === "running" && !this.pauseRequested) {
      await new Promise((r) => setTimeout(r, Math.max(1, Math.min(100, start + delay() - Date.now()))));
      // A bare timer does not keep an MV3 worker alive; an extension API call does.
      if (Date.now() - ping > 10_000) {
        ping = Date.now();
        await chrome.runtime.getPlatformInfo().catch(() => undefined);
      }
    }
  }

  private async onFailure(step: Step, pc: number, outcome: Outcome): Promise<"continue" | "retry" | "paused"> {
    if (step.optional) return "continue";
    const rows = [...this.frames].reverse().find((f): f is Extract<Frame, { kind: "rows" }> => f.kind === "rows");
    const policy = rows ? (this.flow.steps[rows.block.open] as Extract<Step, { type: "forEachRow" }>).onError ?? "stop" : "stop";
    if (rows && policy === "retry-once" && !this.retried.has(`${rows.i}:${step.id}`)) {
      this.retried.add(`${rows.i}:${step.id}`);
      return "retry";
    }
    if (rows && policy !== "stop") {
      rows.rowFailed = `${this.label(step)}: ${outcome.error}`;
      this.view.pc = rows.block.end; // the end handler records the row and moves on
      return "continue";
    }
    // Pause on failure (P2-26) instead of ending the run: Retry, Skip, Pick to repair or Stop.
    const waiter = this.waitFor();
    this.resumeAt = pc;
    this.view.status = "failed";
    this.view.error = `${this.label(step)}: ${outcome.error}`;
    this.view.inspector = {
      stepId: step.id,
      found: !!outcome.found,
      locator: outcome.locator,
      strategy: outcome.strategy,
      counts: outcome.counts ?? [],
      checks: outcome.checks,
      net: { inflight: [], recent: [] },
      values: this.stepValues(step),
    };
    await publish();
    const c = await waiter;
    if (c === "stop") return "paused";
    return "retry";
  }

  private log(step: Step, o: Outcome, status: StepRunLog["status"]) {
    const rows = this.frames.find((f) => f.kind === "rows");
    this.view.log.push({
      stepId: step.id,
      type: step.type,
      status,
      ms: o.ms,
      t: Date.now(),
      ...(o.strategy ? { strategy: o.strategy, locator: o.locator, usedCandidate: o.usedCandidate, drift: o.drift, ...(o.drift && o.healMs !== undefined ? { healMs: o.healMs } : {}) } : {}),
      ...(o.error ? { error: maskText(o.error) } : {}),
      ...(rows ? { row: rows.i + 1 } : {}),
      ...(this.source.groups?.length && step.group ? { group: groupPath(this.source, step).join(" › ") } : {}),
    });
    if (this.view.log.length > 2000) this.view.log.splice(0, this.view.log.length - 2000);
  }

  private setRowVars(i: number) {
    const row = this.rows[i];
    for (const [col, v] of Object.entries(row)) {
      const name = this.flow.dataset?.mapping?.[col] ?? col;
      this.vars[name] = resolveDates(v); // a cell may hold {{today+7d}}; other {{…}} stays literal
    }
    this.vars.row = String(i + 1);
    this.view.row = { index: i + 1, total: this.rows.length };
  }

  private recordRow(f: Extract<Frame, { kind: "rows" }>) {
    const row = this.rows[f.i];
    const mapped = (c: string) => this.flow.dataset?.mapping?.[c] ?? c;
    const inputs = Object.fromEntries(Object.entries(row).filter(([c]) => !this.sensitive.has(mapped(c))).map(([c, v]) => [c, resolveDates(v)])); // as used in the row: {{today+7d}} -> the date
    const extracted = Object.fromEntries(
      this.flow.steps.flatMap((s) => (s.type === "extract" && !this.sensitive.has(s.variable) && this.vars[s.variable] !== undefined ? [[s.variable, this.vars[s.variable]]] : [])),
    );
    this.view.results?.push({ ...inputs, ...(f.rowFailed ? {} : extracted), status: f.rowFailed ? "failed" : "passed", error: f.rowFailed ? maskText(f.rowFailed) : "" });
    for (const s of this.flow.steps) if (s.type === "extract") delete this.vars[s.variable];
  }

  private async runStep(step: Step, pc: number): Promise<Outcome | "jumped" | "stop"> {
    const t0 = Date.now();
    const block = this.program.blockAt.get(pc);
    switch (step.type) {
      case "forEachRow": {
        this.frames.push({ kind: "rows", block: block!, i: 0 });
        this.setRowVars(0);
        this.confirmedOnce.forEach((k) => k.startsWith("each:") && this.confirmedOnce.delete(k));
        this.view.pc = pc + 1;
        return "jumped";
      }
      case "repeat": {
        this.frames.push({ kind: "repeat", block: block!, i: 0, n: step.times });
        this.vars.i = "1";
        this.view.pc = pc + 1;
        return "jumped";
      }
      case "if": {
        let ok: boolean;
        if (step.condition.kind === "equals") ok = (this.vars[step.condition.variable] ?? "") === substituteDeep(step.condition.value, this.vars);
        else ok = await send<boolean>(this.tabId, { type: "condition", condition: this.substituted(step).condition });
        this.log(step, { ok: true, ms: Date.now() - t0 }, "passed");
        this.view.pc = ok ? pc + 1 : (block!.else ?? block!.end) + 1;
        return "jumped";
      }
      case "else":
        this.view.pc = block!.end + 1;
        return "jumped";
      case "end": {
        const f = this.frames[this.frames.length - 1];
        if (!f || f.block !== block) {
          this.view.pc = pc + 1; // end of an if
          return "jumped";
        }
        if (f.kind === "repeat" && f.i + 1 < f.n) {
          f.i++;
          this.vars.i = String(f.i + 1);
          this.view.pc = f.block.open + 1;
          return "jumped";
        }
        if (f.kind === "rows") {
          this.recordRow(f);
          f.rowFailed = undefined;
          if (f.i + 1 < this.rows.length) {
            f.i++;
            this.setRowVars(f.i);
            this.view.pc = f.block.open + 1;
            return "jumped";
          }
        }
        this.frames.pop();
        this.view.pc = pc + 1;
        return "jumped";
      }
      case "setVar":
        this.vars[step.variable] = substituteDeep(step.value, this.vars);
        this.log(step, { ok: true, ms: 0 }, "passed");
        return { ok: true, ms: 0 };
      case "checkpoint": {
        const key = step.scope === "once" ? `once:${step.id}` : "";
        if (key && this.confirmedOnce.has(key)) return { ok: true, ms: 0 };
        if (this.view.autoContinue) {
          this.log(step, { ok: true, ms: 0 }, "passed");
          return { ok: true, ms: 0 };
        }
        let message = substituteDeep(step.message, this.vars);
        if (step.scope === "once" && this.rows.length) message += ` (applies to all ${this.rows.length} rows)`;
        const waiter = this.waitFor();
        this.view.status = "checkpoint";
        this.view.checkpoint = { message: maskText(message), stepId: step.id };
        await publish();
        const c = await waiter;
        this.view.checkpoint = undefined;
        if (c === "stop" || c === "checkpoint:stop") {
          this.log(step, { ok: false, ms: Date.now() - t0, error: "stopped at checkpoint" }, "failed");
          return "stop";
        }
        this.view.status = "running";
        if (c === "checkpoint:skip") {
          // Skip the guarded action (the next step).
          this.log(step, { ok: true, ms: Date.now() - t0 }, "skipped");
          this.view.pc = pc + 2;
          return "jumped";
        }
        if (key) this.confirmedOnce.add(key);
        this.log(step, { ok: true, ms: Date.now() - t0 }, "passed");
        return { ok: true, ms: Date.now() - t0 };
      }
      case "prompt": {
        const sensitive = !!step.sensitive || !!this.flow.variables[step.variable]?.sensitive;
        const waiter = this.waitFor();
        this.view.status = "prompt";
        this.view.prompt = { message: maskText(substituteDeep(step.message, this.vars)), variable: varLabel(this.source, step.variable), sensitive };
        await publish();
        const c = await waiter;
        this.view.prompt = undefined;
        if (c === "stop" || c === "prompt:cancel") return "stop";
        this.vars[step.variable] = c.slice("prompt:".length);
        if (sensitive) this.sensitive.add(step.variable);
        this.view.status = "running";
        this.log(step, { ok: true, ms: Date.now() - t0 }, "passed");
        return { ok: true, ms: Date.now() - t0 };
      }
      case "navigate": {
        let url: string;
        try {
          url = this.substituted(step).url;
        } catch (e) {
          return this.fail(step, t0, e);
        }
        const blocked = await navigateBlocked(this.flow, url);
        if (blocked) return this.fail(step, t0, new Error(blocked));
        this.lastActionStart = Date.now();
        try {
          await navigate(this.tabId, url);
          if (!this.view.mode.dryRun) await send(this.tabId, { type: "settle", quietMs: 500, timeoutMs: 8000 }).catch(() => undefined);
        } catch (e) {
          return this.fail(step, t0, e);
        }
        const o = { ok: true, ms: Date.now() - t0 };
        this.log(step, o, "passed");
        await this.capture(step, undefined, "passed", o);
        return o;
      }
      default:
        return this.pageStep(step, t0);
    }
  }

  /**
   * Single-page apps (YouTube, Vue/React routers) change the URL without a page load, then swap
   * the content in. If the action moved the page, wait for it to stop changing before the next
   * step, so the next click does not land on the outgoing page. Never fails the step.
   */
  private async settleIfMoved(urlBefore: string, commitBefore: number) {
    await new Promise((r) => setTimeout(r, 250));
    const urlNow = await chrome.tabs.get(this.tabId).then((t) => t.url ?? "", () => "");
    if (urlNow === urlBefore && lastCommit(this.tabId) === commitBefore) return;
    await send(this.tabId, { type: "settle", quietMs: 500, timeoutMs: 8000 }).catch(() => undefined);
  }

  private fail(step: Step, t0: number, e: unknown): Outcome {
    const o = { ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
    this.log(step, o, "failed");
    return o;
  }

  private async pageStep(step: Step, t0: number): Promise<Outcome> {
    let s: Step;
    try {
      s = this.substituted(step);
    } catch (e) {
      return this.fail(step, t0, e);
    }
    const isAction = step.type !== "waitForNetwork" && step.type !== "wait" && step.type !== "waitForPage";
    const urlBefore = isAction ? await chrome.tabs.get(this.tabId).then((t) => t.url ?? "", () => "") : "";
    const since = this.lastActionStart;
    if (isAction) this.lastActionStart = Date.now();
    const commitBefore = lastCommit(this.tabId);
    let o: Outcome;
    const target = (step as { target?: import("../selector/types").TargetSpec }).target;
    let shot: StepCapture | null = null;
    try {
      await waitReady(this.tabId, 15_000);
      const frameId = await frameFor(this.tabId, s.frame?.url);
      // Evidence before the action: the element about to be used (top frame only).
      if (target && frameId === 0) shot = await this.capture(step, target, "pending");
      const sensitive = "value" in step && typeof step.value === "string" && [...collectVars([step])].some((v) => this.sensitive.has(v));
      o = await send<Outcome>(this.tabId, { type: "exec", step: s, opts: { dryRun: this.view.mode.dryRun, highlight: this.view.mode.highlight, since, sensitive, heal: await this.healOptions() } }, frameId);
      if (!o) throw new Error("no answer from the page (it navigated during the step?)");
    } catch (e) {
      // A click that navigates closes the message channel: treat as done if the page committed.
      if (lastCommit(this.tabId) !== commitBefore) o = { ok: true, ms: Date.now() - t0 };
      else return this.fail(step, t0, e);
    }
    if (lastCommit(this.tabId) !== commitBefore) await waitReady(this.tabId).catch(() => undefined);
    if (o.ok && isAction && !this.view.mode.dryRun) await this.settleIfMoved(urlBefore, commitBefore);
    if (o.extracted) {
      this.vars[o.extracted.variable] = o.extracted.value;
      if (this.flow.variables[o.extracted.variable]?.sensitive) this.sensitive.add(o.extracted.variable);
    }
    this.log(step, o, o.ok ? "passed" : "failed");
    if (shot) Object.assign(shot, { status: o.ok ? "passed" : "failed", ms: o.ms, locator: this.view.mode.annotateHighlight ? o.locator : undefined, error: o.ok ? undefined : maskText(o.error ?? "") });
    // Steps without an element (waits, asserts on the URL) and failures: the page as it is now.
    if (!shot || !o.ok) await this.capture(step, o.ok ? undefined : target, o.ok ? "passed" : "failed", o);
    return o;
  }

  /**
   * Screenshot of the visible tab, annotated in the page (outline and/or selector) and with
   * password / sensitive fields blurred. Chrome allows 2 captures per second, and only of the
   * active tab, with the <all_urls> permission. Capture problems never fail the run.
   */
  private async capture(step: Step | null, target: import("../selector/types").TargetSpec | undefined, status: StepCapture["status"], o?: Outcome): Promise<StepCapture | null> {
    const mode = this.view.mode;
    if (!mode.capture || mode.capture === "off" || this.view.captureError) return null;
    try {
      const tab = await chrome.tabs.get(this.tabId);
      if (!tab.active) await chrome.tabs.update(this.tabId, { active: true });
      const note = step ? undefined : "Run finished";
      const a = await send<{ found: boolean; locator?: string }>(this.tabId, {
        type: "annotate", target, highlight: !!mode.annotateHighlight && !!target, showSelector: !!mode.annotateHighlight && !!target, tone: status === "failed" ? "bad" : "", note,
      }).catch(() => null);
      await new Promise((r) => setTimeout(r, 60));
      let image = "";
      for (let attempt = 0; attempt < 3 && !image; attempt++) {
        const wait = this.lastCaptureAt + 550 - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        try {
          // The chronophotograph keeps every frame at full size, so it gets a sharper source.
          image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: mode.capture?.startsWith("chrono") ? 92 : 80 });
        } catch (e) {
          const msg = String(e);
          if (!/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(msg)) throw e;
        } finally {
          this.lastCaptureAt = Date.now();
        }
      }
      await send(this.tabId, { type: "annotate:clear" }).catch(() => undefined);
      if (!image) return null;
      const c: StepCapture = {
        stepId: step?.id ?? "",
        label: step ? this.label(step) : `${this.flow.name} · finished`,
        status: step ? status : "end",
        ms: o?.ms,
        locator: mode.annotateHighlight ? a?.locator : undefined,
        error: o && !o.ok ? maskText(o.error ?? "") : undefined,
        at: Date.now(),
        image,
      };
      this.captures.push(c);
      this.view.captures = this.captures.length;
      return c;
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      this.view.captureError = /all_urls|activeTab/.test(msg)
        ? "Step capture needs permission to capture the page: turn Capture on again and allow it."
        : `Step capture stopped: ${msg}`;
      await send(this.tabId, { type: "annotate:clear" }).catch(() => undefined);
      return null;
    }
  }

  async finish(status: "done" | "stopped") {
    if (this.view.status === "done" || this.view.status === "stopped") return;
    if (status === "done") await this.capture(null, undefined, "end");
    this.view.status = status;
    this.view.endedAt = Date.now();
    this.view.inspector = undefined;
    this.wake?.("stop");
    await publish();
    await saveRun(this.view);
  }
}

/** A navigate may only open a site in the flow's list that is not on the production denylist. */
async function navigateBlocked(flow: Flow, url: string): Promise<string | null> {
  let o: string;
  try {
    o = new URL(url).origin;
  } catch {
    return `"${maskText(url)}" is not a full URL (it needs https://…)`;
  }
  if (!originAllowed(o, flow.meta.allowedOrigins)) return `this step opens ${o}, which is not in the flow's sites (${flow.meta.allowedOrigins.join(", ")}). Add it under Variables & data → Site.`;
  const denied = hostDenied(o, await effectiveDenylist());
  return denied ? `${o} is on the production denylist (${denied}). Runs are blocked there.` : null;
}

/** Single-step test (P2-24): resolve + act on the current page, no run, no previous steps. */
export async function testStep(saved: Flow, savedStep: Step, tabId: number, origin: string, vars: Record<string, string> = {}): Promise<Outcome> {
  const runner = new Runner(saved, tabId, origin, { dryRun: false, highlight: true, pauseBeforeEach: false }, vars);
  // the step as a run executes it: group variables as group keys
  const flow = scopeFlow(saved);
  const step = flow.steps.find((s) => s.id === savedStep.id) ?? savedStep;
  const t0 = Date.now();
  if (step.type === "navigate") {
    const url = substituteDeep(step.url, { ...collectDefaults(flow), ...vars, origin: runOrigin(flow, origin, vars).origin });
    const blocked = await navigateBlocked(flow, url);
    if (blocked) throw new RunError(blocked);
    await navigate(tabId, url);
    return { ok: true, ms: Date.now() - t0 };
  }
  if (!originAllowed(origin, flow.meta.allowedOrigins)) throw new RunError(originMismatch(flow, origin));
  const denied = hostDenied(origin, await effectiveDenylist());
  if (denied) throw new RunError(`${origin} is on the production denylist (${denied}).`);
  if (STRUCTURAL.has(step.type) || ["checkpoint", "prompt", "setVar"].includes(step.type)) return { ok: true, ms: 0, error: "nothing to test for this step type" };
  // Hide a finished run's box for the test result; never drop a run that is still going (that left
  // the panel showing "Last run: interrupted" with no Stop while ▶ Run said a run was in progress).
  if (ui.run && ["done", "stopped"].includes(ui.run.status)) ui.run = null;
  return (runner as unknown as { pageStep(s: Step, t: number): Promise<Outcome> }).pageStep(step, t0);
}

const collectDefaults = (flow: Flow) => Object.fromEntries(Object.entries(flow.variables).flatMap(([k, v]) => (v.default !== undefined ? [[k, v.default]] : [])));
