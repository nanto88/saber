// P1-12: TargetSpec -> element, trying the active candidate first, then the rest by score.
import { matchLocator } from "./match";
import type { EngineOptions, TargetSpec } from "./types";

export type ResolveResult =
  | { ok: true; el: Element; usedCandidateIndex: number; drift: boolean }
  | { ok: false; error: "none" | "ambiguous"; counts: Array<{ index: number; count: number }> };

export function resolveTarget(spec: TargetSpec, doc: Document, opts: EngineOptions = {}): ResolveResult {
  const order = [
    spec.active,
    ...spec.candidates
      .map((c, i) => ({ c, i }))
      .filter(({ i }) => i !== spec.active)
      .sort((a, b) => b.c.score - a.c.score)
      .map(({ i }) => i),
  ].filter((i) => spec.candidates[i]);

  const counts: Array<{ index: number; count: number }> = [];
  for (const i of order) {
    const m = matchLocator(spec.candidates[i], doc, opts);
    counts.push({ index: i, count: m.final.length });
    if (m.final.length === 1) return { ok: true, el: m.final[0], usedCandidateIndex: i, drift: i !== spec.active };
  }
  return { ok: false, error: counts.some((c) => c.count > 1) ? "ambiguous" : "none", counts };
}

/** Human-readable explanation of a spec, for logs and the "Why?" panel. */
export function explain(spec: TargetSpec): string[] {
  const lines: string[] = [];
  spec.candidates.forEach((c, i) => {
    const mark = i === spec.active ? "*" : " ";
    lines.push(`${mark} ${c.score.toString().padStart(3)} ${describeLocator(c)}`);
    for (const v of c.verdicts) lines.push(`        ${v.level}: ${v.message}`);
  });
  for (const r of spec.rejected) {
    lines.push(`  ✕   ${describeLocator(r)}`);
    for (const v of r.verdicts) lines.push(`        ${v.level}: ${v.message}`);
  }
  return lines;
}

export function describeLocator(l: { strategy: string; value?: string; role?: string; name?: string; attr?: string; inner?: string; nth?: number; scope?: Array<{ strategy: string; value?: string; role?: string; name?: string }> }): string {
  const self =
    l.strategy === "role"
      ? `role=${l.role}[name="${l.name}"]`
      : l.strategy === "aria"
        ? `[${l.attr}="${l.value}"]`
        : `${l.strategy}=${JSON.stringify(l.value)}${l.inner ? ` >> role=${l.inner}` : ""}`;
  const scope = (l.scope ?? []).map((s) => describeLocator(s)).join(" › ");
  return `${scope ? `${scope} › ` : ""}${self}${l.nth !== undefined ? ` [nth=${l.nth}]` : ""}`;
}
