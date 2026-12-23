// Minimal RFC 4180 CSV parse/serialise for datasets (P4-6) and results (P4-9).

export function parseCsv(text: string): { columns: string[]; rows: Record<string, string>[] } {
  const records: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (quoted) throw new Error("CSV: unterminated quoted field");
  if (field !== "" || row.length) {
    row.push(field);
    records.push(row);
  }
  const nonEmpty = records.filter((r) => r.some((x) => x.trim() !== ""));
  if (!nonEmpty.length) throw new Error("CSV: no header row");
  const columns = nonEmpty[0].map((c) => c.trim());
  if (columns.some((c) => !c)) throw new Error("CSV: empty column name in header");
  if (new Set(columns).size !== columns.length) throw new Error("CSV: duplicate column names in header");
  const rows = nonEmpty.slice(1).map((r, i) => {
    if (r.length !== columns.length) throw new Error(`CSV: row ${i + 2} has ${r.length} fields, header has ${columns.length}`);
    return Object.fromEntries(columns.map((c, j) => [c, r[j]]));
  });
  return { columns, rows };
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function toCsv(columns: string[], rows: Record<string, string | undefined>[]): string {
  return [columns.map(cell).join(","), ...rows.map((r) => columns.map((c) => cell(r[c] ?? "")).join(","))].join("\r\n") + "\r\n";
}

/** Dataset from JSON: an array of flat objects with string/number/bool values. */
export function parseJsonRows(text: string): { columns: string[]; rows: Record<string, string>[] } {
  const data = JSON.parse(text) as unknown;
  if (!Array.isArray(data) || !data.length) throw new Error("JSON dataset: expected a non-empty array of objects");
  const columns: string[] = [];
  const rows = data.map((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(`JSON dataset: item ${i} is not an object`);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(r)) {
      if (v !== null && typeof v === "object") throw new Error(`JSON dataset: item ${i}.${k} must be a plain value`);
      if (!columns.includes(k)) columns.push(k);
      out[k] = v == null ? "" : String(v);
    }
    return out;
  });
  return { columns, rows };
}
