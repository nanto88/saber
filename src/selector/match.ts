// Resolves a Locator (with scope chain and nth) to elements. Shared by generation and resolution.
import { elementsWithRole, labelTextOf, accessibleName, textOf } from "./aria";
import { deepQueryAll } from "./deep";
import type { EngineOptions, Locator } from "./types";

const q = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Default visibility: rendered (no display:none / hidden / visibility:hidden in the ancestor chain). */
export function isRendered(el: Element): boolean {
  const anyEl = el as Element & { checkVisibility?: (o?: object) => boolean };
  if (typeof anyEl.checkVisibility === "function") {
    return anyEl.checkVisibility({ visibilityProperty: true });
  }
  const view = el.ownerDocument.defaultView;
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.hasAttribute("hidden")) return false;
    const cs = view?.getComputedStyle(cur);
    if (cs && (cs.display === "none" || (cur === el && cs.visibility === "hidden"))) return false;
  }
  return true;
}

function deepestOnly(els: Element[]): Element[] {
  const set = new Set(els);
  return els.filter((e) => !Array.from(e.querySelectorAll("*")).some((d) => set.has(d)));
}

/** Raw matches of one locator inside root, before visibility and nth. */
function rawMatches(loc: Locator, root: Document | Element): Element[] {
  const v = loc.value ?? "";
  switch (loc.strategy) {
    case "testid": {
      const hosts = deepQueryAll(root, `[data-testid=${q(v)}]`);
      if (!loc.inner) return hosts;
      return hosts.flatMap((h) => {
        const inner = elementsWithRole(h, loc.inner as string);
        return inner.length ? inner : [];
      });
    }
    case "role":
      return elementsWithRole(root, loc.role ?? "").filter((e) => accessibleName(e) === loc.name);
    case "label":
      return deepQueryAll(root, "input, textarea, select").filter((e) => labelTextOf(e) === v);
    case "placeholder":
      return deepQueryAll(root, `[placeholder=${q(v)}]`);
    case "aria":
      return deepQueryAll(root, `[${loc.attr ?? "aria-label"}=${q(v)}]`);
    case "name":
      return deepQueryAll(root, `[name=${q(v)}]`);
    case "id":
      return deepQueryAll(root, `[id=${q(v)}]`);
    case "text": {
      const pool = deepQueryAll(root, "*").filter(
        (e) => (e.textContent ?? "").includes(v) && textOf(e) === v,
      );
      // Text usually sits in an inner span/div; act on the nearest interactive ancestor (≤3 up).
      const lift = (e: Element) => {
        let cur: Element | null = e;
        for (let i = 0; cur && i <= 3; i++, cur = cur.parentElement) {
          if (cur.matches("button, a[href], label, summary, [role], [data-testid]")) return cur;
        }
        return e;
      };
      return [...new Set(deepestOnly(pool).map(lift))];
    }
    case "css":
      try {
        return deepQueryAll(root, v);
      } catch {
        return [];
      }
    case "xpath": {
      const doc = root.ownerDocument ?? (root as Document);
      try {
        const res = doc.evaluate(v, root, null, 7 /* ORDERED_NODE_SNAPSHOT_TYPE */, null);
        const out: Element[] = [];
        for (let i = 0; i < res.snapshotLength; i++) {
          const n = res.snapshotItem(i);
          if (n && n.nodeType === 1) out.push(n as Element);
        }
        return out;
      } catch {
        return [];
      }
    }
  }
}

export interface MatchResult {
  /** matches after visibility filter, before nth */
  all: Element[];
  /** final matches after nth (0 or 1 when nth is set) */
  final: Element[];
  /** scope that failed to resolve uniquely, if any */
  scopeError?: { index: number; count: number };
}

export function matchLocator(loc: Locator, doc: Document, opts: EngineOptions = {}): MatchResult {
  const visible = opts.isVisible ?? isRendered;
  let root: Document | Element = doc;
  // Each scope step is searched inside the previous one, outermost first.
  for (const [index, s] of (loc.scope ?? []).entries()) {
    const hits: Element[] = rawMatches(s, root).filter(visible);
    const picked: Element[] = s.nth === undefined ? hits : hits[s.nth] ? [hits[s.nth]] : [];
    if (picked.length !== 1) return { all: [], final: [], scopeError: { index, count: picked.length } };
    root = picked[0];
  }
  const all = rawMatches(loc, root).filter(visible);
  const final = loc.nth === undefined ? all : all[loc.nth] ? [all[loc.nth]] : [];
  return { all, final };
}
