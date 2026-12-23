// Tokenising attribute values for the detectors.

/** Split on separators only. Case is preserved so mixed-case random tokens stay intact ("Qpl", "fCF"). */
export function segments(value: string): string[] {
  return value.split(/[-_.:\s/]+/).filter(Boolean);
}

/** Words for dictionary checks: segments, then camelCase split for long segments. */
export function words(value: string): string[] {
  return segments(value).flatMap((s) =>
    s.length >= 6 ? s.split(/(?<=[a-z])(?=[A-Z])/).map((w) => w.toLowerCase()) : [s.toLowerCase()],
  );
}

export const isNumeric = (s: string) => /^\d+$/.test(s);

export function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function vowelRatio(s: string): number {
  const letters = s.replace(/[^a-z]/gi, "");
  if (!letters) return 0;
  return (letters.match(/[aeiouy]/gi)?.length ?? 0) / letters.length;
}

export const isMixedCase = (s: string) => /[a-z]/.test(s) && /[A-Z]/.test(s);

export const normalizeSpace = (s: string) => s.replace(/\s+/g, " ").trim();
