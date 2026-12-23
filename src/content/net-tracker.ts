// Tracks GraphQL operations reported by the main-world hook (ADR-002):
// only requests with an operationName count for waits; state resets per document (navigation).
import { NET_SOURCE, type NetMessage } from "../shared/messages";
import { sleep } from "./dom-actions";

interface Done {
  op: string;
  t: number;
  status?: number;
}

const inflight = new Map<number, { ops: string[]; t: number }>();
const done: Done[] = [];
const started: Done[] = [];
/** op names seen as mutations in this document */
export const mutations = new Set<string>();
const listeners = new Set<(m: NetMessage) => void>();

export function startNetTracker() {
  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== window) return;
    const d = ev.data as Partial<NetMessage> | null;
    if (!d || d.source !== NET_SOURCE || (d.kind !== "start" && d.kind !== "end") || typeof d.id !== "number") return;
    const ops = Array.isArray(d.ops) ? d.ops.filter((o): o is string => typeof o === "string") : [];
    if (d.kind === "start") {
      if (ops.length) inflight.set(d.id, { ops, t: Date.now() });
      for (const op of ops) started.push({ op, t: Date.now() });
      if (Array.isArray(d.mutations)) d.mutations.forEach((m) => typeof m === "string" && mutations.add(m));
      if (started.length > 500) started.splice(0, started.length - 500);
    } else {
      inflight.delete(d.id);
      for (const op of ops) done.push({ op, t: Date.now(), status: typeof d.status === "number" ? d.status : undefined });
      if (done.length > 500) done.splice(0, done.length - 500);
    }
    listeners.forEach((l) => l(d as NetMessage));
  });
}

export function onNet(l: (m: NetMessage) => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function netSnapshot() {
  return {
    inflight: [...inflight.values()].flatMap((x) => x.ops),
    recent: done.slice(-5).map((d) => d.op),
  };
}

/** Operations completed at or after `since` (ms epoch). */
export const completedSince = (since: number) => done.filter((d) => d.t >= since).map((d) => d.op);

/**
 * Waits until every op in `ops` has completed since `since` and no GraphQL request is in flight for
 * `idleMs`. An op that never even starts while the page stays idle for `graceMs` is treated as not
 * needed this time (e.g. an autocomplete search the replay did not have to trigger) and reported.
 */
export async function waitForNetwork(
  ops: string[],
  since: number,
  timeoutMs: number,
  idleMs = 300,
  graceMs = 1500,
  required: string[] = [],
): Promise<{ ok: boolean; missing: string[]; inflight: string[]; notStarted: string[] }> {
  const end = Date.now() + timeoutMs;
  let idleSince = inflight.size === 0 ? Date.now() : 0;
  for (;;) {
    const completed = new Set(completedSince(since));
    const begun = new Set(started.filter((d) => d.t >= since).map((d) => d.op));
    const missing = ops.filter((o) => !completed.has(o));
    if (inflight.size === 0) idleSince ||= Date.now();
    else idleSince = 0;
    const idleFor = idleSince ? Date.now() - idleSince : 0;
    if (!missing.length && idleFor >= idleMs) return { ok: true, missing: [], inflight: [], notStarted: [] };
    if (missing.length && missing.every((o) => !begun.has(o) && !required.includes(o)) && idleFor >= graceMs) return { ok: true, missing: [], inflight: [], notStarted: missing };
    if (Date.now() > end) return { ok: false, missing, inflight: [...inflight.values()].flatMap((x) => x.ops), notStarted: [] };
    await sleep(50);
  }
}
