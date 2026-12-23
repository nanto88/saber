// Synthetic input that Pixel / Vue 2 accept (ADR-002): native value setter + input/change,
// pointer+mouse click sequence at the element centre.

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function isVisible(el: Element): boolean {
  const anyEl = el as Element & { checkVisibility?: (o?: object) => boolean };
  if (typeof anyEl.checkVisibility === "function" && !anyEl.checkVisibility({ visibilityProperty: true, opacityProperty: false })) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

export function fieldIn(el: Element): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el;
  return el.querySelector("input:not([type=hidden]), textarea, select");
}

export function setNativeValue(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = Object.getPrototypeOf(field) as object;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  field.focus();
  if (setter) setter.call(field, value);
  else field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function center(el: Element) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

export function realisticClick(el: Element, detail = 1) {
  (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "center" });
  const { x, y } = center(el);
  const opts = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, detail };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...opts, pointerType: "mouse" }));
  el.dispatchEvent(new MouseEvent("mousedown", opts));
  if (el instanceof HTMLElement) el.focus({ preventScroll: true });
  el.dispatchEvent(new PointerEvent("pointerup", { ...opts, pointerType: "mouse" }));
  el.dispatchEvent(new MouseEvent("mouseup", opts));
  el.dispatchEvent(new MouseEvent("click", opts));
}

export function doubleClick(el: Element) {
  realisticClick(el, 1);
  realisticClick(el, 2);
  const { x, y } = center(el);
  el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, detail: 2 }));
}

export function hover(el: Element) {
  (el as HTMLElement).scrollIntoView?.({ block: "center" });
  const { x, y } = center(el);
  const o = { bubbles: true, composed: true, clientX: x, clientY: y };
  el.dispatchEvent(new PointerEvent("pointerover", { ...o, pointerType: "mouse" }));
  el.dispatchEvent(new MouseEvent("mouseover", o));
  el.dispatchEvent(new PointerEvent("pointerenter", { ...o, bubbles: false, pointerType: "mouse" }));
  el.dispatchEvent(new MouseEvent("mouseenter", { ...o, bubbles: false }));
  el.dispatchEvent(new PointerEvent("pointermove", { ...o, pointerType: "mouse" }));
  el.dispatchEvent(new MouseEvent("mousemove", o));
}

export function press(key: string, el: Element = document.activeElement ?? document.body) {
  const o = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true };
  el.dispatchEvent(new KeyboardEvent("keydown", o));
  el.dispatchEvent(new KeyboardEvent("keyup", o));
}

/** Key-by-key typing for fields that react to each keystroke (autocomplete search). */
export async function typeText(field: HTMLInputElement | HTMLTextAreaElement, text: string, delayMs = 20) {
  field.focus();
  for (const ch of text) {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
    setNativeValueQuiet(field, field.value + ch);
    field.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" }));
    field.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
    await sleep(delayMs);
  }
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function setNativeValueQuiet(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, "value")?.set;
  if (setter) setter.call(field, value);
  else field.value = value;
}

export const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** Option-like elements anywhere in the page (portals included, H6), visible, exact text. */
export function findOption(text: string, exclude?: Element, prefix = false): Element | null {
  const cands = Array.from(
    document.querySelectorAll("[role=option], [role=menuitem], [role=dropdownitem], [role=treeitem], li, button, [role=button]"),
  ).filter((el) => {
    const t = norm((el as HTMLElement).innerText ?? el.textContent);
    return (prefix ? t.startsWith(text) : t === text) && isVisible(el) && !(exclude && exclude.contains(el));
  });
  cands.sort((a, b) => a.querySelectorAll("*").length - b.querySelectorAll("*").length);
  return cands[0] ?? null;
}

/** Is this element an option inside a list / popper (used by the recorder to coalesce selectOption)? */
export function isOptionLike(el: Element): boolean {
  if (el.matches("[role=option], [role=menuitem], [role=dropdownitem], [role=treeitem], option")) return true;
  return !!el.closest("[role=listbox], [role=menu], [data-pixel-component=MpPopper], [data-pixel-component=MpPopoverList]") && el.matches("button, li, [role=button]");
}
