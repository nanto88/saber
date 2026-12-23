// {{variable}} substitution and date expressions (P4-2, P4-11, P4-12).
//   {{name}}                      variable
//   {{today}} {{today+7d}} {{today-1m}} {{startOfMonth}} {{endOfMonth+1m}} [|FORMAT]
// FORMAT tokens: D DD MMM MM M YYYY (default "D MMM YYYY", ADR-003). Time zone: Asia/Jakarta (ASSUMPTION).

export class TemplateError extends Error {
  constructor(public missing: string[]) {
    super(`undefined variable${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);
    this.name = "TemplateError";
  }
}

const TOKEN = /\{\{\s*([^}|]+?)\s*(?:\|\s*([^}]+?)\s*)?\}\}/g;
const DATE_EXPR = /^(today|startOfMonth|endOfMonth)(?:([+-])(\d+)([dwmy]))?$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const DEFAULT_DATE_FORMAT = "D MMM YYYY";
export const DEFAULT_TZ = "Asia/Jakarta";

/** Calendar date (y, m 1-12, d) of `now` in the given time zone. */
function ymdIn(now: Date, tz: string): [number, number, number] {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return [get("year"), get("month"), get("day")];
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function addMonths(y: number, m: number, d: number, n: number): [number, number, number] {
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return [ny, nm, Math.min(d, daysIn(ny, nm))];
}

export function evalDate(expr: string, now: Date, tz = DEFAULT_TZ): [number, number, number] | null {
  const m = DATE_EXPR.exec(expr);
  if (!m) return null;
  let [y, mo, d] = ymdIn(now, tz);
  if (m[1] === "startOfMonth") d = 1;
  if (m[2]) {
    const n = Number(m[3]) * (m[2] === "-" ? -1 : 1);
    if (m[4] === "d" || m[4] === "w") {
      const t = new Date(Date.UTC(y, mo - 1, d + n * (m[4] === "w" ? 7 : 1)));
      [y, mo, d] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
    } else {
      [y, mo, d] = addMonths(y, mo, d, m[4] === "y" ? n * 12 : n);
    }
  }
  if (m[1] === "endOfMonth") d = daysIn(y, mo);
  return [y, mo, d];
}

export function formatDate([y, m, d]: [number, number, number], format = DEFAULT_DATE_FORMAT): string {
  return format.replace(/YYYY|MMM|MM|M|DD|D/g, (t) =>
    t === "YYYY" ? String(y) : t === "MMM" ? MONTHS[m - 1] : t === "MM" ? String(m).padStart(2, "0") : t === "M" ? String(m) : t === "DD" ? String(d).padStart(2, "0") : String(d),
  );
}

/**
 * Resolves only date expressions ({{today+7d}}, {{endOfMonth|DD/MM/YYYY}}, …) and leaves every other
 * text, including {{name}} tokens, as it is. Used for dataset cells, which hold data, not templates.
 */
export function resolveDates(s: string, opts: { now?: Date; tz?: string; dateFormat?: string } = {}): string {
  return s.replace(TOKEN, (all, name: string, fmt?: string) => {
    const date = evalDate(name, opts.now ?? new Date(), opts.tz);
    return date ? formatDate(date, fmt ?? opts.dateFormat) : all;
  });
}

/** Variable names referenced by a template string (date expressions excluded). */
export function referencedVars(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(TOKEN)) if (!DATE_EXPR.test(m[1])) out.push(m[1]);
  return out;
}

export function substitute(s: string, vars: Record<string, string>, opts: { now?: Date; tz?: string; dateFormat?: string } = {}): string {
  const missing: string[] = [];
  const out = s.replace(TOKEN, (_all, name: string, fmt?: string) => {
    const date = evalDate(name, opts.now ?? new Date(), opts.tz);
    if (date) return formatDate(date, fmt ?? opts.dateFormat);
    if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
    missing.push(name);
    return "";
  });
  if (missing.length) throw new TemplateError([...new Set(missing)]);
  return out;
}

/** Deep-substitutes every string in a JSON-like value (steps, targets). */
export function substituteDeep<T>(v: T, vars: Record<string, string>, opts: Parameters<typeof substitute>[2] = {}): T {
  if (typeof v === "string") return substitute(v, vars, opts) as T;
  if (Array.isArray(v)) return v.map((x) => substituteDeep(x, vars, opts)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteDeep(x, vars, opts)])) as T;
  return v;
}

/** Every variable referenced anywhere in a JSON-like value. */
export function collectVars(v: unknown, out = new Set<string>()): Set<string> {
  if (typeof v === "string") referencedVars(v).forEach((x) => out.add(x));
  else if (Array.isArray(v)) v.forEach((x) => collectVars(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectVars(x, out));
  return out;
}
