// Side panel UI (Phases 2–5): flows, step cards with strategy chips, record / run (with debugging),
// import / export, variables & datasets, settings. Vanilla DOM, re-rendered from storage state.
import { parseCsv, parseJsonRows, toCsv } from "../flow/csv";
import { exportFlowJson, hostDenied, importFlowJson, originAllowed, runOrigin, toOrigin, type ImportSummary } from "../flow/io";
import {
  addGroup, deleteGroupWithSteps, emptyGroups, groupAsFlow, groupById, groupTree, inGroup, makeGroup, makeSubgroup, moveGroup, moveStep, moveStepTo, moveVariable,
  groupEnd, groupPath, planStack, producedVars, prune, renameGroup, scopeFlow, selectSteps, ungroup, usedVars, varLabel, type RunSelection, type StackPlan,
} from "../flow/groups";
import { autoGroup } from "../flow/auto-group";
import { flowToPlaywright } from "../flow/playwright";
import { chronophotograph, imagesZip, stepsVideo } from "./evidence";
import { cleanSubfolder, describeDownloadDir, dirOf, downloadsRoot, downloadTarget } from "../shared/download-path";
import { substitute } from "../flow/template";
import { pagePlan, revealer, samePage, shortUrl, stepLabel, stepNumber, summary } from "../flow/describe-step";
import { importPlaywright } from "../flow/playwright-import";
import { FLOW_SCHEMA, newId, TARGET_STEPS, type Flow, type Step, type VariableDef } from "../flow/types";
import { describeLocator, KNOWN_PATTERNS, specFromJSON, type Candidate, type TargetSpec } from "../selector";
import { PANEL_PORT, type CaptureMode, type PanelCmd, type RunMode, type StepCapture, type StepRunLog, type UiState } from "../shared/protocol";

// ---- state -------------------------------------------------------------------------------------
let ui: UiState = { recording: null, target: null, run: null, picking: null };
type StoredRun = Omit<NonNullable<UiState["run"]>, "inspector" | "prompt" | "checkpoint">;
let flows: Record<string, Flow> = {};
let settings: { origins: Record<string, { allow?: string[]; deny?: string[]; learned?: string[]; disabledPatterns?: string[] }>; prodDenylist: string[]; logRetentionDays: number; selfHeal?: { afterMs: number; extraMs: number }; downloads?: DownloadSettings } = { origins: {}, prodDenylist: [], logRetentionDays: 7 };
/** Where exports go: a subfolder of Chrome's Downloads folder, and that folder once an export revealed it. */
type DownloadSettings = { subfolder?: string; saveAs?: boolean; root?: string };
let managed: string[] = [];
let flowId = "";
let tab: "steps" | "data" | "logs" | "settings" = "steps";
/** Saved run logs (chrome.storage.local "runs"), newest last. */
let runs: StoredRun[] = [];
/** names of the values kept (encrypted) per flow; the values themselves never reach the panel */
let keptNames: Record<string, string[]> = {};
const namesOfKept = (v: unknown) => Object.fromEntries(Object.entries((v as Record<string, object> | undefined) ?? {}).map(([id, m]) => [id, Object.keys(m)]));
const isKept = (flowId: string, name: string) => !!keptNames[flowId]?.includes(name);
/** keep-box checkboxes the person unticked */
const keepUnticked = new Set<string>();
let openRunId = "";
let logsAllFlows = false;
const expanded = new Set<string>();
const counts: Record<string, number[]> = {};
const dismissedDrift = new Set<string>();
type ImportReview = ({ flow: Flow; summary: ImportSummary; notes?: string[]; source?: string } | { problems: Array<{ path: string; message: string }>; notes?: string[] }) & { file?: string };
let importReview: ImportReview | null = null;
/** Several files picked at once: the reviews still to show, and the flows imported so far (F6.4c). */
let importQueue: { rest: ImportReview[]; total: number; imported: string[] } | null = null;
/** After a multi-file import: offer to stack what was imported. */
let importDone: { ids: string[]; total: number } | null = null;
/** Import ▾ → Paste flow JSON: the pasted text, and why it could not be read. */
let pasteBox: { text: string; error?: string } | null = null;
/** Export ▾ → Copy flow JSON: a short "copied" note. */
let copiedNote: { text: string; timer: ReturnType<typeof setTimeout> } | null = null;
/** In-panel confirmation (the side panel cannot rely on window.confirm). */
let confirmBox: { title: string; text: string; ok: string; onOk: () => void } | null = null;
/** Checkpoint modal: "Don't ask again for this run" (kept across re-renders until answered). */
let checkpointSkipRest = false;
const askConfirm = (title: string, text: string, ok: string, onOk: () => void) => { confirmBox = { title, text, ok, onOk }; render(); };
let openMenu = "";
/** True while the flow selector is swapped for its inline rename field. */
let renamingFlow = false;
/** Optional name fields opened with their ✎ button (key → typed text); closed ones take no room. */
const nameDrafts = new Map<string, string>();
// ---- step groups (Phase 6): panel memory only --------------------------------------------------
/** steps chosen for "Group selected" */
const selected = new Set<string>();
let lastSelected = "";
/** collapsed groups (until the panel closes) */
const collapsed = new Set<string>();
/** the step being dragged by its ⠿ handle (dragover cannot read the drag data) */
let dragStep = "";

// Auto-scroll while a step is dragged: near the top (below the sticky run panel) or the bottom of the
// panel, the page scrolls, faster the closer the pointer is to the edge. Capture phase, because the
// drop targets stop dragover from bubbling.
const DRAG_EDGE_PX = 56;
const DRAG_MAX_SPEED = 22; // px per tick
const DRAG_TICK_MS = 16;
let dragY = -1;
let dragScrollTimer = 0;
/** One scroll step; false when the pointer is out of the edge zones or the page cannot scroll further. */
function dragScrollTick(): boolean {
  if (!dragStep || dragY < 0) return false;
  const sticky = document.querySelector(".run-panel")?.getBoundingClientRect();
  const top = sticky && sticky.top <= 1 && sticky.bottom > 0 ? sticky.bottom : 0;
  const bottom = window.innerHeight;
  const speed = (depth: number) => Math.ceil(DRAG_MAX_SPEED * Math.min(1, depth / DRAG_EDGE_PX));
  const dy = dragY < top + DRAG_EDGE_PX ? -speed(top + DRAG_EDGE_PX - dragY) : dragY > bottom - DRAG_EDGE_PX ? speed(dragY - (bottom - DRAG_EDGE_PX)) : 0;
  if (!dy) return false;
  const before = window.scrollY;
  window.scrollBy({ top: dy, behavior: "instant" });
  return window.scrollY !== before;
}
function stopDragScroll() {
  dragY = -1;
  if (dragScrollTimer) clearInterval(dragScrollTimer);
  dragScrollTimer = 0;
}
// A timer, not requestAnimationFrame: it keeps scrolling while the pointer rests at the edge, even
// when the browser sends no new dragover and produces no frames during the drag.
document.addEventListener("dragover", (e) => {
  if (!dragStep) return;
  dragY = e.clientY;
  if (!dragScrollTimer && dragScrollTick()) {
    dragScrollTimer = window.setInterval(() => { if (!dragScrollTick()) { clearInterval(dragScrollTimer); dragScrollTimer = 0; } }, DRAG_TICK_MS);
  }
}, true);
document.addEventListener("drop", stopDragScroll, true);
document.addEventListener("dragend", stopDragScroll, true);

/** Step card hover: the card under the pointer outlines its element in the page (same toggle as Find step on hover). */
let hoverCard = "";
let hoverCardTimer: ReturnType<typeof setTimeout> | null = null;
let hoverCardAsk: Promise<unknown> | null = null;
/** the hovered step whose element is not on the page now (the card offers to open its page) */
let hoverMiss: { stepId: string; frame?: boolean; url?: string } | null = null;
/** the new group whose title gets the focus after "+ Add group" */
let focusGroup = "";
/** the action each group panel's "Pick to add step" uses */
const groupAction: Record<string, Step["type"]> = {};
// ---- Find step on hover: hovering a page element a step uses scrolls to that step ----------------------------
/** pending "save while typing" of a variable's default, per variable */
const defaultTimers: Record<string, ReturnType<typeof setTimeout>> = {};
/** The group panel clicked: it and its elements in the page are highlighted in yellow (click again: off). */
let litGroup: { flowId: string; groupId: string; info?: string } | null = null;
function lightGroup(f: Flow, gid: string | null) {
  litGroup = gid ? { flowId: f.id, groupId: gid } : null;
  render();
  void cmd<{ found: number; missing: number; frame: number; total: number } | false>({ type: "group:highlight", flowId: f.id, groupId: gid }).catch(() => false as const).then((r) => {
    if (!gid || litGroup?.groupId !== gid) return;
    litGroup.info = !r ? "Not shown: no page to outline in, or a run, recording or pick is on."
      : !r.total ? "Its steps have no element in the page."
      : `${r.found} of ${r.total} element${r.total === 1 ? "" : "s"} on this page${r.missing ? ` · ${r.missing} not shown now` : ""}${r.frame ? ` · ${r.frame} in a frame` : ""}`;
    render();
  });
}
/** After a step card's outline: the lit group's outlines come back. */
function relightGroup(f: Flow) {
  if (litGroup && litGroup.flowId === f.id && groupById(f, litGroup.groupId)) void cmd({ type: "group:highlight", flowId: f.id, groupId: litGroup.groupId }).catch(() => undefined);
}
/** Always on (no checkbox): off only while recording, running or picking. An old "off" choice is ignored. */
const hoverFind = true;
/** The steps the hovered page element belongs to; i is the one shown (Next cycles). */
let hoverHit: { stepIds: string[]; i: number; at: number } | null = null;
/** What the background was last told, so it is told again only when the flow, its version or the tab changes. */
let hoverSent = "";
/** groups left out of runs until the panel closes (never saved in the flow) */
const skipGroups = new Set<string>();
/** what ▶ Run runs, per flow: "all", "from:<group>" or "only:<group>" */
const runScope: Record<string, string> = {};
let stackBox: { into: boolean; newId: string; picks: Array<{ flowId: string; groupId?: string }>; position: string; nest: Record<number, "group" | "side">; choices: Record<string, string>; renames: Record<string, string> } | null = null;
/** "Undo stack" for 30 s after stacking; "Undo auto group" until Keep (or the panel closes) */
let undo: { flowId: string; prev: Flow | null; until: number; text: string; label?: string; keep?: boolean } | null = null;
let mode: RunMode = { dryRun: false, highlight: false, pauseBeforeEach: false, capture: "off", annotateHighlight: true, ...loadCapturePrefs() };

/** Capture settings are a per-browser convenience; nothing breaks if storage is unavailable. */
function loadCapturePrefs(): Partial<RunMode> {
  try {
    return JSON.parse(localStorage.getItem("sr-capture") ?? "{}") as Partial<RunMode>;
  } catch {
    return {};
  }
}
function saveCapturePrefs() {
  try {
    localStorage.setItem("sr-capture", JSON.stringify({ capture: mode.capture, annotateHighlight: mode.annotateHighlight, stepDelayMs: mode.stepDelayMs }));
  } catch {
    /* private window or blocked storage */
  }
}
/** run-time variable values (memory only; never stored) */
const runVars: Record<string, string> = {};
/** dataset rows (memory only) */
let dataset: { columns: string[]; rows: Array<Record<string, string>>; source: string } | null = null;
let datasetError = "";
let addAction: Step["type"] = "click";
let lastError = "";
/** The background message the user closed with ✕ (by its time), so it stays hidden. */
let closedMessageAt = 0;
let allSites = false;
const ALL_SITES = ["https://*/*", "http://*/*"];
const refreshAllSites = () => void chrome.permissions.contains({ origins: ALL_SITES }).then((v) => { if (v !== allSites) { allSites = v; render(); } });

const flow = (): Flow | undefined => flows[flowId];

async function cmd<T = unknown>(c: PanelCmd): Promise<T> {
  const r = (await chrome.runtime.sendMessage(c)) as { ok: boolean; value?: T; error?: string };
  if (!r?.ok) {
    lastError = r?.error ?? "no answer from the extension";
    render();
    throw new Error(lastError);
  }
  lastError = "";
  return r.value as T;
}
const fire = (c: PanelCmd) => void cmd(c).catch(() => undefined);

async function saveFlow(f: Flow) {
  // The version this edit started from: the save is refused when another window (the flow
  // canvas) saved the flow in between, instead of silently dropping that change (Phase 7 D6).
  const base = f.version;
  f.version++;
  flows[f.id] = f;
  try {
    await cmd({ type: "flow:save", flow: f, baseVersion: base });
  } catch (e) {
    flows = ((await chrome.storage.local.get("flows")).flows as Record<string, Flow> | undefined) ?? {};
    render();
    throw e;
  }
}

/**
 * Changes the flow as it is now (not as it was when the panel was drawn), so quick edits in a
 * row build on each other instead of the later one being refused or undoing the earlier one.
 * A refused save shows its reason.
 */
function updateFlow(flowId: string, change: (cur: Flow) => Flow | null) {
  const cur = flows[flowId];
  if (!cur) return Promise.resolve();
  const next = change(cur);
  if (!next || JSON.stringify(next) === JSON.stringify(cur)) return Promise.resolve();
  return saveFlow({ ...next }).catch((e: unknown) => {
    lastError = e instanceof Error ? e.message : String(e);
    render();
  });
}

// ---- flow canvas (Phase 7): the open flow in its own tab -----------------------------------
/** The canvas tab, when one is open: its tab, window and flow. */
let canvasOpen: { tabId: number; windowId: number; flowId: string } | null = null;
const CANVAS_URL = chrome.runtime.getURL("canvas.html");
async function findCanvas() {
  const ctx = (await chrome.runtime.getContexts({ contextTypes: ["TAB" as chrome.runtime.ContextType] }).catch(() => [])).find((c) => c.documentUrl?.startsWith(CANVAS_URL));
  const next = ctx && ctx.tabId >= 0 ? { tabId: ctx.tabId, windowId: ctx.windowId, flowId: new URL(ctx.documentUrl!).searchParams.get("flow") ?? "" } : null;
  if (JSON.stringify(next) !== JSON.stringify(canvasOpen)) {
    canvasOpen = next;
    render();
  }
  return next;
}
chrome.windows.onRemoved.addListener(() => void findCanvas());
chrome.windows.onCreated.addListener(() => void findCanvas());
chrome.tabs.onRemoved.addListener(() => void findCanvas());
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.status === "complete") void findCanvas(); });

/**
 * P7-1, D2: opens the canvas on the open flow in a new tab next to the page under test, or brings
 * the open canvas tab to the front on it. `back` is the page's tab: Back to panel returns there.
 */
async function openCanvas() {
  const f = flow();
  if (!f) return;
  const page = ui.target ? await chrome.tabs.get(ui.target.tabId).catch(() => null) : null;
  const url = `${CANVAS_URL}?flow=${encodeURIComponent(f.id)}${page?.id !== undefined ? `&back=${page.id}` : ""}`;
  const open = await findCanvas();
  if (open) {
    if (open.flowId !== f.id) await chrome.tabs.update(open.tabId, { url });
    await chrome.tabs.update(open.tabId, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    // a normal browser window: the panel itself may sit in a popup window, which holds no tabs
    const win = page?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null))?.id;
    const tab = await chrome.tabs.create({ url, active: true, ...(win !== undefined ? { windowId: win } : {}), ...(page ? { index: page.index + 1 } : {}) });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
  }
  void findCanvas();
}

// ---- tiny DOM helper -----------------------------------------------------------------------------
type Kid = Node | string | number | null | undefined | false | Kid[];
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> | null = null, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "testid") el.setAttribute("data-testid", String(v));
    else if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else if (k === "checked") (el as HTMLInputElement).checked = !!v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of (kids as unknown[]).flat(5) as Kid[]) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS: Record<string, string> = {
  stop: "M4 4h8v8H4z",
};
/** ✎: a pencil, the rename / name buttons. */
function pencilIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", "M11 2.5l2.5 2.5L6 12.5H3.5V10zM9.5 4l2.5 2.5");
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "1.5");
  p.setAttribute("stroke-linejoin", "round");
  svg.append(p);
  return svg;
}
/** The ✎ button that opens an edit field in place. */
function editButton(testid: string, label: string, onclick: () => void) {
  return h("button", { class: "sm icon edit", testid, title: label, "aria-label": label, onclick }, pencilIcon());
}
/**
 * An optional name: only a ✎ button until it is clicked, then a field in its place (focused).
 * Esc closes it again (the default name is used); read the text with draftName(key).
 */
function optionalName(key: string, props: Record<string, unknown>, label: string) {
  if (!nameDrafts.has(key)) return editButton(`${props.testid}-edit`, label, () => { nameDrafts.set(key, ""); render(); });
  const el = h("input", {
    ...props, value: nameDrafts.get(key),
    oninput: () => nameDrafts.set(key, el.value),
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); nameDrafts.delete(key); renderPending = true; el.blur(); } },
  }) as HTMLInputElement;
  if (!nameDrafts.get(key)) setTimeout(() => { if (el.isConnected && document.activeElement !== el) el.focus(); });
  return el;
}
/** The text typed in an optional name field (empty when it was not opened); closes the field. */
function draftName(key: string) {
  const v = nameDrafts.get(key)?.trim() ?? "";
  nameDrafts.delete(key);
  return v;
}
/** ⤢: four corners, the canvas button. */
function canvasIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", "M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4");
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "1.6");
  svg.append(p);
  return svg;
}
/** A small inline icon (stroke follows currentColor). */
function icon(name: keyof typeof ICONS) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", ICONS[name]);
  if (name === "stop") { p.setAttribute("fill", "currentColor"); p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-linejoin", "round"); p.setAttribute("stroke-width", "1.5"); }
  else { p.setAttribute("fill", "none"); p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "1.8"); p.setAttribute("stroke-linecap", "round"); }
  svg.append(p);
  return svg;
}

// Click feedback: one delegated listener, so re-rendering with replaceChildren needs no re-binding.
// A ripple lives inside its control; if the control is gone (re-render) the span goes with it.
document.addEventListener("pointerdown", (e) => {
  try {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const el = (e.target as Element | null)?.closest?.<HTMLElement>("button, [role=tab], summary, .chip");
    if (!el || (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const size = Math.max(r.width, r.height) * 2;
    const dot = document.createElement("span");
    dot.className = "ripple";
    dot.setAttribute("aria-hidden", "true");
    dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
    el.append(dot);
    // animationend can be skipped (element hidden, tab in background): a timer is the backstop.
    const done = () => dot.remove();
    dot.addEventListener("animationend", done, { once: true });
    setTimeout(done, 700);
  } catch { /* a missing ripple must never break a click */ }
}, true);

/** The last export and where Chrome saved it, shown under the header until closed. */
let savedNote: { seq: number; name: string; state: "saving" | "saved" | "failed"; id?: number; path?: string; error?: string } | null = null;
let saveSeq = 0;

/** Resolves when Chrome has finished (or given up on) the download, with its final state. */
function downloadDone(id: number): Promise<chrome.downloads.DownloadItem | undefined> {
  return new Promise((resolve) => {
    const check = async () => {
      const [item] = await chrome.downloads.search({ id });
      if (!item || item.state !== "in_progress") { chrome.downloads.onChanged.removeListener(onChange); resolve(item); }
    };
    const onChange = (d: chrome.downloads.DownloadDelta) => { if (d.id === id && (d.state || d.error)) void check(); };
    chrome.downloads.onChanged.addListener(onChange);
    void check(); // it may have finished before the listener was added
  });
}

/**
 * Saves an export into the Downloads folder (or the subfolder chosen in Settings) and then shows
 * the full path it was saved to. Without the downloads API (old build) it falls back to a link.
 */
async function download(name: string, text: string | Blob, type = "application/json") {
  const url = URL.createObjectURL(text instanceof Blob ? text : new Blob([text], { type }));
  const seq = ++saveSeq;
  const prefs = settings.downloads ?? {};
  const note = (n: Omit<NonNullable<typeof savedNote>, "seq" | "name">) => { if (seq === saveSeq) { savedNote = { seq, name, ...n }; render(); } };
  if (!chrome.downloads?.download) {
    const a = h("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
    note({ state: "saved", path: describeDownloadDir(undefined, prefs.root).path });
    return;
  }
  note({ state: "saving" });
  try {
    const id = await chrome.downloads.download({ url, filename: downloadTarget(prefs.subfolder, name), saveAs: !!prefs.saveAs, conflictAction: "uniquify" });
    note({ state: "saving", id });
    const item = await downloadDone(id);
    if (item?.state !== "complete") throw new Error(item?.error === "USER_CANCELED" ? "cancelled" : item?.error ?? "the download disappeared");
    note({ state: "saved", id, path: item.filename });
    // Learn the Downloads folder (not when the person picked another place in the save dialog).
    const root = prefs.saveAs ? undefined : downloadsRoot(dirOf(item.filename), prefs.subfolder);
    if (root && root !== prefs.root) { settings = { ...settings, downloads: { ...settings.downloads, root } }; await chrome.storage.local.set({ settings }); }
  } catch (e) {
    note({ state: "failed", error: e instanceof Error ? e.message : String(e) });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function savedNotice() {
  const n = savedNote;
  if (!n) return null;
  const close = h("button", { class: "sm ghost close", testid: "sr-saved-close", "aria-label": "Close this message", title: "Close", onclick: () => { savedNote = null; render(); } }, "✕");
  if (n.state === "failed") return h("div", { class: "notice error closable", testid: "sr-saved", role: "alert", style: "width:100%" }, h("span", null, `Could not save ${n.name}: ${n.error}`), close);
  return h("div", { class: "notice info closable", testid: "sr-saved", role: "status", style: "width:100%" },
    h("span", null,
      n.state === "saving" ? `Saving ${n.name}…` : h("span", null, "Saved to ", h("code", { testid: "sr-saved-path" }, n.path ?? n.name)),
      n.state === "saved" && n.id !== undefined && h("button", { class: "sm", testid: "sr-saved-show", style: "margin-left:8px", onclick: () => chrome.downloads.show(n.id as number) }, "Show in folder")),
    close);
}

// ---- helpers -------------------------------------------------------------------------------------
const STRATEGY_LABEL: Record<string, string> = { testid: "Test-id", role: "Role + name", label: "Label", placeholder: "Placeholder", aria: "Aria / title", name: "Name attr", id: "Id", text: "Text", css: "CSS", xpath: "XPath" };
const targetOf = (s: Step): TargetSpec | undefined => (s as { target?: TargetSpec }).target;
const health = (t?: TargetSpec) => {
  const c = t?.candidates[t.active];
  if (!c) return null;
  return c.score >= 80 ? { cls: "ok", text: `stable ${c.score}` } : c.score >= 50 ? { cls: "warn", text: `warn ${c.score}` } : { cls: "bad", text: `fragile ${c.score}` };
};


// ---- render ----------------------------------------------------------------------------------------
let renderPending = false;
function render() {
  // Do not rebuild under the user's cursor: wait until the field loses focus.
  const a = document.activeElement;
  // (Selects, checkboxes and file inputs hold no half-typed text: never postpone for them.)
  // Nor while a step is dragged: rebuilding removes the dragged card and cancels the drag.
  if (dragStep || (a && a !== document.body && a.matches("input:not([type=checkbox]):not([type=file]):not([type=radio]), textarea") && a.closest("#app"))) {
    renderPending = true;
    return;
  }
  renderPending = false;
  const app = document.getElementById("app")!;
  // The run log is rebuilt on every update: keep it on the latest line, unless the user scrolled up to read.
  const oldLog = app.querySelector<HTMLElement>('[data-testid="sr-run-log"]');
  const logTop = oldLog?.scrollTop ?? 0;
  const logStick = !oldLog || oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 24;
  app.replaceChildren(header(), toolbar(), flowBar(), ...[keepBox()].filter((x): x is HTMLElement => !!x), tabs(), body(), ...modals());
  const newLog = app.querySelector<HTMLElement>('[data-testid="sr-run-log"]');
  if (newLog) newLog.scrollTop = logStick ? newLog.scrollHeight : logTop;
  syncHoverFind();
  if (focusGroup) {
    const t = document.querySelector<HTMLInputElement>(`[data-testid="sr-group-name-${focusGroup}"]`);
    if (t) { focusGroup = ""; t.scrollIntoView({ block: "nearest" }); t.focus(); t.select(); }
  }
  // An open menu stays inside the panel, whichever side of the toolbar its button wrapped to.
  for (const list of document.querySelectorAll<HTMLElement>(".menu-list")) {
    const r = list.getBoundingClientRect();
    if (r.left < 4) Object.assign(list.style, { left: "0", right: "auto" });
    else if (r.right > window.innerWidth - 4) Object.assign(list.style, { left: "auto", right: "0" });
  }
}
document.addEventListener("focusout", () => setTimeout(() => renderPending && render(), 0));
// Menus close on a click elsewhere or Escape.
document.addEventListener("click", (e) => { if (openMenu && !(e.target as Element | null)?.closest?.(".menu")) { openMenu = ""; render(); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && (openMenu || confirmBox)) { openMenu = ""; confirmBox = null; render(); } });
document.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f" && flow()) { e.preventDefault(); void openCanvas(); } });

/** The installed extension version, from the manifest (shown next to the name in the header). */
const APP_VERSION = chrome.runtime.getManifest().version;

function header() {
  const t = ui.target;
  return h("header", null,
    h("a", { class: "brand", href: "https://saber.kantongstudio.com", target: "_blank", rel: "noopener noreferrer", testid: "sr-brand", title: "Saber: smart browser recorder. Open saber.kantongstudio.com" }, h("img", { src: "icons/icon-48.png", alt: "", width: 20, height: 20, class: "logo" }), h("strong", null, "Saber")),
    h("span", { class: "version", testid: "sr-version", title: `Saber version ${APP_VERSION}` }, `v${APP_VERSION}`),
    !ui.recording && h("span", { class: "status" }, "Ready"),
    h("span", { class: "target", testid: "sr-target", title: t?.origin }, t ? `Target: ${t.origin}` : "No target tab: open the app in a tab"),
    !t && !ui.needsAccess && h("button", { class: "sm", testid: "sr-find-target", onclick: () => fire({ type: "state:get" }) }, "Find tab"),
    !t && ui.needsAccess && h("div", { class: "notice", testid: "sr-access", style: "width:100%" },
      h("div", null, `Saber is not allowed on ${ui.needsAccess} yet.`),
      h("div", { class: "row" },
        h("button", { class: "sm", testid: "sr-allow-site", onclick: () => void grantOrigin(ui.needsAccess as string) }, "Allow on this site"),
        h("button", { class: "sm", testid: "sr-allow-all", onclick: () => void grantAllSites() }, "Allow on all sites"))),
    ui.recording && h("span", { class: "badge bad", testid: "sr-recording" }, "● recording"),
    h("button", { class: "sm ghost icon canvas-btn", testid: "sr-open-canvas", disabled: !flow(), title: "Open flow canvas, fullscreen (⌘⇧F / Ctrl+Shift+F)", "aria-label": "Open flow canvas, fullscreen", onclick: () => void openCanvas() }, canvasIcon()),
    canvasOpen && h("div", { class: "notice info", testid: "sr-canvas-open", role: "status", style: "width:100%" },
      h("span", null, canvasOpen.flowId === flow()?.id ? "This flow is open in the canvas tab. Edits in either place save to the same flow." : "The canvas tab is open on another flow."),
      h("button", { class: "sm", testid: "sr-canvas-show", onclick: () => void openCanvas() }, canvasOpen.flowId === flow()?.id ? "Show" : "Show this flow")),
    copiedNote && h("div", { class: "notice info", testid: "sr-copied", role: "status", style: "width:100%" }, h("span", null, copiedNote.text)),
    savedNotice(),
    (lastError || (ui.message?.level === "error" && ui.message.at !== closedMessageAt)) && h("div", { class: "notice error closable", testid: "sr-error", role: "alert", style: "width:100%" },
      h("span", null, lastError || ui.message?.text),
      h("button", { class: "sm ghost close", testid: "sr-error-close", "aria-label": "Close this message", title: "Close", onclick: () => { lastError = ""; if (ui.message) closedMessageAt = ui.message.at; render(); } }, "✕")),
  );
}

function toolbar() {
  const f = flow();
  const busy = !!ui.run && ["running", "paused", "checkpoint", "prompt", "failed"].includes(ui.run.status);
  return h("div", { style: "display:grid;gap:8px" }, h("div", { class: "actions" },
    h("button", { testid: "sr-record", class: ui.recording ? "rec-on" : "danger", "aria-pressed": String(!!ui.recording), title: f ? "Record new steps and append them to this flow" : "Record a new flow", disabled: !!ui.recording || busy, onclick: () => fire({ type: "rec:start", flowId: f?.id }) }, h("span", { class: "rec-dot" }), f ? "Record" : "Record new"),
    h("button", { testid: "sr-run", class: "primary", disabled: !f || !!ui.recording, title: busy ? "Stop this run and run the flow again from the start" : undefined, onclick: () => startRun() }, busy ? "↻ Run again" : "▶ Run"),
    h("button", { testid: "sr-stop", class: "icon", "aria-label": "Stop recording", title: "Stop recording", disabled: !ui.recording, onclick: () => fire({ type: "rec:stop" }) }, icon("stop"))),
  h("div", { class: "tools" },
    menu("import", "Import ▾", [
      { testid: "sr-import-json", label: "Flow JSON (.json, one or more)", run: () => (document.getElementById("sr-import-file") as HTMLInputElement).click() },
      { testid: "sr-import-paste", label: "Paste flow JSON", run: () => { pasteBox = { text: "" }; render(); } },
      { testid: "sr-import-pw", label: "Playwright test (.spec.ts / .js, one or more)", run: () => (document.getElementById("sr-import-pw-file") as HTMLInputElement).click() },
    ]),
    h("input", { type: "file", id: "sr-import-file", testid: "sr-import-file", accept: ".json,application/json", multiple: true, class: "sr", onchange: onImportFile }),
    h("input", { type: "file", id: "sr-import-pw-file", testid: "sr-import-pw-file", accept: ".ts,.js,.mjs,.cjs,text/plain", multiple: true, class: "sr", onchange: onImportPwFile }),
    // stacking is done in the canvas: drag a saved flow (or one of its groups) into the line
    h("button", { testid: "sr-stack-canvas", disabled: !f, title: f ? "Open the canvas: drag saved flows into the line" : "Open a flow first", onclick: () => void openCanvas() }, "⧉ Open canvas"),
    menu("export", "Export ▾", [
      { testid: "sr-export", label: "Flow JSON (.json)", disabled: !f, run: () => f && download(`${f.id}.flow.json`, exportFlowJson(f)) },
      { testid: "sr-export-copy", label: "Copy flow JSON", disabled: !f, run: () => f && void copyFlow(f) },
      { testid: "sr-export-pw", label: "Playwright test (.spec.ts)", disabled: !f, run: () => f && download(`${f.id}.spec.ts`, flowToPlaywright(f), "text/plain") },
    ]),
  ));
}

/** A small drop-down menu: one button that opens a list of options. */
function menu(id: string, label: string, items: Array<{ testid: string; label: string; disabled?: boolean; run: () => void }>, testid = `sr-${id}-menu`, aria?: string) {
  const open = openMenu === id;
  return h("div", { class: "menu" },
    h("button", { class: "sm ghost", testid, "aria-haspopup": "menu", "aria-expanded": String(open), "aria-label": aria, onclick: () => { openMenu = open ? "" : id; render(); } }, label),
    open && h("div", { class: "menu-list", role: "menu" },
      ...items.map((it) => h("button", { class: "sm ghost", role: "menuitem", testid: it.testid, disabled: !!it.disabled, onclick: () => { openMenu = ""; render(); it.run(); } }, it.label))));
}

function flowBar() {
  const f = flow();
  const ids = Object.keys(flows).sort((a, b) => (flows[b].meta.updatedAt ?? "").localeCompare(flows[a].meta.updatedAt ?? ""));
  const targets = f?.steps.map(targetOf).filter(Boolean) as TargetSpec[] | undefined;
  const hs = targets?.map((t) => health(t)?.cls) ?? [];
  return h("div", { class: "row" },
    f && !renamingFlow && editButton("sr-rename-flow", "Rename this flow", () => { renamingFlow = true; render(); }),
    f && renamingFlow ? flowNameField(f) : h("select", { testid: "sr-flow-select", "aria-label": "Flow", onchange: (e: Event) => { flowId = (e.target as HTMLSelectElement).value; render(); } },
      h("option", { value: "" }, ids.length ? "— select a flow —" : "— no flows yet —"),
      ...ids.map((id) => { const o = h("option", { value: id }, flows[id].name); o.selected = id === flowId; return o; })),
    h("button", { class: "sm", testid: "sr-new-flow", onclick: () => void newFlow() }, "+ New"),
    f && h("button", { class: "sm danger", testid: "sr-delete-flow", title: "Delete this flow", onclick: () => askConfirm("Delete flow?", `Delete "${f.name}" (${f.steps.length} steps)? This cannot be undone. Export it first if you may need it again.`, "Delete flow", () => { fire({ type: "flow:delete", flowId: f.id }); flowId = ""; }) }, "Delete"),
    f && healthBar(f.steps.length, hs.filter((x) => x === "ok").length, hs.filter((x) => x === "warn").length, hs.filter((x) => x === "bad").length),
  );
}

/** Inline rename: takes the selector's place. Enter or leaving the field saves, Esc cancels. */
function flowNameField(f: Flow) {
  const done = (save: boolean, el: HTMLInputElement) => {
    if (!renamingFlow) return;
    renamingFlow = false;
    const name = el.value.trim();
    if (save && name && name !== f.name) void saveFlow({ ...f, name });
    // render() waits while a text field has focus; the panel's focusout handler then rebuilds it
    renderPending = true;
    if (document.activeElement === el) el.blur();
  };
  const el = h("input", {
    testid: "sr-flow-name", "aria-label": "Flow name", value: f.name,
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") done(true, el); else if (e.key === "Escape") { e.stopPropagation(); done(false, el); } },
    onblur: () => done(true, el),
  }) as HTMLInputElement;
  setTimeout(() => { if (el.isConnected) { el.focus(); el.select(); } });
  return el;
}

/** Selector health: a thin stacked bar plus a legend. The text keeps the counts. */
function healthBar(total: number, ok: number, warn: number, bad: number) {
  const seg = (n: number, c: string) => n > 0 && h("span", { style: `flex:${n};background:var(--${c})` });
  const key = (n: number, c: string, word: string) => h("span", null, h("i", { style: `background:var(--${c})` }), h("b", null, n), word);
  return h("div", { class: "health", testid: "sr-health", style: "flex-basis:100%" },
    h("div", { class: "bar", "aria-hidden": "true" }, seg(ok, "ok"), seg(warn, "warn"), seg(bad, "bad")),
    h("div", { class: "legend" }, h("span", { class: "total" }, `${total} steps ·`), key(ok, "ok", " stable"), key(warn, "warn", " warn"), h("span", { title: "Fragile: the selector may break when the page changes" }, h("i", { style: "background:var(--bad)" }), h("b", null, bad), " fragile")));
}

async function newFlow() {
  if (!ui.target) ui = (await cmd<UiState>({ type: "state:get" }).catch(() => null)) ?? ui;
  if (!ui.target) { lastError = "No target tab: open the app page in a normal browser tab, then try again."; render(); return; }
  const u = new URL(ui.target.url);
  const f: Flow = { $schema: FLOW_SCHEMA, id: `flow-${Date.now().toString(36)}`, name: "New flow", version: 0, meta: { allowedOrigins: [ui.target.origin], createdWith: "smart-recorder@1.0.0" }, variables: {}, steps: [{ id: newId(), type: "navigate", url: `{{origin}}${u.pathname}${u.search}` }] };
  flowId = f.id;
  void saveFlow(f);
}

function tabs() {
  const t = (id: typeof tab, label: string) => h("button", { role: "tab", testid: `sr-tab-${id}`, "aria-selected": String(tab === id), onclick: () => { tab = id; render(); } }, label);
  return h("div", { class: "tabs", role: "tablist" }, t("steps", `Steps${ui.run ? ` · ${ui.run.status}` : ""}`), t("data", "Variables & data"), t("logs", `Logs${runs.length ? ` (${runs.length})` : ""}`), t("settings", "Settings"));
}

function body() {
  if (tab === "data") return dataTab();
  if (tab === "settings") return settingsTab();
  if (tab === "logs") return logsTab();
  return stepsTab();
}

// ---- steps tab -------------------------------------------------------------------------------------
function stepsTab() {
  const f = flow();
  if (!f) return h("p", { class: "muted" }, "Select a flow, or open the app in a tab and press Record.");
  const run = ui.run?.flowId === f.id ? ui.run : null;
  const pages = pagePlan(f.steps);
  let depth = 0;
  // Groups (Phase 6): a box per group, a nested box per subgroup; collapsed ones show their header only.
  const cards: HTMLElement[] = [];
  const bodies = new Map<string, HTMLElement>();
  let topId = "";
  let subId = "";
  let topBody: HTMLElement | null = null;
  let subBody: HTMLElement | null = null;
  f.steps.forEach((s, i) => {
    const g = groupById(f, s.group);
    const top = g ? (g.parent ?? g.id) : "";
    const sub = g?.parent ? g.id : "";
    if (top !== topId) {
      topId = top;
      subId = "";
      subBody = null;
      topBody = null;
      if (top) {
        const box = groupBox(f, top, run);
        cards.push(box.el);
        topBody = box.body;
        bodies.set(top, box.body);
      }
    }
    if (sub !== subId) {
      subId = sub;
      subBody = null;
      if (sub && topBody) {
        const box = groupBox(f, sub, run);
        topBody.append(box.el);
        subBody = box.body;
        bodies.set(sub, box.body);
      }
    }
    if (s.type === "end" || s.type === "else") depth = Math.max(0, depth - 1);
    const card = stepCard(f, s, i, run, depth, pages.get(s.id));
    if (s.type === "if" || s.type === "repeat" || s.type === "forEachRow" || s.type === "else") depth++;
    const host: HTMLElement | null = subBody ?? topBody;
    if (host) host.append(card);
    else cards.push(card);
  });
  // groups with no steps yet: an empty panel after the steps (an empty subgroup inside its group)
  const empty = emptyGroups(f);
  for (const g of empty.filter((x) => !x.parent)) {
    const box = groupBox(f, g.id, run);
    cards.push(box.el);
    bodies.set(g.id, box.body);
  }
  for (const g of empty.filter((x) => x.parent)) {
    const box = groupBox(f, g.id, run);
    const parent = bodies.get(g.parent!);
    parent?.append(box.el);
  }
  const hasGroups = !!f.groups?.length;
  const nSel = [...selected].filter((x) => f.steps.some((st) => st.id === x)).length;
  const busy = runBusy() || !!ui.recording;
  return h("div", { class: "grid", style: "display:grid;gap:6px" },
    recGroupBar(f),
    undoBox(f),
    runPanel(),
    hoverBar(f),
    h("div", { class: "row", testid: "sr-steps-toolbar" },
      h("button", { class: "sm primary", testid: "sr-add-group", disabled: busy, title: "Add an empty group panel at the end; name it, then pick or drag steps into it", onclick: () => addGroupPanel(f) }, "+ Add group"),
      h("button", { class: "sm", testid: "sr-auto-group", disabled: busy || !f.steps.some((x) => !x.group), title: "Put the steps that are not in a group into groups: a group per page or Save / Submit, a subgroup per form section. You can Undo it.", onclick: () => runAutoGroup(f) }, "⚡ Auto group"),
      hasGroups && h("button", { class: "sm ghost", testid: "sr-collapse-all", onclick: () => { for (const g of f.groups ?? []) collapsed.add(g.id); render(); } }, "Collapse all"),
      hasGroups && h("button", { class: "sm ghost", testid: "sr-expand-all", onclick: () => { collapsed.clear(); render(); } }, "Expand all"),
      h("span", { class: "grow" }),
      h("button", { class: "sm", testid: "sr-probe", disabled: !ui.target, onclick: () => fire({ type: "stability:probe", flowId: f.id }) }, "Verify stability"),
    ),
    // shown only while steps are chosen (click step numbers; shift-click: a range)
    nSel > 0 && h("div", { class: "notice info row", testid: "sr-group-bar" },
      h("strong", null, `${nSel} step${nSel === 1 ? "" : "s"} chosen`),
      optionalName("group", { id: "sr-group-name", testid: "sr-group-name", placeholder: "group name", "aria-label": "Name for the new group", style: "max-width:140px" }, "Name the new group (default: Group N)"),
      h("button", { class: "sm primary", testid: "sr-group-selected", onclick: () => groupSelected(f) }, `Group selected (${nSel})`),
      h("button", { class: "sm ghost", testid: "sr-select-clear", onclick: () => { selected.clear(); nameDrafts.delete("group"); render(); } }, "Clear")),
    ...cards,
    // a flow without groups adds its steps here; with groups, each panel has its own Pick / Add
    !hasGroups && h("div", { class: "row" },
      h("button", { testid: "sr-pick-add", disabled: !ui.target, onclick: () => fire({ type: "pick:start", flowId: f.id, purpose: "add", action: addAction }) }, "⌖ Pick to add step"),
      h("select", { testid: "sr-add-action", "aria-label": "Action for the new step", onchange: (e: Event) => (addAction = (e.target as HTMLSelectElement).value as Step["type"]) },
        ...PICK_ACTIONS.map((a) => { const o = h("option", { value: a }, a); o.selected = a === addAction; return o; })),
      h("button", { class: "sm", testid: "sr-add-other", onclick: () => addStep(f) }, "+ Add step"),
    ),
    ui.picking && h("div", { class: "notice info", testid: "sr-picking" }, "Pick mode is on in the page: click the element, or press Esc there. ", h("button", { class: "sm", onclick: () => fire({ type: "pick:cancel" }) }, "Cancel")),
    ui.probe?.flowId === f.id && h("div", { class: "notice", testid: "sr-probe-result" },
      h("strong", null, `Stability probe: ${ui.probe.changes.length} attribute${ui.probe.changes.length === 1 ? "" : "s"} changed after reload`),
      h("ul", { class: "verdicts" }, ...ui.probe.changes.map((c) => h("li", null, `${stepLabel(f, c.stepId)} · ${c.strategy}: "${c.stored}" → "${c.current ?? "(missing)"}"`))),
      ui.probe.learned.length ? h("div", { class: "muted" }, `Learned deny rules: ${ui.probe.learned.join(", ")}`) : null),
  );
}

const HOVER_FLASH_MS = 2000;
const CARD_HOVER_MS = 120;

const cardHoverOn = () => hoverFind && !!ui.target && !ui.recording && !runBusy() && !ui.picking && !dragStep;

function enterCard(f: Flow, s: Step) {
  if (hoverCard === s.id || !targetOf(s) || !cardHoverOn()) return; // a redraw under the pointer is not a new hover
  hoverCard = s.id;
  if (hoverCardTimer) clearTimeout(hoverCardTimer);
  // a short wait, so moving the pointer down the list does not outline every step on the way
  hoverCardTimer = setTimeout(() => {
    hoverCardTimer = null;
    if (hoverCard !== s.id) return;
    const ask = cmd<{ found: boolean; frame?: boolean; url?: string } | false>({ type: "step:hover", flowId: f.id, stepId: s.id }).catch(() => false as const);
    hoverCardAsk = ask;
    void ask.then((r) => {
      if (hoverCard !== s.id) return;
      const miss = r && !r.found ? { stepId: s.id, ...(r.frame ? { frame: true } : {}), ...(r.url ? { url: r.url } : {}) } : null;
      if (JSON.stringify(miss) !== JSON.stringify(hoverMiss)) { hoverMiss = miss; render(); }
    });
  }, CARD_HOVER_MS);
}

function leaveCard(f: Flow, s: Step) {
  if (hoverCard !== s.id) return;
  hoverCard = "";
  if (hoverCardTimer) { clearTimeout(hoverCardTimer); hoverCardTimer = null; }
  // clear after an outline still on its way, or it would stay on the page
  void Promise.resolve(hoverCardAsk).then(() => {
    if (hoverCard) return;
    if (litGroup?.flowId === f.id) relightGroup(f);
    else fire({ type: "step:hover", flowId: f.id, stepId: null });
  });
  if (hoverMiss) { hoverMiss = null; render(); }
}

/** The page a step runs on, as a URL the target tab can open (null when it needs a variable). */
function openableUrl(u?: string) {
  if (!u || !ui.target) return null;
  let url = u.replace(/\{\{\s*origin\s*\}\}/g, ui.target.origin);
  if (url.startsWith("/")) url = ui.target.origin + url; // a run log keeps the path for the run's own site
  if (url.includes("{{")) return null;
  try { return /^https?:$/.test(new URL(url).protocol) ? url : null; } catch { return null; }
}

/** Asks again whether the hovered step's element is on the page (after a step made it appear). */
function recheckHover(f: Flow, s: Step) {
  void cmd<{ found: boolean; frame?: boolean; url?: string } | false>({ type: "step:hover", flowId: f.id, stepId: s.id }).catch(() => false as const).then((r) => {
    hoverMiss = r && !r.found ? { stepId: s.id, ...(r.frame ? { frame: true } : {}), ...(r.url ? { url: r.url } : {}) } : null;
    render();
  });
}

function missHint(f: Flow, s: Step, page?: string) {
  const url = openableUrl(page);
  if (hoverMiss?.frame) return h("div", { class: "notice info hover-miss", testid: `sr-hover-miss-${s.id}` }, "This step is inside a frame: hover it in the page to find it.");
  // on the step's page already: its element is not shown yet (an earlier step opens it)
  const now = hoverMiss?.url ?? ui.target?.url;
  if (url && now && samePage(url, now)) {
    const by = revealer(f, s.id);
    const n = by ? stepNumber(f, by.id) : 0;
    return h("div", { class: "notice info hover-miss", testid: `sr-hover-miss-${s.id}` },
      "On this page, but its element is not shown right now. ",
      by
        ? [`It likely appears after step ${n} (${by.type} ${summary(by)}). `,
          h("div", { class: "row" },
            h("button", { class: "sm", testid: `sr-reveal-run-${s.id}`, title: `Runs step ${n} on the page, then looks for this step's element again`, onclick: () => void testStep(f, by).then(() => recheckHover(f, s)) }, `Run step ${n}`),
            h("button", { class: "sm ghost", testid: `sr-reveal-show-${s.id}`, onclick: () => { hoverMiss = null; scrollToStep(by.id); } }, `Show step ${n}`))]
        : "An earlier step probably opens it (a menu, a dialog or a tab): run that step first.");
  }
  return h("div", { class: "notice info hover-miss", testid: `sr-hover-miss-${s.id}` },
    "Not on this page. ",
    url ? [`It runs on ${shortUrl(page!)}. `, h("button", { class: "sm", testid: `sr-open-page-${s.id}`, onclick: () => { if (ui.target) void chrome.tabs.update(ui.target.tabId, { url }); hoverMiss = null; render(); } }, "Open page")]
      : "Open the page this step runs on to see it outlined.");
}
const PICK_ACTIONS: Step["type"][] = ["click", "fill", "selectOption", "assert", "extract", "hover", "dblclick"];

/** ⚡ Auto group: the ungrouped steps go into groups by page / submit and subgroups by form section; Undo until Keep. */
function runAutoGroup(f: Flow) {
  try {
    const r = autoGroup(f);
    const prev = JSON.parse(JSON.stringify(f)) as Flow;
    const subs = r.made.reduce((n, m) => n + m.subs.length, 0);
    lastError = "";
    collapsed.clear();
    void saveFlow(r.flow).then(() => {
      undo = { flowId: f.id, prev, until: Number.POSITIVE_INFINITY, keep: true, label: "Undo auto group", text: `Auto group made ${r.made.length} group${r.made.length === 1 ? "" : "s"}${subs ? ` and ${subs} subgroup${subs === 1 ? "" : "s"}` : ""}. Check the names (click one to rename); Undo puts every step back as it was.` };
      render();
    });
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
    render();
  }
}

function addGroupPanel(f: Flow) {
  const nf = addGroup(f, `Group ${(f.groups?.length ?? 0) + 1}`);
  focusGroup = nf.groups!.at(-1)!.id;
  groupOp(f, () => nf, () => render());
}

/** On while a flow is open, unless the user turned it off; never during recording, a run or Pick on page. */
function hoverActive() {
  return hoverFind && !!flow() && !!ui.target && !ui.recording && !runBusy() && !ui.picking;
}

function syncHoverFind() {
  const f = flow();
  const key = hoverActive() && f ? `${f.id}:${f.version}:${ui.target?.tabId}` : "off";
  if (key === hoverSent) return;
  hoverSent = key;
  if (key === "off") hoverHit = null;
  void chrome.runtime.sendMessage({ type: "hoverfind", flowId: key === "off" ? null : f!.id } satisfies PanelCmd).catch(() => undefined);
}

/** Show the hovered step: open its groups, scroll it to the middle and flash its card. */
function focusHoverStep() {
  const f = flow();
  const id = hoverHit?.stepIds[hoverHit.i];
  const s = id ? f?.steps.find((x) => x.id === id) : undefined;
  if (!f || !s || tab !== "steps") return;
  const g = groupById(f, s.group);
  if (g) { collapsed.delete(g.id); if (g.parent) collapsed.delete(g.parent); }
  hoverHit = { ...hoverHit!, at: Date.now() };
  render();
  document.querySelector(`[data-testid="sr-step-${CSS.escape(id!)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  setTimeout(render, HOVER_FLASH_MS + 50);
}

/** One page element used by several steps: say which, and step through them. */
function hoverBar(f: Flow) {
  const hit = hoverHit;
  if (!hit || hit.stepIds.length < 2 || !hoverActive()) return null;
  const nums = hit.stepIds.map((id) => stepNumber(f, id)).filter((n) => n > 0);
  return h("div", { class: "notice info row", testid: "sr-hover-hit" },
    h("span", null, `The hovered element is used by steps ${nums.join(", ")} · showing step ${nums[hit.i] ?? ""}`),
    h("button", { class: "sm", testid: "sr-hover-next", onclick: () => { hoverHit = { ...hit, i: (hit.i + 1) % hit.stepIds.length }; focusHoverStep(); } }, "Next ›"));
}

chrome.runtime.onMessage.addListener((msg: { type?: string; stepIds?: unknown }, sender) => {
  if (msg?.type !== "hover:step" || !Array.isArray(msg.stepIds) || sender.tab?.id !== ui.target?.tabId || !hoverActive()) return;
  hoverHit = { stepIds: msg.stepIds.filter((x): x is string => typeof x === "string"), i: 0, at: Date.now() };
  focusHoverStep();
});

function addStep(f: Flow, gid?: string) {
  const type = prompt("Step type (wait, waitForPage, waitForNetwork, checkpoint, setVar, prompt, assert url, extract url, repeat, forEachRow, if url, else, end, navigate)", "wait")?.trim();
  if (!type) return;
  const id = newId();
  const map: Record<string, Step> = {
    wait: { id, type: "wait", ms: 500 },
    waitForPage: { id, type: "waitForPage" },
    waitForNetwork: { id, type: "waitForNetwork" },
    checkpoint: { id, type: "checkpoint", message: "Continue?" },
    setVar: { id, type: "setVar", variable: "name", value: "" },
    prompt: { id, type: "prompt", variable: "name", message: "Value?" },
    "assert url": { id, type: "assert", kind: "url", expected: "/" },
    "extract url": { id, type: "extract", variable: "value", from: "url", pattern: "(\\d+)" },
    repeat: { id, type: "repeat", times: 2 },
    forEachRow: { id, type: "forEachRow", onError: "skip-row" },
    "if url": { id, type: "if", condition: { kind: "url", pattern: "/" } },
    else: { id, type: "else" },
    end: { id, type: "end" },
    navigate: { id, type: "navigate", url: "{{origin}}/" },
  };
  const s = map[type];
  if (!s) return alert(`Unknown step type "${type}"`);
  if (!gid || !groupById(f, gid)) return void saveFlow({ ...f, steps: [...f.steps, s] });
  // in a group panel: at the end of that group
  const at = groupEnd(f, gid);
  expanded.add(s.id);
  groupOp(f, () => ({ ...f, steps: [...f.steps.slice(0, at), { ...s, group: gid }, ...f.steps.slice(at)] }));
}

// ---- groups in the Steps tab (P6-1..P6-7) ---------------------------------------------------------
const runBusy = () => !!ui.run && ["running", "paused", "checkpoint", "prompt", "failed"].includes(ui.run.status);

/** Runs a group edit; a refusal (3 levels, steps apart, a variable clash) shows its reason. */
function groupOp(f: Flow, fn: () => Flow | { flow: Flow; keys?: Record<string, string>; forget?: string[] }, after?: (nf: Flow) => void) {
  try {
    const r = fn();
    const nf = "steps" in r ? r : r.flow;
    const keys = "steps" in r ? undefined : r.keys;
    const forget = "steps" in r ? undefined : r.forget;
    lastError = "";
    void saveFlow(nf).then(() => after?.(nf));
    if (keys && Object.keys(keys).length) {
      fire({ type: "values:rename", flowId: f.id, keys });
      for (const [a, b] of Object.entries(keys)) if (a in runVars) { runVars[b] = runVars[a]; delete runVars[a]; }
    }
    if (forget?.length) fire({ type: "values:forget", flowId: f.id, names: forget });
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
    render();
  }
}

function toggleSelect(f: Flow, id: string, range: boolean) {
  if (range && lastSelected) {
    const a = f.steps.findIndex((x) => x.id === lastSelected);
    const b = f.steps.findIndex((x) => x.id === id);
    if (a >= 0 && b >= 0) for (let k = Math.min(a, b); k <= Math.max(a, b); k++) selected.add(f.steps[k].id);
  } else if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  lastSelected = id;
  render();
}

function groupSelected(f: Flow) {
  const name = draftName("group") || `Group ${(f.groups?.length ?? 0) + 1}`;
  groupOp(f, () => makeGroup(f, [...selected], name), () => { selected.clear(); render(); });
}

/** Runs "Move to group" or a drop; a refusal (a block's inner step, a group variable) shows its reason. */
function moveTo(f: Flow, stepId: string, dest: Parameters<typeof moveStepTo>[2]) {
  groupOp(f, () => moveStepTo(f, stepId, dest), (nf) => {
    const s = nf.steps.find((x) => x.id === stepId);
    const g = groupById(nf, s?.group);
    // show where it went: open its group (and parent) and the step card
    if (g) { collapsed.delete(g.id); if (g.parent) collapsed.delete(g.parent); }
    render();
    document.querySelector(`[data-testid="sr-step-${stepId}"]`)?.scrollIntoView({ block: "nearest" });
  });
}

/** Drag and drop: a step card takes a dropped step before it; a group panel takes it at its end. */
function dropProps(f: Flow, dest: Parameters<typeof moveStepTo>[2], cls: string) {
  const ours = (e: DragEvent) => !!dragStep && !!e.dataTransfer?.types.includes("text/x-sr-step");
  return {
    ondragover: (e: DragEvent) => {
      if (!ours(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = "move";
      document.querySelectorAll(".drop-into, .drop-before").forEach((x) => x !== e.currentTarget && x.classList.remove("drop-into", "drop-before"));
      (e.currentTarget as HTMLElement).classList.add(cls);
    },
    ondragleave: (e: DragEvent) => {
      const el = e.currentTarget as HTMLElement;
      if (!el.contains(e.relatedTarget as Node | null)) el.classList.remove(cls);
    },
    ondrop: (e: DragEvent) => {
      if (!ours(e)) return;
      e.preventDefault();
      e.stopPropagation();
      (e.currentTarget as HTMLElement).classList.remove(cls);
      const id = dragStep;
      dragStep = "";
      if (!("before" in dest && dest.before === id)) moveTo(f, id, dest);
    },
  };
}

/** Every group in the order its panel shows: groups with steps (each followed by its subgroups, empty ones last), then empty groups. */
function panelOrder(f: Flow) {
  const empty = emptyGroups(f);
  const subsOf = (id: string) => empty.filter((x) => x.parent === id);
  return [
    ...groupTree(f).flatMap(({ group, subs }) => [group, ...subs, ...subsOf(group.id)]),
    ...empty.filter((x) => !x.parent).flatMap((g) => [g, ...subsOf(g.id)]),
  ];
}

/** The ⇄ button on each step: move it to any group, out of its group, or into a new group. */
function moveMenu(f: Flow, s: Step, i: number) {
  const busy = runBusy() || !!ui.recording;
  const top = groupById(f, s.group)?.parent ?? s.group;
  const items = panelOrder(f).map((g) => ({
    testid: `sr-move-${s.id}-to-${g.id}`,
    label: `${g.id === s.group ? "✓ " : ""}${g.parent ? `   › ${g.name}` : g.name}`,
    disabled: busy || g.id === s.group,
    run: () => moveTo(f, s.id, { group: g.id }),
  }));
  return menu(`move:${s.id}`, "⇄", [
    ...items,
    { testid: `sr-move-${s.id}-none`, label: top ? `Take out of "${groupById(f, top)!.name}"` : "No group (already)", disabled: busy || !s.group, run: () => moveTo(f, s.id, { group: null }) },
    { testid: `sr-move-${s.id}-new`, label: "New group…", disabled: busy, run: () => { const n = prompt("Name for the new group", `Group ${(f.groups?.length ?? 0) + 1}`); if (n !== null) moveTo(f, s.id, { newGroup: n }); } },
  ], `sr-move-${s.id}`, `Move step ${i + 1} to a group`);
}

function groupBox(f: Flow, gid: string, run: UiState["run"]): { el: HTMLElement; body: HTMLElement } {
  const g = groupById(f, gid)!;
  const level = g.parent ? 2 : 1;
  const open = !collapsed.has(gid);
  const members = f.steps.filter((x) => inGroup(f, x, gid));
  const last = run ? members.map((x) => [...run.log].reverse().find((l) => l.stepId === x.id)).filter((l): l is StepRunLog => !!l) : [];
  const ok = last.filter((l) => l.status === "passed").length;
  const bad = last.filter((l) => l.status === "failed").length;
  // the group's result in the last run of this flow: failed as soon as a step fails, passed once every step passed
  const live = !!run && ["running", "paused", "checkpoint", "prompt"].includes(run.status);
  const result: "" | "passed" | "failed" | "running" =
    bad || (run?.status === "failed" && !!run.stepId && members.some((x) => x.id === run.stepId)) ? "failed"
    : live && !!run?.stepId && members.some((x) => x.id === run.stepId) ? "running"
    : members.length && ok === members.length ? "passed" : "";
  const src = g.source ? flows[g.source.flowId] : undefined;
  const first = members[0];
  const busy = runBusy() || !!ui.recording;
  const tops = groupTree(f).map((x) => x.group);
  const at = tops.findIndex((x) => x.id === gid);
  const neighbours = level === 1 && !f.groups?.some((x) => x.parent === gid) ? [tops[at - 1], tops[at + 1]].filter((x): x is NonNullable<typeof x> => !!x) : [];
  const act = groupAction[gid] ?? "click";
  const items = h("div", { class: "grp-items" });
  const body = h("div", { class: "grp-body" },
    items,
    !members.length && h("p", { class: "muted grp-empty", testid: `sr-group-empty-${gid}` }, "No steps yet: pick one on the page, add one, or drag a step here."),
    h("div", { class: "row grp-add", testid: `sr-group-add-${gid}` },
      h("button", { class: "sm", testid: `sr-group-pick-${gid}`, disabled: !ui.target || busy, title: `Click an element in the page: the new step goes at the end of ${g.name}`, onclick: () => fire({ type: "pick:start", flowId: f.id, purpose: "add", action: act, groupId: gid }) }, "⌖ Pick to add step"),
      h("select", { testid: `sr-group-action-${gid}`, "aria-label": `Action for the new step in ${g.name}`, onchange: (e: Event) => (groupAction[gid] = (e.target as HTMLSelectElement).value as Step["type"]) },
        ...PICK_ACTIONS.map((a) => { const o = h("option", { value: a }, a); o.selected = a === act; return o; })),
      h("button", { class: "sm", testid: `sr-group-addstep-${gid}`, disabled: busy, onclick: () => addStep(f, gid) }, "+ Add step")));
  const toggle = () => { if (open) collapsed.add(gid); else collapsed.delete(gid); render(); };
  const lit = litGroup?.flowId === f.id && litGroup.groupId === gid;
  // a click on the header (not on its buttons or fields) lights the group and its elements in the page
  const head = h("div", { class: "grp-head", testid: `sr-group-head-${gid}`, title: lit ? "Click to stop highlighting" : "Click to highlight this group's elements in the page",
    onclick: (e: MouseEvent) => { if (!(e.target as Element).closest("button, input, select, label, a, textarea, [role=menu]")) lightGroup(f, lit ? null : gid); } },
    h("button", { class: "sm ghost tw", testid: `sr-group-toggle-${gid}`, "aria-expanded": String(open), "aria-label": `${open ? "Collapse" : "Expand"} ${g.name}`, onclick: toggle }, open ? "▾" : "▸"),
    h("span", { class: "lvl", title: level === 1 ? "group" : "subgroup" }, String(level)),
    // the panel's title: edit it in place (Enter or leaving the field saves, Esc undoes)
    h("input", {
      class: "grp-name", testid: `sr-group-name-${gid}`, value: g.name, "aria-label": `${level === 1 ? "Group" : "Subgroup"} name`, title: "Group name: click to rename",
      size: Math.max(6, Math.min(28, g.name.length + 1)),
      onkeydown: (e: KeyboardEvent) => {
        const el = e.target as HTMLInputElement;
        if (e.key === "Enter") el.blur();
        else if (e.key === "Escape") { el.value = g.name; el.blur(); }
      },
      onchange: (e: Event) => { const n = (e.target as HTMLInputElement).value.trim(); if (n && n !== g.name) groupOp(f, () => renameGroup(f, gid, n)); else (e.target as HTMLInputElement).value = g.name; },
    }),
    result && h("span", { class: `grp-result ${result}`, testid: `sr-group-result-${gid}`, role: "status" }, result === "passed" ? "✓ Passed" : result === "failed" ? "✕ Failed" : "● Running"),
    h("span", { class: "muted", testid: `sr-group-count-${gid}` }, `${members.length} step${members.length === 1 ? "" : "s"}${last.length ? ` · ✓ ${ok}${bad ? ` · ✕ ${bad}` : ""}` : ""}`),
    g.source && h("span", { class: "muted", testid: `sr-group-source-${gid}` }, `⧉ from "${src?.name ?? g.source.flowId}" v${g.source.version}${src && src.version > g.source.version ? ` · source is now v${src.version}` : ""}`),
    h("span", { class: "grow" }),
    h("label", { class: "inline", title: "Leave this group out of runs until the panel closes (never saved)" },
      h("input", { type: "checkbox", testid: `sr-group-skip-${gid}`, checked: skipGroups.has(gid), onchange: (e: Event) => { if ((e.target as HTMLInputElement).checked) skipGroups.add(gid); else skipGroups.delete(gid); render(); } }), "Skip"),
    first && h("button", { class: `sm ${first.breakpoint ? "primary" : "ghost"}`, testid: `sr-group-pause-${gid}`, "aria-pressed": String(!!first.breakpoint), "aria-label": `Pause before ${g.name}`, title: "Pause before this group's first step", onclick: () => void saveFlow({ ...f, steps: f.steps.map((x) => (x.id === first.id ? { ...x, breakpoint: !x.breakpoint } : x)) }) }, "⏸"),
    h("button", { class: "sm", testid: `sr-group-run-${gid}`, disabled: busy || !members.length, onclick: () => startRun({ only: gid }) }, "▶ Run group"),
    h("button", { class: "sm", testid: `sr-group-runfrom-${gid}`, disabled: busy || !members.length, onclick: () => startRun({ from: gid }) }, "▶ From here"),
    menu(`group:${gid}`, "⋯", [
      { testid: `sr-group-rec-${gid}`, label: "● Record into this group", disabled: busy, run: () => fire({ type: "rec:start", flowId: f.id, groupId: gid }) },
      { testid: `sr-group-up-${gid}`, label: "Move up", run: () => groupOp(f, () => moveGroup(f, gid, -1)) },
      { testid: `sr-group-down-${gid}`, label: "Move down", run: () => groupOp(f, () => moveGroup(f, gid, 1)) },
      ...neighbours.map((p) => ({ testid: `sr-group-into-${gid}-${p.id}`, label: `Make subgroup of "${p.name}"`, run: () => groupOp(f, () => makeSubgroup(f, gid, p.id)) })),
      { testid: `sr-group-saveflow-${gid}`, label: "Save as flow…", disabled: !members.length, run: () => groupOp(f, () => f, () => saveGroupAsFlow(f, gid)) },
      { testid: `sr-group-ungroup-${gid}`, label: "Ungroup (keep the steps)", run: () => groupOp(f, () => ungroup(f, gid)) },
      !members.length ? { testid: `sr-group-delete-${gid}`, label: "Delete this empty group", run: () => groupOp(f, () => deleteGroupWithSteps(f, gid)) } : { testid: `sr-group-delete-${gid}`, label: `Delete group and its ${members.length} step${members.length === 1 ? "" : "s"}…`, run: () => askConfirm("Delete group?", `Delete "${g.name}" and its ${members.length} step${members.length === 1 ? "" : "s"}? This cannot be undone. To keep the steps, choose Ungroup instead.`, "Delete group", () => groupOp(f, () => deleteGroupWithSteps(f, gid))) },
    ], `sr-group-menu-${gid}`, `Actions for ${g.name}`));
  const litNote = lit && h("div", { class: "grp-lit", testid: `sr-group-lit-${gid}`, role: "status" }, `◎ Highlighted in the page${litGroup?.info ? `: ${litGroup.info}` : ""}`);
  const el = h("section", { class: `grp lvl${level}${lit ? " lit" : ""}${result ? ` ${result}` : ""}${skipGroups.has(gid) ? " skipped" : ""}${ui.recording?.groupId === gid ? " recording" : ""}`, testid: `sr-group-${gid}`, "aria-label": `${level === 1 ? "Group" : "Subgroup"} ${g.name}`, ...dropProps(f, { group: gid }, "drop-into") }, head, litNote, open ? body : null);
  return { el, body: items };
}

function saveGroupAsFlow(f: Flow, gid: string) {
  try {
    const nf = groupAsFlow(f, gid, `flow-${Date.now().toString(36)}`);
    void saveFlow({ ...nf, version: 0 }).then(() => { ui.message = { level: "info", text: `Saved "${nf.name}" as its own flow: it can be stacked into other flows.`, at: Date.now() }; render(); });
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
    render();
  }
}

/** While recording: Save group & continue, and where new steps go. */
function recGroupBar(f: Flow) {
  const rec = ui.recording;
  if (!rec || rec.flowId !== f.id) return null;
  if (rec.groupId) {
    const g = groupById(f, rec.groupId);
    return h("div", { class: "notice info", testid: "sr-rec-groups" }, `Recording into: ${g ? (g.parent ? `${groupById(f, g.parent)?.name} › ${g.name}` : g.name) : "the group"}. New steps go at its end. Press Stop when it is done.`);
  }
  const pending = f.steps.slice(rec.from ?? f.steps.length).filter((x) => !x.group).length;
  return h("div", { class: "notice info", testid: "sr-rec-groups", style: "display:grid;gap:6px" },
    h("div", { testid: "sr-rec-pending" }, pending ? `Recording into: a new group (${pending} step${pending === 1 ? "" : "s"} not saved in a group yet)` : "Recording. Steps you record now go into the next group."),
    h("div", { class: "row" },
      optionalName("recgroup", { id: "sr-recgroup-name", testid: "sr-recgroup-name", placeholder: "group name (default: page title)", "aria-label": "Name of the group to save" }, "Name the group (default: page title)"),
      h("button", { class: "primary sm", testid: "sr-save-group", disabled: !pending, onclick: () => fire({ type: "rec:group", name: draftName("recgroup") }) }, "⤓ Save group & continue")));
}

/** Undo for 30 s after stacking (P6-11). */
function undoBox(f: Flow) {
  const u = undo;
  if (!u || u.flowId !== f.id || u.until < Date.now()) return null;
  return h("div", { class: "notice info row", testid: "sr-undo-box" },
    h("span", null, u.text),
    h("button", { class: "sm", testid: "sr-undo", onclick: () => {
      undo = null;
      if (u.prev) void saveFlow({ ...u.prev, version: flows[u.flowId]?.version ?? u.prev.version });
      else { fire({ type: "flow:delete", flowId: u.flowId }); flowId = ""; }
      render();
    } }, u.label ?? "Undo stack"),
    u.keep && h("button", { class: "sm ghost", testid: "sr-undo-keep", onclick: () => { undo = null; render(); } }, "Keep"));
}

/** "element not found after 2 s. Tried: a → 0 found; b → 2 found" as a sentence plus one line per selector. */
/** The runner prefixes errors with the step label; the panel shows the label separately. */
function withoutLabel(text: string, f: Flow | undefined, stepId: string | undefined) {
  const label = f && stepId ? `${stepLabel(f, stepId)}: ` : "";
  return label && text.startsWith(label) ? text.slice(label.length) : text;
}

function reason(text: string) {
  const [head, tried] = text.split(/ Tried: /);
  return [head, tried ? h("ul", { class: "tried" }, ...tried.split("; ").map((t) => h("li", null, t))) : null];
}

/** What went wrong and the usual fixes, on the failed step itself. */
function fixBox(f: Flow, s: Step, i: number, run: NonNullable<UiState["run"]>, insertAt: (at: number, n: Step) => void) {
  const prevType = f.steps[i - 1]?.type;
  const why = withoutLabel(run.error ?? "", f, s.id);
  const notFound = /element not found|found the element/.test(why);
  const notReady = /page not ready|still loading/.test(why);
  const live = run.status === "failed";
  return h("div", { class: "fixbox", testid: "sr-fixbox", role: "alert" },
    h("strong", null, `Step ${i + 1} failed`),
    h("div", { class: "why", testid: "sr-fix-why" }, ...reason(why)),
    notFound && h("div", { class: "hint" }, "The page may still be changing, or the element looks different now. Pick it again, or wait for the page first."),
    notReady && h("div", { class: "hint" }, "The page did not answer. Check the site is allowed and loads in the tab, then Retry."),
    h("div", { class: "row" },
      live && TARGET_STEPS.has(s.type) && h("button", { class: "sm primary", testid: "sr-fix-pick", onclick: () => fire({ type: "pick:start", flowId: f.id, stepId: s.id, purpose: "repair" }) }, "⌖ Pick element again"),
      live && h("button", { class: "sm", testid: "sr-fix-retry", onclick: () => fire({ type: "run:cmd", cmd: "retry" }) }, "Retry"),
      live && h("button", { class: "sm", testid: "sr-fix-skip", onclick: () => fire({ type: "run:cmd", cmd: "skip" }) }, "Skip step"),
      h("button", { class: "sm", testid: "sr-fix-waitpage", disabled: prevType === "waitForPage", title: prevType === "waitForPage" ? "The step before already waits for the page" : "Insert a wait for the page before this step, then Retry", onclick: () => insertAt(i, { id: newId(), type: "waitForPage" }) }, "+ Wait for page before"),
      h("button", { class: "sm", testid: "sr-fix-wait", disabled: prevType === "wait", title: prevType === "wait" ? "The step before is already a pause" : "Insert a 1000 ms pause before this step, then Retry", onclick: () => insertAt(i, { id: newId(), type: "wait", ms: 1000 }) }, "+ Wait 1 s before"),
      live && h("button", { class: "sm danger", testid: "sr-fix-stop", onclick: () => fire({ type: "run:cmd", cmd: "stop" }) }, "Stop"),
    ),
  );
}

function stepCard(f: Flow, s: Step, i: number, run: UiState["run"], depth: number, page?: string) {
  const t = targetOf(s);
  const hb = health(t);
  const isCurrent = run && run.stepId === s.id && ["paused", "failed", "running", "checkpoint"].includes(run.status);
  const failed = run?.status === "failed" && run.stepId === s.id;
  const open = expanded.has(s.id);
  const lastLog = run ? [...run.log].reverse().find((l) => l.stepId === s.id) : undefined;
  const drift = lastLog?.drift && !dismissedDrift.has(`${s.id}:${lastLog.t}`) ? lastLog : null;
  const update = (patch: Partial<Step>) => void saveFlow({ ...f, steps: f.steps.map((x) => (x.id === s.id ? ({ ...x, ...patch } as Step) : x)) });
  // a step inserted next to this one joins its group
  const insertAt = (at: number, n: Step) => { expanded.add(n.id); if (s.group) n.group = s.group; void saveFlow({ ...f, steps: [...f.steps.slice(0, at), n, ...f.steps.slice(at)] }); };
  // waits go in front of the step (flaky selector: wait first); never stack a second one of the same kind
  const prevType = f.steps[i - 1]?.type;
  // next to another group, a step joins that group first (keyboard friendly)
  const move = (d: -1 | 1) => groupOp(f, () => moveStep(f, s.id, d));
  const hovered = hoverHit && hoverHit.stepIds.includes(s.id) && Date.now() - hoverHit.at < HOVER_FLASH_MS;
  const busy = runBusy() || !!ui.recording;
  return h("div", { class: `card${isCurrent ? " current" : ""}${failed ? " failed" : ""}${selected.has(s.id) ? " selected" : ""}${hovered ? " hover-hit" : ""}`, testid: `sr-step-${s.id}`, "data-step-index": i, style: `margin-left:${depth * 12}px`, ...dropProps(f, { before: s.id }, "drop-before"),
    onmouseenter: () => enterCard(f, s), onmouseleave: () => leaveCard(f, s) },
    h("div", { class: "head" },
      h("span", {
        class: `drag${busy ? " off" : ""}`, testid: `sr-drag-${s.id}`, draggable: busy ? "false" : "true", role: "img", "aria-label": `Drag step ${i + 1}`,
        title: busy ? "Steps cannot move during a run or recording" : "Drag onto a group to put this step at its end, or onto a step to put it before that step. Or use ⇄.",
        ondragstart: (e: DragEvent) => {
          if (busy) { e.preventDefault(); return; }
          dragStep = s.id;
          e.dataTransfer?.setData("text/x-sr-step", s.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
          const card = (e.currentTarget as HTMLElement).closest(".card");
          if (card && e.dataTransfer) e.dataTransfer.setDragImage(card, 12, 12);
          card?.classList.add("dragging");
        },
        ondragend: (e: DragEvent) => {
          dragStep = "";
          (e.currentTarget as HTMLElement).closest(".card")?.classList.remove("dragging");
          document.querySelectorAll(".drop-into, .drop-before").forEach((x) => x.classList.remove("drop-into", "drop-before"));
          if (renderPending) render(); // what changed during the drag
        },
      }, "⠿"),
      h("button", { class: `num${selected.has(s.id) ? " selected" : ""}`, testid: `sr-select-${s.id}`, "aria-pressed": String(selected.has(s.id)), title: "Choose this step for Group selected (shift-click: a range)", onclick: (e: MouseEvent) => toggleSelect(f, s.id, e.shiftKey) }, `${i + 1}`),
      h("span", { class: "type" }, s.type),
      h("span", { class: "title", title: summary(s) }, summary(s)),
      hb && h("span", { class: `badge ${hb.cls}`, testid: "sr-step-health" }, hb.text),
      lastLog && h("span", { class: `badge ${lastLog.status === "passed" ? "ok" : lastLog.status === "failed" ? "bad" : "neutral"}`, testid: "sr-step-status" }, lastLog.status),
      s.breakpoint && h("span", { class: "badge info", testid: "sr-bp-badge", title: "The run pauses before this step" }, "⏸"),
      moveMenu(f, s, i),
      h("button", { class: "sm", testid: "sr-expand", "aria-expanded": String(open), onclick: () => { open ? expanded.delete(s.id) : expanded.add(s.id); render(); } }, open ? "▾" : "▸"),
    ),
    hoverMiss?.stepId === s.id && missHint(f, s, lastLog?.url ?? page),
    (lastLog?.url || page) && h("div", { class: "page-url muted", testid: "sr-step-page", title: lastLog?.url ? "Where this step ran in the last run" : "The page this step runs on (from the last navigate step or where it was recorded)" },
      lastLog?.url ? `🌐 ran on ${lastLog.url}${lastLog.urlAfter ? ` → ${lastLog.urlAfter}` : ""}` : `🌐 ${s.type === "navigate" ? "goes to" : "on"} ${shortUrl(page ?? "")}`),
    failed && run && fixBox(f, s, i, run, insertAt),
    drift && h("div", { class: "notice warn", testid: "sr-drift" },
      h("strong", null, "Self-healed. "),
      `The main selector (${t ? STRATEGY_LABEL[t.candidates[t.active].strategy] : "the active one"}) found nothing, so ${STRATEGY_LABEL[drift.strategy ?? ""] ?? drift.strategy} (candidate #${(drift.usedCandidate ?? 0) + 1}) was used instead of ${t ? STRATEGY_LABEL[t.candidates[t.active].strategy] : "the active one"}${drift.healMs !== undefined ? ` after ${Math.round(drift.healMs / 100) / 10} s` : ""}. `,
      h("span", { class: "muted" }, `Each run waits ${Math.round((settings.selfHeal?.afterMs ?? 1500) / 100) / 10} s for the main selector first; promote the one that worked to skip that wait. `),
      h("button", { class: "sm primary", testid: "sr-promote", onclick: () => t && drift.usedCandidate !== undefined && update({ target: { ...t, active: drift.usedCandidate } } as Partial<Step>) }, "Promote to primary"),
      " ",
      h("button", { class: "sm ghost", onclick: () => { dismissedDrift.add(`${s.id}:${drift.t}`); render(); } }, "Dismiss")),
    open && h("div", { class: "body" },
      h("label", { class: "inline", title: "The run pauses before this step; then use Step ▸ or Continue" },
        h("input", { type: "checkbox", testid: "sr-bp", checked: !!s.breakpoint, onchange: (e: Event) => update({ breakpoint: (e.target as HTMLInputElement).checked }) }), "⏸ Pause here (the run stops before this step)"),
      h("div", { class: "step-actions" },
        h("button", { testid: "sr-test-step", disabled: !ui.target, onclick: () => testStep(f, s) }, "Test this step"),
        TARGET_STEPS.has(s.type) && h("button", { testid: "sr-pick", disabled: !ui.target, onclick: () => fire({ type: "pick:start", flowId: f.id, stepId: s.id, purpose: "set" }) }, "⌖ Pick on page")),
      h("div", { class: "row" },
        t && h("button", { class: "sm", testid: "sr-count", disabled: !ui.target, onclick: async () => { const r = await cmd<{ counts: number[] }>({ type: "step:count", flowId: f.id, stepId: s.id }); counts[s.id] = r.counts; render(); } }, "Check matches"),
        h("button", { class: "sm", testid: "sr-insert-wait", disabled: prevType === "wait", title: prevType === "wait" ? "The step before is already a pause" : "Insert a fixed pause before this step (helps a flaky selector)", onclick: () => insertAt(i, { id: newId(), type: "wait", ms: 1000 }) }, "+ Wait (ms) before"),
        h("button", { class: "sm", testid: "sr-insert-waitpage", disabled: prevType === "waitForPage", title: prevType === "waitForPage" ? "The step before already waits for the page" : "Insert a wait until the page stops changing before this step (helps a flaky selector)", onclick: () => insertAt(i, { id: newId(), type: "waitForPage" }) }, "+ Wait for page before"),
        h("button", { class: "sm", onclick: () => move(-1), "aria-label": "Move up" }, "↑"),
        h("button", { class: "sm", onclick: () => move(1), "aria-label": "Move down" }, "↓"),
        h("button", { class: "sm danger", testid: "sr-delete-step", onclick: () => void saveFlow(prune({ ...f, steps: f.steps.filter((x) => x.id !== s.id) })) }, "Delete"),
        h("label", { class: "inline" }, h("input", { type: "checkbox", checked: !!s.optional, onchange: (e: Event) => update({ optional: (e.target as HTMLInputElement).checked }) }), "optional"),
      ),
      fields(s, update),
      t && selectorEditor(f, s, t, update),
    ),
  );
}

function fields(s: Step, update: (p: Partial<Step>) => void) {
  const text = (key: string, label: string) =>
    h("label", { class: "field" }, label, h("input", { testid: `sr-field-${key}`, value: String((s as unknown as Record<string, unknown>)[key] ?? ""), onchange: (e: Event) => update({ [key]: (e.target as HTMLInputElement).value } as Partial<Step>) }));
  const num = (key: string, label: string) =>
    h("label", { class: "field" }, label, h("input", { type: "number", testid: `sr-field-${key}`, value: String((s as unknown as Record<string, unknown>)[key] ?? ""), onchange: (e: Event) => update({ [key]: Number((e.target as HTMLInputElement).value) } as Partial<Step>) }));
  switch (s.type) {
    case "navigate": return text("url", "URL ({{origin}}, {{variables}})");
    case "fill": case "type": return text("value", "Value ({{variable}} allowed)");
    case "selectOption": return h("div", { class: "row" }, text("option", "Option text"), text("typed", "Typed search (optional)"));
    case "setDate": return text("value", "Date (e.g. 5 Mar 2024 or {{today+7d}})");
    case "press": return text("key", "Key");
    case "wait": return num("ms", "Milliseconds");
    case "waitForPage": return h("div", { class: "row" }, text("urlIncludes", "URL contains (optional)"), num("quietMs", "Quiet for (ms, default 500)"), num("timeoutMs", "Give up after (ms, default 15000)"));
    case "waitForNetwork": return h("label", { class: "field" }, "GraphQL operations (comma separated; empty = idle)", h("input", { value: (s.ops ?? []).join(", "), onchange: (e: Event) => update({ ops: (e.target as HTMLInputElement).value.split(",").map((x) => x.trim()).filter(Boolean) } as Partial<Step>) }));
    case "checkpoint": return h("div", { class: "row" }, text("message", "Message"), h("label", { class: "field" }, "Scope", h("select", { onchange: (e: Event) => update({ scope: (e.target as HTMLSelectElement).value as "once" | "each" } as Partial<Step>) }, ...["each", "once"].map((v) => { const o = h("option", { value: v }, v); o.selected = (s.scope ?? "each") === v; return o; }))));
    case "assert": return h("div", { class: "row" }, h("label", { class: "field" }, "Kind", h("select", { testid: "sr-field-kind", onchange: (e: Event) => update({ kind: (e.target as HTMLSelectElement).value } as Partial<Step>) }, ...["visible", "hidden", "text", "value", "url", "count"].map((v) => { const o = h("option", { value: v }, v); o.selected = s.kind === v; return o; }))), text("expected", "Expected (/regex/ allowed)"));
    case "extract": return h("div", { class: "row" }, text("variable", "Variable"), text("from", "From (text, value, url, attr:x)"), text("pattern", "Pattern (group 1)"));
    case "setVar": return h("div", { class: "row" }, text("variable", "Variable"), text("value", "Value"));
    case "prompt": return h("div", { class: "row" }, text("variable", "Variable"), text("message", "Message"));
    case "repeat": return num("times", "Times");
    case "forEachRow": return h("label", { class: "field" }, "On error", h("select", { testid: "sr-field-onError", onchange: (e: Event) => update({ onError: (e.target as HTMLSelectElement).value } as Partial<Step>) }, ...["stop", "skip-row", "retry-once"].map((v) => { const o = h("option", { value: v }, v); o.selected = (s.onError ?? "stop") === v; return o; })));
    case "upload": return text("fileName", "File name (you choose the file at run time)");
    default: return null;
  }
}

// Strategy chips, "Why?", scope crumbs, raw edit (P3-1..P3-8)
function selectorEditor(_f: Flow, s: Step, t: TargetSpec, update: (p: Partial<Step>) => void) {
  const setTarget = (nt: TargetSpec) => update({ target: nt } as Partial<Step>);
  const active = t.candidates[t.active];
  const c = counts[s.id];
  const byStrategy = new Map<string, number>();
  t.candidates.forEach((cand, i) => { if (!byStrategy.has(cand.strategy)) byStrategy.set(cand.strategy, i); });
  const chips = Object.keys(STRATEGY_LABEL).map((strategy) => {
    const i = byStrategy.get(strategy);
    const rejected = t.rejected.find((r) => r.strategy === strategy);
    if (i === undefined) {
      return h("button", { class: `chip ${rejected ? "rejected" : ""}`, testid: `sr-chip-${strategy}`, disabled: true, title: rejected ? rejected.verdicts.map((v) => v.message).join("\n") : "not available for this element" }, `${STRATEGY_LABEL[strategy]} ${rejected ? "✕" : "n/a"}`);
    }
    const cand = t.candidates[i];
    const notUnique = cand.nth !== undefined;
    return h("button", {
      class: `chip ${i === t.active ? "active" : ""} ${notUnique ? "notunique" : ""}`,
      testid: `sr-chip-${strategy}`,
      "aria-pressed": String(i === t.active),
      title: `${describeLocator(cand)}${notUnique ? " (position-based)" : ""}`,
      onclick: () => setTarget({ ...t, active: i }),
    }, `${STRATEGY_LABEL[strategy]} ${cand.score}${c ? ` · ${c[i]}` : ""}`);
  });
  const verdicts = [
    ...active.verdicts.map((v) => ({ v, subject: describeLocator(active) })),
    ...t.rejected.flatMap((r) => r.verdicts.map((v) => ({ v, subject: describeLocator(r) }))),
  ];
  const removeScope = (k: number) => {
    const cand: Candidate = { ...active, scope: (active.scope ?? []).filter((_, j) => j !== k) };
    if (!cand.scope?.length) delete cand.scope;
    setTarget({ ...t, candidates: t.candidates.map((x, j) => (j === t.active ? cand : x)) });
  };
  return h("div", { style: "display:grid;gap:6px" },
    h("div", { class: "chips", role: "toolbar", "aria-label": "Selector strategy", testid: "sr-chips" }, ...chips),
    (active.scope?.length || active.nth !== undefined) ? h("div", { class: "crumbs", testid: "sr-scope" }, "scope:", ...(active.scope ?? []).map((sc, k) => h("span", null, describeLocator(sc), h("button", { class: "sm ghost", "aria-label": "Remove scope", onclick: () => removeScope(k) }, "✕"), " ›")), h("span", null, describeLocator({ ...active, scope: undefined }))) : null,
    active.strategy === "role" && h("div", { class: "row" },
      h("label", { class: "field" }, "Role", h("input", { testid: "sr-role", value: active.role ?? "", onchange: (e: Event) => setTarget({ ...t, candidates: t.candidates.map((x, j) => (j === t.active ? { ...x, role: (e.target as HTMLInputElement).value } : x)) }) })),
      h("label", { class: "field grow" }, "Accessible name", h("input", { testid: "sr-role-name", value: active.name ?? "", onchange: (e: Event) => setTarget({ ...t, candidates: t.candidates.map((x, j) => (j === t.active ? { ...x, name: (e.target as HTMLInputElement).value } : x)) }) }))),
    h("details", { testid: "sr-why" }, h("summary", null, `Why? (${verdicts.length} verdict${verdicts.length === 1 ? "" : "s"})`),
      verdicts.length ? h("ul", { class: "verdicts" }, ...verdicts.map(({ v, subject }) => h("li", { class: `lvl-${v.level}` }, h("strong", null, `${v.level} `), h("code", null, subject), `: ${v.message}`))) : h("p", { class: "muted" }, "No warnings: the active selector is stable.")),
    h("details", null, h("summary", null, "Edit raw (active candidate JSON)"),
      h("textarea", { rows: 5, testid: "sr-raw", value: JSON.stringify((({ verdicts: _v, ...rest }) => rest)(active), null, 1),
        onchange: (e: Event) => {
          try {
            const parsed = JSON.parse((e.target as HTMLTextAreaElement).value);
            const nt = specFromJSON({ ...t, candidates: t.candidates.map((x, j) => (j === t.active ? { ...parsed, verdicts: [] } : x)) });
            setTarget(nt);
            lastError = "";
          } catch (err) {
            lastError = `Raw selector not saved: ${err instanceof Error ? err.message : err}`;
            render();
          }
        } })),
  );
}

async function testStep(f: Flow, s: Step) {
  const r = await cmd<{ ok: boolean; error?: string; strategy?: string; drift?: boolean }>({ type: "step:test", flowId: f.id, stepId: s.id, vars: runVars }).catch(() => null);
  if (r) {
    ui.message = { level: r.ok ? "info" : "error", text: r.ok ? `${stepLabel(f, s)} passed${r.strategy ? ` (matched by ${STRATEGY_LABEL[r.strategy]})` : ""}` : `${stepLabel(f, s)} failed: ${r.error}`, at: Date.now() };
    testResult = { stepId: s.id, ok: r.ok, text: ui.message.text };
    render();
  }
}
let testResult: { stepId: string; ok: boolean; text: string } | null = null;
let logOpen = false;
let scrolledFor = "";

function scrollToStep(stepId: string) {
  tab = "steps";
  expanded.add(stepId);
  render();
  document.querySelector(`[data-testid="sr-step-${CSS.escape(stepId)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

// ---- run panel (shown at the top of the Steps tab) -----------------------------------------------------------------------------------------
function startRun(pick?: { from?: string; only?: string }) {
  const f = flow();
  if (!f) return;
  tab = "steps";
  const select = currentSelection(f, pick);
  fire({ type: "run:start", flowId: f.id, mode, vars: { ...runVars }, rows: dataset?.rows, ...(select ? { select } : {}) });
}

/** What the next run runs: ▶ Run's choice (or a group's ▶ button) plus the skipped groups. */
function currentSelection(f: Flow, pick?: { from?: string; only?: string }): RunSelection | undefined {
  const [kind, gid] = (runScope[f.id] ?? "all").split(":");
  const chosen = pick ?? (gid && groupById(f, gid) ? (kind === "from" ? { from: gid } : { only: gid }) : {});
  const skip = [...skipGroups].filter((g) => groupById(f, g) && g !== chosen.only);
  return chosen.from || chosen.only || skip.length ? { ...chosen, ...(skip.length ? { skip } : {}) } : undefined;
}

/** The flow as the next run executes it: group variables as group keys, chosen groups only. */
function runFlowFor(f: Flow): Flow {
  const scoped = scopeFlow(f);
  try {
    return selectSteps(scoped, currentSelection(f)).flow;
  } catch {
    return scoped;
  }
}

/** Run box: All / From group / Only group, and which groups are skipped (P6-12, P6-13). */
function runScopeBox(f: Flow) {
  const tree = groupTree(f);
  if (!tree.length || (ui.run && !["done", "stopped"].includes(ui.run.status))) return null;
  const opts: Array<[string, string]> = [["all", "All steps"]];
  for (const { group, subs } of tree) {
    opts.push([`from:${group.id}`, `From ${group.name}`], [`only:${group.id}`, `Only ${group.name}`]);
    for (const sub of subs) opts.push([`from:${sub.id}`, `From ${group.name} › ${sub.name}`], [`only:${sub.id}`, `Only ${group.name} › ${sub.name}`]);
  }
  const value = runScope[f.id] ?? "all";
  const skipped = [...skipGroups].map((g) => groupById(f, g)).filter((g): g is NonNullable<typeof g> => !!g);
  let problem = "";
  try {
    selectSteps(f, currentSelection(f));
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }
  return h("div", { style: "display:grid;gap:4px" },
    h("label", { class: "inline" }, "Run: ",
      h("select", { testid: "sr-run-scope", "aria-label": "Which steps ▶ Run runs", onchange: (e: Event) => { runScope[f.id] = (e.target as HTMLSelectElement).value; render(); } },
        ...opts.map(([v, l]) => { const o = h("option", { value: v }, l); o.selected = v === value; return o; }))),
    skipped.length > 0 && h("div", { class: "notice warn", testid: "sr-run-skipped" }, `Skipped this run: ${skipped.map((g) => g.name).join(", ")}. Kept until the panel closes; never saved in the flow.`),
    problem && h("div", { class: "notice error", testid: "sr-run-scope-error" }, problem));
}

/** "Group 2/4 · Create order › Fill form" for the step a run is on. */
function runGroupLine(r: NonNullable<UiState["run"]>, f?: Flow) {
  const step = f && r.stepId ? f.steps.find((x) => x.id === r.stepId) : undefined;
  if (!f || !step?.group) return null;
  const tops = groupTree(f).map((x) => x.group.id);
  const g = groupById(f, step.group)!;
  const at = tops.indexOf(g.parent ?? g.id);
  return h("span", { class: "muted", testid: "sr-run-group" }, `Group ${at + 1}/${tops.length} · ${g.parent ? `${groupById(f, g.parent)?.name} › ` : ""}${g.name}`);
}

/** A run option changed in the run box: used for the next run, and sent to a run that is going. */
function setRunOption(patch: Partial<Pick<RunMode, "pauseBeforeEach" | "highlight">>) {
  mode = { ...mode, ...patch };
  if (ui.run && !["done", "stopped"].includes(ui.run.status)) fire({ type: "run:mode", patch });
}

function runPanel() {
  const r = ui.run;
  const runFlow = r ? flows[r.flowId] : undefined;
  const failedAt = r?.status === "failed" && r.stepId && runFlow ? stepLabel(runFlow, r.stepId) : "";
  const controls = r && h("div", { class: "row", testid: "sr-run-controls" },
    h("span", { class: `badge ${r.status === "done" ? "ok" : r.status === "failed" ? "bad" : "info"}`, testid: "sr-run-status" }, `${r.status}${r.row ? ` · row ${r.row.index}/${r.row.total}` : ""}`),
    runGroupLine(r, runFlow),
    h("button", { testid: "sr-step-btn", disabled: !["paused", "failed"].includes(r.status), onclick: () => fire({ type: "run:cmd", cmd: "step" }) }, "Step ▸"),
    h("button", { testid: "sr-continue", disabled: !["paused", "failed"].includes(r.status), onclick: () => fire({ type: "run:cmd", cmd: "continue" }) }, "Continue ▶"),
    h("button", { testid: "sr-pause", disabled: r.status !== "running", onclick: () => fire({ type: "run:cmd", cmd: "pause" }) }, "Pause"),
    h("button", { testid: "sr-skip", disabled: !["paused", "failed"].includes(r.status), onclick: () => fire({ type: "run:cmd", cmd: "skip" }) }, "Skip step"),
    h("button", { testid: "sr-retry", disabled: r.status !== "failed", onclick: () => fire({ type: "run:cmd", cmd: "retry" }) }, "Retry"),
    h("button", { class: "danger", testid: "sr-stop-run", disabled: ["done", "stopped"].includes(r.status), onclick: () => fire({ type: "run:cmd", cmd: "stop" }) }, "Stop"),
  );
  return h("section", { class: "run-panel", testid: "sr-run-panel", style: "display:grid;gap:8px" },
    h("div", { class: "row" },
      h("label", { class: "inline" }, h("input", { type: "checkbox", testid: "sr-pause-each", checked: mode.pauseBeforeEach, onchange: (e: Event) => setRunOption({ pauseBeforeEach: (e.target as HTMLInputElement).checked }) }), "Pause before every step"),
      h("label", { class: "inline" }, h("input", { type: "checkbox", testid: "sr-highlight-run", checked: mode.highlight, onchange: (e: Event) => setRunOption({ highlight: (e.target as HTMLInputElement).checked }) }), "Highlight target")),
    siteNotice(),
    flow() && runScopeBox(flow()!),
    neededValues(),
    speedOptions(),
    captureOptions(),
    testResult && h("div", { class: `notice ${testResult.ok ? "info" : "error"}`, testid: "sr-test-result" }, testResult.text),
    r ? controls : lastRunLine(),
    r?.captureError && h("div", { class: "notice warn", testid: "sr-capture-error" }, r.captureError),
    r && evidenceBar(r),
    r?.autoContinue && !["done", "stopped"].includes(r.status) && h("div", { class: "notice warn row", testid: "sr-auto-continue" },
      h("span", null, "Checkpoints continue without asking for the rest of this run."),
      h("button", { class: "sm", testid: "sr-auto-continue-off", onclick: () => fire({ type: "run:autoContinue", on: false }) }, "Ask again")),
    r?.pauseReason && h("div", { class: "muted", testid: "sr-pause-reason" }, `Paused: ${r.pauseReason}`),
    r?.error && h("div", { class: "notice error", testid: "sr-run-error" },
      failedAt ? h("div", { class: "failed-at" }, `Failed at ${failedAt}`) : null,
      ...reason(withoutLabel(r.error, runFlow, r.stepId)),
      r.status === "failed" && r.stepId && h("div", { class: "row", style: "margin-top:6px" },
        h("button", { class: "sm", testid: "sr-goto-failed", onclick: () => scrollToStep(r.stepId as string) }, "Show step"),
        h("button", { class: "primary sm", testid: "sr-repair", onclick: () => fire({ type: "pick:start", flowId: r.flowId, stepId: r.stepId, purpose: "repair" }) }, "⌖ Pick element on page to repair"))),
    r?.inspector && r.status !== "failed" && inspector(r.inspector, runFlow),
    r && h("details", { testid: "sr-run-log-box", open: logOpen, ontoggle: (e: Event) => (logOpen = (e.target as HTMLDetailsElement).open) }, h("summary", null, `Run log (${r.log.length})`), h("div", { class: "log", testid: "sr-run-log" }, ...r.log.slice(-200).map((l, i, a) => h("div", { class: l.status }, logLine(l, runFlow, a[i - 1]))))),
    r?.results && h("div", { testid: "sr-results" },
      h("div", { class: "row" }, h("strong", null, `Results: ${r.results.filter((x) => x.status === "passed").length} passed, ${r.results.filter((x) => x.status === "failed").length} failed`),
        h("button", { class: "sm", testid: "sr-export-results", onclick: () => { const cols = [...new Set(r.results!.flatMap((x) => Object.keys(x)))]; download(`${r.runId}-results.csv`, toCsv(cols, r.results!), "text/csv"); } }, "Export results CSV")),
      h("table", null, h("tbody", null, ...r.results.map((row) => h("tr", null, ...Object.entries(row).map(([k, v]) => h("td", null, h("span", { class: "muted" }, `${k}: `), v))))))),
  );
}

/** Run speed presets: a pause after each step so people can follow (or record) the run. */
const SPEEDS = [
  { key: "fast", label: "Fast (no pause)", ms: 0 },
  { key: "normal", label: "Normal (0.5 s)", ms: 500 },
  { key: "slow", label: "Slow (1.5 s)", ms: 1500 },
  { key: "very-slow", label: "Very slow (3 s)", ms: 3000 },
] as const;
let customSpeed = false;

function speedOptions() {
  const ms = mode.stepDelayMs ?? 0;
  const preset = customSpeed ? undefined : SPEEDS.find((x) => x.ms === ms);
  const current = preset?.key ?? "custom";
  const set = (v: number) => {
    mode = { ...mode, stepDelayMs: Math.min(60_000, Math.max(0, Math.round(v) || 0)) };
    saveCapturePrefs();
    if (ui.run && !["done", "stopped"].includes(ui.run.status)) fire({ type: "run:mode", patch: { stepDelayMs: mode.stepDelayMs ?? 0 } });
    render();
  };
  return h("div", { class: "row", testid: "sr-speed-options" },
    h("label", { class: "inline" }, "Speed:",
      h("select", { testid: "sr-speed", "aria-label": "Run speed", onchange: (e: Event) => {
        const v = (e.target as HTMLSelectElement).value;
        const p = SPEEDS.find((x) => x.key === v);
        customSpeed = !p;
        set(p ? p.ms : ms);
      } }, ...[...SPEEDS, { key: "custom", label: "Custom…" }].map((x) => { const o = h("option", { value: x.key }, x.label); o.selected = x.key === current; return o; }))),
    current === "custom" && h("label", { class: "inline" },
      h("input", { type: "number", testid: "sr-step-delay", min: "0", max: "60000", step: "100", value: String(ms), style: "width:90px", "aria-label": "Pause after each step in ms", onchange: (e: Event) => set(Number((e.target as HTMLInputElement).value)) }),
      "ms after each step"),
  );
}

const CAPTURE_LABEL: Record<CaptureMode, string> = {
  off: "Off",
  chrono: "★ Chronophotograph (one .png)",
  "chrono-group": "★ Chronophotograph by group (one .png)",
  images: "Images (.zip)",
  video: "Video (.webm)",
  both: "Images + video",
};
/** Step evidence settings (screenshot per step), shown above the run controls. */
function captureOptions() {
  const on = !!mode.capture && mode.capture !== "off";
  const set = (patch: Partial<RunMode>) => { mode = { ...mode, ...patch }; saveCapturePrefs(); render(); };
  const choose = async (v: CaptureMode) => {
    // Chrome only screenshots a tab with the <all_urls> permission (or activeTab): ask once.
    // request() must run inside the user's gesture, so no await before it; it answers at once if already granted.
    if (v !== "off") {
      const ok = await chrome.permissions.request({ origins: ["<all_urls>"] }).catch(() => false);
      if (!ok) { lastError = "Step capture needs permission to capture pages. It stays off."; set({ capture: "off" }); return; }
    }
    set({ capture: v });
  };
  const current = mode.capture ?? "off";
  return h("div", { class: "row", testid: "sr-capture-options" },
    h("label", { class: "inline" }, "Capture each step:",
      h("select", { testid: "sr-capture", "aria-label": "Capture each step", onchange: (e: Event) => void choose((e.target as HTMLSelectElement).value as CaptureMode) },
        ...(Object.keys(CAPTURE_LABEL) as CaptureMode[]).map((k) => { const o = h("option", { value: k }, CAPTURE_LABEL[k]); o.selected = current === k; return o; }))),
    on && h("label", { class: "inline" }, h("input", { type: "checkbox", testid: "sr-capture-highlight", checked: !!mode.annotateHighlight, onchange: (e: Event) => set({ annotateHighlight: (e.target as HTMLInputElement).checked }) }), "Highlight element + selector"),
    on && h("div", { class: "muted", style: "width:100%" }, "Screenshots show what is on the page. Password and sensitive fields are blurred; other personal data is not. Kept in memory until you download them."),
  );
}

let evidenceBusy = "";

/** After a run: download the step captures as images, a video and/or one chronophotograph. */
function evidenceBar(r: NonNullable<UiState["run"]>) {
  const want = r.mode.capture ?? "off";
  if (want === "off" || !r.captures || ["running", "checkpoint", "prompt"].includes(r.status)) return null;
  const fetchCaptures = async () => (await cmd<StepCapture[]>({ type: "run:captures", runId: r.runId })) ?? [];
  const base = `${(r.flowName || "flow").replace(/[^\w.-]+/g, "-")}-${new Date(r.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, "")}`;
  const make = async (kind: "images" | "video" | "chrono" | "chrono-group") => {
    try {
      const caps = await fetchCaptures();
      if (!caps.length) throw new Error("the captures are gone (the extension restarted); run the flow again");
      const what = { images: "Making images", video: "Making video", chrono: "Making chronophotograph", "chrono-group": "Making chronophotograph by group" }[kind];
      evidenceBusy = `${what}… 0/${caps.length}`;
      render();
      const progress = (n: number) => { evidenceBusy = `${what}… ${n}/${caps.length}`; render(); };
      if (kind === "images") await download(`${base}-steps.zip`, await imagesZip(caps, progress));
      else if (kind === "video") await download(`${base}-steps.webm`, await stepsVideo(caps, 1500, progress));
      else if (kind === "chrono") await download(`${base}-chronophotograph.png`, await chronophotograph(caps, { title: r.flowName || "flow", startedAt: r.startedAt }, progress));
      else {
        // group names come from the flow as saved (the run keeps step ids)
        const f = flows[r.flowId];
        const byId = new Map((f?.steps ?? []).map((s) => [s.id, s]));
        const groupOf = (id: string) => { const s = byId.get(id); return f && s ? groupPath(f, s) : []; };
        await download(`${base}-chronophotograph-by-group.png`, await chronophotograph(caps, { title: r.flowName || "flow", startedAt: r.startedAt, groupOf }, progress));
      }
    } catch (e) {
      lastError = `Could not make the ${kind}: ${e instanceof Error ? e.message : e}`;
    } finally {
      evidenceBusy = "";
      render();
    }
  };
  return h("div", { class: "row", testid: "sr-evidence" },
    h("span", { class: "muted" }, `${r.captures} step capture${r.captures === 1 ? "" : "s"}`),
    (want === "images" || want === "both") && h("button", { class: "sm", testid: "sr-download-images", disabled: !!evidenceBusy, onclick: () => void make("images") }, "Download images (.zip)"),
    (want === "video" || want === "both") && h("button", { class: "sm", testid: "sr-download-video", disabled: !!evidenceBusy, onclick: () => void make("video") }, "Download video (.webm)"),
    want === "chrono" && h("button", { class: "sm primary", testid: "sr-download-chrono", disabled: !!evidenceBusy, onclick: () => void make("chrono") }, "Download chronophotograph (.png)"),
    want === "chrono-group" && h("button", { class: "sm primary", testid: "sr-download-chrono-group", disabled: !!evidenceBusy, onclick: () => void make("chrono-group") }, "Download chronophotograph by group (.png)"),
    evidenceBusy && h("span", { class: "muted", testid: "sr-evidence-busy" }, evidenceBusy),
  );
}

function inspector(i: NonNullable<NonNullable<UiState["run"]>["inspector"]>, f?: Flow) {
  const step = f?.steps.find((x) => x.id === i.stepId);
  const needsTarget = !!step && TARGET_STEPS.has(step.type);
  const checks = i.checks ? Object.entries(i.checks).filter(([k]) => k !== "coveredBy").map(([k, v]) => `${v ? "✓" : "✕"} ${k}`).join(" · ") : "";
  return h("div", { class: "notice info", testid: "sr-inspector" },
    h("strong", null, `Next: ${f ? stepLabel(f, i.stepId) : i.stepId}`),
    h("ul", { class: "verdicts" },
      i.locator ? h("li", { testid: "sr-insp-target" }, `Element ${i.locator} · ${i.found ? "found" : "not found"}${i.drift ? " (fallback selector)" : ""}`) : h("li", null, needsTarget ? "Element not found yet" : "No element needed for this step"),
      checks && h("li", { testid: "sr-insp-checks" }, checks),
      h("li", null, `Network: ${i.net.inflight.length ? `in flight ${i.net.inflight.join(", ")}` : "idle"} · last ${i.net.recent.join(", ") || "-"}`),
      ...Object.entries(i.values ?? {}).map(([k, v]) => h("li", null, `${k}: ${v}`))),
  );
}

// ---- logs tab: saved runs ---------------------------------------------------------------------------
/** One log line: "10:42:01 ✕ Step 4 · click · … · 1012 ms · used role=… · reason". */
function logLine(l: StepRunLog, f?: Flow, prev?: StepRunLog) {
  const mark = l.status === "passed" ? "✓" : l.status === "failed" ? "✕" : "–";
  // The page: shown when it differs from where the previous step left off, and where a step went.
  const prevAt = prev ? prev.urlAfter ?? prev.url : undefined;
  const at = l.url && l.url !== prevAt ? ` · on ${l.url}` : "";
  const went = l.urlAfter ? ` · → ${l.urlAfter}` : "";
  const heal = l.drift ? ` (self-healed${l.healMs !== undefined ? ` after ${Math.round(l.healMs / 100) / 10} s` : ""})` : "";
  const sp = (cls: string, text: string) => h("span", { class: `lg-${cls}` }, text);
  const slow = l.ms >= 3000 ? "slow" : l.ms >= 1000 ? "warn" : "ms";
  return [
    sp("time", new Date(l.t).toLocaleTimeString()), " ", sp("lvl", mark), " ",
    h("span", { class: `lg-step lg-t-${l.type.replace(/[^\w-]/g, "")}` }, f ? stepLabel(f, l.stepId) : l.type),
    l.row ? sp("row", ` · row ${l.row}`) : null,
    at ? sp("url", at) : null,
    " · ", sp(slow, `${l.ms} ms`),
    l.locator ? sp("loc", ` · used ${l.locator}`) : null,
    heal ? sp("heal", heal) : null,
    went ? sp("url", went) : null,
    l.error ? sp("err", ` · ${f ? withoutLabel(l.error, f, l.stepId) : l.error}`) : null,
  ];
}

const isLive = (r: StoredRun) => ui.run?.runId === r.runId && !["done", "stopped"].includes(ui.run.status);
/** What a saved run's status means now: a run that is not live and never ended was cut off. */
function runState(r: StoredRun): { text: string; cls: string; note?: string } {
  if (isLive(r)) return { text: `${ui.run!.status} · live`, cls: ui.run!.status === "failed" ? "bad" : "info" };
  if (r.status === "done") return { text: "done", cls: "ok" };
  if (r.status === "stopped") return { text: "stopped", cls: "warn" };
  if (r.status === "failed") return { text: "failed", cls: "bad", note: "The run was waiting on this failure when Chrome or the extension closed." };
  return { text: "interrupted", cls: "warn", note: "Chrome or the extension closed before this run ended. The log shows the steps up to that moment." };
}

const duration = (r: StoredRun) => {
  const end = r.endedAt ?? r.log.at(-1)?.t;
  if (!end) return "";
  const s = Math.round((end - r.startedAt) / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};
const stepCounts = (r: StoredRun) => {
  const p = r.log.filter((l) => l.status === "passed").length;
  const f = r.log.filter((l) => l.status === "failed").length;
  const k = r.log.filter((l) => l.status === "skipped").length;
  return `${p} passed${f ? ` · ${f} failed` : ""}${k ? ` · ${k} skipped` : ""}`;
};
const runFileBase = (r: StoredRun) => `${(r.flowName || "flow").replace(/[^\w.-]+/g, "-")}-${new Date(r.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, "")}`;

/** Log filters for the open run: level (step status) and step type (navigate, click, ...). */
let logLevel = "all";
let logType = "all";

function logFilters(r: StoredRun) {
  const types = [...new Set(r.log.map((l) => l.type))].sort();
  const opt = (v: string, label: string, cur: string) => { const o = h("option", { value: v }, label); o.selected = cur === v; return o; };
  const shown = r.log.filter((l) => (logLevel === "all" || l.status === logLevel) && (logType === "all" || l.type === logType)).length;
  return h("div", { class: "row", testid: "sr-log-filters" },
    h("label", { class: "inline" }, "Level:", h("select", { testid: "sr-log-level", "aria-label": "Filter log by level", onchange: (e: Event) => { logLevel = (e.target as HTMLSelectElement).value; render(); } },
      opt("all", "All", logLevel), opt("passed", "Passed", logLevel), opt("failed", "Failed", logLevel), opt("skipped", "Skipped", logLevel))),
    h("label", { class: "inline" }, "Step:", h("select", { testid: "sr-log-type", "aria-label": "Filter log by step type", onchange: (e: Event) => { logType = (e.target as HTMLSelectElement).value; render(); } },
      opt("all", "All", logType), ...types.map((t) => opt(t, t, logType)))),
    h("span", { class: "muted", testid: "sr-log-count" }, `${shown} of ${r.log.length} lines`));
}

function openLog(runId: string) {
  openRunId = runId;
  logLevel = "all";
  logType = "all";
  tab = "logs";
  render();
}

/** On the Steps tab with no live run: the flow's last saved run, one click from its full log. */
function lastRunLine() {
  const f = flow();
  const last = f ? [...runs].reverse().find((r) => r.flowId === f.id) : undefined;
  if (!last) return null;
  const st = runState(last);
  const failedAt = last.status === "failed" && last.stepId && f ? ` · failed at ${stepLabel(f, last.stepId)}` : "";
  return h("div", { class: "row", testid: "sr-last-run" },
    h("span", { class: `badge ${st.cls}` }, `Last run: ${st.text}`),
    h("span", { class: "muted" }, `${new Date(last.startedAt).toLocaleString()} · ${stepCounts(last)}${failedAt}`),
    h("button", { class: "sm", testid: "sr-last-run-log", onclick: () => openLog(last.runId) }, "View log"));
}

function logsTab() {
  const f = flow();
  const list = [...runs].reverse().filter((r) => logsAllFlows || !f || r.flowId === f.id);
  const open = openRunId ? runs.find((r) => r.runId === openRunId) : undefined;
  if (open) return runDetail(open);
  return h("div", { style: "display:grid;gap:8px", testid: "sr-logs" },
    h("div", { class: "row" },
      h("label", { class: "inline" }, h("input", { type: "checkbox", testid: "sr-logs-all", checked: logsAllFlows || !f, disabled: !f, onchange: (e: Event) => { logsAllFlows = (e.target as HTMLInputElement).checked; render(); } }), "All flows"),
      h("span", { class: "muted" }, `${list.length} run${list.length === 1 ? "" : "s"} · kept ${settings.logRetentionDays} days (Settings), at most 50`),
      runs.length > 0 && h("button", { class: "sm danger", testid: "sr-logs-clear", style: "margin-left:auto", onclick: () => {
        askConfirm("Delete all logs?", `Delete all ${runs.length} saved run logs? This cannot be undone.`, "Delete all", () => { openRunId = ""; fire({ type: "runs:delete" }); });
      } }, "Delete all logs")),
    list.length === 0 && h("p", { class: "muted", testid: "sr-logs-empty" }, f && !logsAllFlows ? "No saved runs for this flow yet. Run it, or tick All flows." : "No saved runs yet. Each run's log is saved while it runs and kept after Chrome closes."),
    ...list.map((r) => {
      const st = runState(r);
      return h("button", { class: "log-item", testid: `sr-log-item-${r.runId}`, onclick: () => openLog(r.runId) },
        h("span", { class: `badge ${st.cls}` }, st.text),
        h("span", { class: "log-item-main" },
          h("strong", null, r.flowName || r.flowId),
          h("span", { class: "muted" }, `${new Date(r.startedAt).toLocaleString()}${duration(r) ? ` · ${duration(r)}` : ""} · ${stepCounts(r)}${r.results ? ` · ${r.results.length} rows` : ""}`)));
    }));
}

function runDetail(r: StoredRun) {
  const f = flows[r.flowId];
  const st = runState(r);
  const failedAt = r.status === "failed" && r.stepId && f ? `Failed at ${stepLabel(f, r.stepId)}` : "";
  const csv = () => toCsv(["#", "time", "group", "step", "status", "ms", "row", "page", "page after", "selector", "self-healed", "error"], r.log.map((l) => ({
    "#": f ? String(f.steps.findIndex((x) => x.id === l.stepId) + 1 || "") : "", group: l.group ?? "",
    time: new Date(l.t).toISOString(), step: f ? stepLabel(f, l.stepId) : l.type, status: l.status, ms: String(l.ms), row: l.row ? String(l.row) : "",
    page: l.url ?? "", "page after": l.urlAfter ?? "", selector: l.locator ?? "", "self-healed": l.drift ? `yes${l.healMs !== undefined ? ` (${l.healMs} ms)` : ""}` : "", error: l.error ?? "",
  })));
  return h("div", { style: "display:grid;gap:8px", testid: "sr-log-detail" },
    h("div", { class: "row" },
      h("button", { class: "sm", testid: "sr-logs-back", onclick: () => { openRunId = ""; render(); } }, "← All runs"),
      h("span", { class: `badge ${st.cls}`, testid: "sr-log-status" }, st.text),
      h("strong", null, r.flowName || r.flowId)),
    h("div", { class: "muted" }, `Started ${new Date(r.startedAt).toLocaleString()}${r.endedAt ? ` · ended ${new Date(r.endedAt).toLocaleTimeString()}` : ""}${duration(r) ? ` · ${duration(r)}` : ""} · ${stepCounts(r)}${r.mode.stepDelayMs ? ` · ${r.mode.stepDelayMs} ms between steps` : ""}${r.mode.dryRun ? " · dry run" : ""}`),
    st.note && h("div", { class: "notice warn", testid: "sr-log-note" }, st.note),
    r.error && h("div", { class: "notice error", testid: "sr-log-error" }, failedAt ? h("div", { class: "failed-at" }, failedAt) : null, ...reason(f ? withoutLabel(r.error, f, r.stepId) : r.error)),
    h("div", { class: "row" },
      isLive(r)
        ? h("button", { class: "primary sm", testid: "sr-log-goto-run", onclick: () => { flowId = r.flowId; tab = "steps"; render(); } }, "Go to the live run")
        : h("button", { class: "sm", testid: "sr-log-open-flow", disabled: !f, title: f ? "" : "This flow was deleted", onclick: () => { flowId = r.flowId; tab = "steps"; render(); } }, "Open flow"),
      h("button", { class: "sm", testid: "sr-log-export-csv", onclick: () => download(`${runFileBase(r)}-log.csv`, csv(), "text/csv") }, "Export log (.csv)"),
      h("button", { class: "sm", testid: "sr-log-export-json", onclick: () => download(`${runFileBase(r)}-log.json`, JSON.stringify(r, null, 2)) }, "Export log (.json)"),
      !isLive(r) && h("button", { class: "sm danger", testid: "sr-log-delete", onclick: () => askConfirm("Delete this log?", "Delete this run's log? This cannot be undone.", "Delete", () => { openRunId = ""; fire({ type: "runs:delete", runId: r.runId }); }) }, "Delete")),
    r.log.length > 0 && logFilters(r),
    h("div", { class: "log", testid: "sr-log-lines" }, ...(r.log.length ? (() => {
      const rows = r.log.map((l, i, a) => ({ l, prev: a[i - 1] })).filter(({ l }) => (logLevel === "all" || l.status === logLevel) && (logType === "all" || l.type === logType));
      return rows.length ? rows.map(({ l, prev }) => h("div", { class: l.status }, logLine(l, f, prev))) : [h("div", { class: "muted", testid: "sr-log-none" }, "No log lines match these filters.")];
    })() : [h("div", { class: "muted" }, "No step finished in this run.")])),
    r.results && h("div", { testid: "sr-log-results" },
      h("div", { class: "row" }, h("strong", null, `Results: ${r.results.filter((x) => x.status === "passed").length} passed, ${r.results.filter((x) => x.status === "failed").length} failed`),
        h("button", { class: "sm", testid: "sr-log-export-results", onclick: () => { const cols = [...new Set(r.results!.flatMap((x) => Object.keys(x)))]; download(`${runFileBase(r)}-results.csv`, toCsv(cols, r.results!), "text/csv"); } }, "Export results CSV"))),
  );
}

const BUILTIN_VARS = ["i", "row"];

/** Adds a site to the flow's list (an explicit user action). */
function allowSite(f: Flow, origin: string) {
  if (originAllowed(origin, f.meta.allowedOrigins)) return;
  void saveFlow({ ...f, meta: { ...f.meta, allowedOrigins: [...f.meta.allowedOrigins, origin] } });
}

/** Sites that would block a run now: the open tab's (if the flow does not start by opening a page) and {{origin}}'s. */
function blockedSites(f: Flow) {
  if (!ui.target) return [];
  const first = f.steps.find((x) => !["if", "else", "end", "repeat", "forEachRow"].includes(x.type));
  const o = runOrigin(f, ui.target.origin, runVars).origin;
  const need = [first?.type === "navigate" ? null : ui.target.origin, f.steps.some((x) => x.type === "navigate" && x.url.includes("{{origin}}")) || first?.type !== "navigate" ? o : null];
  return [...new Set(need.filter((x): x is string => !!x && !originAllowed(x, f.meta.allowedOrigins)))];
}

/** Variables the next run needs a value for: used or required, no default, nothing typed yet. */
function missingValues(saved: Flow) {
  // group variables are "<group>.<name>" here, as the run sees them; the steps of skipped groups do not count
  const f = runFlowFor(saved);
  const used = usedVars(f.steps);
  const produced = producedVars(f.steps);
  const fromData = new Set(dataset ? dataset.columns.map((c) => f.dataset?.mapping?.[c] ?? c) : []);
  return Object.entries(f.variables)
    .filter(([name, v]) => name !== "origin" && (used.has(name) || v.required) && v.default === undefined && !runVars[name] && !(v.sensitive && isKept(f.id, name)) && !produced.has(name) && !fromData.has(name))
    .map(([name, v]) => ({ name, label: varLabel(saved, name), sensitive: !!v.sensitive }));
}

/** Run box: values the run needs (passwords, personal data not kept). What is typed here stays in memory. */
function neededValues() {
  const f = flow();
  if (!f || (ui.run && !["done", "stopped"].includes(ui.run.status))) return null;
  const need = missingValues(f);
  if (!need.length) return null;
  return h("div", { class: "notice info", testid: "sr-needed-values" },
    h("strong", null, "Values for this run"),
    h("div", { class: "muted" }, "Passwords and personal data that were not kept. Type them here; they are used until the panel closes. To keep one for later runs, press Keep under Variables & data."),
    ...need.map((v) => h("label", { class: "inline", style: "display:flex;gap:6px;margin-top:4px" }, h("code", { style: "min-width:90px" }, v.label),
      h("input", { type: v.sensitive ? "password" : "text", testid: `sr-needval-${v.name}`, autocomplete: "off", "aria-label": `Value for ${v.label}`, value: runVars[v.name] ?? "", onchange: (e: Event) => { runVars[v.name] = (e.target as HTMLInputElement).value; render(); } }))));
}

/** Run box: the flow is not allowed on the open tab's site; one click fixes it. */
function siteNotice() {
  const f = flow();
  if (!f || (ui.run && !["done", "stopped"].includes(ui.run.status))) return null;
  const blocked = blockedSites(f);
  if (!blocked.length) return null;
  return h("div", { class: "notice warn", testid: "sr-origin-mismatch" },
    h("div", null, `This flow is set to run on ${f.meta.allowedOrigins.join(", ")}. It would now run on ${blocked.join(" and ")}${blocked.includes(ui.target?.origin ?? "") ? " (the open tab)" : ""}.`),
    h("div", { class: "row", style: "margin-top:6px" },
      ...blocked.map((o) => h("button", { class: "primary sm", testid: "sr-allow-flow-here", onclick: () => allowSite(f, o) }, `Allow on ${o.replace(/^https?:\/\//, "")} too`)),
      h("button", { class: "sm", testid: "sr-edit-sites", onclick: () => { tab = "data"; render(); setTimeout(() => document.querySelector('[data-testid="sr-site-vars"]')?.scrollIntoView({ block: "start" }), 0); } }, "Edit sites")));
}

/** The flow's sites: shown in Variables & data (with {{origin}}) and in Settings. */
function sitesEditor(f: Flow, p: "" | "v-") {
  const inputId = `sr-${p}new-origin`;
  const add = () => {
    const raw = (document.getElementById(inputId) as HTMLInputElement).value;
    const o = toOrigin(raw);
    if (!o) { lastError = "Enter a site like https://host (a path after it is ignored)."; render(); return; }
    lastError = "";
    allowSite(f, o);
  };
  const tabSite = ui.target?.origin;
  return h("div", { testid: `sr-${p}origins`, style: "display:grid;gap:4px" },
    ...f.meta.allowedOrigins.map((o, i) => h("div", { class: "row" }, h("code", null, o),
      !/^http:\/\/(localhost|127\.0\.0\.1)/.test(o) && h("button", { class: "sm", onclick: () => grantOrigin(o.replace(/:\*$/, "")) }, "Grant access"),
      f.meta.allowedOrigins.length > 1 && h("button", { class: "sm ghost", "aria-label": `Remove ${o}`, onclick: () => void saveFlow({ ...f, meta: { ...f.meta, allowedOrigins: f.meta.allowedOrigins.filter((_, j) => j !== i) } }) }, "✕"))),
    tabSite && !originAllowed(tabSite, f.meta.allowedOrigins) && h("div", null, h("button", { class: "sm", testid: `sr-${p}allow-tab`, onclick: () => allowSite(f, tabSite) }, `+ Allow the open tab's site (${tabSite})`)),
    h("div", { class: "row" }, h("input", { id: inputId, testid: `sr-${p}new-origin`, placeholder: "https://staging.example.com", "aria-label": "New allowed site" }),
      h("button", { class: "sm", testid: `sr-${p}add-origin`, onclick: add }, "Add")));
}

/** Variables & data → Site: what {{origin}} stands for, and where the flow may run. */
function siteSection(f: Flow) {
  const fixed = f.variables.origin?.default ?? "";
  const tabSite = ui.target?.origin;
  const now = runOrigin(f, tabSite ?? "", runVars);
  const setFixed = (raw: string) => {
    if (!raw.trim()) { lastError = ""; void updateFlow(f.id, (cur) => { const { origin: _old, ...rest } = cur.variables; return { ...cur, variables: rest }; }); return; }
    const o = toOrigin(raw);
    if (!o) { lastError = "Enter a site like https://host for origin, or leave it empty to use the open tab's site."; render(); return; }
    lastError = "";
    // Setting the site is an explicit choice: it is also allowed.
    void updateFlow(f.id, (cur) => {
      const { origin: _old, ...rest } = cur.variables;
      return { ...cur, variables: { origin: { type: "string", default: o }, ...rest }, meta: { ...cur.meta, allowedOrigins: originAllowed(o, cur.meta.allowedOrigins) ? cur.meta.allowedOrigins : [...cur.meta.allowedOrigins, o] } };
    });
  };
  return h("section", { testid: "sr-site-vars" }, h("h3", null, "Site"),
    h("div", { class: "row" },
      h("label", { class: "inline" }, h("code", null, "origin"),
        h("input", { testid: "sr-origin-fixed", style: "min-width:220px", "aria-label": "Site for {{origin}}", placeholder: tabSite ? `the open tab's site (now ${tabSite})` : "the open tab's site", value: fixed, onchange: (e: Event) => setFixed((e.target as HTMLInputElement).value) })),
      fixed && h("button", { class: "sm ghost", testid: "sr-origin-auto", onclick: () => setFixed("") }, "Use the open tab's site")),
    h("div", { class: "muted", testid: "sr-origin-now" }, now.origin ? `{{origin}} in steps is now ${now.origin}${now.fixed ? " (fixed for this flow)" : " (the open tab's site)"}.` : "{{origin}} in steps is the open tab's site."),
    h("strong", null, "Sites this flow may run on"),
    sitesEditor(f, "v-"));
}

// ---- data tab (variables, datasets, dates; P4) ----------------------------------------------------
/** Variables tab, default column of a sensitive variable: kept (encrypted) or not, with Keep / Forget. */
function keptCell(f: Flow, name: string) {
  const label = varLabel(f, name);
  if (isKept(f.id, name))
    return h("span", { testid: `sr-kept-${name}` }, "🔑 kept on this computer ",
      h("button", { class: "sm", testid: `sr-forget-${name}`, onclick: () => askConfirm("Forget this value?", `Forget the kept value of ${label}? Runs will ask for it again.`, "Forget", () => fire({ type: "values:forget", flowId: f.id, names: [name] })) }, "Forget"));
  if (runVars[name])
    return h("button", { class: "sm", testid: `sr-keepval-${name}`, title: "Keep the value typed under 'this run' for later runs (encrypted, this computer only)", onclick: () => askConfirm("Keep this value?", `Keep the value typed for ${label} on this computer for later runs of this flow? It is encrypted, never exported, logged or shown, and you can Forget it here.`, "Keep", () => fire({ type: "values:save", flowId: f.id, values: { [name]: runVars[name] } })) }, "Keep typed value");
  return h("span", { class: "muted", testid: `sr-notkept-${name}` }, "🔒 not kept");
}

/**
 * After a recording with passwords / personal data typed: keep them for runs? Ticked by default;
 * nothing is kept until the person presses Keep.
 */
function keepBox() {
  const ask = ui.keepAsk;
  const f = ask && flows[ask.flowId];
  if (!ask || !f) return null;
  const key = (n: string) => `${ask.flowId}:${n}`;
  const chosen = ask.names.filter((n) => !keepUnticked.has(key(n)));
  return h("section", { class: "notice warn", role: "alertdialog", "aria-label": "Keep typed values?", testid: "sr-keep-values", style: "margin:6px 0" },
    h("strong", null, `Keep what you typed in "${f.name}"?`),
    h("div", { class: "muted" }, "These fields took a password or personal data. Kept values are encrypted on this computer, used only by this flow's runs, and never exported, logged or shown. Not kept: runs ask for them. You can Forget them later under Variables & data."),
    ...ask.names.map((n) => h("label", { class: "inline", style: "display:flex;gap:6px;margin-top:4px" },
      h("input", { type: "checkbox", testid: `sr-keep-${n}`, checked: !keepUnticked.has(key(n)), onchange: (e: Event) => { if ((e.target as HTMLInputElement).checked) keepUnticked.delete(key(n)); else keepUnticked.add(key(n)); render(); } }),
      h("code", null, varLabel(f, n)))),
    h("div", { class: "row", style: "margin-top:6px" },
      h("button", { class: "primary", testid: "sr-keep-ok", disabled: !chosen.length, onclick: () => fire({ type: "values:keep", flowId: ask.flowId, names: chosen }) }, chosen.length === ask.names.length ? "Keep" : `Keep ${chosen.length} of ${ask.names.length}`),
      h("button", { testid: "sr-keep-no", onclick: () => fire({ type: "values:keep", flowId: ask.flowId, names: [] }) }, "Don't keep")));
}

function dataTab() {
  const f = flow();
  if (!f) return h("p", { class: "muted" }, "Select a flow first.");
  // Scopes (Phase 6): the flow's variables, then each top-level group's own.
  const tree = groupTree(f);
  const scopes: Array<{ id: string | null; title: string; vars: Record<string, VariableDef> }> = [
    { id: null, title: tree.length ? "Flow · every group sees these" : "", vars: f.variables },
    ...tree.filter(({ group }) => group.variables && Object.keys(group.variables).length).map(({ group }) => ({ id: group.id, title: `Group "${group.name}" (and its subgroups) · only its steps see these`, vars: group.variables! })),
  ];
  const varRows = (scope: string | null, vars: Record<string, VariableDef>) => {
    /** One variable's change, applied to the flow as it is now (undefined: delete it). */
    const patchVar = (name: string, fn: (v: VariableDef) => VariableDef | undefined) => updateFlow(f.id, (cur) => {
      const vs = scope ? groupById(cur, scope)?.variables ?? {} : cur.variables;
      if (!vs[name]) return null;
      const nv = fn(vs[name]);
      const { [name]: _old, ...rest } = vs;
      const next = nv ? { ...vs, [name]: nv } : rest;
      return scope ? { ...cur, groups: (cur.groups ?? []).map((g) => (g.id === scope ? { ...g, variables: next } : g)) } : { ...cur, variables: next };
    });
    // the default is saved while typing (after a short pause) and when the field is left
    const setDefault = (name: string, value: string) => patchVar(name, (v) => (value === "" ? (({ default: _d, ...rest }) => rest)(v) : { ...v, default: value }));
    return Object.entries(vars).filter(([name]) => name !== "origin").map(([name, v]) => {
      const key = scope ? `${scope}.${name}` : name;
      return h("tr", { testid: `sr-var-${key}` },
      h("td", null, h("code", null, name), BUILTIN_VARS.includes(name) && h("div", { class: "lvl-warn", testid: `sr-var-builtin-${name}` }, "built in, this value is ignored"),
        scope && f.variables[name] && h("div", { class: "muted", testid: `sr-var-hides-${key}` }, `hides the flow's ${name} in this group`)),

      h("td", null, h("select", { testid: `sr-var-type-${key}`, "aria-label": `Type of ${name}`, onchange: (e: Event) => void patchVar(name, (x) => ({ ...x, type: (e.target as HTMLSelectElement).value as VariableDef["type"] })) }, ...["string", "number", "date", "bool", "list"].map((x) => { const o = h("option", { value: x }, x); o.selected = v.type === x; return o; }))),
      h("td", null, v.sensitive ? keptCell(f, key) : h("input", { testid: `sr-var-default-${key}`, "aria-label": `Default for ${name}`, value: v.default ?? "",
        oninput: (e: Event) => { const el = e.target as HTMLInputElement; clearTimeout(defaultTimers[key]); defaultTimers[key] = setTimeout(() => void setDefault(name, el.value), 600); },
        onchange: (e: Event) => { clearTimeout(defaultTimers[key]); void setDefault(name, (e.target as HTMLInputElement).value); } }),
        tree.length > 0 && h("select", { testid: `sr-var-scope-${key}`, "aria-label": `Scope of ${name}`, style: "max-width:140px;display:block;margin-top:2px", onchange: (e: Event) => { const to = (e.target as HTMLSelectElement).value || null; const cur = flows[f.id] ?? f; groupOp(cur, () => moveVariable(cur, name, scope, to)); } },
          ...[["", "Flow"], ...tree.map(({ group }) => [group.id, group.name])].map(([val, l]) => { const o = h("option", { value: val }, l); o.selected = (scope ?? "") === val; return o; }))),
      h("td", null, h("input", { type: v.sensitive ? "password" : "text", testid: `sr-runval-${key}`, "aria-label": `Value for this run: ${varLabel(f, key)}`, placeholder: "value for this run", value: runVars[key] ?? "", onchange: (e: Event) => (runVars[key] = (e.target as HTMLInputElement).value) })),
      h("td", null, h("label", { class: "inline" }, h("input", { type: "checkbox", testid: `sr-var-req-${key}`, checked: !!v.required, onchange: (e: Event) => void patchVar(name, (x) => ({ ...x, required: (e.target as HTMLInputElement).checked })) }), "req")),
      h("td", null, h("label", { class: "inline" }, h("input", { type: "checkbox", testid: `sr-sensitive-${key}`, checked: !!v.sensitive, onchange: (e: Event) => {
        const on = (e.target as HTMLInputElement).checked;
        if (!on && isKept(f.id, key)) fire({ type: "values:forget", flowId: f.id, names: [key] });
        // the default is dropped both ways: a sensitive value is never stored in the flow, and a kept one is forgotten
        void patchVar(name, (x) => { const { default: _d, sensitive: _s, ...rest } = x; return on ? { ...rest, sensitive: true } : rest; });
      } }), "🔒")),
      h("td", null, h("button", { class: "sm ghost", "aria-label": `Delete ${name}`, testid: `sr-var-delete-${key}`, onclick: () => { if (isKept(f.id, key)) fire({ type: "values:forget", flowId: f.id, names: [key] }); void patchVar(name, () => undefined); } }, "✕")));
    });
  };
  const rows = scopes.flatMap((sc) => [
    ...(sc.title && (sc.id === null || Object.keys(sc.vars).length) ? [h("tr", { testid: `sr-var-section-${sc.id ?? "flow"}` }, h("th", { colspan: "7", class: "scope-head" }, sc.title))] : []),
    ...varRows(sc.id, sc.vars),
  ]);
  const now = new Date();
  const preview = (e: string) => { try { return substitute(e, {}, { now }); } catch { return "?"; } };
  return h("div", { style: "display:grid;gap:10px" },
    siteSection(f),
    h("section", null, h("h3", null, "Variables"),
      h("table", null, h("thead", null, h("tr", null, ...["name", "type", "default", "this run", "", "", ""].map((x) => h("th", null, x)))), h("tbody", null, ...rows)),
      h("div", { class: "row", style: "margin-top:6px" },
        h("input", { id: "sr-newvar", testid: "sr-newvar", placeholder: "new variable name", "aria-label": "New variable name" }),
        tree.length > 0 && h("select", { id: "sr-newvar-scope", testid: "sr-newvar-scope", "aria-label": "Scope of the new variable" }, h("option", { value: "" }, "Flow"), ...tree.map(({ group }) => h("option", { value: group.id }, `Group: ${group.name}`))),
        h("button", { class: "sm", testid: "sr-addvar", onclick: () => {
          const n = (document.getElementById("sr-newvar") as HTMLInputElement).value.trim();
          if (!/^[A-Za-z_]\w*$/.test(n)) return alert("Use letters, digits and _");
          if (n === "origin") { lastError = "origin is set under Site, at the top of this tab."; render(); return; }
          if (BUILTIN_VARS.includes(n)) { lastError = `"${n}" is built in: {{i}} and {{row}} come from loops.`; render(); return; }
          const scope = (document.getElementById("sr-newvar-scope") as HTMLSelectElement | null)?.value || "";
          void updateFlow(f.id, (cur) => scope
            ? { ...cur, groups: (cur.groups ?? []).map((g) => (g.id === scope ? { ...g, variables: { [n]: { type: "string" }, ...(g.variables ?? {}) } } : g)) }
            : { ...cur, variables: { [n]: { type: "string" }, ...cur.variables } });
        } }, "+ Add variable"),
        h("button", { class: "sm", testid: "sr-make-vars", title: "Turn literal values of fill / select / date steps into variables", onclick: () => promoteLiterals(f) }, "Make step values variables"))),
    h("section", null, h("h3", null, "Dataset (CSV or JSON, kept in memory only)"),
      h("div", { class: "row" },
        h("input", { type: "file", testid: "sr-dataset-file", accept: ".csv,.json,text/csv,application/json", onchange: onDatasetFile }),
        h("button", { class: "sm", onclick: () => { dataset = null; render(); } }, "Clear")),
      h("textarea", { rows: 5, testid: "sr-dataset-paste", placeholder: DATASET_PLACEHOLDER, onchange: (e: Event) => loadDataset((e.target as HTMLTextAreaElement).value, "pasted") }),
      datasetError && h("div", { class: "notice error", testid: "sr-dataset-error" }, datasetError),
      dataset && h("div", { testid: "sr-dataset-preview" },
        h("div", { class: "muted" }, `${dataset.rows.length} rows from ${dataset.source}; columns: ${dataset.columns.join(", ")}`),
        h("table", null, h("thead", null, h("tr", null, ...dataset.columns.map((c) => h("th", null, c, " → ", h("select", { "aria-label": `Variable for column ${c}`, onchange: (e: Event) => void saveFlow({ ...f, dataset: { columns: dataset!.columns, mapping: { ...(f.dataset?.mapping ?? {}), [c]: (e.target as HTMLSelectElement).value } } }) }, ...[c, ...Object.keys(f.variables).filter((v) => v !== c)].map((v) => { const o = h("option", { value: v }, v); o.selected = (f.dataset?.mapping?.[c] ?? c) === v; return o; })))))),
          h("tbody", null, ...dataset.rows.slice(0, 5).map((r) => h("tr", null, ...dataset!.columns.map((c) => h("td", null, f.variables[f.dataset?.mapping?.[c] ?? c]?.sensitive ? "•••" : r[c])))))),
        !f.steps.some((s) => s.type === "forEachRow") && h("button", { class: "sm primary", testid: "sr-wrap-rows", onclick: () => wrapRows(f) }, "Run all steps once per row (wrap in forEachRow)"))),
    h("section", null, h("h3", null, "Date expressions"),
      h("table", { testid: "sr-dates" }, h("tbody", null, ...["{{today}}", "{{today+7d}}", "{{today-1m}}", "{{startOfMonth}}", "{{endOfMonth+1m}}", "{{today|YYYY-MM-DD}}"].map((e) => h("tr", null, h("td", null, h("code", null, e)), h("td", null, preview(e))))))),
  );
}

/** Example for the paste box: first CSV line is the header; each column maps to a variable. Invented values only. */
const DATASET_PLACEHOLDER = [
  "…or paste rows. Line 1 = column names, used in steps as {{customer}}",
  "customer,amount,due",
  "Customer A,1500000,{{today+7d}}",
  'or JSON: [{"customer":"Customer A","due":"{{today+7d}}"}]',
].join("\n");

function promoteLiterals(f: Flow) {
  const variables = { ...f.variables };
  const steps = f.steps.map((s) => {
    const field = s.type === "fill" || s.type === "type" || s.type === "setDate" ? "value" : s.type === "selectOption" ? "option" : null;
    if (!field) return s;
    const v = (s as unknown as Record<string, string>)[field];
    if (!v || /\{\{/.test(v)) return s;
    const t = targetOf(s);
    const base = (t?.candidates[t.active].value ?? t?.candidates[t.active].name ?? s.type).replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^[^A-Za-z_]+/, "");
    let name = base.charAt(0).toLowerCase() + base.slice(1) || "value";
    while (variables[name] && variables[name].default !== v) name += "_";
    variables[name] = { type: s.type === "setDate" ? "date" : "string", default: v };
    return { ...s, [field]: `{{${name}}}` } as Step;
  });
  void saveFlow({ ...f, variables, steps });
}

function wrapRows(f: Flow) {
  const steps: Step[] = [{ id: newId(), type: "forEachRow", onError: "skip-row" }, ...f.steps, { id: newId(), type: "end" }];
  // One confirmation for the whole batch (P4-10).
  for (const s of steps) if (s.type === "checkpoint") s.scope = "once";
  void saveFlow({ ...f, steps, dataset: { columns: dataset?.columns ?? [], mapping: f.dataset?.mapping } });
}

function loadDataset(text: string, source: string) {
  datasetError = "";
  try {
    const parsed = text.trim().startsWith("[") ? parseJsonRows(text) : parseCsv(text);
    if (!parsed.rows.length) throw new Error("no data rows");
    dataset = { ...parsed, source };
    const f = flow();
    if (f) void saveFlow({ ...f, dataset: { columns: parsed.columns, mapping: f.dataset?.mapping } });
  } catch (e) {
    dataset = null;
    datasetError = e instanceof Error ? e.message : String(e);
  }
  render();
}

async function onDatasetFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) loadDataset(await file.text(), file.name);
}

// ---- import (P2-19) -----------------------------------------------------------------------------------
async function readImports(e: Event, parse: (text: string, name: string) => ImportReview) {
  const input = e.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = "";
  if (!files.length) return;
  const reviews: ImportReview[] = [];
  for (const file of files) reviews.push({ ...parse(await file.text(), file.name), file: file.name });
  startReviews(reviews);
}

/** Show the import review for each flow, one after the other (several files, or a pasted list). */
function startReviews(reviews: ImportReview[]) {
  importDone = null;
  importQueue = reviews.length > 1 ? { rest: reviews.slice(1), total: reviews.length, imported: [] } : null;
  importReview = reviews[0];
  render();
}

function reviewJson(text: string): ImportReview {
  const r = importFlowJson(text);
  return r.ok ? { flow: r.flow, summary: r.summary } : { problems: r.problems };
}

function onImportFile(e: Event) {
  return readImports(e, reviewJson);
}

/** Copy the flow as JSON, the same text as Export → Flow JSON (sensitive values and personal data left out). */
async function copyFlow(f: Flow) {
  const text = exportFlowJson(f);
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // the clipboard API can be refused (panel not focused): fall back to a selected textarea
    const t = h("textarea", { class: "sr" }) as HTMLTextAreaElement;
    t.value = text;
    document.body.append(t);
    t.select();
    ok = document.execCommand("copy");
    t.remove();
  }
  if (!ok) {
    lastError = "Could not copy to the clipboard. Use Export → Flow JSON (.json) instead.";
    return render();
  }
  if (copiedNote) clearTimeout(copiedNote.timer);
  copiedNote = { text: `Copied "${f.name}" as JSON (${f.steps.length} step${f.steps.length === 1 ? "" : "s"}). Sensitive values and personal data are left out. Paste it with Import → Paste flow JSON.`, timer: setTimeout(() => { copiedNote = null; render(); }, 5000) };
  render();
}

/** Read pasted text: one flow, or a list of flows (each is reviewed in turn). */
function reviewPasted() {
  const box = pasteBox;
  if (!box) return;
  const text = box.text.trim();
  if (!text) {
    pasteBox = { ...box, error: "Paste the flow JSON first (⌘V / Ctrl+V in the box)." };
    return render();
  }
  let list: unknown;
  try { list = JSON.parse(text); } catch (err) {
    pasteBox = { ...box, error: `This is not JSON: ${err instanceof Error ? err.message : err}` };
    return render();
  }
  const items = Array.isArray(list) ? list : [list];
  if (!items.length) {
    pasteBox = { ...box, error: "The list is empty: no flow to import." };
    return render();
  }
  pasteBox = null;
  startReviews(items.map((x, i) => ({ ...reviewJson(JSON.stringify(x)), ...(items.length > 1 ? { file: `pasted flow ${i + 1}` } : {}) })));
}

function onImportPwFile(e: Event) {
  return readImports(e, (text, fileName) => {
    const r = importPlaywright(text, { defaultOrigin: ui.target?.origin, fileName });
    return r.ok ? { flow: r.flow, summary: r.summary, notes: r.notes, source: "Playwright" } : { problems: r.problems, notes: r.notes };
  });
}

/** Close the current review (imported or not) and show the next file, or the "stack them?" box at the end. */
function nextImport(importedId?: string) {
  const q = importQueue;
  importReview = null;
  if (!q) return render();
  const imported = importedId && !q.imported.includes(importedId) ? [...q.imported, importedId] : q.imported;
  if (q.rest.length) {
    importReview = q.rest[0];
    importQueue = { ...q, rest: q.rest.slice(1), imported };
  } else {
    importQueue = null;
    importDone = imported.length ? { ids: imported, total: q.total } : null;
  }
  render();
}

/** Cancel the rest of a multi-file import; flows already imported stay. */
function stopImports() {
  const q = importQueue;
  importReview = null;
  importQueue = null;
  importDone = q?.imported.length ? { ids: q.imported, total: q.total } : null;
  render();
}

// ---- stack saved steps (P6-8..P6-11, F6.4) -----------------------------------------------------------
function openStack(into: boolean, picks: Array<{ flowId: string; groupId?: string }> = []) {
  stackBox = { into, newId: `flow-${Date.now().toString(36)}`, picks, position: "end", nest: {}, choices: {}, renames: {} };
  render();
}

/** The flow stacked into: the open one, or a new empty flow. */
function stackTarget(box: NonNullable<typeof stackBox>): Flow | undefined {
  if (box.into) return flow();
  return { $schema: FLOW_SCHEMA, id: box.newId, name: "Stack", version: 0, meta: { allowedOrigins: [], createdWith: "smart-recorder@1.0.0" }, variables: {}, steps: [] };
}

function stackPlan(box: NonNullable<typeof stackBox>): StackPlan | { error: string } | null {
  const target = stackTarget(box);
  const pieces = box.picks.flatMap((p) => (flows[p.flowId] ? [{ flow: flows[p.flowId], groupId: p.groupId }] : []));
  if (!target || !pieces.length) return null;
  const [kind, groupId] = box.position.split(":");
  try {
    return planStack(target, pieces, {
      position: kind === "after" || kind === "inside" ? { kind, groupId } : { kind: "end" },
      nest: box.nest,
      keptKeys: (id) => keptNames[id] ?? [],
    }, box.choices, box.renames);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function doStack(box: NonNullable<typeof stackBox>, plan: StackPlan) {
  const f = flow();
  const names = box.picks.map((p) => (p.groupId ? groupById(flows[p.flowId], p.groupId)?.name : flows[p.flowId]?.name) ?? "").filter(Boolean);
  if (box.into && f) {
    const prev = JSON.parse(JSON.stringify(f)) as Flow;
    await saveFlow({ ...plan.flow });
    undo = { flowId: f.id, prev, until: Date.now() + 30_000, text: `Stacked ${names.join(", ")} into "${f.name}".` };
  } else {
    const nf: Flow = { ...plan.flow, id: box.newId, name: `Stack: ${names.join(" + ")}`.slice(0, 120), version: 0, meta: { ...plan.flow.meta, createdAt: new Date().toISOString() } };
    flowId = nf.id;
    await saveFlow(nf);
    undo = { flowId: nf.id, prev: null, until: Date.now() + 30_000, text: `Made "${nf.name}" from ${names.length} saved piece${names.length === 1 ? "" : "s"}.` };
  }
  if (plan.kept.length) fire({ type: "values:copy", toFlowId: box.into && f ? f.id : box.newId, items: plan.kept });
  stackBox = null;
  tab = "steps";
  setTimeout(render, 30_500);
  render();
}

function stackModal(box: NonNullable<typeof stackBox>): HTMLElement {
  const f = flow();
  const plan = stackPlan(box);
  const ok = plan && !("error" in plan) ? plan : null;
  const deny = [...settings.prodDenylist, ...managed];
  const denied = ok ? ok.sitesAdded.filter((o) => hostDenied(o, deny)) : [];
  const set = (patch: Partial<NonNullable<typeof stackBox>>) => { stackBox = { ...box, ...patch }; render(); };
  const pickIndex = (flowIdOf: string, groupId?: string) => box.picks.findIndex((p) => p.flowId === flowIdOf && p.groupId === groupId);
  const toggle = (flowIdOf: string, groupId?: string) => {
    const i = pickIndex(flowIdOf, groupId);
    set({ picks: i >= 0 ? box.picks.filter((_, k) => k !== i) : [...box.picks, { flowId: flowIdOf, ...(groupId ? { groupId } : {}) }], choices: {}, renames: {} });
  };
  const candidates = Object.values(flows).filter((x) => !box.into || x.id !== f?.id).sort((a, b) => a.name.localeCompare(b.name));
  const topGroups = box.into && f ? groupTree(f).map((x) => x.group) : [];
  const kindLabel: Record<string, string> = { separate: "separate", hides: "hides", link: "link", shared: "shared", conflict: "conflict", overwrites: "overwrites", needs: "needs a value", origin: "origin", kept: "kept value", renamed: "renamed" };
  const kindCls: Record<string, string> = { conflict: "bad", overwrites: "warn", needs: "warn", origin: "warn", link: "info", kept: "info" };
  return h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Stack saved steps", testid: "sr-stack" }, h("div", { style: "display:grid;gap:8px;max-height:90vh;overflow:auto" },
    h("h3", null, box.into && f ? `Stack saved steps into "${f.name}"` : "New flow from a stack"),
    h("strong", null, "1 · Pick saved flows or groups, in order"),
    candidates.length === 0 && h("p", { class: "muted" }, "No other saved flows yet. Record or import one first."),
    h("div", { class: "stack-pick", testid: "sr-stack-picks" },
      ...candidates.flatMap((c) => {
        const i = pickIndex(c.id);
        return [
          h("label", { class: "inline pick" }, h("input", { type: "checkbox", testid: `sr-stack-pick-${c.id}`, checked: i >= 0, onchange: () => toggle(c.id) }),
            h("span", { class: "ord" }, i >= 0 ? String(i + 1) : ""), c.name, h("span", { class: "muted" }, ` · flow · ${groupTree(c).length ? `${groupTree(c).length} groups` : "no groups"} · ${c.steps.length} steps`)),
          ...groupTree(c).map(({ group }) => {
            const k = pickIndex(c.id, group.id);
            return h("label", { class: "inline pick sub" }, h("input", { type: "checkbox", testid: `sr-stack-pick-${c.id}-${group.id}`, checked: k >= 0, onchange: () => toggle(c.id, group.id) }),
              h("span", { class: "ord" }, k >= 0 ? String(k + 1) : ""), `${c.name} › ${group.name}`, h("span", { class: "muted" }, " · group"));
          }),
        ];
      })),
    box.into && topGroups.length > 0 && h("label", { class: "inline" }, "2 · Where: ",
      h("select", { testid: "sr-stack-position", "aria-label": "Where the stacked steps go", onchange: (e: Event) => set({ position: (e.target as HTMLSelectElement).value, choices: {} }) },
        ...[["end", "At the end"], ...topGroups.flatMap((g) => [[`after:${g.id}`, `After "${g.name}"`], [`inside:${g.id}`, `Inside "${g.name}" (as a subgroup)`]])].map(([v, l]) => { const o = h("option", { value: v }, l); o.selected = box.position === v; return o; }))),
    ...box.picks.map((p, i) => {
      const src = flows[p.flowId];
      if (!src || p.groupId || !groupTree(src).length || box.position.startsWith("inside:")) return null;
      const two = src.groups?.some((g) => g.parent);
      const cur = box.nest[i] ?? (two ? "side" : "group");
      return h("div", { testid: `sr-stack-nest-${i}` }, h("div", { class: "muted" }, `"${src.name}" has groups${two ? " with subgroups" : ""}:`),
        h("label", { class: "inline" }, h("input", { type: "radio", name: `nest-${i}`, testid: `sr-stack-nest-${i}-side`, checked: cur === "side", onchange: () => set({ nest: { ...box.nest, [i]: "side" }, choices: {} }) }), "Bring its groups in side by side"),
        h("label", { class: "inline" }, h("input", { type: "radio", name: `nest-${i}`, testid: `sr-stack-nest-${i}-group`, checked: cur === "group", onchange: () => set({ nest: { ...box.nest, [i]: "group" }, choices: {} }) }), `One "${src.name}" group${two ? " (its subgroups are flattened)" : " with its groups as subgroups"}`));
    }),
    plan && "error" in plan && h("div", { class: "notice error", testid: "sr-stack-error" }, plan.error),
    ok && h("div", null, h("strong", null, "Result"), h("pre", { class: "tree", testid: "sr-stack-tree" }, ok.tree.join("\n") || "(no groups)")),
    ok && h("div", { testid: "sr-stack-check" },
      h("strong", null, `Variable check: ${ok.rows.filter((r) => r.kind === "conflict").length} conflict(s), ${ok.open} waiting for you`),
      h("div", { class: "muted" }, "A stacked piece keeps its variables in its own group. Only values shared through the flow are checked."),
      ok.rows.length === 0 ? h("div", { class: "muted", testid: "sr-stack-no-rows" }, "No variable questions.") :
        h("table", { testid: "sr-stack-rows" }, h("tbody", null, ...ok.rows.map((r) => h("tr", { testid: `sr-stack-row-${r.id}`, class: r.blocking ? "current" : "" },
          h("td", null, h("code", null, r.name)),
          h("td", null, h("span", { class: `badge ${kindCls[r.kind] ?? "ok"}` }, kindLabel[r.kind] ?? r.kind), h("div", { class: "muted" }, r.text)),
          h("td", null, ...(r.choices ?? []).map((c) => h("label", { class: "inline", style: "display:flex;gap:4px" },
            h("input", { type: "radio", name: `row-${r.id}`, testid: `sr-stack-choice-${r.id}-${c.value || "none"}`, checked: r.choice === c.value, onchange: () => set({ choices: { ...box.choices, [r.id]: c.value } }) }), c.label)),
            r.choice === "rename" && h("input", { testid: `sr-stack-rename-${r.id}`, "aria-label": `New name for ${r.name}`, value: box.renames[r.id] ?? r.renameTo ?? "", onchange: (e: Event) => set({ renames: { ...box.renames, [r.id]: (e.target as HTMLInputElement).value } }) }))))))),
    ok && ok.sitesAdded.length > 0 && h("div", { class: "muted", testid: "sr-stack-sites" }, `Sites added: ${ok.sitesAdded.join(", ")}`),
    denied.length > 0 && h("div", { class: "notice error", testid: "sr-stack-denied" }, `${denied.join(", ")} ${denied.length === 1 ? "is" : "are"} on the production denylist: stacking is blocked.`),
    h("div", { class: "row" },
      h("button", { class: "primary", testid: "sr-stack-ok", disabled: !ok || ok.open > 0 || denied.length > 0, onclick: () => ok && void doStack(box, ok) }, ok && ok.open ? `Stack (resolve ${ok.open})` : box.into ? "Stack" : "Make the flow"),
      h("button", { testid: "sr-stack-cancel", onclick: () => { stackBox = null; render(); } }, "Cancel")),
    h("div", { class: "muted" }, "Stacking copies the steps; each group remembers where it came from. Undo for 30 s."),
  ));
}

function modals(): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (stackBox) out.push(stackModal(stackBox));
  if (pasteBox) {
    const box = pasteBox;
    const close = () => { pasteBox = null; render(); };
    out.push(h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Paste flow JSON", testid: "sr-paste", onkeydown: (e: KeyboardEvent) => { if (e.key === "Escape") close(); } }, h("div", null,
      h("h3", null, "Paste flow JSON"),
      h("label", { for: "sr-paste-text", class: "muted" }, "Paste a flow copied with Export → Copy flow JSON, or a list of flows. You check it before it is saved."),
      h("textarea", { id: "sr-paste-text", testid: "sr-paste-text", rows: 10, spellcheck: "false", style: "width:100%;font-family:var(--mono, monospace);font-size:11px", value: box.text, autofocus: true,
        oninput: (e: Event) => { box.text = (e.target as HTMLTextAreaElement).value; if (box.error) { box.error = undefined; } } }),
      box.error && h("p", { class: "notice error", testid: "sr-paste-error", role: "alert" }, box.error),
      h("div", { class: "row" },
        h("button", { class: "primary", testid: "sr-paste-ok", onclick: reviewPasted }, "Review"),
        h("button", { testid: "sr-paste-cancel", onclick: close }, "Cancel")))));
  }
  if (confirmBox) {
    const c = confirmBox;
    const close = () => { confirmBox = null; render(); };
    out.push(h("div", { class: "modal", role: "alertdialog", "aria-modal": "true", "aria-label": c.title, testid: "sr-confirm" }, h("div", null,
      h("h3", null, c.title),
      h("p", { testid: "sr-confirm-text" }, c.text),
      h("div", { class: "row" },
        h("button", { class: "danger", testid: "sr-confirm-ok", onclick: () => { confirmBox = null; c.onOk(); render(); } }, c.ok),
        h("button", { testid: "sr-confirm-cancel", onclick: close }, "Cancel")))));
  }
  const r = ui.run;
  if (importReview) {
    const review = importReview;
    const q = importQueue;
    const nth = q ? q.total - q.rest.length : 0;
    const fileLine = q ? h("p", { class: "muted", testid: "sr-import-progress" }, `File ${nth} of ${q.total}${review.file ? ` · ${review.file}` : ""}`) : null;
    const stopAll = q && h("button", { testid: "sr-import-stop", onclick: stopImports }, "Stop importing");
    out.push(h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Import flow", testid: "sr-import-review" }, h("div", null,
      "problems" in review
        ? [fileLine, h("h3", null, "Import rejected"), h("ul", { class: "verdicts", testid: "sr-import-problems" }, ...review.problems.slice(0, 20).map((p) => h("li", { class: "lvl-reject" }, h("code", null, p.path), `: ${p.message}`))),
          h("div", { class: "row" }, h("button", { testid: "sr-import-close", onclick: () => nextImport() }, q && q.rest.length ? "Skip this file" : "Close"), stopAll)]
        : [fileLine, h("h3", null, `Import "${review.summary.name}"?`),
          h("ul", { class: "verdicts", testid: "sr-import-summary" },
            h("li", null, `${review.summary.steps} steps (${review.summary.targetSteps} act on page elements)`),
            h("li", null, `Runs only on: ${review.summary.origins.join(", ")}`),
            h("li", null, `${review.summary.checkpoints} checkpoint${review.summary.checkpoints === 1 ? "" : "s"} before destructive actions`),
            review.summary.sensitiveVariables.length ? h("li", null, `Sensitive variables (asked at run time): ${review.summary.sensitiveVariables.join(", ")}`) : null,
            review.summary.strippedValues.length ? h("li", { class: "lvl-warn" }, `Removed stored values of sensitive variables: ${review.summary.strippedValues.join(", ")}`) : null,
            review.summary.piiLiterals.length ? h("li", { class: "lvl-warn" }, `Personal data found in the file was masked: ${review.summary.piiLiterals.map((p) => `${p.stepId}.${p.field}`).join(", ")} (use a sensitive variable instead)`) : null,
            review.summary.undefinedVariables.length ? h("li", { class: "lvl-warn" }, `Variables without a definition: ${review.summary.undefinedVariables.join(", ")}`) : null,
            review.summary.migratedFrom ? h("li", null, `Migrated from ${review.summary.migratedFrom}`) : null,
            review.summary.groups?.length ? h("li", { testid: "sr-import-groups" }, `Groups: ${review.summary.groups.join(", ")}`) : null,
            review.source ? h("li", null, `Read from a ${review.source} test: check the steps and selectors after import`) : null),
          review.notes?.length ? h("details", { testid: "sr-import-notes" }, h("summary", null, `${review.notes.length} line${review.notes.length === 1 ? "" : "s"} skipped or changed`), h("ul", { class: "verdicts" }, ...review.notes.slice(0, 50).map((n) => h("li", { class: "lvl-warn" }, n)))) : null,
          flows[review.flow.id] && h("p", { class: "lvl-warn" }, `A flow with id ${review.flow.id} exists and will be replaced.`),
          h("div", { class: "row" },
            h("button", { class: "primary", testid: "sr-import-confirm", onclick: async () => { flowId = review.flow.id; await saveFlow({ ...review.flow, version: (flows[review.flow.id]?.version ?? review.flow.version - 1) }); nextImport(review.flow.id); } }, "Import"),
            h("button", { testid: "sr-import-skip", onclick: () => nextImport() }, q ? "Skip this file" : "Cancel"), stopAll)],
    )));
  } else if (importDone) {
    const done = importDone;
    const names = done.ids.map((id) => flows[id]?.name ?? id);
    const close = () => { importDone = null; render(); };
    out.push(h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Imported flows", testid: "sr-import-done" }, h("div", null,
      h("h3", null, `Imported ${done.ids.length} of ${done.total} file${done.total === 1 ? "" : "s"}`),
      h("ul", { class: "verdicts", testid: "sr-import-done-list" }, ...names.map((n) => h("li", null, n))),
      done.ids.length > 1 && h("p", { class: "muted" }, "Stack them into one flow? You pick the order, groups and variable conflicts in the next step."),
      h("div", { class: "row" },
        done.ids.length > 1 && h("button", { class: "primary", testid: "sr-import-stack", onclick: () => { importDone = null; openStack(false, done.ids.map((id) => ({ flowId: id }))); } }, "Stack into a new flow"),
        h("button", { testid: "sr-import-done-close", onclick: close }, done.ids.length > 1 ? "Keep them separate" : "Close")))));
  }
  // A checkpoint that closed any other way (run stopped, worker restart) must not leave the box ticked.
  if (r?.status !== "checkpoint") checkpointSkipRest = false;
  if (r?.status === "checkpoint" && r.checkpoint) {
    out.push(h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Checkpoint", testid: "sr-checkpoint" }, h("div", null,
      h("h3", null, "Checkpoint"),
      h("p", { testid: "sr-checkpoint-message" }, r.checkpoint.message),
      h("p", { class: "muted" }, `Origin ${ui.target?.origin ?? "?"} · step ${r.checkpoint.stepId}${r.row ? ` · row ${r.row.index}/${r.row.total}` : ""}`),
      h("label", { class: "inline", title: "Later checkpoints in this run continue without asking. The next run asks again." },
        h("input", { type: "checkbox", testid: "sr-checkpoint-skip-rest", checked: checkpointSkipRest, onchange: (e: Event) => { checkpointSkipRest = (e.target as HTMLInputElement).checked; render(); } }),
        `Don't ask again for this run${r.row ? ` (all ${r.row.total} rows)` : ""}`),
      h("div", { class: "row" },
        h("button", { class: "primary", testid: "sr-checkpoint-continue", onclick: () => { const skipRest = checkpointSkipRest; checkpointSkipRest = false; fire({ type: "run:checkpoint", answer: "continue", skipRest }); } }, checkpointSkipRest ? "Continue all" : "Continue"),
        h("button", { testid: "sr-checkpoint-skip", disabled: checkpointSkipRest, title: checkpointSkipRest ? "Untick 'Don't ask again' to skip only this action" : undefined, onclick: () => fire({ type: "run:checkpoint", answer: "skip" }) }, "Skip the next action"),
        h("button", { class: "danger", testid: "sr-checkpoint-stop", onclick: () => { checkpointSkipRest = false; fire({ type: "run:checkpoint", answer: "stop" }); } }, "Stop run")))));
  }
  if (r?.status === "prompt" && r.prompt) {
    const p = r.prompt;
    out.push(h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Value needed", testid: "sr-prompt" }, h("div", null,
      h("h3", null, p.message),
      h("input", { id: "sr-prompt-input", testid: "sr-prompt-input", type: p.sensitive ? "password" : "text", "aria-label": p.variable, autocomplete: "off" }),
      h("div", { class: "row" },
        h("button", { class: "primary", testid: "sr-prompt-ok", onclick: () => fire({ type: "run:prompt", value: (document.getElementById("sr-prompt-input") as HTMLInputElement).value }) }, "OK"),
        h("button", { onclick: () => fire({ type: "run:prompt", value: null }) }, "Cancel run")))));
  }
  return out;
}

// ---- settings tab (P3-15, P3-16, P5-10, P5-14) -----------------------------------------------------
function settingsTab() {
  const f = flow();
  const origin = ui.target?.origin ?? "";
  const site = settings.origins[origin] ?? {};
  const saveSettings = async (next: typeof settings) => { settings = next; await chrome.storage.local.set({ settings }); if (ui.target) render(); };
  const setSite = (patch: Partial<typeof site>) => void saveSettings({ ...settings, origins: { ...settings.origins, [origin]: { ...site, ...patch } } });
  const list = (key: "allow" | "deny", label: string) =>
    h("div", { testid: `sr-rules-${key}` }, h("strong", null, label),
      ...(site[key] ?? []).map((r, i) => h("div", { class: "row" }, h("code", null, r), h("button", { class: "sm ghost", "aria-label": `Remove ${r}`, onclick: () => setSite({ [key]: (site[key] ?? []).filter((_, j) => j !== i) }) }, "✕"))),
      h("div", { class: "row" }, h("input", { id: `sr-new-${key}`, testid: `sr-new-${key}`, placeholder: "regular expression", "aria-label": `New ${key} rule` }),
        h("button", { class: "sm", testid: `sr-add-${key}`, onclick: () => { const v = (document.getElementById(`sr-new-${key}`) as HTMLInputElement).value; try { new RegExp(v); } catch { return alert("Not a valid regular expression"); } setSite({ [key]: [...(site[key] ?? []), v] }); } }, "Add")));
  const builtins = [{ id: "pixel-useid", family: "pixel", source: "Pixel useId() prefixes with dictionary check" }, ...KNOWN_PATTERNS];
  return h("div", { style: "display:grid;gap:12px" },
    h("section", { testid: "sr-site-access" }, h("h3", null, "Site access"),
      h("label", { class: "inline" },
        h("input", { type: "checkbox", testid: "sr-all-sites", checked: allSites, onchange: (e: Event) => void ((e.target as HTMLInputElement).checked ? grantAllSites() : revokeAllSites()) }),
        " Allow on all sites"),
      h("div", { class: "muted" }, "Localhost always works. Without this, other sites need \"Allow on this site\" once each. The production denylist still blocks runs.")),
    f && h("section", null, h("h3", null, "Where this flow may run"), h("div", { class: "muted" }, "Also on the Variables & data tab, with the site {{origin}} stands for."), sitesEditor(f, "")),
    h("section", { testid: "sr-denylist" }, h("h3", null, "Production denylist (runs are blocked here)"),
      ...managed.map((d) => h("div", { class: "row" }, h("code", null, d), h("span", { class: "badge neutral" }, "managed by admin"))),
      ...settings.prodDenylist.map((d, i) => h("div", { class: "row" }, h("code", null, d), h("button", { class: "sm ghost", onclick: () => void saveSettings({ ...settings, prodDenylist: settings.prodDenylist.filter((_, j) => j !== i) }) }, "✕"))),
      h("div", { class: "row" }, h("input", { id: "sr-new-denyhost", testid: "sr-new-denyhost", placeholder: "billing.example.com or *.prod.example.com", "aria-label": "New denylisted host" }),
        h("button", { class: "sm", testid: "sr-add-denyhost", onclick: () => { const v = (document.getElementById("sr-new-denyhost") as HTMLInputElement).value.trim(); if (v) void saveSettings({ ...settings, prodDenylist: [...settings.prodDenylist, v] }); } }, "Add"))),
    origin && h("section", { testid: "sr-detectors" }, h("h3", null, `Selector rules for ${origin}`),
      h("strong", null, "Built-in random-id patterns"),
      ...builtins.map((p) => h("label", { class: "inline", style: "display:flex" }, h("input", { type: "checkbox", testid: `sr-pattern-${p.id}`, checked: !(site.disabledPatterns ?? []).includes(p.id), onchange: (e: Event) => { const on = (e.target as HTMLInputElement).checked; setSite({ disabledPatterns: on ? (site.disabledPatterns ?? []).filter((x) => x !== p.id) : [...(site.disabledPatterns ?? []), p.id] }); } }), h("code", null, p.id), h("span", { class: "muted" }, ` ${p.source}`))),
      list("allow", "Allow (never reject these values)"),
      list("deny", "Deny (always reject)"),
      h("div", null, h("strong", null, "Tester "), h("input", { testid: "sr-rule-tester", placeholder: "type a value to test", oninput: (e: Event) => { const v = (e.target as HTMLInputElement).value; const out = document.getElementById("sr-tester-out")!; const allow = (site.allow ?? []).some((r) => safeTest(r, v)); const deny = (site.deny ?? []).some((r) => safeTest(r, v)); out.textContent = !v ? "" : allow ? "allowed by a site rule" : deny ? "rejected by a deny rule" : "no site rule matches (built-in detectors still apply)"; } }), h("span", { id: "sr-tester-out", class: "muted" })),
      h("div", { testid: "sr-learned" }, h("strong", null, `Learned dynamic values (${(site.learned ?? []).length})`),
        ...(site.learned ?? []).map((v, i) => h("div", { class: "row" }, h("code", null, v), h("button", { class: "sm ghost", "aria-label": `Forget ${v}`, onclick: () => setSite({ learned: (site.learned ?? []).filter((_, j) => j !== i) }) }, "forget"))))),
    h("section", null, h("h3", null, "Personal data masking (always on)"),
      h("p", { class: "muted" }, "Values matching these patterns are never stored: passwords, NIK/KTP and other 16-digit numbers, card numbers (13–19 digits), NPWP, e-mail addresses, Indonesian phone numbers. They become sensitive variables named after the field; when recording stops you choose whether to keep the typed values (encrypted, this computer only).")),
    h("section", { testid: "sr-selfheal" }, h("h3", null, "Self-heal (fallback selectors)"),
      h("p", { class: "muted" }, "When a step's main selector finds nothing, the run tries the step's other selectors and marks the step self-healed."),
      h("label", { class: "inline" }, "Wait for the main selector first",
        h("input", { type: "number", min: "0", max: "60000", step: "100", testid: "sr-heal-after", style: "width:90px", value: String(settings.selfHeal?.afterMs ?? 1500), onchange: (e: Event) => void saveSettings({ ...settings, selfHeal: { afterMs: Math.max(0, Math.min(60_000, Number((e.target as HTMLInputElement).value) || 0)), extraMs: settings.selfHeal?.extraMs ?? 3000 } }) }), "ms"),
      h("label", { class: "inline" }, "Extra time for the other selectors",
        h("input", { type: "number", min: "0", max: "60000", step: "500", testid: "sr-heal-extra", style: "width:90px", value: String(settings.selfHeal?.extraMs ?? 3000), onchange: (e: Event) => void saveSettings({ ...settings, selfHeal: { afterMs: settings.selfHeal?.afterMs ?? 1500, extraMs: Math.max(0, Math.min(60_000, Number((e.target as HTMLInputElement).value) || 0)) } }) }), "ms after the step timeout")),
    downloadSettings(saveSettings),
    h("section", null, h("h3", null, "Run log retention"),
      h("label", { class: "inline" }, h("input", { type: "number", min: "1", max: "90", testid: "sr-retention", value: String(settings.logRetentionDays), onchange: (e: Event) => void saveSettings({ ...settings, logRetentionDays: Math.max(1, Math.min(90, Number((e.target as HTMLInputElement).value) || 7)) }) }), "days (logs are local only and never synced)")),
  );
}

/** Settings → Downloads: the folder every export is saved to, a subfolder, and "ask each time". */
function downloadSettings(saveSettings: (next: typeof settings) => Promise<void>) {
  const d = settings.downloads ?? {};
  const where = describeDownloadDir(d.subfolder, d.root);
  const set = (patch: Partial<DownloadSettings>) => void saveSettings({ ...settings, downloads: { ...d, ...patch } }).then(render);
  return h("section", { testid: "sr-downloads" }, h("h3", null, "Downloads"),
    h("div", null, d.saveAs ? "Exports are saved where you choose each time; the dialog starts in " : "Exports (flows, logs, results, step images, videos, chronophotographs) are saved to ",
      h("code", { testid: "sr-download-dir" }, where.path)),
    !where.known && h("div", { class: "muted" }, "Chrome tells Saber the exact folder after the first export."),
    h("label", { class: "inline" }, "Subfolder of Downloads",
      h("input", { testid: "sr-download-subfolder", placeholder: "none (e.g. Saber)", style: "width:160px", value: d.subfolder ?? "", "aria-label": "Subfolder of Downloads",
        onchange: (e: Event) => set({ subfolder: cleanSubfolder((e.target as HTMLInputElement).value) }) })),
    h("label", { class: "inline" }, h("input", { type: "checkbox", testid: "sr-download-saveas", checked: !!d.saveAs, onchange: (e: Event) => set({ saveAs: (e.target as HTMLInputElement).checked }) }), "Ask where to save each file"),
    h("div", { class: "row" }, h("button", { class: "sm", testid: "sr-download-open", onclick: () => chrome.downloads.showDefaultFolder() }, "Open Downloads folder")),
    h("div", { class: "muted" }, "Chrome only lets extensions save inside its Downloads folder. To change that folder, open chrome://settings/downloads."));
}

const safeTest = (r: string, v: string) => { try { return new RegExp(r).test(v); } catch { return false; } };

async function grantOrigin(origin: string) {
  const ok = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (!ok) { lastError = `Access to ${origin} was not granted.`; render(); return; }
  lastError = "";
  fire({ type: "origin:grant", origin });
}

/** One Chrome prompt; afterwards recording and runs work on every http(s) site. Denylist still applies. */
async function grantAllSites() {
  const ok = await chrome.permissions.request({ origins: ALL_SITES });
  if (!ok) { lastError = "Access to all sites was not granted."; render(); return; }
  allSites = true;
  lastError = "";
  fire({ type: "origin:grant", origin: "*" });
}

async function revokeAllSites() {
  await cmd({ type: "origin:revoke", origin: "*" }).catch(() => undefined);
  await chrome.permissions.remove({ origins: ALL_SITES }).catch(() => false);
  refreshAllSites();
}

// ---- boot --------------------------------------------------------------------------------------------
/** Set once storage.onChanged has delivered fresher data than the initial read. */
const fresh = { ui: false, flows: false, settings: false, runs: false, kept: false };

async function load() {
  void findCanvas();
  // chrome.storage.managed can take seconds to answer (or never, without a policy); it must not hold
  // back, or overwrite, the flows and UI state that arrive meanwhile.
  void chrome.storage.managed.get("prodDenylist").then(
    (m) => { managed = Array.isArray((m as { prodDenylist?: unknown }).prodDenylist) ? ((m as { prodDenylist: string[] }).prodDenylist) : []; render(); },
    () => undefined,
  );
  const [s, l] = await Promise.all([chrome.storage.session.get("ui"), chrome.storage.local.get(["flows", "settings", "runs", "kept"])]);
  if (!fresh.runs) runs = (l.runs as StoredRun[] | undefined) ?? [];
  if (!fresh.kept) keptNames = namesOfKept(l.kept);
  if (!fresh.ui) ui = (s.ui as UiState | undefined) ?? ui;
  if (!fresh.flows) flows = (l.flows as Record<string, Flow> | undefined) ?? {};
  if (!fresh.settings) settings = { ...settings, ...(l.settings as object | undefined) };
  if (!flowId || !flows[flowId]) flowId = ui.run?.flowId ?? ui.recording?.flowId ?? Object.keys(flows)[0] ?? "";
  render();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.ui) {
    fresh.ui = true;
    const prev = ui;
    ui = changes.ui.newValue as UiState;
    if (ui.recording && ui.recording.flowId !== prev.recording?.flowId) flowId = ui.recording.flowId;
    // A run always shows on the Steps tab of its own flow.
    if (ui.run && ui.run.runId !== prev.run?.runId) flowId = ui.run.flowId;
    if (ui.run && ui.run.status !== prev.run?.status && ["paused", "failed"].includes(ui.run.status) && ui.run.stepId) expanded.add(ui.run.stepId);
    // Bring the failed step into view once per failure.
    const failKey = ui.run?.status === "failed" && ui.run.stepId ? `${ui.run.runId}:${ui.run.stepId}:${ui.run.log.length}` : "";
    if (failKey && failKey !== scrolledFor) { scrolledFor = failKey; const id = ui.run!.stepId!; setTimeout(() => scrollToStep(id), 0); }
    if (ui.lastPick && ui.lastPick.at !== prev.lastPick?.at) { flowId = ui.lastPick.flowId; expanded.add(ui.lastPick.stepId); }
  }
  if (area === "local" && changes.flows) {
    fresh.flows = true;
    const next = (changes.flows.newValue as Record<string, Flow> | undefined) ?? {};
    // an edit saved here but not stored yet stays (versions only go up): the next edit builds on it
    for (const [id, mine] of Object.entries(flows)) if (next[id] && next[id].version < mine.version) next[id] = mine;
    flows = next;
  }
  if (area === "local" && changes.kept) { fresh.kept = true; keptNames = namesOfKept(changes.kept.newValue); }
  if (area === "local" && changes.runs) { fresh.runs = true; runs = (changes.runs.newValue as StoredRun[] | undefined) ?? []; }
  if (area === "local" && changes.settings) { fresh.settings = true; settings = { ...settings, ...(changes.settings.newValue as object) }; }
  render();
});


/** Wakes the service worker and lets it find the target tab (it may have been stopped while idle). */
const findTarget = () => {
  hoverSent = ""; // the worker may have restarted and forgotten which flow to watch
  void chrome.runtime.sendMessage({ type: "state:get" } satisfies PanelCmd).catch(() => undefined);
};
/**
 * Tells the background the panel is open: when this port drops (the panel closed) it turns Find step
 * on hover off and clears the page outline. A restarted worker drops it too, so connect again.
 */
function holdPanelPort() {
  chrome.runtime.connect({ name: PANEL_PORT }).onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // the worker stopped; nothing to report
    setTimeout(holdPanelPort, 200);
  });
}
holdPanelPort();
void load().then(findTarget);
refreshAllSites();
chrome.permissions.onAdded.addListener(refreshAllSites);
chrome.permissions.onRemoved.addListener(refreshAllSites);
window.addEventListener("focus", findTarget);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && findTarget());
