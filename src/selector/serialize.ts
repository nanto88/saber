// TargetSpec <-> JSON (flow schema v1). Import validates shape strictly; unknown strategies fail.
import type { Candidate, Locator, RejectedCandidate, Strategy, TargetSpec, Verdict } from "./types";

const STRATEGIES: ReadonlySet<Strategy> = new Set(["testid", "role", "label", "placeholder", "aria", "name", "id", "text", "css", "xpath"]);
const LEVELS = new Set(["ok", "warn", "reject"]);

export class SpecError extends Error {
  constructor(
    public path: string,
    public problem: string,
  ) {
    super(`${path}: ${problem}`);
    this.name = "SpecError";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const optStr = (o: Record<string, unknown>, k: string, path: string) => {
  if (o[k] !== undefined && typeof o[k] !== "string") throw new SpecError(`${path}.${k}`, "must be a string");
};

function locator(v: unknown, path: string, depth = 0): Locator {
  if (!isObj(v)) throw new SpecError(path, "must be an object");
  if (!STRATEGIES.has(v.strategy as Strategy)) throw new SpecError(`${path}.strategy`, `unknown strategy ${JSON.stringify(v.strategy)}`);
  for (const k of ["value", "role", "name", "attr", "inner"]) optStr(v, k, path);
  if (v.strategy === "role" && (typeof v.role !== "string" || typeof v.name !== "string"))
    throw new SpecError(path, "role strategy needs role and name");
  if (v.strategy !== "role" && typeof v.value !== "string") throw new SpecError(`${path}.value`, "is required");
  if (v.nth !== undefined && (!Number.isInteger(v.nth) || (v.nth as number) < 0)) throw new SpecError(`${path}.nth`, "must be a non-negative integer");
  if (v.scope !== undefined) {
    if (!Array.isArray(v.scope) || depth > 3) throw new SpecError(`${path}.scope`, "must be an array (max depth 3)");
  }
  const out: Locator = { strategy: v.strategy as Strategy };
  for (const k of ["value", "role", "name", "attr", "inner"] as const) if (typeof v[k] === "string") out[k] = v[k] as string;
  if (typeof v.nth === "number") out.nth = v.nth;
  if (Array.isArray(v.scope)) out.scope = v.scope.map((s, i) => locator(s, `${path}.scope[${i}]`, depth + 1));
  return out;
}

function verdicts(v: unknown, path: string): Verdict[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new SpecError(path, "must be an array");
  return v.map((x, i) => {
    if (!isObj(x) || !LEVELS.has(x.level as string) || typeof x.code !== "string" || typeof x.message !== "string")
      throw new SpecError(`${path}[${i}]`, "needs level, code and message");
    return {
      level: x.level as Verdict["level"],
      code: x.code,
      detector: typeof x.detector === "string" ? x.detector : "imported",
      message: x.message,
      ...(typeof x.penalty === "number" ? { penalty: x.penalty } : {}),
      ...(typeof x.subject === "string" ? { subject: x.subject } : {}),
    };
  });
}

export function specFromJSON(v: unknown, path = "target"): TargetSpec {
  if (!isObj(v)) throw new SpecError(path, "must be an object");
  if (!Array.isArray(v.candidates) || v.candidates.length === 0) throw new SpecError(`${path}.candidates`, "must be a non-empty array");
  const candidates: Candidate[] = v.candidates.map((c, i) => {
    const p = `${path}.candidates[${i}]`;
    const loc = locator(c, p);
    const o = c as Record<string, unknown>;
    const num = (k: string, d: number) => (typeof o[k] === "number" ? (o[k] as number) : d);
    return { ...loc, baseScore: num("baseScore", 0), score: num("score", 0), matchCount: num("matchCount", 1), verdicts: verdicts(o.verdicts, `${p}.verdicts`) };
  });
  const active = v.active ?? 0;
  if (!Number.isInteger(active) || (active as number) < 0 || (active as number) >= candidates.length)
    throw new SpecError(`${path}.active`, `must index candidates (0..${candidates.length - 1})`);
  const rejected: RejectedCandidate[] = Array.isArray(v.rejected)
    ? v.rejected.map((r, i) => ({ ...locator(r, `${path}.rejected[${i}]`), verdicts: verdicts((r as Record<string, unknown>).verdicts, `${path}.rejected[${i}].verdicts`) }))
    : [];
  return { active: active as number, candidates, rejected };
}

/** Plain JSON object; stable key order for diff-friendly exports. */
export function specToJSON(spec: TargetSpec): unknown {
  return JSON.parse(JSON.stringify(spec));
}
