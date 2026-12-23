// In-page overlay (P3-9, P3-10, P3-11): highlight boxes and pick mode, inside a closed-off shadow
// root with fixed positioning so the page's CSS and layout are untouched (no layout shift).
import { describeLocator, generateTarget } from "../selector";
import { retarget } from "../shared/describe";

export const OVERLAY_HOST_ID = "sr-overlay-host";

let host: HTMLElement | null = null;
let root: ShadowRoot | null = null;

function ensure(): ShadowRoot {
  if (root && host?.isConnected) return root;
  host = document.createElement("div");
  host.id = OVERLAY_HOST_ID;
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:strict;";
  root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    .box{position:fixed;border:2px solid #2f6fde;background:rgba(47,111,222,.08);border-radius:3px;box-sizing:border-box}
    .box.warn{border-color:#c98a00;background:rgba(201,138,0,.08)} .box.bad{border-color:#c4314b;background:rgba(196,49,75,.08)}
    .box.group{border:2px solid #f0b400;background:rgba(255,200,0,.18);box-shadow:0 0 0 2px rgba(255,200,0,.35)}
    .tag.group{background:#f0b400;color:#1c1f24;font-weight:600}
    .tag{position:fixed;font:12px/1.3 ui-monospace,monospace;background:#1c1f24;color:#fff;padding:3px 6px;border-radius:4px;max-width:520px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .banner{position:fixed;top:8px;left:50%;transform:translateX(-50%);font:13px system-ui,sans-serif;background:#1c1f24;color:#fff;padding:8px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.3)}
  </style><div class="layer"></div>`;
  document.documentElement.appendChild(host);
  return root;
}

const layer = () => ensure().querySelector(".layer") as HTMLElement;

export function clearOverlay() {
  if (root) layer().replaceChildren();
}

function box(el: Element, tone: "" | "warn" | "bad" | "group", text?: string, outline = true) {
  const r = el.getBoundingClientRect();
  if (outline) {
    const b = document.createElement("div");
    b.className = `box ${tone}`;
    Object.assign(b.style, { left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
    layer().appendChild(b);
  }
  if (text) {
    const t = document.createElement("div");
    t.className = `tag ${tone === "group" ? "group" : ""}`;
    t.textContent = text;
    Object.assign(t.style, { left: `${Math.max(4, r.left)}px`, top: `${r.top > 26 ? r.top - 24 : r.bottom + 4}px` });
    layer().appendChild(t);
  }
}

/** A group's elements, each with its step label, in yellow (drawn again by the caller on scroll). */
export function highlightGroup(items: Array<{ els: Element[]; label: string }>) {
  clearOverlay();
  for (const it of items) it.els.slice(0, 5).forEach((el, i) => box(el, "group", i === 0 ? it.label : undefined));
}

/**
 * Outlines matched elements in yellow: the one style for a step's target, shared by the run's
 * "Highlight target", the hover/step-card highlight and the step capture's "Highlight element".
 * One match is yellow, several are amber (a warning), and a failed step is red.
 */
export function highlight(els: Element[], label?: string, ms = 0, yellow = false, failed = false) {
  clearOverlay();
  const tone = failed ? "bad" : yellow || els.length === 1 ? "group" : "warn";
  els.slice(0, 20).forEach((el, i) => box(el, tone, i === 0 ? label : undefined));
  if (ms) setTimeout(clearOverlay, ms);
}

const BLUR_ID = "sr-capture-blur";

/**
 * Prepares the page for a step capture: outline the element and/or write the selector next to it,
 * and blur password fields and fields typed from sensitive variables (personal data, T13).
 */
export function annotateForCapture(el: Element | null, o: { highlight: boolean; label?: string; tone?: "" | "bad"; note?: string }) {
  clearOverlay();
  if (!document.getElementById(BLUR_ID)) {
    const st = document.createElement("style");
    st.id = BLUR_ID;
    st.textContent = "input[type=password],[data-sr-sensitive]{filter:blur(6px)!important}";
    (document.head ?? document.documentElement).appendChild(st);
  }
  if (el) {
    el.scrollIntoView?.({ block: "center", inline: "nearest" });
    if (o.highlight) highlight([el], o.label, 0, true, o.tone === "bad");
    else if (o.label) box(el, o.tone === "bad" ? "bad" : "group", o.label, false);
  }
  if (o.note) {
    const n = document.createElement("div");
    n.className = "banner";
    n.textContent = o.note;
    layer().appendChild(n);
  }
}

export function clearCaptureAnnotations() {
  clearOverlay();
  document.getElementById(BLUR_ID)?.remove();
}

let picking: { resolve: (el: Element | null) => void; cleanup: () => void } | null = null;

export function cancelPick() {
  picking?.resolve(null);
}

/** Pick mode: crosshair, banner, hover preview of the best selector; click selects, Esc cancels. */
export function pick(message: string): Promise<Element | null> {
  cancelPick();
  ensure();
  const banner = document.createElement("div");
  banner.className = "banner";
  banner.setAttribute("role", "status");
  banner.textContent = `${message} · Esc to cancel`;
  const prevCursor = document.documentElement.style.cursor;
  document.documentElement.style.cursor = "crosshair";
  let raf = 0;
  let hovered: Element | null = null;

  const targetAt = (ev: MouseEvent): Element | null => {
    const raw = ev.composedPath()[0];
    if (!(raw instanceof Element) || raw.closest(`#${OVERLAY_HOST_ID}`)) return null;
    return raw instanceof HTMLInputElement || raw instanceof HTMLTextAreaElement ? raw : retarget(raw);
  };
  const block = (ev: Event) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  const onMove = (ev: MouseEvent) => {
    const el = targetAt(ev);
    if (!el || el === hovered) return;
    hovered = el;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const spec = generateTarget(el);
      const best = spec.candidates[0];
      layer().replaceChildren(banner);
      box(el, best && best.score >= 80 ? "" : best && best.score >= 50 ? "warn" : "bad", best ? `${describeLocator(best)} · score ${best.score} · ${best.matchCount} match` : "no stable selector");
    });
  };
  const onClick = (ev: MouseEvent) => {
    block(ev);
    const el = targetAt(ev);
    if (el) picking?.resolve(el);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      block(ev);
      picking?.resolve(null);
    }
  };
  const types = ["pointerdown", "mousedown", "pointerup", "mouseup"] as const;
  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("click", onClick, true);
  window.addEventListener("keydown", onKey, true);
  types.forEach((t) => window.addEventListener(t, block, true));
  layer().replaceChildren(banner);

  return new Promise((resolve) => {
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKey, true);
      types.forEach((t) => window.removeEventListener(t, block, true));
      document.documentElement.style.cursor = prevCursor;
      cancelAnimationFrame(raf);
      clearOverlay();
    };
    picking = {
      cleanup,
      resolve: (el) => {
        cleanup();
        picking = null;
        resolve(el);
      },
    };
  });
}
