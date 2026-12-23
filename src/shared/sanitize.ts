// PII masking for anything the spike stores or logs (UU PDP data minimisation).
// Order matters: longer / more specific patterns first.

const PATTERNS: Array<[RegExp, string]> = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>"],
  // NPWP 15/16 digits, formatted 99.999.999.9-999.999
  [/\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b/g, "<npwp>"],
  // Indonesian phone: +62 / 62 / 08 followed by 7-12 digits (before the generic number rule)
  [/(?:\+62|\b62|\b0)8\d{7,12}\b/g, "<phone>"],
  // NIK (16 digits), card numbers 13-19 digits, optionally grouped by space or dash
  [/\b(?:\d[ -]?){12,18}\d\b/g, "<number>"],
];

export function maskText(input: string): string {
  let out = input;
  for (const [re, label] of PATTERNS) out = out.replace(re, label);
  return out;
}

/** Mask a field value. Passwords and hidden inputs are never kept. */
export function maskValue(value: string, inputType?: string | null): string {
  if (inputType === "password") return "<redacted:password>";
  if (inputType === "hidden") return "<redacted:hidden>";
  return maskText(value);
}

/** Removes PII pattern matches entirely (for page text such as option labels). */
export function stripPii(input: string): string {
  let out = input;
  for (const [re] of PATTERNS) out = out.replace(re, " ");
  return out.replace(/\s+/g, " ").replace(/[\s,;:/|·-]+$/, "").trim();
}

export const hasPii = (s: string) => maskText(s) !== s;

export function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
