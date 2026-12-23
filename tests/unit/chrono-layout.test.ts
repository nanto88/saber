// Chronophotograph layout: full-size frames, canvas limits, and group sections.
import { describe, expect, it } from "vitest";
import { CANVAS_MAX_AREA, CANVAS_MAX_SIDE, chronoGrid, chronoLayout, chronoSections } from "../../src/shared/chrono-layout";

describe("chronoGrid", () => {
  const opts = { header: 64, gap: 12, bar: 56 };
  it("keeps frames at their captured size (no downscale) for a normal run", () => {
    for (const n of [1, 6, 20, 25, 40]) {
      const g = chronoGrid(n, 1280, 800, opts);
      expect(g).toMatchObject({ scale: 1, cellW: 1280, cellH: 856, fits: true });
      expect(g.cols * g.rows).toBeGreaterThanOrEqual(n);
    }
  });
  it("lays out a near-square sheet", () => {
    const g = chronoGrid(20, 1280, 800, opts);
    expect(g).toMatchObject({ cols: 4, rows: 5 });
    expect(g.width / g.height).toBeGreaterThan(0.7);
    expect(g.width / g.height).toBeLessThan(1.5);
  });
  it("adds header, gaps and the caption bar to the sheet size", () => {
    const g = chronoGrid(4, 1280, 720, opts);
    expect(g).toMatchObject({ cols: 2, rows: 2, cellW: 1280, cellH: 776 });
    expect(g.width).toBe(2 * 1280 + 3 * 12);
    expect(g.height).toBe(64 + 2 * 776 + 3 * 12);
  });
  it("stays inside Chromium's canvas limits, shrinking only as much as needed", () => {
    for (const [n, w, h] of [[100, 1280, 800], [60, 2560, 1600], [300, 1280, 800]]) {
      const g = chronoGrid(n, w, h, opts);
      expect(g.width).toBeLessThanOrEqual(CANVAS_MAX_SIDE);
      expect(g.height).toBeLessThanOrEqual(CANVAS_MAX_SIDE);
      expect(g.width * g.height).toBeLessThanOrEqual(CANVAS_MAX_AREA);
    }
    // 100 frames of 1280×800 is ~110 M px: fits at full size
    expect(chronoGrid(100, 1280, 800, opts).scale).toBe(1);
    // 60 Retina frames (~270 M px) need a small reduction, still clearly legible
    const retina = chronoGrid(60, 2560, 1600, opts);
    expect(retina.scale).toBeLessThan(1);
    expect(retina.scale).toBeGreaterThan(0.85);
    expect(retina.fits).toBe(true);
  });
  it("reports a run too long to stay legible in one image", () => {
    expect(chronoGrid(2000, 2560, 1600, opts).fits).toBe(false);
  });
});

describe("chronoLayout with group sections", () => {
  const opts = { header: 64, gap: 12, bar: 56, sectionHeader: 44 };
  it("starts each section on a new row under its own band", () => {
    const g = chronoLayout([3, 5, 1], 1280, 800, opts);
    expect(g.cols).toBe(2); // 9 frames of 1280×856: about square at 2 columns
    expect(g.sections.map((s) => s.rows)).toEqual([2, 3, 1]);
    expect(g.sections[0].y).toBe(64 + 12);
    expect(g.sections[1].y).toBe(g.sections[0].y + 44 + 2 * (856 + 12));
    expect(g.sections[2].y).toBe(g.sections[1].y + 44 + 3 * (856 + 12));
    expect(g.height).toBe(g.sections[2].y + 44 + 856 + 12);
    expect(g.scale).toBe(1);
  });
  it("one section without a band is the plain grid", () => {
    const a = chronoLayout([20], 1280, 800, { header: 64, gap: 12, bar: 56 });
    const b = chronoGrid(20, 1280, 800, { header: 64, gap: 12, bar: 56 });
    expect(a.height).toBe(b.height);
    expect(a.width).toBe(b.width);
  });
  it("ignores empty sections and still respects canvas limits", () => {
    const g = chronoLayout([0, 40, 0, 40, 40], 2560, 1600, opts);
    expect(g.sections).toHaveLength(3);
    expect(g.width * g.height).toBeLessThanOrEqual(CANVAS_MAX_AREA);
    expect(g.height).toBeLessThanOrEqual(CANVAS_MAX_SIDE);
  });
});

describe("chronoSections", () => {
  const groups: Record<string, string[]> = { a: ["Login"], b: ["Login"], c: ["Create order", "Fill form"], d: ["Create order", "Fill form"], e: [], f: ["Login"] };
  const of = (id: string) => groups[id] ?? [];
  const caps = (ids: string[]) => ids.map((stepId) => ({ stepId }));
  it("splits on every group change, in run order", () => {
    const s = chronoSections(caps(["a", "a", "b", "c", "d", "e", "f"]), of);
    expect(s.map((x) => [x.path.join(" › "), x.items.length])).toEqual([["Login", 3], ["Create order › Fill form", 2], ["", 1], ["Login", 1]]);
  });
  it("puts the end-of-run capture in the last section", () => {
    const s = chronoSections(caps(["a", "c", ""]), of);
    expect(s.map((x) => x.items.length)).toEqual([1, 2]);
  });
  it("a run that starts with the end capture only still gets a section", () => {
    expect(chronoSections(caps([""]), of)).toEqual([{ path: [], items: [{ stepId: "" }] }]);
  });
});
