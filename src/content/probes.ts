// Phase 0 replay probes: answer "can synthetic DOM events drive Pixel / Vue 2 inputs?"
// These are NOT the Phase 2 executor; they are hard-coded experiments (P0-5..P0-7).
import type { ProbeRequest, ProbeResult } from "../shared/messages";
import { findAppRoot } from "../shared/describe";
import { maskValue } from "../shared/sanitize";

import { isVisible, realisticClick, setNativeValue, sleep } from "./dom-actions";
export { realisticClick, setNativeValue };

function fieldIn(el: Element): HTMLInputElement | HTMLTextAreaElement | null {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el;
  return el.querySelector("input:not([type=hidden]), textarea");
}

async function waitFor<T>(fn: () => T | null, timeoutMs = 3000, stepMs = 50): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(stepMs);
  }
  return null;
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

async function probeFill(testid: string, value: string): Promise<ProbeResult> {
  const host = document.querySelector(`[data-testid="${CSS.escape(testid)}"]`);
  if (!host) return { ok: false, probe: "fill", detail: { testid }, error: "testid not found" };
  const field = fieldIn(host);
  if (!field) return { ok: false, probe: "fill", detail: { testid }, error: "no input/textarea inside" };
  const before = field.value;
  setNativeValue(field, value);
  field.blur();
  await sleep(300); // let Vue re-render; a rejected model update reverts the DOM value
  const after = field.value;
  return {
    ok: after === value,
    probe: "fill",
    detail: {
      testid,
      fieldTag: field.tagName.toLowerCase(),
      before: maskValue(before, field.getAttribute("type")),
      after: maskValue(after, field.getAttribute("type")),
      persistedAfterRerender: after === value,
    },
  };
}

async function probeSelectOption(
  placeholder: string,
  option: string,
  typed?: string,
  index = 0,
): Promise<ProbeResult> {
  const triggers = [
    ...document.querySelectorAll<HTMLInputElement>(`input[placeholder="${CSS.escape(placeholder)}"]`),
  ].filter(isVisible);
  const trigger = triggers[index];
  if (!trigger)
    return {
      ok: false,
      probe: "selectOption",
      detail: { placeholder, found: triggers.length },
      error: "trigger not found",
    };

  realisticClick(trigger);
  if (typed) {
    await sleep(100);
    setNativeValue(trigger, typed);
  }

  // Search the WHOLE document: Pixel renders the list in a portal (hazard H6).
  const triggerRoot = trigger.closest("[data-testid]") ?? trigger.parentElement ?? trigger;
  const match = await waitFor(() => {
    const cands = [
      ...document.querySelectorAll("[role=option], [role=menuitem], [role=dropdownitem], [role=button], button, li"),
    ].filter((el) => norm((el as HTMLElement).innerText) === option && isVisible(el));
    // Smallest element wins (the actual item, not its wrapper).
    cands.sort((a, b) => a.querySelectorAll("*").length - b.querySelectorAll("*").length);
    return cands[0] ?? null;
  });
  if (!match)
    return {
      ok: false,
      probe: "selectOption",
      detail: { placeholder, option, triggersFound: triggers.length },
      error: "option not visible within 3s",
    };

  const inTriggerSubtree = triggerRoot.contains(match);
  const app = findAppRoot(document);
  const outsideAppRoot = app ? !app.contains(match) : null;
  const optionTag = match.tagName.toLowerCase();
  const optionRole = match.getAttribute("role");
  realisticClick(match);
  await sleep(300);
  return {
    ok: norm(trigger.value) !== "" && norm(trigger.value).includes(option),
    probe: "selectOption",
    detail: {
      placeholder,
      triggerIndex: index,
      triggersFound: triggers.length,
      triggerId: trigger.id || null,
      optionTag,
      optionRole,
      optionInTriggerSubtree: inTriggerSubtree,
      optionOutsideAppRoot: outsideAppRoot,
      triggerValueAfter: trigger.value,
    },
  };
}

async function probeDate(testid: string, value?: string): Promise<ProbeResult> {
  const host = document.querySelector(`[data-testid="${CSS.escape(testid)}"]`);
  if (!host) return { ok: false, probe: "date", detail: { testid }, error: "testid not found" };
  const field = fieldIn(host);
  if (!field) return { ok: false, probe: "date", detail: { testid }, error: "no input inside" };
  const detail: Record<string, unknown> = {
    testid,
    hostTag: host.tagName.toLowerCase(),
    inputType: field.getAttribute("type"),
    readOnly: field.readOnly,
    disabled: field.disabled,
    placeholder: field.getAttribute("placeholder"),
    inputId: field.id || null,
    valueBefore: field.value,
  };
  if (!value) return { ok: true, probe: "date", detail };

  setNativeValue(field, value);
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  field.blur();
  await sleep(400);
  detail.valueAfterTyping = field.value;
  detail.typingAccepted = field.value === value;

  // Does clicking open a calendar we could drive instead?
  realisticClick(field);
  await sleep(300);
  const popup = [...document.querySelectorAll("[role=dialog], [class*=calendar], [class*=date-picker], table")]
    .filter(isVisible)
    .map((el) => ({ tag: el.tagName.toLowerCase(), cls: (el.getAttribute("class") ?? "").slice(0, 80) }));
  detail.popupsAfterClick = popup.slice(0, 5);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  return { ok: Boolean(detail.typingAccepted), probe: "date", detail };
}

export async function runProbe(req: ProbeRequest): Promise<ProbeResult> {
  try {
    switch (req.probe) {
      case "fill":
        return await probeFill(req.testid, req.value);
      case "selectOption":
        return await probeSelectOption(req.placeholder, req.option, req.typed, req.index);
      case "date":
        return await probeDate(req.testid, req.value);
    }
  } catch (e) {
    return { ok: false, probe: req.probe, detail: {}, error: e instanceof Error ? e.message : String(e) };
  }
}
