// Variable names for values typed into password / personal-data fields while recording: named after
// the field (its label, name, id, placeholder or autocomplete), e.g. "Email address" -> emailAddress.
import { maskText } from "../shared/sanitize";

const RESERVED = new Set(["i", "row", "origin"]);
const GENERIC = new Set(["input", "field", "text", "value", "textbox", "textfield", "formcontrol"]);

/** "Email address" -> emailAddress, "user[email]" -> userEmail. null when nothing usable is left. */
export function toVarName(text: string | null | undefined): string | null {
  if (!text) return null;
  const words = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .slice(0, 4);
  // Generated ids: a counter word ("mat-input-12") or a long digit run (uuids).
  if (words.some((w) => /^\d{2,}$/.test(w))) return null;
  const name = words
    .map((w, i) => (i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()))
    .join("")
    .replace(/^\d+/, "")
    .slice(0, 32);
  if (!/^[A-Za-z_]\w*$/.test(name) || RESERVED.has(name) || GENERIC.has(name.toLowerCase())) return null;
  // Generated ids (":r1:", "mat-input-12", uuids) make poor names.
  if (/\d{3,}/.test(name) || (/\d/.test(name) && name.length <= 4)) return null;
  return name;
}

/**
 * The first usable name among the field's descriptions. A description that holds personal data
 * itself, or the typed value, is skipped.
 */
export function fieldVarName(descriptions: Array<string | null | undefined>, fallback: string, typed = ""): string {
  for (const d of descriptions) {
    if (!d || maskText(d) !== d || (typed && d.includes(typed))) continue;
    const n = toVarName(d);
    if (n) return n;
  }
  return fallback;
}

/** name, name2, name3 … the first one `taken` does not hold. */
export function freeName(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name;
  let i = 2;
  while (taken(`${name}${i}`)) i++;
  return `${name}${i}`;
}
