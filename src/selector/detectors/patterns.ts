// Known generated-id pattern library. Data, not code: each entry is serialisable and can be
// toggled or extended per origin (Phase 3 settings). Sources are cited per entry.

export interface KnownPattern {
  id: string;
  family: string;
  source: string;
  regex: string;
  flags?: string;
}

export const KNOWN_PATTERNS: KnownPattern[] = [
  // Pixel design-system wrappers (unambiguous). The useId-based "<prefix>-<3-4 random letters>" ids need a
  // dictionary check ("memo-input" and "modal-body" are fine) and live in pixelUseId() in short-token.ts.
  { id: "pixel-portal", family: "pixel", source: "pixel-portal wrapper ids", regex: "^(popper|modal)-portal-" },
  { id: "pixel-popper", family: "pixel", source: "pixel-popper ids", regex: "^pixel-popper_" },
  // Common frameworks
  { id: "react-useid", family: "react", source: "React useId", regex: "^(:r[0-9a-z]+:|«r[0-9a-z]+»)$" },
  { id: "ember", family: "ember", source: "Ember view ids", regex: "^ember\\d+$" },
  { id: "element-ui", family: "element", source: "Element Plus ids", regex: "^el-id-\\d+-\\d+$" },
  { id: "mui", family: "mui", source: "MUI generated ids", regex: "^mui-\\d+$" },
  { id: "radix", family: "radix", source: "Radix ids", regex: "^radix-" },
  { id: "headlessui", family: "headlessui", source: "Headless UI ids", regex: "^headlessui-[\\w-]+-\\d+$" },
  { id: "react-select", family: "react-select", source: "react-select ids", regex: "^react-select-\\d+-" },
  { id: "downshift", family: "downshift", source: "downshift ids", regex: "^downshift-\\d+-" },
  // Generic generated values
  { id: "uuid", family: "generic", source: "RFC 4122 UUID", regex: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", flags: "i" },
  { id: "objectid", family: "generic", source: "Mongo ObjectId", regex: "(^|[-_])[0-9a-f]{24}($|[-_])" },
  { id: "hex-run", family: "generic", source: "hex hash of 8+", regex: "(^|[-_])(?=[0-9a-f]*\\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}($|[-_])" },
  { id: "css-in-js", family: "generic", source: "emotion / styled-components / jss classes", regex: "^(css|sc|emotion)-(?=[0-9a-z]*\\d)[0-9a-z]{4,}$|^jss\\d+$" },
];

export const COMPILED = KNOWN_PATTERNS.map((p) => ({ ...p, re: new RegExp(p.regex, p.flags) }));
