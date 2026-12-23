// Control-flow structure: matches if/else/end, repeat/end, forEachRow/end into a jump table.
import type { Step } from "./types";

export interface Block {
  open: number;
  else?: number;
  end: number;
  kind: "if" | "repeat" | "forEachRow";
}

export interface Program {
  /** for each opener / else / end index, the block it belongs to */
  blockAt: Map<number, Block>;
}

export class StructureError extends Error {}

export function buildProgram(steps: Step[]): Program {
  const stack: Block[] = [];
  const blockAt = new Map<number, Block>();
  steps.forEach((s, i) => {
    if (s.type === "if" || s.type === "repeat" || s.type === "forEachRow") {
      const b: Block = { open: i, end: -1, kind: s.type };
      stack.push(b);
      blockAt.set(i, b);
    } else if (s.type === "else") {
      const b = stack[stack.length - 1];
      if (!b || b.kind !== "if" || b.else !== undefined) throw new StructureError(`steps[${i}] (${s.id}): "else" without a matching "if"`);
      b.else = i;
      blockAt.set(i, b);
    } else if (s.type === "end") {
      const b = stack.pop();
      if (!b) throw new StructureError(`steps[${i}] (${s.id}): "end" without an open block`);
      b.end = i;
      blockAt.set(i, b);
    }
  });
  const open = stack.pop();
  if (open) throw new StructureError(`steps[${open.open}] (${steps[open.open].id}): "${open.kind}" is never closed with "end"`);
  const rows = [...blockAt.values()].filter((b, i, a) => b.kind === "forEachRow" && a.indexOf(b) === i);
  if (rows.length > 1) throw new StructureError("only one forEachRow block is supported per flow");
  return { blockAt };
}
