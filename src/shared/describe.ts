import type { ElementSummary } from "./messages";
import { maskText, truncate } from "./sanitize";

const INTERACTIVE =
  "button, a[href], input, textarea, select, label, [role], [data-testid], [contenteditable='true']";

/** Move a raw event target (e.g. an <svg> inside a button) to the meaningful element. */
export function retarget(raw: Element): Element {
  // Form fields are already meaningful.
  if (raw.matches("input, textarea, select")) return raw;
  const hit = raw.closest(INTERACTIVE);
  return hit ?? raw;
}

function visibleText(el: Element): string {
  const text = (el as HTMLElement).innerText ?? el.textContent ?? "";
  return truncate(maskText(text.replace(/\s+/g, " ").trim()), 60);
}

function ancestorTestIds(el: Element): string[] {
  const out: string[] = [];
  let cur = el.parentElement;
  while (cur && out.length < 5) {
    const id = cur.getAttribute("data-testid");
    if (id) out.push(id);
    cur = cur.parentElement;
  }
  return out;
}

function dialogLabel(el: Element): string | null {
  // Pixel poppers (autocomplete/popover lists) are role=dialog aria-modal=false: not real dialogs.
  const dlg = el.closest(
    "[role='dialog']:not([aria-modal='false']), [role='alertdialog'], dialog",
  );
  if (!dlg) return null;
  const label = dlg.getAttribute("aria-label");
  if (label) return label;
  const by = dlg.getAttribute("aria-labelledby");
  if (by) {
    const ref = el.ownerDocument.getElementById(by);
    if (ref?.textContent) return ref.textContent.trim();
  }
  return "<unlabelled dialog>";
}

/** The SPA mount node. Portals/teleports render outside it (hazard H6). */
export const APP_ROOT_SELECTORS = "#__pixel-app, #app, #root, #__next";

export function findAppRoot(doc: Document): Element | null {
  const named = doc.querySelector(APP_ROOT_SELECTORS);
  if (named) return named;
  // Vue 2 `$mount('#x')` REPLACES the mount node, so the id disappears.
  // Fall back to the body child with the largest subtree (the app, not a portal).
  let best: Element | null = null;
  let bestSize = -1;
  for (const child of Array.from(doc.body?.children ?? [])) {
    if (child.tagName === "SCRIPT") continue;
    const size = child.getElementsByTagName("*").length;
    if (size > bestSize) {
      best = child;
      bestSize = size;
    }
  }
  return best;
}

export function describeElement(el: Element): ElementSummary {
  const root = findAppRoot(el.ownerDocument);
  const attr = (n: string) => el.getAttribute(n);
  return {
    tag: el.tagName.toLowerCase(),
    role: attr("role"),
    id: el.id || null,
    testid: attr("data-testid"),
    name: attr("name"),
    placeholder: attr("placeholder"),
    ariaLabel: attr("aria-label"),
    type: attr("type"),
    text: visibleText(el),
    ancestorTestIds: ancestorTestIds(el),
    outsideAppRoot: root ? !root.contains(el) : false,
    dialog: dialogLabel(el),
    html: truncate(maskText(el.outerHTML.replace(/\s+/g, " ")), 200),
  };
}
