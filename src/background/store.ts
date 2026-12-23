// Persistence: flows + settings + run logs in chrome.storage.local; UI state in storage.session.
// Sensitive variable values never reach storage (stripSensitive on every save).
import { stripSensitive } from "../flow/io";
import type { Flow } from "../flow/types";
import type { RunView, SiteRules, UiState } from "../shared/protocol";

export interface Settings {
  /** per-origin detector rules (regex strings) and learned dynamic values */
  origins: Record<string, SiteRules>;
  /** user-editable production denylist (hosts, "*.example.com" allowed) */
  prodDenylist: string[];
  /** run logs older than this are deleted (P5-14) */
  logRetentionDays: number;
  /** self-heal: ms the main selector is tried alone, and extra ms the other selectors get at the end */
  selfHeal?: { afterMs: number; extraMs: number };
}

export const DEFAULT_SELF_HEAL = { afterMs: 1500, extraMs: 3000 };

export const DEFAULT_SETTINGS: Settings = { origins: {}, prodDenylist: [], logRetentionDays: 7 };

export async function getFlows(): Promise<Record<string, Flow>> {
  return ((await chrome.storage.local.get("flows")).flows as Record<string, Flow> | undefined) ?? {};
}

export async function getFlow(id: string): Promise<Flow | undefined> {
  return (await getFlows())[id];
}

let flowWrite: Promise<void> = Promise.resolve();
/** Serialised read-modify-write so concurrent recorder messages cannot lose steps. */
export function updateFlows(fn: (flows: Record<string, Flow>) => void): Promise<void> {
  flowWrite = flowWrite.then(async () => {
    const flows = await getFlows();
    fn(flows);
    for (const [k, f] of Object.entries(flows)) flows[k] = stripSensitive(f).flow;
    await chrome.storage.local.set({ flows });
  });
  return flowWrite;
}

/** Refused save: the stored flow changed after the edit started (Phase 7 D6). */
export class StaleFlowError extends Error {}

/**
 * Saves a flow. With `baseVersion` (the version the edit started from), the save is refused when
 * the stored flow is at another version: someone else (the canvas, the panel, the recorder) saved
 * it in between, and writing now would silently drop their change.
 */
export async function saveFlow(flow: Flow, baseVersion?: number) {
  let stale: number | null = null;
  await updateFlows((all) => {
    const cur = all[flow.id];
    if (baseVersion !== undefined && cur && cur.version !== baseVersion) {
      stale = cur.version;
      return;
    }
    all[flow.id] = { ...flow, meta: { ...flow.meta, updatedAt: new Date().toISOString() } };
  });
  if (stale !== null) throw new StaleFlowError(`Not saved: "${flow.name}" changed in another window (now v${stale}, this edit started from v${baseVersion}). It shows the latest version now: do the change again.`);
}

export async function getSettings(): Promise<Settings> {
  const s = (await chrome.storage.local.get("settings")).settings as Partial<Settings> | undefined;
  return { ...DEFAULT_SETTINGS, ...s };
}

export async function saveSettings(s: Settings) {
  await chrome.storage.local.set({ settings: s });
}

/** Admin-managed denylist (chrome.storage.managed, enterprise policy). Read-only; union with local. */
export async function managedDenylist(): Promise<string[]> {
  try {
    const m = await chrome.storage.managed.get("prodDenylist");
    return Array.isArray(m.prodDenylist) ? m.prodDenylist.filter((x: unknown): x is string => typeof x === "string") : [];
  } catch {
    return []; // no policy installed
  }
}

export async function effectiveDenylist(): Promise<string[]> {
  return [...new Set([...(await managedDenylist()), ...(await getSettings()).prodDenylist])];
}

// ---- run logs (local only, never synced; P5-14) ---------------------------------------------
// Saved while the run goes (not only at the end), so a failed run, or one cut off by closing the
// browser, still has its log after the panel or Chrome is opened again.
export type StoredRun = Omit<RunView, "inspector" | "prompt" | "checkpoint">;
const MAX_RUNS = 50;

let runWrites: Promise<unknown> = Promise.resolve();
/** All writes to "runs" go one after the other, so a save never undoes a delete (or the reverse). */
function editRuns(change: (runs: StoredRun[]) => StoredRun[]) {
  const next = runWrites.then(async () => {
    const runs = ((await chrome.storage.local.get("runs")).runs as StoredRun[] | undefined) ?? [];
    let out = change(runs).slice(-MAX_RUNS);
    // storage.local holds about 10 MB: drop the oldest runs rather than lose the newest.
    for (;;) {
      try {
        await chrome.storage.local.set({ runs: out });
        return;
      } catch (e) {
        if (out.length <= 1 || !/quota/i.test(String(e))) throw e;
        out = out.slice(Math.ceil(out.length / 4));
      }
    }
  });
  runWrites = next.catch(() => undefined);
  return next;
}

/** Adds the run, or replaces the saved copy of the same run. */
export async function saveRun(run: RunView) {
  const { inspector: _i, prompt: _p, checkpoint: _c, ...rest } = run;
  const copy = JSON.parse(JSON.stringify(rest)) as StoredRun;
  await editRuns((runs) => {
    const at = runs.findIndex((r) => r.runId === copy.runId);
    if (at >= 0) runs[at] = copy;
    else runs.push(copy);
    return runs;
  });
}

/** Deletes one run's log, or all of them. */
export function deleteRuns(runId?: string) {
  return editRuns((runs) => (runId ? runs.filter((r) => r.runId !== runId) : []));
}

export async function purgeRuns(now = Date.now()) {
  const days = (await getSettings()).logRetentionDays;
  let removed = 0;
  await editRuns((runs) => {
    const kept = runs.filter((r) => now - r.startedAt <= days * 86_400_000);
    removed = runs.length - kept.length;
    return kept;
  });
  return removed;
}

// ---- UI state -------------------------------------------------------------------------------
export const ui: UiState = { recording: null, target: null, run: null, picking: null };

/**
 * Chrome stops an idle MV3 service worker after ~30 s, which wipes `ui`. Recording and the target
 * tab survive in session storage; a run cannot (its loop lives in the old worker).
 */
export async function restoreUi() {
  const saved = (await chrome.storage.session.get("ui")).ui as UiState | undefined;
  // The "keep typed values?" question outlives a service-worker restart (its values wait in session storage).
  ui.keepAsk = saved?.keepAsk ?? null;
  if (!saved?.target) return;
  const tab = await chrome.tabs.get(saved.target.tabId).catch(() => null);
  if (!tab) return;
  ui.target = saved.target;
  ui.recording = saved.recording ?? null;
}

let publishing: Promise<void> = Promise.resolve();
export function publish() {
  const snapshot = JSON.parse(JSON.stringify(ui)) as UiState;
  publishing = publishing.then(() => chrome.storage.session.set({ ui: snapshot }));
  if (snapshot.run) persistRun(snapshot.run);
  return publishing;
}

// The run log on disk follows the live run: at most once a second while steps pass, and at once
// when the run fails, pauses or ends (the moments someone comes back to read it).
let lastRunSave = 0;
let runSaveTimer: ReturnType<typeof setTimeout> | null = null;
function persistRun(run: RunView) {
  const now = Date.now();
  const urgent = run.status !== "running";
  if (urgent || now - lastRunSave >= 1000) {
    if (runSaveTimer) clearTimeout(runSaveTimer);
    runSaveTimer = null;
    lastRunSave = now;
    void saveRun(run).catch(() => undefined);
    return;
  }
  if (runSaveTimer) return;
  runSaveTimer = setTimeout(() => {
    runSaveTimer = null;
    lastRunSave = Date.now();
    if (ui.run) void saveRun(ui.run).catch(() => undefined);
  }, 1000 - (now - lastRunSave));
}

export function notify(level: "info" | "error", text: string) {
  ui.message = { level, text, at: Date.now() };
  return publish();
}
