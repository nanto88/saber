// Flow canvas layout and drop spots (Phase 7).
// The step order is the model (D3): each top-level group is a row, and rows go down the page in
// run order; the steps between two groups share a row. Inside a row, nodes go left to right,
// groups are frames around their steps, subgroups frames inside them. Nothing is saved in the flow.
// A drop spot is "insert at index k of the other steps, inside group g". Pure: no DOM.
import { emptyGroups, groupById, groupEnd, inGroup } from "./groups";
import type { Flow, Group, Step } from "./types";

export const SIZE = { NW: 184, NH: 64, GAP: 48, PAD: 14, HEAD: 32, CW: 210, LEFT: 40, TOP: 48, BAR: 14, ROWGAP: 56 } as const;

export interface Box { x: number; y: number; w: number; h: number }
export interface NodeBox extends Box {
  /** inside a collapsed group: the box is the group's */
  hidden?: boolean;
}
export interface FrameBox extends Box {
  groupId: string;
  depth: 0 | 1;
  collapsed: boolean;
  /** a group with no steps yet, shown after the steps */
  empty: boolean;
  /** steps in the group, subgroups included */
  count: number;
}
/** An if / repeat / forEachRow block, drawn as a bar under its steps. */
export interface BlockBar { openId: string; endId: string; kind: string; x: number; y: number; w: number; level: number }
/** A row: one top-level group, the steps between two groups, or the empty groups. */
export interface Row { y: number; h: number; w: number }
export interface Layout { nodes: Record<string, NodeBox>; frames: FrameBox[]; blocks: BlockBar[]; rows: Row[]; width: number; height: number }

/** The row that holds a box (by its top edge), or undefined. */
export function rowOf(L: Pick<Layout, "rows">, b: Box): Row | undefined {
  return L.rows.find((r) => b.y >= r.y && b.y < r.y + r.h);
}

/** The group chain of a group id, innermost first: [subgroup, group]. */
export function chain(flow: Pick<Flow, "groups">, gid?: string | null): string[] {
  const out: string[] = [];
  let g = groupById(flow, gid ?? undefined);
  while (g && out.length < 3) {
    out.push(g.id);
    g = groupById(flow, g.parent);
  }
  return out;
}

export type Item = { kind: "step"; step: Step } | { kind: "group"; group: Group; items: Item[] };

/** Steps and groups as nested items, in run order. */
export function tree(flow: Pick<Flow, "groups" | "steps">): Item[] {
  const build = (steps: Step[], depth: number): Item[] => {
    const items: Item[] = [];
    for (let i = 0; i < steps.length;) {
      const gid = chain(flow, steps[i].group).reverse()[depth];
      if (!gid) {
        items.push({ kind: "step", step: steps[i] });
        i++;
        continue;
      }
      let j = i;
      while (j < steps.length && chain(flow, steps[j].group).reverse()[depth] === gid) j++;
      items.push({ kind: "group", group: groupById(flow, gid)!, items: build(steps.slice(i, j), depth + 1) });
      i = j;
    }
    return items;
  };
  return build(flow.steps, 0);
}

export function layoutFlow(flow: Pick<Flow, "groups" | "steps">, collapsed: ReadonlySet<string> = new Set()): Layout {
  const { NW, NH, GAP, PAD, HEAD, CW, LEFT, TOP, BAR, ROWGAP } = SIZE;
  const nodes: Record<string, NodeBox> = {};
  const frames: FrameBox[] = [];
  const place = (items: Item[], x: number, y: number, depth: number): { x: number; h: number } => {
    let h: number = NH;
    for (const it of items) {
      if (it.kind === "step") {
        nodes[it.step.id] = { x, y, w: NW, h: NH };
        x += NW + GAP;
        continue;
      }
      const g = it.group;
      const all = flow.steps.filter((s) => inGroup(flow, s, g.id));
      if (collapsed.has(g.id)) {
        const box = { x, y, w: CW, h: NH };
        frames.push({ ...box, groupId: g.id, depth: depth ? 1 : 0, collapsed: true, empty: false, count: all.length });
        for (const s of all) nodes[s.id] = { ...box, hidden: true };
        x += CW + GAP;
        continue;
      }
      const inner = place(it.items, x + PAD, y + HEAD, depth + 1);
      const box = { x, y, w: inner.x - GAP - x + PAD, h: inner.h + HEAD + PAD };
      frames.push({ ...box, groupId: g.id, depth: depth ? 1 : 0, collapsed: false, empty: false, count: all.length });
      h = Math.max(h, box.h);
      x += box.w + GAP;
    }
    return { x, h };
  };
  // rows: each top-level group alone; the steps between groups together
  const units: Item[][] = [];
  let loose: Item[] = [];
  for (const it of tree(flow)) {
    if (it.kind === "step") { loose.push(it); continue; }
    if (loose.length) units.push(loose);
    loose = [];
    units.push([it]);
  }
  if (loose.length) units.push(loose);
  // each row is placed at y = 0, then moved down once the bars under the rows above are known
  type Draft = { ids: string[]; f0: number; f1: number; w: number; h: number; bars: number; y: number };
  const drafts: Draft[] = [];
  for (const u of units) {
    const before = new Set(Object.keys(nodes));
    const f0 = frames.length;
    const end = place(u, LEFT, 0, 0);
    drafts.push({ ids: Object.keys(nodes).filter((k) => !before.has(k)), f0, f1: frames.length, w: end.x - GAP, h: end.h, bars: 0, y: 0 });
  }
  const empties = emptyGroups(flow);
  if (empties.length) {
    const f0 = frames.length;
    let x = LEFT;
    for (const g of empties) {
      frames.push({ x, y: 0, w: CW, h: NH + HEAD, groupId: g.id, depth: g.parent ? 1 : 0, collapsed: false, empty: true, count: 0 });
      x += CW + GAP;
    }
    drafts.push({ ids: [], f0, f1: frames.length, w: x - GAP, h: NH + HEAD, bars: 0, y: 0 });
  }
  const rowIx: Record<string, number> = {};
  drafts.forEach((d, r) => d.ids.forEach((id) => (rowIx[id] = r)));
  // blocks: a bar under the steps from the opening step to its end step, one piece per row
  const pieces: Array<{ openId: string; endId: string; kind: string; row: number; x: number; w: number; level: number }> = [];
  const open: Step[] = [];
  for (const s of flow.steps) {
    if (s.type === "if" || s.type === "repeat" || s.type === "forEachRow") open.push(s);
    else if (s.type === "end" && open.length) {
      const o = open.pop()!;
      const a = nodes[o.id];
      const b = nodes[s.id];
      if (!a || !b) continue;
      const ra = rowIx[o.id];
      const rb = rowIx[s.id];
      for (let r = ra; r <= rb; r++) {
        const x0 = r === ra ? a.x : LEFT;
        const x1 = r === rb ? b.x + b.w : drafts[r].w;
        pieces.push({ openId: o.id, endId: s.id, kind: o.type, row: r, x: x0, w: x1 - x0, level: open.length });
        drafts[r].bars = Math.max(drafts[r].bars, open.length + 1);
      }
    }
  }
  let y: number = TOP;
  for (const d of drafts) {
    d.y = y;
    for (const id of d.ids) nodes[id].y += y;
    for (let k = d.f0; k < d.f1; k++) frames[k].y += y;
    y += d.h + (d.bars ? 10 + d.bars * BAR : 0) + ROWGAP;
  }
  const blocks: BlockBar[] = pieces.map((p) => ({ openId: p.openId, endId: p.endId, kind: p.kind, x: p.x, w: p.w, level: p.level, y: drafts[p.row].y + drafts[p.row].h + 10 + p.level * BAR }));
  const rows: Row[] = drafts.map((d) => ({ y: d.y, h: d.h, w: d.w }));
  frames.sort((a, b) => a.depth - b.depth);
  const width = Math.max(LEFT + NW, ...rows.map((r) => r.w)) + LEFT;
  return { nodes, frames, blocks, rows, width, height: (drafts.length ? y - ROWGAP : TOP + NH) + 40 };
}

/** Pairs of boxes to join with a line, in run order (a collapsed group is one box). */
export function edges(flow: Pick<Flow, "steps">, L: Layout): Array<{ from: Box; to: Box; fromId: string; toId: string }> {
  const out: Array<{ from: Box; to: Box; fromId: string; toId: string }> = [];
  let prev: { box: NodeBox; id: string } | null = null;
  for (const s of flow.steps) {
    const box = L.nodes[s.id];
    if (!box) continue;
    const same = prev && prev.box.hidden && box.hidden && prev.box.x === box.x && prev.box.y === box.y;
    if (prev && !same) out.push({ from: prev.box, to: box, fromId: prev.id, toId: s.id });
    prev = { box, id: s.id };
  }
  return out;
}

/** What is dragged: steps (one step, or a whole block), a group, or a saved flow from the palette. */
export type Drag = { kind: "step"; ids: string[] } | { kind: "group"; groupId: string } | { kind: "piece" };

export interface Slot {
  /** insert at this index of the steps that stay */
  at: number;
  /** inside this group; null: at the top level */
  group: string | null;
  x: number;
  y: number;
  h: number;
  /** groups around the spot: 0 top level, 1 in a group, 2 in a subgroup */
  level: number;
  /** why this spot is refused (shown with a red caret) */
  bad?: string;
}

/**
 * Every spot the dragged thing could land on (F7.4). A spot keeps every group both neighbours
 * share (R2: no group is split). R1 (2 levels) gives a refused spot with the reason. Other rules
 * (blocks, variable scopes) are checked by the move itself when the spot is chosen.
 */
export function dropSlots(flow: Flow, L: Layout, drag: Drag): Slot[] {
  const { HEAD, PAD, NH, GAP, TOP } = SIZE;
  const rowBox = (b: Box) => rowOf(L, b) ?? { y: TOP, h: NH, w: 0 };
  const moving = new Set(drag.kind === "step" ? drag.ids : drag.kind === "group" ? flow.steps.filter((s) => inGroup(flow, s, drag.groupId)).map((s) => s.id) : []);
  const dragGroup = drag.kind === "group" ? groupById(flow, drag.groupId) : undefined;
  const depth = drag.kind === "step" ? 0 : drag.kind === "piece" ? 1 : (flow.groups ?? []).some((g) => g.parent === drag.groupId) ? 2 : 1;
  const order = flow.steps.filter((s) => !moving.has(s.id));
  const frame = (id: string) => L.frames.find((f) => f.groupId === id);
  const isCollapsed = (id: string) => !!frame(id)?.collapsed;
  const tooDeep = (gp: string[]) =>
    depth && gp.length + depth > 2
      ? depth === 2 ? `"${dragGroup?.name}" has subgroups: it can't go inside another group (2 levels max).` : "2 levels max: a group can't go inside a subgroup."
      : undefined;
  const out: Slot[] = [];
  for (let k = 0; k <= order.length; k++) {
    const prev = order[k - 1];
    const next = order[k];
    const pp = prev ? chain(flow, prev.group) : [];
    const np = next ? chain(flow, next.group) : [];
    const common = pp.filter((id) => np.includes(id));
    for (const g of new Set<string | null>([null, ...pp, ...np])) {
      const gp = chain(flow, g);
      if (!common.every((id) => gp.includes(id))) continue;
      if (gp.some(isCollapsed)) continue;
      const outP = pp.filter((id) => !gp.includes(id)).pop();
      const inN = np.filter((id) => !gp.includes(id)).pop();
      const left: Box | undefined = prev ? (outP ? frame(outP) : L.nodes[prev.id]) : undefined;
      const right: Box | undefined = next ? (inN ? frame(inN) : L.nodes[next.id]) : undefined;
      if (!left && !right) continue;
      const ref = g ? frame(g) : undefined;
      const bad = tooDeep(gp);
      const at = (x: number, row: Row) => {
        const tall = Math.max(NH, ...[left, right].filter((b): b is Box => !!b && rowOf(L, b) === row).map((b) => b.y + b.h - row.y));
        out.push({ at: k, group: g, level: gp.length, x, y: ref ? ref.y + HEAD : row.y, h: ref ? ref.h - HEAD - PAD / 2 : tall, ...(bad ? { bad } : {}) });
      };
      const lr = left && rowBox(left);
      const rr = right && rowBox(right);
      if (left && right && lr === rr) at((left.x + left.w + right.x) / 2, lr!);
      else {
        // the spot is at the end of the upper row and/or the start of the lower one
        if (left && (!ref || rowOf(L, ref) === lr)) at(left.x + left.w + GAP / 2, lr!);
        if (right && (!ref || rowOf(L, ref) === rr)) at(right.x - GAP / 2, rr!);
      }
    }
  }
  // empty groups take a spot inside them
  const left = { groups: flow.groups, steps: order };
  for (const f of L.frames) {
    if (!f.empty) continue;
    if (dragGroup && (f.groupId === dragGroup.id || groupById(flow, f.groupId)?.parent === dragGroup.id)) continue;
    const gp = chain(flow, f.groupId);
    const bad = tooDeep(gp);
    out.push({ at: groupEnd(left, f.groupId), group: f.groupId, level: gp.length, x: f.x + f.w / 2, y: f.y + HEAD, h: f.h - HEAD - PAD / 2, ...(bad ? { bad } : {}) });
  }
  if (!flow.steps.length && drag.kind === "piece") out.push({ at: 0, group: null, level: 0, x: SIZE.LEFT, y: TOP, h: NH });
  return out;
}

/** The spot nearest to a point (canvas coordinates), within `max`; a valid spot wins a near tie. */
export function nearestSlot(slots: Slot[], p: { x: number; y: number }, max = 240): Slot | null {
  let best: Slot | null = null;
  let bd = Infinity;
  for (const s of slots) {
    const dy = p.y < s.y ? s.y - p.y : p.y > s.y + s.h ? p.y - (s.y + s.h) : 0;
    const d = Math.abs(p.x - s.x) + dy * 1.5 - 0.5 * s.level + (s.bad ? 20 : 0); // the inner frame wins a tie
    if (d < bd) {
      bd = d;
      best = s;
    }
  }
  return bd < max ? best : null;
}
