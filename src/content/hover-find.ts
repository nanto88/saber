// Find step on hover: while the panel shows a flow, hovering a page element that a step uses
// outlines it (like Pick on page) and tells the panel which steps use it, so it can scroll there.
// Each step's ACTIVE selector is resolved once per DOM change (throttled), never on every mouse move.
import { matchLocator } from "../selector";
import type { HoverTarget } from "../shared/protocol";
import { OVERLAY_HOST_ID, clearOverlay, highlight } from "./overlay";

const REMAP_MS = 300;
const TELL_PANEL_MS = 300;

let targets: HoverTarget[] = [];
let map = new Map<Element, HoverTarget[]>();
let observer: MutationObserver | null = null;
let remapTimer: ReturnType<typeof setTimeout> | null = null;
let tellTimer: ReturnType<typeof setTimeout> | null = null;
let shown: Element | null = null;
let told = "";

const isTop = () => window.top === window;
const here = () => `${location.origin}${location.pathname}`;

/** Steps for this frame: the top page takes steps without a frame, a child frame those recorded in it. */
const mine = (t: HoverTarget) => (t.frameUrl ? !isTop() && t.frameUrl === here() : isTop());

function remap() {
  remapTimer = null;
  const next = new Map<Element, HoverTarget[]>();
  for (const t of targets) {
    const loc = t.target.candidates[t.target.active];
    if (!loc) continue;
    let els: Element[] = [];
    try {
      els = matchLocator(loc, document).final;
    } catch {
      continue; // a selector that cannot run here (for example an unfilled {{variable}})
    }
    for (const el of els.slice(0, 20)) next.set(el, [...(next.get(el) ?? []), t]);
  }
  map = next;
}

const scheduleRemap = () => {
  if (!remapTimer) remapTimer = setTimeout(remap, REMAP_MS);
};

function hide() {
  if (!shown) return;
  shown = null;
  clearOverlay();
}

function labelFor(hits: HoverTarget[]) {
  if (hits.length === 1) return hits[0].label;
  return `Steps ${hits.map((h) => h.index).join(", ")} · ${hits[0].label.replace(/^.*?Step \d+ · /, "")}`;
}

function onMove(ev: MouseEvent) {
  // composedPath() climbs out of shadow roots too, so a hover inside a component finds its host.
  let el: Element | null = null;
  let hits: HoverTarget[] | undefined;
  for (const node of ev.composedPath()) {
    if (!(node instanceof Element)) continue;
    if (node.id === OVERLAY_HOST_ID) return;
    const h = map.get(node);
    if (h) {
      el = node;
      hits = h;
      break;
    }
  }
  if (!el || !hits) {
    hide();
    return;
  }
  if (el === shown) return;
  shown = el;
  highlight([el], labelFor(hits), 0, true);
  const ids = hits.map((h) => h.stepId);
  if (tellTimer) clearTimeout(tellTimer);
  // Tell the panel only after the pointer rests a moment, so sweeping across the page does not make the list jump.
  tellTimer = setTimeout(() => {
    tellTimer = null;
    if (shown !== el) return;
    const key = ids.join(",");
    if (key === told) return;
    told = key;
    void chrome.runtime.sendMessage({ type: "hover:step", stepIds: ids }).catch(() => undefined);
  }, TELL_PANEL_MS);
}

const onLeave = (ev: MouseEvent) => {
  if (!ev.relatedTarget) {
    hide();
    told = "";
  }
};

/** Turn hover-find on with the flow's targets, or off with null. */
export function setHoverFind(next: HoverTarget[] | null) {
  targets = (next ?? []).filter(mine);
  if (!targets.length) {
    observer?.disconnect();
    observer = null;
    window.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("mouseout", onLeave, true);
    map = new Map();
    hide();
    told = "";
    return;
  }
  remap();
  if (!observer) {
    // Our own overlay host changes on every hover: only page changes re-resolve the selectors.
    observer = new MutationObserver((records) => {
      if (records.some((r) => !(r.target instanceof Element && r.target.closest(`#${OVERLAY_HOST_ID}`)) && !(r.target === document.documentElement && [...r.addedNodes, ...r.removedNodes].every((n) => n instanceof Element && n.id === OVERLAY_HOST_ID)))) scheduleRemap();
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    window.addEventListener("mousemove", onMove, { capture: true, passive: true });
    document.addEventListener("mouseout", onLeave, true);
  }
}

/** Pick on page and step captures draw on the same overlay: hover-find stays quiet meanwhile. */
export function pauseHoverFind(paused: boolean) {
  if (paused) {
    window.removeEventListener("mousemove", onMove, true);
    shown = null;
  } else if (targets.length) {
    window.addEventListener("mousemove", onMove, { capture: true, passive: true });
  }
}
