// Shadow-DOM aware querying (P5-8): open shadow roots are searched like the light DOM.
// Closed shadow roots are not reachable from scripts and are not supported.

// One selector generation runs many queries in the same tick: cache the root list briefly.
const cache = new WeakMap<object, { at: number; roots: Array<Document | Element | ShadowRoot> }>();
const TTL_MS = 50;

/** root plus every open shadow root below it (depth-first). */
export function searchRoots(root: Document | Element | ShadowRoot): Array<Document | Element | ShadowRoot> {
  const hit = cache.get(root);
  const now = Date.now();
  if (hit && now - hit.at < TTL_MS) return hit.roots;
  const out: Array<Document | Element | ShadowRoot> = [root];
  const walk = (r: ParentNode) => {
    for (const el of Array.from(r.querySelectorAll("*"))) {
      const sr = (el as Element).shadowRoot;
      if (sr) {
        out.push(sr);
        walk(sr);
      }
    }
  };
  walk(root);
  cache.set(root, { at: now, roots: out });
  return out;
}

export function deepQueryAll(root: Document | Element | ShadowRoot, selector: string): Element[] {
  const roots = searchRoots(root);
  if (roots.length === 1) return Array.from(root.querySelectorAll(selector));
  return roots.flatMap((r) => Array.from(r.querySelectorAll(selector)));
}

/** Element.contains that also crosses shadow boundaries. */
export function deepContains(outer: Element, inner: Element): boolean {
  for (let n: Node | null = inner; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) if (n === outer) return true;
  return false;
}
