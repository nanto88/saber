// Candidate generation, scoping and scoring (P1-3, P1-10, P1-11). Entry point: generateTarget(el).
import { accessibleName, labelTextOf, roleOf, textOf, elementsWithRole } from "./aria";
import { detect, isRejected, penaltyOf, type ValueKind } from "./detectors";
import { isRendered, matchLocator } from "./match";
import { words } from "./tokens";
import { BASE_SCORE, type Candidate, type EngineOptions, type Locator, type RejectedCandidate, type TargetSpec, type Verdict } from "./types";

const FORM_FIELD = "input, textarea, select";
const MAX_SCOPE_DEPTH = 3;
const MAX_TEXT = 60;
const MAX_NAME = 80;

interface Raw {
  loc: Locator;
  /** values to run through the detectors */
  checks: Array<{ value: string; kind: ValueKind; attr?: string }>;
}

/** Collect raw locators for an element (P1-3). */
function rawCandidates(el: Element): Raw[] {
  const out: Raw[] = [];
  const isField = el.matches(FORM_FIELD);
  const role = roleOf(el);

  const testid = el.getAttribute("data-testid");
  if (testid) out.push({ loc: { strategy: "testid", value: testid }, checks: [{ value: testid, kind: "machine", attr: "data-testid" }] });
  else if (isField && role) {
    // Pixel pattern: data-testid sits on the MpFormControl wrapper, the input is inside.
    let host = el.parentElement;
    for (let i = 0; host && i < 4 && !host.hasAttribute("data-testid"); i++) host = host.parentElement;
    const hostId = host?.getAttribute("data-testid");
    if (host && hostId && elementsWithRole(host, role).length === 1)
      out.push({ loc: { strategy: "testid", value: hostId, inner: role }, checks: [{ value: hostId, kind: "machine", attr: "data-testid" }] });
  }

  const name = accessibleName(el);
  if (role && name && name.length <= MAX_NAME)
    out.push({ loc: { strategy: "role", role, name }, checks: [{ value: name, kind: "human" }] });

  const label = isField ? labelTextOf(el) : "";
  if (label) out.push({ loc: { strategy: "label", value: label }, checks: [{ value: label, kind: "human" }] });

  const placeholder = el.getAttribute("placeholder");
  if (placeholder) out.push({ loc: { strategy: "placeholder", value: placeholder }, checks: [{ value: placeholder, kind: "human" }] });

  for (const attr of ["aria-label", "title"]) {
    const v = el.getAttribute(attr);
    if (v) out.push({ loc: { strategy: "aria", attr, value: v }, checks: [{ value: v, kind: "human" }] });
  }

  const nameAttr = el.getAttribute("name");
  if (nameAttr) out.push({ loc: { strategy: "name", value: nameAttr }, checks: [{ value: nameAttr, kind: "machine", attr: "name" }] });

  if (el.id) out.push({ loc: { strategy: "id", value: el.id }, checks: [{ value: el.id, kind: "machine", attr: "id" }] });

  if (!isField && role !== "textbox") {
    const text = textOf(el);
    if (text && text.length <= MAX_TEXT) out.push({ loc: { strategy: "text", value: text }, checks: [{ value: text, kind: "human" }] });
  }

  out.push({ loc: { strategy: "css", value: cssPath(el) }, checks: [] });
  out.push({ loc: { strategy: "xpath", value: xpathOf(el) }, checks: [] });
  return out;
}

/** Stable-ish ancestor: semantic test-id (no verdicts) or a clean id. */
function anchorAttr(el: Element): string | null {
  const t = el.getAttribute("data-testid");
  if (t && detect({ value: t, kind: "machine", attr: "data-testid", el }).length === 0) return `[data-testid="${t}"]`;
  if (el.id && detect({ value: el.id, kind: "machine", attr: "id", el }).length === 0) return `[id="${el.id}"]`;
  return null;
}

function cssPath(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; cur && cur.tagName !== "BODY" && depth < 8; depth++) {
    if (depth > 0) {
      const a = anchorAttr(cur);
      if (a) {
        parts.unshift(a);
        break;
      }
    }
    const tag = cur.tagName.toLowerCase();
    const parent: Element | null = cur.parentElement;
    const sameTag = parent ? Array.from(parent.children).filter((c) => c.tagName === cur!.tagName) : [];
    parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(cur) + 1})` : tag);
    cur = parent;
  }
  return parts.join(" > ");
}

function xpathOf(el: Element): string {
  const parts: string[] = [];
  for (let cur: Element | null = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
    const tag = cur.tagName.toLowerCase();
    const parent: Element | null = cur.parentElement;
    const same = parent ? Array.from(parent.children).filter((c) => c.tagName === cur!.tagName) : [cur];
    parts.unshift(same.length > 1 ? `${tag}[${same.indexOf(cur) + 1}]` : tag);
  }
  return `/${parts.join("/")}`;
}

// Scope anchors (P1-10): modal dialogs with a name, named landmarks, semantic test-id containers.
const LANDMARKS = new Set(["navigation", "main", "form", "region", "dialog", "alertdialog"]);

function anchorLocator(a: Element, opts: EngineOptions): Locator | null {
  const role = roleOf(a);
  if (role && LANDMARKS.has(role)) {
    if ((role === "dialog" || role === "alertdialog") && a.getAttribute("aria-modal") === "false") return null; // Pixel poppers
    const name = accessibleName(a);
    if (name && !isRejected(detect({ value: name, kind: "human", rules: opts.rules }))) return { strategy: "role", role, name };
  }
  const t = a.getAttribute("data-testid");
  if (t && detect({ value: t, kind: "machine", attr: "data-testid", el: a, rules: opts.rules }).length === 0)
    return { strategy: "testid", value: t };
  return null;
}

/** Finds a scope chain (outermost first) that makes `loc` match only `el`. */
function scopeFor(el: Element, loc: Locator, doc: Document, opts: EngineOptions, depth: number): Locator[] | null {
  const direct = matchLocator(loc, doc, opts).all;
  if (direct.length === 1 && direct[0] === el) return [];
  if (depth === 0) return null;
  for (let a = el.parentElement; a && a !== doc.body; a = a.parentElement) {
    const aLoc = anchorLocator(a, opts);
    if (!aLoc) continue;
    const aChain = scopeFor(a, aLoc, doc, opts, depth - 1);
    if (aChain === null) continue;
    const scoped = { ...loc, scope: [...aChain, aLoc] };
    const hits = matchLocator(scoped, doc, opts).all;
    if (hits.length === 1 && hits[0] === el) return [...aChain, aLoc];
  }
  return null;
}

// A test-id inside a modal dialog whose context words appear nowhere around it (copy-paste reuse).
const GENERIC = new Set(
  "input button btn mp section wrapper container field item list cancel submit ok close save confirm yes no create edit delete add remove".split(" "),
);
function testidContext(el: Element, testid: string): Verdict[] {
  const dlg = el.closest("[role=dialog]:not([aria-modal=false]), [role=alertdialog], dialog");
  if (!dlg) return [];
  const ctx = new Set(words(`${accessibleName(el)} ${accessibleName(dlg)}`));
  const own = words(testid).filter((w) => !GENERIC.has(w) && !/^\d+$/.test(w));
  if (!own.length || own.some((w) => ctx.has(w))) return [];
  return [
    {
      level: "warn",
      detector: "testid-context",
      code: "testid:context-mismatch",
      message: `test-id "${testid}" mentions ${own.map((w) => `"${w}"`).join(", ")}, which appear nowhere in the element or its dialog "${accessibleName(dlg)}"; it may be copied from another component`,
      penalty: 25,
      subject: testid,
    },
  ];
}

/** P1-14: build every candidate for an element, ranked. Used by recording and pick-on-page. */
export function generateTarget(el: Element, opts: EngineOptions = {}): TargetSpec {
  const doc = el.ownerDocument;
  // A recorded element is visible by definition; if a probe says otherwise, do not filter it out.
  const visible = opts.isVisible ?? isRendered;
  const eff: EngineOptions = visible(el) ? { ...opts, isVisible: visible } : { ...opts, isVisible: () => true };

  const candidates: Candidate[] = [];
  const rejected: RejectedCandidate[] = [];
  const seen = new Set<string>();

  for (const raw of rawCandidates(el)) {
    const key = JSON.stringify(raw.loc);
    if (seen.has(key)) continue;
    seen.add(key);

    const verdicts = raw.checks.flatMap((c) => detect({ ...c, el, rules: opts.rules }));
    if (raw.loc.strategy === "testid" && raw.loc.value) verdicts.push(...testidContext(el, raw.loc.value));
    if (isRejected(verdicts)) {
      rejected.push({ ...raw.loc, verdicts: verdicts.filter((v) => v.level === "reject") });
      continue;
    }

    const all = matchLocator(raw.loc, doc, eff).all;
    if (!all.includes(el)) {
      rejected.push({ ...raw.loc, verdicts: [{ level: "reject", detector: "match", code: "no-match", message: "does not find the element (internal check)" }] });
      continue;
    }
    let loc: Locator = raw.loc;
    let matchCount = all.length;
    if (all.length > 1) {
      const chain = scopeFor(el, raw.loc, doc, eff, MAX_SCOPE_DEPTH);
      if (chain && chain.length) {
        loc = { ...raw.loc, scope: chain };
        matchCount = 1;
      } else {
        loc = { ...raw.loc, nth: all.indexOf(el) };
        verdicts.push({
          level: "warn",
          detector: "uniqueness",
          code: "not-unique",
          message: `matches ${all.length} elements; uses position ${all.indexOf(el) + 1}`,
          penalty: 10,
        });
      }
    }
    const baseScore = BASE_SCORE[loc.strategy];
    const score = baseScore - penaltyOf(verdicts) - 5 * (loc.scope?.length ?? 0);
    candidates.push({ ...loc, baseScore, score, verdicts, matchCount });
  }

  candidates.sort((a, b) => b.score - a.score);
  return { active: 0, candidates, rejected };
}
