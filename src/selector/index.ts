// Public API of the selector engine (P1-14).
export { generateTarget } from "./candidates";
export { resolveTarget, explain, describeLocator, type ResolveResult } from "./resolve";
export { specFromJSON, specToJSON, SpecError } from "./serialize";
export { matchLocator, isRendered } from "./match";
export { detect } from "./detectors";
export { accessibleName, roleOf } from "./aria";
export { KNOWN_PATTERNS } from "./detectors/patterns";
export * from "./types";
