// Recorder (P2-1..P2-6): trusted DOM events -> coalesced flow steps with ranked targets.
import type { Step, VariableDef } from "../flow/types";
import { newId } from "../flow/types";
import { accessibleName, generateTarget, type TargetSpec } from "../selector";
import { retarget } from "../shared/describe";
import { scrubTarget } from "../flow/io";
import { hasPii, maskText, stripPii } from "../shared/sanitize";
import { fieldIn, isOptionLike, norm } from "./dom-actions";
import { completedSince, mutations } from "./net-tracker";
import { OVERLAY_HOST_ID } from "./overlay";
import { engineOptions } from "./rules";
import { fieldVarName } from "../flow/var-name";

export interface RecordedStep {
  step: Step;
  mode: "append" | "replaceLast";
  newVariables?: Record<string, VariableDef>;
  /**
   * What was typed into a password / personal-data field, for its variable. The background keeps it
   * encrypted, and only if the person confirms when the recording stops.
   */
  typed?: Record<string, string>;
}

type Send = (r: RecordedStep) => void;

let enabled = false;
let send: Send = () => undefined;
let last: { step: Step; el: Element | null; t: number } | null = null;
/** network ops completed after this time belong to the next waitForNetwork */
let opsCursor = 0;
let lastClick: { el: Element; t: number } | null = null;
const isTop = window.top === window;
const targetOf = (s: Step): TargetSpec => (s as unknown as { target: TargetSpec }).target;

const DESTRUCTIVE = /\b(submit|create|save|void|delete|remove|send|pay|confirm|approve)\b/i;

export function setRecording(on: boolean) {
  if (!on && enabled) {
    // Flush network ops that finished after the last action (e.g. the create mutation).
    const ops = [...new Set(completedSince(opsCursor))];
    if (ops.length && last) send({ step: waitStep(ops), mode: "append" });
  }
  enabled = on;
  if (on) {
    last = null;
    // The first step of this document waits for the ops that loaded it.
    opsCursor = performance.timeOrigin;
  }
}

function waitStep(ops: string[]): Step {
  const required = ops.filter((o) => mutations.has(o));
  return { id: newId(), type: "waitForNetwork", ops, ...(required.length ? { required } : {}) };
}

const frame = () => (isTop ? {} : { frame: { url: `${location.origin}${location.pathname}` } });

function emit(step: Step, el: Element | null, mode: "append" | "replaceLast" = "append", newVariables?: Record<string, VariableDef>, typed?: Record<string, string>) {
  const now = Date.now();
  if (mode === "append") {
    const ops = [...new Set(completedSince(opsCursor))];
    if (ops.length) send({ step: waitStep(ops), mode: "append" });
  }
  opsCursor = now;
  const t = (step as { target?: TargetSpec }).target;
  const clean = t ? ({ ...step, target: scrubTarget(t) } as Step) : step;
  send({ step: { ...clean, ...frame() } as Step, mode, newVariables, ...(typed ? { typed } : {}) });
  last = { step, el, t: now };
}

const isTextField = (el: Element | null): el is HTMLInputElement | HTMLTextAreaElement =>
  !!el && (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "reset", "file", "hidden", "image", "range", "color"].includes(el.type)));

const isDateField = (el: Element | null) =>
  isTextField(el) && (/date|tanggal/i.test(el.getAttribute("placeholder") ?? "") || !!el.closest("[data-testid*='date']") || el.type === "date");

function onClick(ev: MouseEvent) {
  if (!enabled || !ev.isTrusted) return;
  const raw = ev.composedPath()[0];
  if (!(raw instanceof Element) || raw.closest(`#${OVERLAY_HOST_ID}`)) return;
  // A click on a <label> is followed by a browser-generated click on its control: record that one.
  if (raw instanceof HTMLLabelElement && raw.control) return;
  if (raw.closest("label")?.querySelector("input[type=checkbox], input[type=radio]") && !(raw instanceof HTMLInputElement)) return;
  const el = raw instanceof HTMLInputElement || raw instanceof HTMLTextAreaElement ? raw : retarget(raw);
  const now = Date.now();
  // Second click of a double click: wait for the dblclick event instead.
  if (lastClick && lastClick.el === el && now - lastClick.t < 400 && ev.detail >= 2) return;
  lastClick = { el, t: now };

  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    emit({ id: newId(), type: "check", target: generateTarget(el, engineOptions()), checked: el.checked }, el);
    return;
  }

  // Portal / list option after clicking (or typing into) a trigger field -> selectOption (H6).
  if (isOptionLike(el) && last?.el && isTextField(last.el) && (last.step.type === "click" || last.step.type === "fill") && now - last.t < 15_000) {
    const text = norm((el as HTMLElement).innerText ?? el.textContent);
    if (text) {
      const typed = last.step.type === "fill" ? last.step.value : undefined;
      // Page text can carry personal data (e.g. "Name <e-mail>"): drop the pattern matches and
      // match the rest by prefix; if nothing is left, the option becomes a sensitive variable.
      let option = text;
      let optionMatch: "prefix" | undefined;
      let newVariables: Record<string, VariableDef> | undefined;
      let typedValue: Record<string, string> | undefined;
      if (hasPii(text)) {
        const rest = stripPii(text);
        if (rest) [option, optionMatch] = [rest, "prefix"];
        else {
          const name = fieldVarName(describe(last.el), "personalData", text);
          option = `{{${name}}}`;
          newVariables = { [name]: { type: "string", sensitive: true, required: true } };
          typedValue = { [name]: text };
        }
      }
      emit({ id: last.step.id, type: "selectOption", target: last.step.target, option, ...(optionMatch ? { optionMatch } : {}), ...(typed ? { typed } : {}) }, last.el, "replaceLast", newVariables, typedValue);
      return;
    }
  }

  // Calendar cell after clicking a date field -> setDate with the resulting value (ADR-003).
  if (last?.el && isDateField(last.el) && el !== last.el && (last.step.type === "click" || last.step.type === "setDate")) {
    const input = last.el as HTMLInputElement;
    const prev = last;
    setTimeout(() => {
      if (input.value && last === prev) emit({ id: prev.step.id, type: "setDate", target: targetOf(prev.step), value: input.value }, input, "replaceLast");
    }, 80);
    return;
  }

  const target = generateTarget(el, engineOptions());
  const name = accessibleName(el);
  if (!isTextField(el) && DESTRUCTIVE.test(name)) {
    emit({ id: newId(), type: "checkpoint", message: `The next step clicks "${maskText(name)}". Continue?` }, null);
  }
  emit({ id: newId(), type: "click", target }, el);
}

function onDblClick(ev: MouseEvent) {
  if (!enabled || !ev.isTrusted) return;
  const raw = ev.composedPath()[0];
  if (!(raw instanceof Element)) return;
  const el = retarget(raw);
  if (last?.el === el && last.step.type === "click") emit({ ...last.step, type: "dblclick" } as Step, el, "replaceLast");
}

/** What describes a field, best first: label / aria name, name, id, placeholder, autocomplete. */
function describe(el: Element): Array<string | null> {
  return [accessibleName(el), el.getAttribute("name"), el.id, el.getAttribute("placeholder"), el.getAttribute("autocomplete")];
}

/**
 * A password or personal-data value never goes into the step: the step gets a sensitive variable
 * named after the field ({{email}}, {{password}}), and the typed value travels beside it.
 * (The background renames it if the flow already uses that name for another field.)
 */
function valueFor(el: HTMLInputElement | HTMLTextAreaElement): { value: string; newVariables?: Record<string, VariableDef>; typed?: Record<string, string> } {
  const raw = el.value;
  const password = el instanceof HTMLInputElement && el.type === "password";
  if (!password && maskText(raw) === raw) return { value: raw };
  const name = fieldVarName(describe(el), password ? "password" : "personalData", raw);
  return { value: `{{${name}}}`, newVariables: { [name]: { type: "string", sensitive: true, required: true } }, typed: { [name]: raw } };
}

function onInput(ev: Event) {
  if (!enabled || !ev.isTrusted) return;
  const raw = ev.composedPath()[0];
  if (!(raw instanceof Element)) return;
  const el = fieldIn(raw);
  if (!el) return;
  if (el instanceof HTMLSelectElement) {
    if (ev.type !== "change") return;
    const option = norm(el.selectedOptions[0]?.textContent);
    const same = last?.el === el && last.step.type === "selectOption";
    emit({ id: same ? last!.step.id : newId(), type: "selectOption", target: same ? targetOf(last!.step) : generateTarget(el, engineOptions()), option }, el, same ? "replaceLast" : "append");
    return;
  }
  if (!isTextField(el)) return;
  const sameField = last?.el === el && ["fill", "click", "setDate"].includes(last.step.type);
  const target = sameField ? targetOf(last!.step) : generateTarget(el, engineOptions());
  const id = sameField ? last!.step.id : newId();
  const mode = sameField ? "replaceLast" : "append";
  if (isDateField(el)) {
    emit({ id, type: "setDate", target, value: el.value }, el, mode);
    return;
  }
  const { value, newVariables, typed } = valueFor(el);
  emit({ id, type: "fill", target, value }, el, mode, newVariables, typed);
}

function onKeydown(ev: KeyboardEvent) {
  if (!enabled || !ev.isTrusted || (ev.key !== "Enter" && ev.key !== "Escape")) return;
  const raw = ev.composedPath()[0];
  if (raw instanceof Element && raw.closest(`#${OVERLAY_HOST_ID}`)) return;
  emit({ id: newId(), type: "press", key: ev.key }, null);
}

export function startRecorder(sendStep: Send) {
  send = sendStep;
  window.addEventListener("click", onClick, true);
  window.addEventListener("dblclick", onDblClick, true);
  window.addEventListener("input", onInput, true);
  window.addEventListener("change", onInput, true);
  window.addEventListener("keydown", onKeydown, true);
}
