// Random / unstable value detectors (P1-4..P1-9). Pure functions; each verdict carries a stable
// code and a human message for the "Why?" panel (Phase 3).
import { isWord } from "../dictionary";
import { isMixedCase, isNumeric, segments, shannonEntropy, vowelRatio } from "../tokens";
import type { DetectorRules, Verdict } from "../types";
import { COMPILED } from "./patterns";

/**
 * machine: id / data-testid / name attribute — authored or generated identifiers.
 * human: accessible name, label, placeholder, aria-label, visible text — words for people.
 */
export type ValueKind = "machine" | "human";

export interface DetectContext {
  value: string;
  kind: ValueKind;
  /** attribute the value came from; enables the sibling / family detector */
  attr?: string;
  el?: Element;
  rules?: DetectorRules;
}

const reject = (detector: string, code: string, message: string, subject: string): Verdict => ({
  level: "reject",
  detector,
  code,
  message,
  subject,
});
const warn = (detector: string, code: string, message: string, penalty: number, subject: string): Verdict => ({
  level: "warn",
  detector,
  code,
  message,
  penalty,
  subject,
});

// P1-4 ---------------------------------------------------------------------------------------
export function knownPatterns(v: string, disabled: string[] = []): Verdict[] {
  const hit = COMPILED.find((p) => !disabled.includes(p.id) && p.re.test(v));
  return hit
    ? [reject("known-patterns", "random:pattern", `"${v}" matches the ${hit.family} generated-id pattern "${hit.id}" (${hit.source})`, v)]
    : [];
}

// P1-5: Pixel useId and bare short tokens -----------------------------------------------------
const PIXEL_USEID_PREFIX = /^(checkbox|checkbox-group|popover-id|datepicker-id|modal|tooltip)-([A-Za-z]{3,4})(-[\w-]+)?$/;
const PIXEL_CONTROL = /^([A-Za-z]{3,4})(-(input|control-label|help-text|error-message|label|content|trigger|header|body|footer|list-item-\d+))+$/;

export function pixelUseId(v: string): Verdict[] {
  const m = PIXEL_USEID_PREFIX.exec(v);
  if (m && !isWord(m[2]))
    return [reject("short-token", "random:pixel-useid", `"${m[2]}" in "${v}" is a random Pixel useId() token`, v)];
  // Pixel derives aria-label / help ids from the control id: "<controlId>-control-label".
  // Such a "name" is a machine id, never a human label, and changes with the id.
  if (/-(control-label|help-text)$/.test(v))
    return [reject("short-token", "derived:control-id", `"${v}" is derived from a generated control id, not a human label`, v)];
  const c = PIXEL_CONTROL.exec(v);
  if (c && !isWord(c[1]))
    return [reject("short-token", "random:pixel-control", `"${c[1]}" in "${v}" is a random Pixel form-control id`, v)];
  return [];
}

// camelCase made of words ("subId", "rowId") is fine; "Qpl", "fCF", "mhZA" are not.
const camelWords = (s: string) => {
  const parts = s.split(/(?<=[a-z])(?=[A-Z])/);
  return parts.length > 1 && parts.every(isWord);
};

export function shortToken(v: string, attr?: string): Verdict[] {
  // data-testid values are authored by developers (e.g. "dpp" = Dasar Pengenaan Pajak); Pixel's
  // random tokens only appear in generated id / aria attributes. Do not judge bare test-ids.
  if (attr !== "data-testid" && /^[A-Za-z]{3,5}$/.test(v) && !isWord(v) && !camelWords(v))
    return [reject("short-token", "random:short-token", `"${v}" is a short token that is not a word (Pixel controlId pattern)`, v)];
  // A mixed-case short segment inside a longer value ("Qpl-list-item-0", "popper-mhZA")
  const seg = segments(v).find(
    (s) => /^[A-Za-z]{3,5}$/.test(s) && isMixedCase(s) && !isWord(s) && !camelWords(s),
  );
  if (seg) return [reject("short-token", "random:mixed-case-token", `segment "${seg}" in "${v}" looks random (mixed case, not a word)`, v)];
  return [];
}

// P1-6 ---------------------------------------------------------------------------------------
export function entropy(v: string): Verdict[] {
  for (const seg of segments(v)) {
    if (seg.length < 7 || isWord(seg) || isNumeric(seg)) continue;
    const hasDigit = /\d/.test(seg);
    const hasLetter = /[a-z]/i.test(seg);
    const h = shannonEntropy(seg);
    const digitGroups = seg.match(/\d+/g)?.length ?? 0;
    if (hasDigit && hasLetter && digitGroups >= 2 && h >= 2.5)
      return [reject("entropy", "random:hash-like", `segment "${seg}" mixes letters and digits like a hash (entropy ${h.toFixed(2)})`, v)];
    if (!hasDigit && vowelRatio(seg) < 0.15 && h >= 2.8)
      return [reject("entropy", "random:entropy", `segment "${seg}" has no word structure (entropy ${h.toFixed(2)}, few vowels)`, v)];
  }
  return [];
}

// P1-7, P1-8, P1-9: numbers, ordinals, families --------------------------------------------------
function family(v: string, attr: string, el: Element): string[][] {
  const mine = segments(v);
  const out: string[][] = [];
  for (const other of Array.from(el.ownerDocument.querySelectorAll(`[${attr}]`))) {
    if (other === el) continue;
    const ov = other.getAttribute(attr) ?? "";
    const os = segments(ov);
    if (os.length !== mine.length || ov === v) continue;
    // same shape: every non-numeric segment equal, differences only in numeric segments
    const sameShape = mine.every((s, i) => (isNumeric(s) && isNumeric(os[i])) || s === os[i]);
    if (sameShape) out.push(os);
  }
  return out;
}

const contiguous = (nums: number[]) => {
  const u = [...new Set(nums)].sort((a, b) => a - b);
  return u.length > 1 && (u[0] === 0 || u[0] === 1) && u.every((n, i) => i === 0 || n === u[i - 1] + 1);
};

export function numbers(v: string, attr?: string, el?: Element): Verdict[] {
  const segs = segments(v);
  const numericIdx = segs.map((s, i) => (isNumeric(s) ? i : -1)).filter((i) => i >= 0);
  if (!numericIdx.length) return [];
  const out: Verdict[] = [];
  // Two numbers side by side anywhere ("…-0-1-list-item-1"): index + runtime counter (H2).
  const adjacent = numericIdx.some((i) => numericIdx.includes(i + 1));
  const counterWarn = () =>
    warn("number-run", "counter", `"${v}" has two numbers side by side; one is likely a runtime counter (H2)`, 40, v);

  const fam = attr && el ? family(v, attr, el) : [];
  if (fam.length) {
    const varying = numericIdx.filter((i) => fam.some((f) => f[i] !== segs[i]));
    if (varying.length >= 2) {
      // e.g. app-autocomplete-0-2 / 1-3 / 2-4: index and a session counter move together (H2)
      return [reject("sibling-diff", "dynamic:counter", `"${v}": ${varying.length} numeric segments vary across ${fam.length + 1} similar elements, so one is a runtime counter`, v)];
    }
    if (varying.length === 1) {
      const i = varying[0];
      const nums = [segs[i], ...fam.map((f) => f[i])].map(Number);
      out.push(
        contiguous(nums)
          ? warn("sibling-diff", "ordinal", `"${v}" is position ${segs[i]} in a numbered list; it changes when items are added or reordered`, 50, v)
          : warn("sibling-diff", "data-bound", `"${v}" contains a record id (${segs[i]}); ids differ between environments. Prefer text or a variable`, 40, v),
      );
      if (adjacent) out.push(counterWarn());
      return out;
    }
  }

  // No varying family on the page: judge from the shape of the value alone.
  if (adjacent) return [counterWarn()];
  const trailing = isNumeric(segs[segs.length - 1]);
  const longest = Math.max(...numericIdx.map((i) => segs[i].length));
  if (longest >= 3)
    return [warn("number-run", "data-bound", `"${v}" contains a ${longest}-digit number, likely a record id`, 40, v)];
  if (trailing)
    return [warn("number-run", "ordinal", `"${v}" ends in a position number; it changes when items are added or reordered`, 50, v)];
  return [warn("number-run", "data-bound", `"${v}" contains a number that may be a record id`, 30, v)];
}

// Human text: data-bound values ("123123 - PT. Example") ---------------------------------------
export function humanText(v: string): Verdict[] {
  const run = v.match(/\d{3,}/);
  return run
    ? [warn("number-run", "text:data-bound", `text "${v}" contains "${run[0]}", which looks like record data; it may differ per environment`, 30, v)]
    : [];
}

// User and learned rules ------------------------------------------------------------------------
export function userRules(v: string, rules?: DetectorRules): { allow: boolean; verdicts: Verdict[] } {
  if (!rules) return { allow: false, verdicts: [] };
  if (rules.allow?.some((r) => r.test(v))) return { allow: true, verdicts: [] };
  if (rules.deny?.some((r) => r.test(v)))
    return { allow: false, verdicts: [reject("user-rules", "user:deny", `"${v}" matches a deny rule for this site`, v)] };
  if (rules.learnedDynamic?.includes(v))
    return { allow: false, verdicts: [reject("user-rules", "learned:dynamic", `"${v}" changed between page loads (stability probe)`, v)] };
  return { allow: false, verdicts: [] };
}

/** Runs every applicable detector. Order: user rules → cheap patterns → structure → family. */
export function detect(ctx: DetectContext): Verdict[] {
  const v = ctx.value.trim();
  if (!v) return [];
  const user = userRules(v, ctx.rules);
  if (user.allow) return [{ level: "ok", detector: "user-rules", code: "user:allow", message: `"${v}" is allowed by a site rule`, subject: v }];
  if (user.verdicts.length) return user.verdicts;

  // A "human" value shaped like an identifier (no spaces, kebab/snake with digits) is judged as one.
  const kind: ValueKind =
    ctx.kind === "human" && /^[a-z0-9]+([-_][a-z0-9]+)+$/i.test(v) && /\d/.test(v) ? "machine" : ctx.kind;
  const disabled = ctx.rules?.disabledPatterns ?? [];
  const rejects = [...knownPatterns(v, disabled), ...(disabled.includes("pixel-useid") ? [] : pixelUseId(v))];
  if (kind === "machine") rejects.push(...shortToken(v, ctx.attr), ...entropy(v));
  if (rejects.length) return rejects;
  return kind === "machine" ? numbers(v, ctx.attr, ctx.el) : humanText(v);
}

export const isRejected = (vs: Verdict[]) => vs.some((x) => x.level === "reject");
export const penaltyOf = (vs: Verdict[]) => vs.reduce((s, x) => s + (x.level === "warn" ? (x.penalty ?? 0) : 0), 0);
