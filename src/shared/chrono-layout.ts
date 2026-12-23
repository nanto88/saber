// Layout of a chronophotograph: every step frame of a run in one image, optionally split into
// sections (one per group). Pure: no DOM, so it can be unit-tested.

/** Chromium draws canvases up to 32767 px a side but only 16384² px in all (measured: larger ones fail). */
export const CANVAS_MAX_SIDE = 32_767;
export const CANVAS_MAX_AREA = 16_384 * 16_384;

export interface ChronoLayout {
  cols: number;
  cellW: number;
  cellH: number;
  width: number;
  height: number;
  /** 1 = frames at their captured size */
  scale: number;
  /** false: too big for one canvas, or it would have to shrink below `minScale` */
  fits: boolean;
  /** per section: rows of frames and the y of its header band (or of its first row) */
  sections: Array<{ count: number; rows: number; y: number }>;
}

/**
 * Grid for a chronophotograph, read left to right, top to bottom. `sections` are frame counts;
 * each section starts on a new row under a header band of `sectionHeader` px (0: no band).
 * Frames keep their captured size whenever the sheet fits the canvas limits; columns are chosen
 * so the sheet is about as wide as it is tall. Only a sheet over the limits is scaled down, by
 * the least that makes it fit.
 */
export function chronoLayout(sections: number[], frameW: number, frameH: number, opts: { maxSide?: number; maxArea?: number; header?: number; sectionHeader?: number; gap?: number; bar?: number; minScale?: number } = {}): ChronoLayout {
  const maxSide = opts.maxSide ?? CANVAS_MAX_SIDE;
  // a little under the hard limit, for the encoder's own buffers
  const maxArea = opts.maxArea ?? CANVAS_MAX_AREA * 0.95;
  const header = opts.header ?? 0;
  const secH = opts.sectionHeader ?? 0;
  const gap = opts.gap ?? 0;
  const bar = opts.bar ?? 0;
  const counts = sections.filter((c) => c > 0);
  if (!counts.length) counts.push(1);
  const n = counts.reduce((a, b) => a + b, 0);
  const fw = Math.max(1, frameW);
  const fh = Math.max(1, frameH) + bar;
  // near-square sheet: cols × frame width ≈ rows × frame height (section bands ignored)
  const cols = Math.min(n, Math.max(1, Math.round(Math.sqrt((n * fh) / fw))));
  const size = (s: number) => {
    const cellW = Math.round(fw * s);
    const cellH = Math.round(fh * s);
    let y = Math.round(header * s) + gap;
    const secs = counts.map((count) => {
      const rows = Math.ceil(count / cols);
      const top = y;
      y += Math.round(secH * s) + rows * (cellH + gap);
      return { count, rows, y: top };
    });
    return { cols, cellW, cellH, width: cols * cellW + (cols + 1) * gap, height: y, sections: secs };
  };
  const fits = (g: ReturnType<typeof size>) => g.width <= maxSide && g.height <= maxSide && g.width * g.height <= maxArea;
  let s = 1;
  let g = size(s);
  while (!fits(g) && s > 0.05) {
    s *= 0.97;
    g = size(s);
  }
  return { ...g, scale: Math.round(s * 1000) / 1000, fits: fits(g) && s >= (opts.minScale ?? 0.25) };
}

/** A single section: the plain chronophotograph. */
export const chronoGrid = (count: number, frameW: number, frameH: number, opts: Parameters<typeof chronoLayout>[3] = {}) => {
  const { sections, ...g } = chronoLayout([count], frameW, frameH, { ...opts, sectionHeader: 0 });
  return { ...g, rows: sections[0].rows };
};

/**
 * Splits captures (in run order) into group sections: a new section whenever the group changes.
 * `groupOf` gives a step's group path (["Create order", "Fill form"]; [] = not in a group). The
 * capture taken at the end of the run (no step) joins the section before it.
 */
export function chronoSections<T extends { stepId: string }>(captures: T[], groupOf: (stepId: string) => string[]): Array<{ path: string[]; items: T[] }> {
  const out: Array<{ path: string[]; items: T[] }> = [];
  for (const c of captures) {
    const last = out.at(-1);
    const path = !c.stepId && last ? last.path : groupOf(c.stepId);
    if (last && last.path.join("\u0000") === path.join("\u0000")) last.items.push(c);
    else out.push({ path, items: [c] });
  }
  return out;
}
