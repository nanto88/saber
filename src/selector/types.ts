// Selector engine types. Serialised as part of flow JSON v1 (see serialize.ts).

export type Strategy =
  | "testid"
  | "role"
  | "label"
  | "placeholder"
  | "aria"
  | "name"
  | "id"
  | "text"
  | "css"
  | "xpath";

export type VerdictLevel = "ok" | "warn" | "reject";

export interface Verdict {
  level: VerdictLevel;
  /** stable machine code, e.g. "random:pattern", "ordinal", "data-bound" */
  code: string;
  /** detector that produced it */
  detector: string;
  /** human explanation shown in the "Why?" panel */
  message: string;
  /** score penalty for warn verdicts */
  penalty?: number;
  /** the attribute or name that was checked */
  subject?: string;
}

export interface Locator {
  strategy: Strategy;
  /** testid / label text / placeholder / attr value / id / text / css / xpath */
  value?: string;
  /** role strategy */
  role?: string;
  /** role strategy: accessible name */
  name?: string;
  /** aria strategy: which attribute ("aria-label" | "title") */
  attr?: string;
  /** testid on a wrapper: resolve to the single descendant with this role */
  inner?: string;
  /** pick the nth match (0-based) when not unique */
  nth?: number;
  /** ancestors to search within, outermost first */
  scope?: Locator[];
}

export interface Candidate extends Locator {
  baseScore: number;
  score: number;
  verdicts: Verdict[];
  /** matches in its scope at generation time (after nth this is 1) */
  matchCount: number;
}

export interface RejectedCandidate extends Locator {
  verdicts: Verdict[];
}

export interface TargetSpec {
  /** index into candidates of the strategy the user (or engine) chose */
  active: number;
  candidates: Candidate[];
  rejected: RejectedCandidate[];
}

export interface DetectorRules {
  /** values matching any allow rule are never rejected */
  allow?: RegExp[];
  /** values matching any deny rule are rejected */
  deny?: RegExp[];
  /** values learned to be dynamic (stability probe) */
  learnedDynamic?: string[];
  /** ids of built-in KNOWN_PATTERNS turned off for this site */
  disabledPatterns?: string[];
}

export interface EngineOptions {
  rules?: DetectorRules;
  /** decides whether an element counts as a match; default: rendered (not display:none etc.) */
  isVisible?: (el: Element) => boolean;
}

export const BASE_SCORE: Record<Strategy, number> = {
  testid: 100,
  role: 90,
  label: 85,
  placeholder: 80,
  aria: 80,
  name: 75,
  id: 70,
  text: 65,
  css: 30,
  xpath: 10,
};
