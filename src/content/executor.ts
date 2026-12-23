// Step executor (P2-11..P2-16): resolve with actionability checks, then act. Runs in the page.
import type { Condition, Step } from "../flow/types";
import { describeLocator, matchLocator, resolveTarget, type TargetSpec } from "../selector";
import { doubleClick, fieldIn, findOption, hover, isVisible, norm, press, realisticClick, setNativeValue, sleep, typeText } from "./dom-actions";
import { netSnapshot, waitForNetwork } from "./net-tracker";
import { annotateForCapture, highlight } from "./overlay";

export interface Actionability {
  attached: boolean;
  visible: boolean;
  stable: boolean;
  enabled: boolean;
  receivesPointer: boolean;
  coveredBy?: string;
}

export interface Resolution {
  found: boolean;
  usedCandidate?: number;
  drift?: boolean;
  strategy?: string;
  locator?: string;
  counts: Array<{ index: number; count: number }>;
  checks?: Actionability;
  /** self-heal: ms from the start of the step until another selector found the element */
  healMs?: number;
  /** self-heal: the extra time given to the other selectors after the step timeout was used */
  healExtraUsed?: boolean;
}

/** Self-heal timing: the main selector alone first, then all of them, with extra time at the end. */
export interface HealOptions {
  /** ms the active selector is tried alone before the others (0 = all at once) */
  afterMs: number;
  /** extra ms for the other selectors after the step timeout, when nothing was found */
  extraMs: number;
}

export interface StepOutcome extends Partial<Resolution> {
  ok: boolean;
  error?: string;
  extracted?: { variable: string; value: string };
  condition?: boolean;
  netWait?: { missing: string[]; inflight: string[] };
  ms: number;
}

export interface ExecOptions {
  dryRun?: boolean;
  highlight?: boolean;
  /** ms epoch: network ops completed after this count for waitForNetwork */
  since: number;
  timeoutMs?: number;
  /** value comes from a sensitive variable: mark the field so step captures blur it */
  sensitive?: boolean;
  heal?: HealOptions;
}

const DEFAULT_TIMEOUT = 10_000;
// rAF is throttled in background tabs (the target tab is often behind the side panel): cap the wait.
const raf = () => new Promise((r) => {
  requestAnimationFrame(() => r(null));
  setTimeout(() => r(null), 50);
});

async function checks(el: Element, needPointer: boolean): Promise<Actionability> {
  const attached = el.isConnected;
  const visible = attached && isVisible(el);
  if (visible) (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "center" });
  const r1 = el.getBoundingClientRect();
  await raf();
  await raf();
  const r2 = el.getBoundingClientRect();
  const stable = r1.x === r2.x && r1.y === r2.y && r1.width === r2.width && r1.height === r2.height;
  const enabled = !(el as HTMLButtonElement).disabled && el.getAttribute("aria-disabled") !== "true";
  let receivesPointer = true;
  let coveredBy: string | undefined;
  if (needPointer && visible) {
    // Inside a shadow root, document.elementFromPoint returns the host: hit-test in the element's own root.
    const rootNode = el.getRootNode();
    const hitRoot = rootNode instanceof ShadowRoot ? rootNode : document;
    const hit = hitRoot.elementFromPoint(r2.left + r2.width / 2, r2.top + r2.height / 2);
    const label = hit?.closest("label");
    receivesPointer = !!hit && (hit === el || el.contains(hit) || (!!label && (label.contains(el) || (label as HTMLLabelElement).control === el)));
    // Visually hidden inputs (Pixel checkbox) are clicked through their label.
    if (!receivesPointer && el instanceof HTMLInputElement && el.closest("label")) receivesPointer = true;
    if (!receivesPointer && hit) coveredBy = `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}`;
  }
  return { attached, visible, stable, enabled, receivesPointer, ...(coveredBy ? { coveredBy } : {}) };
}

const actionable = (c: Actionability, needPointer: boolean) => c.attached && c.visible && c.stable && c.enabled && (!needPointer || c.receivesPointer);

/** Resolve a target and wait until it is actionable (or the timeout passes). */
export async function resolveActionable(spec: TargetSpec, timeoutMs: number, needPointer = true, heal?: HealOptions): Promise<{ el?: Element; res: Resolution }> {
  const t0 = Date.now();
  const end = t0 + timeoutMs;
  const others = spec.candidates.length > 1;
  // Self-heal: give the main selector a head start (a slow page is not a broken selector), and the
  // other selectors extra time at the end before the step fails.
  const primaryUntil = heal && others ? t0 + Math.min(heal.afterMs, timeoutMs) : t0;
  const healEnd = heal && others ? end + heal.extraMs : end;
  const primary: TargetSpec = { ...spec, active: 0, candidates: [spec.candidates[spec.active]] };
  let res: Resolution = { found: false, counts: [] };
  let healMs: number | undefined;
  for (;;) {
    const now = Date.now();
    const alone = now < primaryUntil;
    const r0 = resolveTarget(alone ? primary : spec, document);
    const r = r0.ok && alone ? { ...r0, usedCandidateIndex: spec.active, drift: false } : r0;
    if (r.ok) {
      if (r.drift && healMs === undefined) healMs = now - t0;
      const c = await checks(r.el, needPointer);
      const cand = spec.candidates[r.usedCandidateIndex];
      res = { found: true, usedCandidate: r.usedCandidateIndex, drift: r.drift, strategy: cand.strategy, locator: describeLocator(cand), counts: [], checks: c, ...(r.drift && healMs !== undefined ? { healMs, healExtraUsed: healMs > timeoutMs } : {}) };
      if (actionable(c, needPointer)) return { el: r.el, res };
    } else {
      res = { found: false, counts: alone ? r.counts.map((x) => ({ ...x, index: spec.active })) : r.counts };
    }
    const t = Date.now();
    // Past the step timeout: only an element that no selector finds gets the extra self-heal time.
    if (t > end && (res.found || t > healEnd)) return { res: { ...res, ...(t > end && !res.found && healEnd > end ? { healExtraUsed: true } : {}) } };
    await sleep(100);
  }
}

function needsPointer(step: Step) {
  return ["click", "dblclick", "check", "selectOption", "hover"].includes(step.type);
}

function describeChecks(c?: Actionability) {
  if (!c) return "";
  const bad = Object.entries(c).filter(([k, v]) => k !== "coveredBy" && v === false).map(([k]) => k);
  return bad.length ? `not ${bad.join(", not ")}${c.coveredBy ? ` (covered by ${c.coveredBy})` : ""}` : "";
}

/** Step-capture annotation: resolves the target quickly (the step itself does the waiting). */
export function annotate(cmd: { target?: TargetSpec; highlight: boolean; showSelector: boolean; tone?: "" | "bad"; note?: string }) {
  const r = cmd.target ? resolveTarget(cmd.target, document) : null;
  const el = r && r.ok ? r.el : null;
  const locator = r && r.ok && cmd.target ? describeLocator(cmd.target.candidates[r.usedCandidateIndex]) : undefined;
  annotateForCapture(el, { highlight: cmd.highlight, label: cmd.showSelector ? locator : undefined, tone: cmd.tone, note: cmd.note });
  return { ok: true, found: !!el, locator };
}

/** Plain-language reason, naming each selector and how many elements it found. */
function failNotFound(res: Resolution, t0: number, timeoutMs: number, spec?: TargetSpec): StepOutcome {
  const extra = res.healExtraUsed && !res.found ? Date.now() - t0 - timeoutMs : 0;
  const secs = `${Math.round(timeoutMs / 100) / 10} s${extra > 0 ? ` (+${Math.round(extra / 100) / 10} s self-heal)` : ""}`;
  if (res.found) return { ok: false, ...res, error: `found the element but it was ${describeChecks(res.checks) || "not usable"} after ${secs}`, ms: Date.now() - t0 };
  const per = res.counts.map((c) => {
    const cand = spec?.candidates[c.index];
    const what = cand ? describeLocator(cand) : `selector ${c.index + 1}`;
    const want = cand?.nth !== undefined ? ` (needs at least ${cand.nth + 1})` : c.count > 1 ? " (needs exactly 1)" : "";
    return `${what} → ${c.count} found${want}`;
  });
  return { ok: false, ...res, error: `element not found after ${secs}. Tried: ${per.join("; ") || "no selectors"}`, ms: Date.now() - t0 };
}

function textMatches(actual: string, expected: string) {
  const m = /^\/(.*)\/([a-z]*)$/.exec(expected);
  return m ? new RegExp(m[1], m[2]).test(actual) : actual.includes(expected);
}

export async function evalCondition(c: Condition): Promise<boolean> {
  if (c.kind === "url") return textMatches(location.href, c.pattern);
  if (c.kind === "exists") {
    const { el } = await resolveActionable(c.target, 1000, false);
    return !!el;
  }
  return false; // "equals" is evaluated by the runner (variables live there)
}

/** Inspect (debug, P2-23): resolve + checks, no action, outline the target. */
export async function inspect(step: Step): Promise<Resolution & { net: ReturnType<typeof netSnapshot> }> {
  const target = "target" in step ? step.target : undefined;
  if (!target) return { found: false, counts: [], net: netSnapshot() };
  const { el, res } = await resolveActionable(target, 300, needsPointer(step));
  const r = resolveTarget(target, document);
  if (el || r.ok) highlight([el ?? (r as { el: Element }).el], res.locator);
  return { ...res, net: netSnapshot() };
}

/**
 * Waits for the page to finish changing: URL contains `urlIncludes` (if given), document loaded,
 * then no DOM additions/removals for `quietMs`. Pages that never go quiet (animations, live
 * counters) are released at the timeout with `quiet: false` instead of failing.
 */
export async function settle(o: { quietMs?: number; timeoutMs?: number; urlIncludes?: string } = {}) {
  const t0 = Date.now();
  const end = t0 + (o.timeoutMs ?? 10_000);
  const quietMs = o.quietMs ?? 500;
  while (o.urlIncludes && !location.href.includes(o.urlIncludes)) {
    if (Date.now() > end) return { ok: false, quiet: false, ms: Date.now() - t0, error: `URL did not contain "${o.urlIncludes}" within ${o.timeoutMs ?? 10_000} ms (now ${location.pathname})` };
    await sleep(50);
  }
  while (document.readyState !== "complete" && Date.now() < end) await sleep(50);
  let last = Date.now();
  const mo = new MutationObserver((records) => {
    if (records.some((r) => r.addedNodes.length || r.removedNodes.length)) last = Date.now();
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  try {
    while (Date.now() - last < quietMs && Date.now() < end) await sleep(50);
  } finally {
    mo.disconnect();
  }
  return { ok: true, quiet: Date.now() - last >= quietMs, ms: Date.now() - t0 };
}

export async function execute(step: Step, opts: ExecOptions): Promise<StepOutcome> {
  const t0 = Date.now();
  const timeout = step.timeoutMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT;
  try {
    switch (step.type) {
      case "wait":
        if (!opts.dryRun) await sleep(step.ms);
        return { ok: true, ms: Date.now() - t0 };
      case "waitForPage": {
        if (opts.dryRun) return { ok: true, ms: 0 };
        const r = await settle({ urlIncludes: step.urlIncludes, quietMs: step.quietMs, timeoutMs: step.timeoutMs ?? 15_000 });
        return { ok: r.ok, ms: Date.now() - t0, error: r.error };
      }
      case "waitForNetwork": {
        if (opts.dryRun) return { ok: true, ms: 0 };
        const r = await waitForNetwork(step.ops ?? [], opts.since, step.timeoutMs ?? 15_000, step.idleMs, undefined, step.required);
        return r.ok ? { ok: true, ms: Date.now() - t0 } : { ok: false, netWait: r, error: `network wait timed out: missing ${r.missing.join(", ") || "-"}; in flight ${r.inflight.join(", ") || "-"}`, ms: Date.now() - t0 };
      }
      case "press":
        if (step.target) {
          const { el, res } = await resolveActionable(step.target, timeout, false, opts.heal);
          if (!el) return failNotFound(res, t0, timeout, step.target);
          if (!opts.dryRun) press(step.key, el);
          return { ok: true, ...res, ms: Date.now() - t0 };
        }
        if (!opts.dryRun) press(step.key);
        return { ok: true, ms: Date.now() - t0 };
      case "assert":
        return await doAssert(step, t0, timeout);
      case "extract": {
        let value: string;
        let res: Resolution | undefined;
        if (step.from === "url") value = location.href;
        else {
          const r = await resolveActionable(step.target!, timeout, false, opts.heal);
          res = r.res;
          if (!r.el) return failNotFound(r.res, t0, timeout, step.target);
          const f = fieldIn(r.el);
          value = step.from === "text" ? norm((r.el as HTMLElement).innerText) : step.from === "value" ? (f?.value ?? "") : (r.el.getAttribute(step.from.slice(5)) ?? "");
        }
        if (step.pattern) {
          const m = new RegExp(step.pattern).exec(value);
          if (!m) return { ok: false, ...res, error: `pattern ${step.pattern} did not match`, ms: Date.now() - t0 };
          value = m[1] ?? m[0];
        }
        return { ok: true, ...res, extracted: { variable: step.variable, value }, ms: Date.now() - t0 };
      }
      case "if":
        return { ok: true, condition: await evalCondition(step.condition), ms: Date.now() - t0 };
      case "waitFor": {
        const end = Date.now() + timeout;
        for (;;) {
          const r = resolveTarget(step.target, document);
          const vis = r.ok && isVisible(r.el);
          const done = step.state === "visible" ? vis : step.state === "hidden" ? !vis : step.state === "attached" ? r.ok : !r.ok;
          if (done) return { ok: true, ms: Date.now() - t0 };
          if (Date.now() > end) return { ok: false, error: `element did not become ${step.state} within ${timeout} ms`, ms: Date.now() - t0 };
          await sleep(100);
        }
      }
      case "upload":
        return await awaitUpload(step.target, step.fileName, t0);
      default:
        break;
    }
    if (!("target" in step) || !step.target) return { ok: false, error: `step type ${step.type} is not executed in the page`, ms: 0 };

    const { el, res } = await resolveActionable(step.target, timeout, needsPointer(step), opts.heal);
    if (!el) return failNotFound(res, t0, timeout, step.target);
    if (opts.highlight) {
      highlight([el], res.locator, 700);
      await sleep(250);
    }
    if (opts.dryRun) return { ok: true, ...res, ms: Date.now() - t0 };

    switch (step.type) {
      case "click":
        realisticClick(el);
        break;
      case "dblclick":
        doubleClick(el);
        break;
      case "hover":
        hover(el);
        break;
      case "scroll":
        (el as HTMLElement).scrollIntoView({ block: "center" });
        break;
      case "check": {
        const input = (el instanceof HTMLInputElement ? el : el.querySelector("input[type=checkbox], input[type=radio]")) as HTMLInputElement | null;
        if (!input) return { ok: false, ...res, error: "target has no checkbox or radio", ms: Date.now() - t0 };
        if (input.checked !== step.checked) realisticClick(input);
        await sleep(50);
        if (input.checked !== step.checked) return { ok: false, ...res, error: `checkbox is still ${input.checked ? "checked" : "unchecked"}`, ms: Date.now() - t0 };
        break;
      }
      case "fill":
      case "type": {
        const f = fieldIn(el);
        if (!f) return { ok: false, ...res, error: "target has no input, textarea or select", ms: Date.now() - t0 };
        if (opts.sensitive) f.setAttribute("data-sr-sensitive", "");
        if (step.type === "type" && !(f instanceof HTMLSelectElement)) {
          setNativeValue(f, "");
          await typeText(f, step.value);
        } else setNativeValue(f, step.value);
        break;
      }
      case "selectOption": {
        const out = await selectOption(el, step.option, step.typed, timeout, step.optionMatch === "prefix");
        if (out) return { ok: false, ...res, error: out, ms: Date.now() - t0 };
        break;
      }
      case "setDate": {
        const f = fieldIn(el);
        if (!f) return { ok: false, ...res, error: "target has no input", ms: Date.now() - t0 };
        setNativeValue(f, step.value);
        press("Enter", f);
        (f as HTMLElement).blur();
        await sleep(150);
        if (f.value !== step.value) return { ok: false, ...res, error: `date not accepted: field shows "${f.value}", expected "${step.value}" (format ${step.format ?? "D MMM YYYY"})`, ms: Date.now() - t0 };
        break;
      }
    }
    return { ok: true, ...res, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 };
  }
}

async function selectOption(trigger: Element, option: string, typed: string | undefined, timeout: number, prefix = false): Promise<string | null> {
  if (trigger instanceof HTMLSelectElement) {
    const opt = Array.from(trigger.options).find((o) => (prefix ? norm(o.textContent).startsWith(option) : norm(o.textContent) === option));
    if (!opt) return `option "${option}" not in the list`;
    setNativeValue(trigger, opt.value);
    return null;
  }
  const field = fieldIn(trigger) ?? trigger;
  realisticClick(field);
  if (typed && (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) {
    await sleep(80);
    setNativeValue(field, typed);
  }
  const end = Date.now() + timeout;
  let opt: Element | null = null;
  while (!(opt = findOption(option, field, prefix)) && Date.now() < end) await sleep(80);
  if (!opt) return `option "${option}" did not appear within ${timeout} ms`;
  realisticClick(opt);
  await sleep(150);
  return null;
}

async function doAssert(step: Extract<Step, { type: "assert" }>, t0: number, timeout: number): Promise<StepOutcome> {
  const end = Date.now() + timeout;
  let last = "";
  for (;;) {
    let ok = false;
    if (step.kind === "url") {
      ok = textMatches(location.href, step.expected ?? "");
      last = `url is ${location.pathname}`;
    } else if (step.target) {
      const r = resolveTarget(step.target, document);
      if (step.kind === "count") {
        const n = matchLocator(step.target.candidates[step.target.active], document).final.length;
        ok = String(n) === step.expected;
        last = `count is ${n}`;
      } else if (step.kind === "hidden") {
        ok = !r.ok || !isVisible(r.el);
        last = "element is visible";
      } else if (r.ok) {
        if (step.kind === "visible") ok = isVisible(r.el);
        if (step.kind === "text") {
          const t = norm((r.el as HTMLElement).innerText);
          ok = textMatches(t, step.expected ?? "");
          last = `text is "${t.slice(0, 60)}"`;
        }
        if (step.kind === "value") {
          const v = fieldIn(r.el)?.value ?? "";
          ok = v === step.expected;
          last = `value is "${v.slice(0, 60)}"`;
        }
        if (!last) last = "element not visible";
      } else last = "element not found";
    }
    if (ok) return { ok: true, ms: Date.now() - t0 };
    if (Date.now() > end) return { ok: false, error: `assert ${step.kind} failed: ${last}`, ms: Date.now() - t0 };
    await sleep(100);
  }
}

/** Upload (P5-9): the extension never touches file contents; the user picks the file. */
async function awaitUpload(spec: TargetSpec, fileName: string, t0: number): Promise<StepOutcome> {
  const { el, res } = await resolveActionable(spec, 10_000, false);
  if (!el) return failNotFound(res, t0, 10_000, spec);
  const input = (el instanceof HTMLInputElement && el.type === "file" ? el : el.querySelector("input[type=file]")) as HTMLInputElement | null;
  if (!input) return { ok: false, ...res, error: "target has no file input", ms: Date.now() - t0 };
  highlight([el.closest("label, [data-testid]") ?? el], `Choose "${fileName}" in this field`);
  const chosen = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 300_000);
    input.addEventListener("change", () => {
      clearTimeout(timer);
      resolve(!!input.files?.length);
    }, { once: true });
  });
  highlight([]);
  return chosen ? { ok: true, ...res, ms: Date.now() - t0 } : { ok: false, ...res, error: `no file chosen for "${fileName}" within 5 minutes`, ms: Date.now() - t0 };
}
