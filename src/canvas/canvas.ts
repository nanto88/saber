// Flow canvas (Phase 7): the open flow in its own tab, next to the page.
// Steps are nodes laid out in run order, groups are frames (D3). Dragging changes the order or the
// group through the same functions as the side panel (D4). Saves carry the version they started
// from, so an edit made meanwhile in the panel is never overwritten silently (D6).
// Read-only while recording into this flow (P7-19). Flow data is rendered as text only.
// Every edit saves to this flow, with Undo (⌘Z and the toast).
// A saved flow dropped away from the line waits in a "Not connected" draft row (never saved)
// until it is dragged into the line. Dragging to the trash at the bottom deletes.
import { chain, dropSlots, edges, layoutFlow, nearestSlot, rowOf, SIZE, type Drag, type Layout, type Slot } from "../flow/canvas-layout";
import { stepNumber, summary } from "../flow/describe-step";
import { deleteGroupWithSteps, groupById, GroupError, groupProblems, groupTree, inGroup, makeGroup, moveGroupTo, moveStepTo, planStack, renameGroup, ungroup, unitIds, type StackPlan } from "../flow/groups";
import { hostDenied } from "../flow/io";
import { buildProgram, StructureError } from "../flow/program";
import { setStepValue, setVarDefault, sharedBy, valueOf, valueVars } from "../flow/step-value";
import { newId, type Flow, type Step } from "../flow/types";
import type { PanelCmd, RunMode, UiState } from "../shared/protocol";

// ---- state ------------------------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const flowId = params.get("flow") ?? "";
/** the tab of the page under test: Back to panel returns to it */
const backTab = Number(params.get("back")) || undefined;
let flows: Record<string, Flow> = {};
let ui: UiState | null = null;
let deny: string[] = [];
let keptNames: Record<string, string[]> = {};
let collapsed = new Set<string>();
let selected = new Set<string>();
let selGroup: string | null = null;
const history: Flow[] = [];
/** Not connected as it was before an edit that used a piece of it: Undo puts it back */
const draftsBefore = new Map<Flow, string>();
const future: Flow[] = [];
let view = { x: 0, y: 0, k: 1 };
let fitted = false;
let L: Layout = { nodes: {}, frames: [], blocks: [], rows: [], width: 0, height: 0 };
/** a saved flow, one of its groups or one of its steps; `draft`: picked from Not connected */
type PieceRef = { id: string; groupId?: string; stepId?: string; draft?: string };
let stackBox: { pieceId: string; groupId?: string; stepId?: string; draft?: string; slot: Slot; choices: Record<string, string>; renames: Record<string, string> } | null = null;
/**
 * A saved flow (or one of its groups) dropped away from the line: shown with its groups and
 * steps, never saved. `gone`: "g:<id>" / "s:<id>" already connected or thrown away.
 */
type Draft = { key: string; pieceId: string; groupId?: string; gone?: string[] };
let drafts: Draft[] = [];
let draftTop = 0;
let search = "";
let searchAt = -1;
const RUN_MODE: RunMode = { dryRun: false, highlight: false, pauseBeforeEach: false };

const flow = (): Flow | undefined => flows[flowId];
const readOnly = () => !!ui?.recording && ui.recording.flowId === flowId;
const running = () => !!ui?.run && ui.run.flowId === flowId && ["running", "paused", "checkpoint", "prompt"].includes(ui.run.status);

// ---- DOM helpers --------------------------------------------------------------------------------
type Kid = Node | string | number | null | undefined | false | Kid[];
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> | null = null, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "testid") el.setAttribute("data-testid", String(v));
    else if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of (kids as unknown[]).flat(5) as Kid[]) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const $ = (id: string) => document.getElementById(id)!;
const SVG = "http://www.w3.org/2000/svg";

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(text: string, tone: "ok" | "bad" = "ok", withUndo = false) {
  const t = $("toast");
  t.replaceChildren(h("span", null, text), ...(withUndo ? [h("button", { class: "btn sm", testid: "cv-toast-undo", onclick: () => void undoLast() }, "Undo")] : []));
  t.className = `toast show ${tone}`;
  t.setAttribute("role", tone === "bad" ? "alert" : "status");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), tone === "bad" ? 7000 : 4500);
}
const announce = (text: string) => ($("cv-live").textContent = text);

async function send<T = unknown>(c: PanelCmd): Promise<{ ok: boolean; value?: T; error?: string }> {
  try {
    return ((await chrome.runtime.sendMessage(c)) as { ok: boolean; value?: T; error?: string }) ?? { ok: false, error: "no answer from the extension" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---- saving -----------------------------------------------------------------------------------------
const sameContent = (a: Flow, b: Flow) => JSON.stringify({ ...a, version: 0, meta: null }) === JSON.stringify({ ...b, version: 0, meta: null });

/** Runs a model change; a refused change (GroupError) becomes a toast and returns null. */
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    if (e instanceof GroupError) {
      toast(e.message, "bad");
      announce(e.message);
      return null;
    }
    throw e;
  }
}

const canvasUrl = (id: string) => `canvas.html?flow=${encodeURIComponent(id)}${backTab !== undefined ? `&back=${backTab}` : ""}`;
/** Shows another saved flow in this tab (drafts are not saved, so they go). */
function openFlow(id: string) {
  if (id === flowId || !flows[id]) return;
  location.replace(canvasUrl(id));
}

/**
 * Saves the next version of the flow, from the version shown now (D6). `record`: undoable.
 * `after` runs once the save is accepted. Returns the flow id saved.
 */
async function save(next: Flow, msg?: string, record = true, after?: (id: string) => Promise<unknown>): Promise<string | false> {
  const cur = flow();
  if (!cur) return false;
  if (readOnly()) {
    toast("Recording: the canvas is read-only. Stop recording to edit.", "bad");
    return false;
  }
  if (sameContent(next, cur)) return false;
  const out: Flow = { ...next, version: cur.version + 1 };
  if (record) {
    history.push(cur);
    if (history.length > 50) history.shift();
    future.length = 0;
  }
  flows[flowId] = out;
  render();
  setSync("Saving…");
  const r = await send({ type: "flow:save", flow: out, baseVersion: cur.version });
  if (!r.ok) {
    if (record) history.pop();
    flows = await loadFlows();
    render();
    toast(r.error ?? "Not saved.", "bad");
    return false;
  }
  if (after) await after(flowId);
  if (msg) {
    toast(msg, "ok", record);
    announce(msg);
  }
  return flowId;
}

async function undoLast() {
  const prev = history.pop();
  const cur = flow();
  if (!prev || !cur) return;
  future.push(cur);
  if (!(await save({ ...prev }, "Undone", false))) return void future.pop();
  const d = draftsBefore.get(prev);
  if (d !== undefined) {
    draftsBefore.delete(prev);
    drafts = JSON.parse(d) as Draft[];
    saveDrafts();
    render();
  }
}
async function redoLast() {
  const next = future.pop();
  const cur = flow();
  if (!next || !cur) return;
  history.push(cur);
  if (!(await save({ ...next }, "Redone", false))) history.pop();
}

// ---- storage ----------------------------------------------------------------------------------------
const loadFlows = async () => ((await chrome.storage.local.get("flows")).flows as Record<string, Flow> | undefined) ?? {};
const namesOfKept = (v: unknown) => Object.fromEntries(Object.entries((v as Record<string, object> | undefined) ?? {}).map(([id, m]) => [id, Object.keys(m)]));
const COLLAPSE_KEY = `canvasCollapsed:${flowId}`;
const DRAFT_KEY = (id: string) => `cv-drafts:${id}`;
/** drafts live in this tab only (sessionStorage), never in the flow */
const saveDrafts = (id = flowId) => sessionStorage.setItem(DRAFT_KEY(id), JSON.stringify(drafts));
const DROW = 28;

async function load() {
  const [l, s] = await Promise.all([chrome.storage.local.get(["flows", "settings", "kept"]), chrome.storage.session.get(["ui", COLLAPSE_KEY])]);
  flows = (l.flows as Record<string, Flow> | undefined) ?? {};
  ui = (s.ui as UiState | undefined) ?? null;
  keptNames = namesOfKept(l.kept);
  deny = ((l.settings as { prodDenylist?: string[] } | undefined)?.prodDenylist ?? []).slice();
  collapsed = new Set((s[COLLAPSE_KEY] as string[] | undefined) ?? []);
  try {
    drafts = JSON.parse(sessionStorage.getItem(DRAFT_KEY(flowId)) ?? "[]") as Draft[];
  } catch {
    drafts = [];
  }
  void chrome.storage.managed.get("prodDenylist").then((m) => { if (Array.isArray(m.prodDenylist)) deny = [...new Set([...deny, ...(m.prodDenylist as string[])])]; }, () => undefined);
  render();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.flows) {
    const next = (changes.flows.newValue as Record<string, Flow> | undefined) ?? {};
    // keep an optimistic local version until storage reaches it
    if (flows[flowId] && next[flowId] && next[flowId].version < flows[flowId].version) next[flowId] = flows[flowId];
    flows = next;
    render();
  }
  if (area === "local" && changes.kept) keptNames = namesOfKept(changes.kept.newValue);
  if (area === "session" && changes.ui) {
    const was = readOnly();
    ui = (changes.ui.newValue as UiState | undefined) ?? null;
    render();
    if (readOnly() && !was) panToEnd();
  }
});
const saveCollapsed = () => void chrome.storage.session.set({ [COLLAPSE_KEY]: [...collapsed] });

// ---- view: pan and zoom ---------------------------------------------------------------------------------
function applyView() {
  $("world").style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  $("cv-zoom-level").textContent = `${Math.round(view.k * 100)}%`;
}
function zoomAt(k: number, cx: number, cy: number) {
  k = Math.min(2, Math.max(0.25, k));
  view = { x: cx - ((cx - view.x) * k) / view.k, y: cy - ((cy - view.y) * k) / view.k, k };
  applyView();
}
function fit() {
  const r = $("vp").getBoundingClientRect();
  if (!r.width || !L.width) return;
  const k = Math.max(0.25, Math.min(1, (r.width - 40) / L.width, (r.height - 40) / L.height));
  view = { k, x: 20, y: Math.max(20, (r.height - L.height * k) / 2) };
  applyView();
}
function panToEnd() {
  const r = $("vp").getBoundingClientRect();
  const last = flow()?.steps.at(-1);
  const n = last && L.nodes[last.id];
  if (!n) return;
  view = { ...view, x: Math.min(20, r.width - 80 - (n.x + n.w) * view.k), y: Math.min(20, r.height - 60 - (n.y + n.h) * view.k) };
  applyView();
}
const toWorld = (cx: number, cy: number) => {
  const r = $("vp").getBoundingClientRect();
  return { x: (cx - r.left - view.x) / view.k, y: (cy - r.top - view.y) / view.k };
};
const overViewport = (cx: number, cy: number) => {
  const r = $("vp").getBoundingClientRect();
  return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
};

// ---- render ---------------------------------------------------------------------------------------------
function runStatus(): Record<string, string> {
  const out: Record<string, string> = {};
  const run = ui?.run;
  if (!run || run.flowId !== flowId) return out;
  for (const l of run.log) out[l.stepId] = l.status === "passed" ? "ok" : l.status === "failed" ? "bad" : "skip";
  if (run.stepId && ["running", "paused", "checkpoint", "prompt"].includes(run.status)) out[run.stepId] = "run";
  if (run.stepId && run.status === "failed") out[run.stepId] = "bad";
  return out;
}

function render() {
  const f = flow();
  document.title = f ? `Saber canvas · ${f.name}` : "Saber canvas";
  $("cv-title").textContent = f ? f.name : "Flow not found";
  if (!f) {
    $("layer").replaceChildren(h("p", { class: "empty", style: { position: "absolute", left: "40px", top: "40px" } }, "This flow is no longer saved. Go back to the panel."));
    $("insp").replaceChildren();
    return;
  }
  for (const id of [...selected]) if (!f.steps.some((s) => s.id === id)) selected.delete(id);
  if (selGroup && !groupById(f, selGroup)) selGroup = null;
  L = layoutFlow(f, collapsed);
  drafts = drafts.filter((d) => flows[d.pieceId] && (!d.groupId || groupById(flows[d.pieceId], d.groupId)));
  draftTop = L.height;
  if (drafts.length) L = { ...L, height: L.height + draftHeight(), width: Math.max(L.width, SIZE.LEFT * 2 + drafts.length * (DRAFT_W + 24)) };
  renderWorld(f);
  renderToolbar(f);
  renderPalette(f);
  renderBars();
  renderInspector(f);
  setSync(`Saved · v${f.version}`);
  if (!fitted && L.width) {
    fitted = true;
    fit();
  } else applyView();
}

function setSync(text: string) {
  $("cv-sync").textContent = text;
}

function renderWorld(f: Flow) {
  const status = runStatus();
  const hits = search ? searchHits(f, search) : null;
  const layer = $("layer");
  const els: HTMLElement[] = [];
  for (const fr of L.frames) {
    const g = groupById(f, fr.groupId)!;
    const src = g.source ? flows[g.source.flowId] : undefined;
    els.push(h("div", {
      class: `frame${fr.depth ? " l2" : ""}${fr.collapsed ? " collapsed" : ""}${fr.empty ? " empty" : ""}${selGroup === g.id ? " sel" : ""}${hits?.groups.has(g.id) ? " hit" : ""}${hits && fr.collapsed && f.steps.some((x) => hits.steps.has(x.id) && inGroup(f, x, g.id)) ? " hit" : ""}`,
      "data-gid": g.id, testid: `cv-group-${g.id}`,
      style: { left: `${fr.x}px`, top: `${fr.y}px`, width: `${fr.w}px`, height: `${fr.h}px` },
    },
    h("div", { class: "fhead", "data-gid": g.id, testid: `cv-group-head-${g.id}`, role: "button", tabindex: "0", "aria-label": `Group ${g.name}, level ${fr.depth + 1}, ${fr.count} steps${fr.collapsed ? ", collapsed" : ""}` },
      h("button", { class: "tw", type: "button", "data-toggle": g.id, testid: `cv-collapse-${g.id}`, "aria-label": `${fr.collapsed ? "Expand" : "Collapse"} ${g.name}`, "aria-expanded": String(!fr.collapsed) }, fr.collapsed ? "▸" : "▾"),
      h("span", { class: "lvl" }, String(fr.depth + 1)),
      h("span", { class: "gname" }, g.name),
      h("span", { class: "cnt" }, fr.empty ? "empty · drop steps here" : `${fr.count}`),
      g.source && h("span", { class: "src", title: "Stacked from a saved flow (a copy)" }, `⧉ ${src?.name ?? g.source.flowId} v${g.source.version}`))));
  }
  f.steps.forEach((s, i) => {
    const n = L.nodes[s.id];
    if (!n || n.hidden) return;
    const st = status[s.id];
    els.push(h("div", {
      class: `node${selected.has(s.id) ? " sel" : ""}${hits ? (hits.steps.has(s.id) ? " hit" : " dim") : ""}`, "data-sid": s.id, testid: `cv-step-${s.id}`, tabindex: "0", role: "button",
      "aria-label": `Step ${i + 1}, ${s.type}, ${summary(s)}${s.group ? `, in ${chain(f, s.group).reverse().map((id) => groupById(f, id)?.name).join(" › ")}` : ""}${st ? `, ${st === "ok" ? "passed" : st === "bad" ? "failed" : st === "run" ? "running" : "skipped"}` : ""}`,
      "aria-pressed": String(selected.has(s.id)),
      ...(st ? { "data-st": st } : {}),
      style: { left: `${n.x}px`, top: `${n.y}px`, width: `${n.w}px`, height: `${n.h}px` },
    },
    h("span", { class: "ty" }, s.label || s.type),
    h("span", { class: "n" }, String(i + 1)),
    h("span", { class: "sub" }, summary(s))));
  });
  for (const b of L.blocks) {
    const o = f.steps.find((s) => s.id === b.openId);
    els.push(h("div", { class: "block", style: { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px` } }, h("span", null, o ? `${o.type} · ${summary(o)}` : b.kind)));
  }
  if (drafts.length) els.push(...draftEls());
  layer.replaceChildren(...els);
  renderSearchCount(f);
  const svg = $("edges") as unknown as SVGSVGElement;
  svg.setAttribute("width", String(L.width));
  svg.setAttribute("height", String(L.height));
  svg.replaceChildren(...edges(f, L).map((e) => {
    const x1 = e.from.x + e.from.w, y1 = e.from.y + e.from.h / 2, x2 = e.to.x, y2 = e.to.y + e.to.h / 2;
    const p = document.createElementNS(SVG, "path");
    const below = rowOf(L, e.to);
    if (below && below !== rowOf(L, e.from)) {
      // to the next row: down from the step, back to the left margin, then in from the left
      const cx = e.from.x + e.from.w / 2, mid = below.y - SIZE.ROWGAP / 2, lx = SIZE.LEFT - 18;
      p.setAttribute("d", `M${cx},${e.from.y + e.from.h} V${mid} H${lx} V${y2} H${x2}`);
    } else {
      const c = Math.max(24, (x2 - x1) / 2);
      p.setAttribute("d", `M${x1},${y1} C${x1 + c},${y1} ${x2 - c},${y2} ${x2},${y2}`);
    }
    if (status[e.fromId] === "ok" && status[e.toId]) p.setAttribute("class", "done");
    return p;
  }));
}

function renderToolbar(f: Flow) {
  const ro = readOnly();
  const busy = running();
  const group = $("cv-group") as HTMLButtonElement;
  group.textContent = `Group (${selected.size})`;
  group.disabled = ro || !selected.size;
  ($("cv-undo") as HTMLButtonElement).disabled = ro || !history.length;
  ($("cv-redo") as HTMLButtonElement).disabled = ro || !future.length;
  const run = $("cv-run") as HTMLButtonElement;
  run.textContent = busy ? "■ Stop" : "▶ Run";
  run.className = `btn ${busy ? "" : "primary"}`;
  run.disabled = ro || !f.steps.length;
  const tops = groupTree(f).map((t) => t.group.id);
  $("cv-collapse-all").textContent = tops.length && tops.every((id) => collapsed.has(id)) ? "Expand all" : "Collapse all";
  document.body.classList.toggle("ro", ro);
}

function renderBars() {
  const bars: HTMLElement[] = [];
  if (readOnly()) bars.push(h("div", { class: "bar warn", testid: "cv-readonly", role: "status" }, "● Recording: the canvas is read-only. Stop recording to edit. New steps appear as they are recorded."));
  const run = ui?.run;
  if (run && run.flowId === flowId) {
    if (run.status === "checkpoint" && run.checkpoint) {
      bars.push(h("div", { class: "bar info", testid: "cv-checkpoint", role: "alert" },
        h("span", null, `Checkpoint: ${run.checkpoint.message}`),
        h("button", { class: "btn sm primary", testid: "cv-checkpoint-continue", onclick: () => void send({ type: "run:checkpoint", answer: "continue" }) }, "Continue"),
        h("button", { class: "btn sm", onclick: () => void send({ type: "run:checkpoint", answer: "stop" }) }, "Stop")));
    } else if (run.status === "prompt") bars.push(h("div", { class: "bar info", role: "alert" }, "The run asks for a value: answer it in the side panel."));
    else if (run.status === "failed") bars.push(h("div", { class: "bar bad", testid: "cv-run-failed", role: "alert" }, `Run failed: ${run.error ?? "see the step"}`));
    else if (run.status === "done") bars.push(h("div", { class: "bar ok", testid: "cv-run-done", role: "status" }, `Run passed · ${run.log.filter((l) => l.status === "passed").length} steps`));
  }
  $("cv-bars").replaceChildren(...bars);
}

function renderPalette(f: Flow) {
  // every saved flow; the one open here is highlighted and cannot be dragged (it would stack into itself)
  const all = Object.values(flows).sort((a, b) => a.name.localeCompare(b.name));
  const count = (n: number) => `${n} step${n === 1 ? "" : "s"}`;
  $("palette").replaceChildren(
    ...(all.length > 1 ? [] : [h("p", { class: "empty" }, "No other saved flows yet.")]),
    ...all.flatMap((o) => {
      const open = o.id === f.id;
      const drag = (extra: Record<string, unknown>) => (open ? { "aria-disabled": "true" } : { ...extra, tabindex: "0", role: "button" });
      return [
        h("div", { class: `pal${open ? " current" : ""}`, testid: `cv-piece-${o.id}`, ...(open ? { "aria-current": "true", title: "Open here" } : { title: "Click to open · drag to stack" }),
          ...drag({ "data-piece": o.id, "aria-label": `Saved flow ${o.name}, ${o.steps.length} steps. Click to open it here; drag onto the canvas to stack it.` }) },
          h("span", null, o.name, open ? h("em", null, " · open") : ""), h("small", null, `${count(o.steps.length)} · v${o.version}`)),
        ...groupTree(o).map(({ group }) => h("div", { class: `pal sub${open ? " current" : ""}`, testid: `cv-piece-${o.id}-${group.id}`,
          ...drag({ "data-piece": o.id, "data-piece-group": group.id, "aria-label": `Group ${group.name} of ${o.name}. Drag onto the canvas to stack it.` }) },
          h("span", null, `› ${group.name}`), h("small", null, count(o.steps.filter((s) => inGroup(o, s, group.id)).length)))),
      ];
    }),
  );
}

let inspHold = false;
// ---- inspector ----------------------------------------------------------------------------------------
function renderInspector(f: Flow) {
  const box = $("insp");
  // never rebuild under the person's cursor, nor while focus moves on from a field just changed
  if (inspHold || (box.contains(document.activeElement) && document.activeElement?.matches("input, textarea"))) {
    box.dataset.stale = "1";
    return;
  }
  delete box.dataset.stale;
  const ro = readOnly();
  if (selGroup) {
    const g = groupById(f, selGroup)!;
    const members = f.steps.filter((s) => inGroup(f, s, g.id));
    const count = members.length;
    const status = runStatus();
    box.replaceChildren(
      h("h3", null, `Group · level ${g.parent ? 2 : 1}`),
      h("label", { class: "fl", for: "cv-gname" }, "Name"),
      h("input", { id: "cv-gname", testid: "cv-group-name", value: g.name, disabled: ro, onchange: (e: Event) => void save(renameGroup(flow() ?? f, g.id, (e.target as HTMLInputElement).value), "Group renamed") }),
      h("dl", null, h("dt", null, "Steps"), h("dd", null, String(count)), h("dt", null, "Inside"), h("dd", null, g.parent ? groupById(f, g.parent)?.name ?? "" : "—"), h("dt", null, "Source"), h("dd", null, g.source ? `${flows[g.source.flowId]?.name ?? g.source.flowId} v${g.source.version} (a copy)` : "made here")),
      h("div", { class: "row" },
        h("button", { class: "btn", testid: "cv-group-run", disabled: ro || !count, onclick: () => void send({ type: "run:start", flowId, mode: RUN_MODE, select: { only: g.id } }) }, "▶ Run group"),
        h("button", { class: "btn", disabled: ro || !count, onclick: () => void send({ type: "run:start", flowId, mode: RUN_MODE, select: { from: g.id } }) }, "▶ Run from here"),
        h("button", { class: "btn", onclick: () => toggleCollapse(g.id) }, collapsed.has(g.id) ? "Expand" : "Collapse"),
        h("button", { class: "btn", testid: "cv-ungroup", disabled: ro, onclick: () => {
          const r = attempt(() => ungroup(f, g.id));
          if (!r) return;
          selGroup = null;
          void save(r.flow, `Ungrouped "${g.name}": its steps stay where they are.`).then((ok) => { if (ok && Object.keys(r.keys).length) void send({ type: "values:rename", flowId, keys: r.keys }); });
        } }, "Ungroup")),
      h("h4", { class: "fl" }, `Steps in this group (${count})`),
      count
        ? h("ol", { class: "gsteps", testid: "cv-group-steps" }, ...members.map((s) => {
          const sub = s.group && s.group !== g.id ? groupById(f, s.group)?.name : "";
          const st = status[s.id];
          return h("li", null, h("button", {
            class: "gstep", testid: `cv-group-step-${s.id}`, ...(st ? { "data-st": st } : {}),
            title: "Show this step on the canvas",
            onclick: () => showStep(s.id),
          },
          h("span", { class: "n" }, String(stepNumber(f, s.id))),
          h("span", { class: "t" }, h("b", null, s.label || s.type), " ", summary(s), sub ? h("small", null, `› ${sub}`) : "")));
        }))
        : h("p", { class: "muted" }, "No steps yet. Drag steps onto this group."),
    );
    return;
  }
  if (selected.size === 1) {
    const s = f.steps.find((x) => selected.has(x.id))!;
    const i = stepNumber(f, s.id);
    const path = s.group ? chain(f, s.group).reverse().map((id) => groupById(f, id)?.name).join(" › ") : "";
    box.replaceChildren(
      h("h3", null, `Step ${i} · ${s.type}`),
      h("p", { class: "what", testid: "cv-insp-summary" }, summary(s)),
      path && h("p", { class: "muted" }, `In ${path}`),
      valueEditor(f, s, ro) ?? "",
      h("div", { class: "row" },
        h("button", { class: "btn", testid: "cv-delete", disabled: ro, onclick: () => deleteSelected() }, "Delete step")),
      h("p", { class: "muted small" }, "Selectors, waits and Test step are edited in the side panel."),
    );
    return;
  }
  box.replaceChildren(
    h("h3", null, selected.size ? `${selected.size} steps selected` : "Inspector"),
    h("p", { class: "muted" }, selected.size
      ? "Group them with Group (⌘G). They must follow each other and sit in the same group."
      : "Click a step to see and edit its value, or a group header to rename or run it. Drag to move. Shift+drag on empty canvas to select."),
  );
}

/** P7-20: the value a step fills in, and the variables it uses (edits go to their scope). */
function valueEditor(f: Flow, s: Step, ro: boolean): HTMLElement | null {
  const text = valueOf(s);
  if (text === null) return null;
  const vars = valueVars(f, s);
  const field = s.type === "selectOption" ? "Option" : "Value";
  return h("section", { class: "value", testid: "cv-value" },
    h("label", { class: "fl", for: "cv-value-input" }, field),
    h("input", { id: "cv-value-input", testid: "cv-value-input", value: text, disabled: ro, spellcheck: "false",
      onchange: (e: Event) => { const next = attempt(() => setStepValue(flow() ?? f, s.id, (e.target as HTMLInputElement).value)); if (next) void save(next, `Step ${stepNumber(f, s.id)}: ${field.toLowerCase()} changed`); } }),
    vars.length
      ? h("div", { class: "vars" }, ...vars.map((v) => {
        const id = `cv-var-${v.scope ?? "flow"}-${v.name}`;
        const users = sharedBy(f, v.scope, v.name);
        if (!v.def) return h("div", { class: "var", testid: `cv-var-${v.name}` }, h("code", null, `{{${v.name}}}`), h("span", { class: "muted small" }, `Not a variable in ${v.scopeName === "Flow" ? "this step's scope" : `"${v.scopeName}"`}: a step sets it, or the run asks for it.`));
        if (v.def.sensitive) return h("div", { class: "var", testid: `cv-var-${v.name}` }, h("code", null, `{{${v.name}}}`), h("span", { class: "muted small" }, `🔒 ${v.scopeName} variable, sensitive: never stored. Enter it when the run starts, or keep it in Variables & data.`));
        return h("div", { class: "var", testid: `cv-var-${v.name}` },
          h("label", { for: id }, h("code", null, `{{${v.name}}}`), h("span", { class: "muted small" }, ` ${v.scopeName === "Flow" ? "flow" : `group "${v.scopeName}"`} variable · ${v.def.type}`)),
          h("input", { id, testid: `cv-var-input-${v.name}`, value: v.def.default ?? "", placeholder: "no default: asked at run time", disabled: ro, spellcheck: "false",
            onchange: (e: Event) => { const next = attempt(() => setVarDefault(flow() ?? f, v.scope, v.name, (e.target as HTMLInputElement).value)); if (next) void save(next, `${v.name} changed for step${users.length > 1 ? "s" : ""} ${users.join(", ")}`); } }),
          h("span", { class: "muted small" }, users.length > 1 ? `Also changes steps ${users.filter((n) => n !== stepNumber(f, s.id)).join(", ")}: they use the same ${v.name}.` : "Only this step uses it."));
      }))
      : h("p", { class: "muted small" }, "Plain text. Type {{name}} to use a variable."));
}

// ---- commands -------------------------------------------------------------------------------------------
/** Select a step and bring it into view, expanding any collapsed group that hides it. */
function showStep(sid: string) {
  const f = flow();
  const s = f?.steps.find((x) => x.id === sid);
  if (!f || !s) return;
  if (s.group) {
    let opened = false;
    for (const id of chain(f, s.group)) if (collapsed.delete(id)) opened = true;
    if (opened) saveCollapsed();
  }
  selected = new Set([sid]);
  selGroup = null;
  render();
  panInto(L.nodes[sid]);
  document.querySelector<HTMLElement>(`.node[data-sid="${CSS.escape(sid)}"]`)?.focus({ preventScroll: true });
}

/** Pans so the box is in view (centred), only when it is not in view already. */
function panInto(n: { x: number; y: number; w: number; h: number } | undefined) {
  const r = $("vp").getBoundingClientRect();
  if (!n || !r.width) return;
  const left = n.x * view.k + view.x, right = (n.x + n.w) * view.k + view.x;
  const top = n.y * view.k + view.y, bottom = (n.y + n.h) * view.k + view.y;
  if (left < 0 || right > r.width || top < 0 || bottom > r.height) {
    view = { ...view, x: r.width / 2 - (n.x + n.w / 2) * view.k, y: Math.min(40, r.height / 2 - (n.y + n.h / 2) * view.k) };
    applyView();
  }
}

/** Select a group and bring it into view (its outer group is expanded). */
function showGroup(gid: string) {
  const f = flow();
  if (!f) return;
  let opened = false;
  for (const id of chain(f, gid).slice(1)) if (collapsed.delete(id)) opened = true;
  if (opened) saveCollapsed();
  selGroup = gid;
  selected.clear();
  render();
  panInto(L.frames.find((x) => x.groupId === gid));
}

// ---- search: a group name, a selector or a value ------------------------------------------------------------
/** The text a step is found by: its type, label, summary, selectors and values. */
function stepText(s: Step): string {
  const parts: string[] = [s.type, summary(s)];
  for (const [k, v] of Object.entries(s as unknown as Record<string, unknown>)) {
    if (k === "id" || k === "group") continue;
    if (typeof v === "string" || typeof v === "number") parts.push(String(v));
  }
  const target = (s as { target?: { candidates?: Array<{ value?: unknown }> } }).target;
  for (const c of target?.candidates ?? []) if (typeof c.value === "string") parts.push(c.value);
  return parts.join(" ").toLowerCase();
}
function searchHits(f: Flow, q: string) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const has = (text: string) => words.every((w) => text.includes(w));
  const groups = new Set((f.groups ?? []).filter((g) => has(g.name.toLowerCase())).map((g) => g.id));
  const steps = new Set(f.steps.filter((s) => has(stepText(s))).map((s) => s.id));
  // in run order: a group where its first step is
  const order: Array<{ kind: "step" | "group"; id: string }> = [];
  const seen = new Set<string>();
  for (const s of f.steps) {
    for (const gid of chain(f, s.group).reverse()) if (groups.has(gid) && !seen.has(gid)) { seen.add(gid); order.push({ kind: "group", id: gid }); }
    if (steps.has(s.id)) order.push({ kind: "step", id: s.id });
  }
  for (const gid of groups) if (!seen.has(gid)) order.push({ kind: "group", id: gid }); // empty groups
  return { steps, groups, order };
}
function renderSearchCount(f: Flow) {
  const el = $("cv-search-count");
  if (!search) {
    el.textContent = "";
    return;
  }
  const n = searchHits(f, search).order.length;
  el.textContent = n ? `${searchAt >= 0 ? `${(searchAt % n) + 1} of ` : ""}${n} found` : "Nothing found";
  el.classList.toggle("none", !n);
}
/** Enter in the search box: the next (or previous) match, shown and selected. */
function searchStep(dir: 1 | -1) {
  const f = flow();
  if (!f || !search) return;
  const { order } = searchHits(f, search);
  if (!order.length) return;
  searchAt = (searchAt + dir + order.length) % order.length;
  const hit = order[searchAt];
  if (hit.kind === "step") showStep(hit.id);
  else showGroup(hit.id);
  renderSearchCount(f);
  announce(`${searchAt + 1} of ${order.length}`);
}

// ---- not connected (drafts) ---------------------------------------------------------------------------------
const DRAFT_W = 280;
const pieceOf = (d: Draft) => flows[d.pieceId];
/** The draft's rows still to place: its groups and steps in run order, minus what is gone. */
function draftRows(d: Draft): Array<{ kind: "group"; id: string; depth: number; name: string; count: number } | { kind: "step"; id: string; depth: number; step: Step; n: number }> {
  const p = pieceOf(d);
  if (!p) return [];
  const gone = new Set(d.gone ?? []);
  const rows: ReturnType<typeof draftRows> = [];
  const open = new Set<string>();
  p.steps.forEach((s, i) => {
    if (d.groupId && !inGroup(p, s, d.groupId)) return;
    const path = chain(p, s.group).reverse().filter((gid) => gid !== d.groupId);
    if (gone.has(`s:${s.id}`) || path.some((gid) => gone.has(`g:${gid}`))) return;
    path.forEach((gid, depth) => {
      if (open.has(gid)) return;
      open.add(gid);
      rows.push({ kind: "group", id: gid, depth, name: groupById(p, gid)?.name ?? gid, count: p.steps.filter((x) => inGroup(p, x, gid) && !gone.has(`s:${x.id}`)).length });
    });
    rows.push({ kind: "step", id: s.id, depth: path.length, step: s, n: i + 1 });
  });
  return rows;
}
const draftHeight = () => 60 + Math.max(0, ...drafts.map((d) => draftRows(d).length + 1)) * DROW + 24;

/** A saved flow dropped away from the line: it waits in Not connected with its groups and steps. */
function addDrafts(piece: PieceRef) {
  const p = flows[piece.id];
  if (!p) return;
  drafts = [...drafts, { key: newId("d"), pieceId: p.id, ...(piece.groupId ? { groupId: piece.groupId } : {}) }];
  saveDrafts();
  render();
  panInto({ x: SIZE.LEFT, y: draftTop, w: 10, h: draftHeight() });
  const msg = "Not connected: drag the whole flow, a group or a step into the line to add it. Nothing is saved until then.";
  toast(msg);
  announce(msg);
}
/** A piece of a draft was connected or thrown away: it leaves the draft (all of it: the draft goes). */
function useDraft(piece: PieceRef) {
  const d = drafts.find((x) => x.key === piece.draft);
  if (!d) return;
  const whole = !piece.stepId && (piece.groupId ?? "") === (d.groupId ?? "");
  if (whole) drafts = drafts.filter((x) => x !== d);
  else {
    d.gone = [...(d.gone ?? []), piece.stepId ? `s:${piece.stepId}` : `g:${piece.groupId}`];
    if (!draftRows(d).some((r) => r.kind === "step")) drafts = drafts.filter((x) => x !== d);
  }
  saveDrafts();
}
function dropDraft(key: string) {
  drafts = drafts.filter((d) => d.key !== key);
  saveDrafts();
  render();
}
function draftEls(): HTMLElement[] {
  const y = draftTop + 8;
  const out: HTMLElement[] = [h("div", { class: "draft-head", testid: "cv-drafts", style: { left: `${SIZE.LEFT}px`, top: `${y}px` } },
    h("b", null, "Not connected"), h("span", null, " · not saved. Drag the flow, a group or a step into the line to add it; the rest is dropped when you leave."),
    h("button", { class: "btn sm", type: "button", testid: "cv-drafts-clear", "data-drafts-clear": "1" }, "Clear"))];
  drafts.forEach((d, i) => {
    const p = pieceOf(d);
    const g = d.groupId ? groupById(p, d.groupId) : undefined;
    const rows = draftRows(d);
    const n = rows.filter((r) => r.kind === "step").length;
    const name = g ? g.name : p.name;
    const base = { "data-piece": p.id, "data-draft": d.key, role: "button", tabindex: "0" };
    const tid = `cv-draft-${d.pieceId}${d.groupId ? `-${d.groupId}` : ""}`;
    out.push(h("div", { class: "draft", testid: tid, style: { left: `${SIZE.LEFT + i * (DRAFT_W + 24)}px`, top: `${y + 34}px`, width: `${DRAFT_W}px` } },
      h("div", { class: "drow head", ...base, ...(d.groupId ? { "data-piece-group": d.groupId } : {}), testid: `${tid}-all`, title: "Drag to add all of it", "aria-label": `Not connected: ${name}, ${n} steps. Drag it into the line to add all of it.` },
        h("span", { class: "nm" }, `⧉ ${name}`), h("span", { class: "n" }, String(n)),
        h("button", { class: "x", type: "button", "data-draft-x": "1", "aria-label": `Remove ${name} from Not connected` }, "×")),
      ...rows.map((r) => r.kind === "group"
        ? h("div", { class: "drow grp", ...base, "data-piece-group": r.id, testid: `${tid}-g-${r.id}`, style: { paddingLeft: `${10 + r.depth * 14}px` }, title: "Drag to add this group", "aria-label": `Group ${r.name}, ${r.count} steps. Drag it into the line.` },
          h("span", { class: "nm" }, `▦ ${r.name}`), h("span", { class: "n" }, String(r.count)))
        : h("div", { class: "drow stp", ...base, "data-piece-step": r.id, testid: `${tid}-s-${r.id}`, style: { paddingLeft: `${10 + r.depth * 14}px` }, title: summary(r.step), "aria-label": `Step ${r.n}, ${r.step.type}, ${summary(r.step)}. Drag it into the line.` },
          h("span", { class: "n" }, String(r.n)), h("span", { class: "nm" }, h("b", null, r.step.label || r.step.type), " ", summary(r.step))))));
  });
  return out;
}

// ---- trash: drag a step, a group or a draft card to the bottom centre --------------------------------------------
function inTrash(cx: number, cy: number) {
  const t = $("cv-trash");
  if (t.hidden) return false;
  const r = t.getBoundingClientRect();
  return cx >= r.left - 16 && cx <= r.right + 16 && cy >= r.top - 16 && cy <= r.bottom + 16;
}
function dropInTrash(a: Extract<Active, { kind: "drag" }>) {
  const f = flow();
  if (!f) return;
  if (a.drag.kind === "piece") {
    if (a.piece?.draft) {
      useDraft(a.piece);
      render();
      toast("Removed from Not connected.");
    }
    return;
  }
  if (a.drag.kind === "step") return deleteSteps(a.drag.ids, false);
  const g = groupById(f, a.drag.groupId);
  const r = attempt(() => deleteGroupWithSteps(f, a.drag.kind === "group" ? a.drag.groupId : ""));
  if (!r || !g) return;
  selGroup = null;
  void save(r.flow, `Deleted group "${g.name}" and its steps`).then((ok) => { if (ok && r.forget.length) void send({ type: "values:forget", flowId, names: r.forget }); });
}

function toggleCollapse(gid: string) {
  if (collapsed.has(gid)) collapsed.delete(gid);
  else collapsed.add(gid);
  saveCollapsed();
  render();
}

function groupSelected() {
  const f = flow();
  if (!f || readOnly() || !selected.size) return;
  const name = `Group ${(f.groups?.length ?? 0) + 1}`;
  const next = attempt(() => makeGroup(f, [...selected], name));
  if (!next) return;
  const made = next.groups!.find((g) => !(f.groups ?? []).some((x) => x.id === g.id));
  selected.clear();
  selGroup = made?.id ?? null;
  void save(next, `Grouped as "${name}". Rename it on the right.`).then(() => (document.getElementById("cv-gname") as HTMLInputElement | null)?.select());
}

function deleteSelected() {
  deleteSteps([...selected], true);
}
function deleteSteps(ids: string[], ask: boolean) {
  const f = flow();
  const gone = new Set(ids);
  if (!f || readOnly() || !gone.size) return;
  const n = gone.size;
  if (ask && n > 1 && !confirm(`Delete ${n} steps?`)) return;
  const steps = f.steps.filter((s) => !gone.has(s.id));
  if (!steps.length) return toast("A flow needs at least one step.", "bad");
  const next = attempt(() => {
    // removing an if without its end (or the reverse) breaks a block: refused with the reason
    const out = { ...f, steps };
    const p = groupProblems(out.steps, out.groups ?? []);
    if (p.length) throw new GroupError(p[0][1]);
    try {
      buildProgram(out.steps);
    } catch (e) {
      if (e instanceof StructureError) throw new GroupError(`${e.message}. Delete the whole block (its first step and its end), or move steps out first.`);
      throw e;
    }
    return out;
  });
  if (!next) return;
  for (const id of gone) selected.delete(id);
  void save(next, `Deleted ${n} step${n > 1 ? "s" : ""}`);
}

/** Alt+←/→: the selected step or group to the next valid spot (keyboard path for every drag). */
function nudge(dir: -1 | 1) {
  const f = flow();
  if (!f || readOnly()) return;
  const drag: Drag | null = selGroup ? { kind: "group", groupId: selGroup } : selected.size === 1 ? { kind: "step", ids: attempt(() => unitIds(f, [...selected][0])) ?? [] } : null;
  if (!drag || (drag.kind === "step" && !drag.ids.length)) return;
  const slots = dropSlots(f, L, drag).filter((s) => !s.bad).sort((a, b) => a.x - b.x || b.level - a.level);
  const apply = (s: Slot) => {
    try {
      return drag.kind === "group" ? moveGroupTo(f, drag.groupId, s.at, s.group) : moveStepTo(f, drag.ids[0], { at: s.at, group: s.group });
    } catch {
      return null;
    }
  };
  const here = slots.findIndex((s) => apply(s) === f);
  for (let k = here + dir; k >= 0 && k < slots.length; k += dir) {
    const next = apply(slots[k]);
    if (next && next !== f && !sameContent(next, f)) {
      void save(next, describeMove(f, next, drag));
      return;
    }
  }
  toast(dir < 0 ? "It is already first." : "It is already last.");
}

function describeMove(before: Flow, after: Flow, drag: Drag): string {
  if (drag.kind === "group") {
    const g = groupById(after, drag.groupId)!;
    const p = groupById(after, g.parent);
    return p ? `"${g.name}" is now in "${p.name}"` : `Moved group "${g.name}"`;
  }
  if (drag.kind !== "step") return "Stacked";
  const s = after.steps.find((x) => x.id === drag.ids[0])!;
  const where = s.group ? chain(after, s.group).reverse().map((id) => groupById(after, id)?.name).join(" › ") : "no group";
  return `Moved step ${stepNumber(before, s.id)} to place ${stepNumber(after, s.id)} (${where})`;
}

// ---- pointer: drag steps, groups and saved flows; box select; pan -----------------------------------------
type Active =
  | { kind: "pan"; sx: number; sy: number }
  | { kind: "marquee"; start: { x: number; y: number }; cx: number; cy: number; hit: string[] }
  | { kind: "drag"; drag: Drag; label: string; start: { x: number; y: number }; moved: boolean; slots: Slot[]; slot: Slot | null; ghost?: HTMLElement; cache: Map<string, Flow | string>; piece?: PieceRef };
let active: Active | null = null;

function resultOf(a: Extract<Active, { kind: "drag" }>, s: Slot): Flow | string {
  const key = `${s.at}:${s.group}`;
  const hit = a.cache.get(key);
  if (hit !== undefined) return hit;
  const f = flow()!;
  let out: Flow | string;
  if (s.bad) out = s.bad;
  else if (a.drag.kind === "piece") out = "";
  else {
    try {
      const d = a.drag;
      out = d.kind === "group" ? moveGroupTo(f, d.groupId, s.at, s.group) : moveStepTo(f, d.ids[0], { at: s.at, group: s.group });
    } catch (e) {
      if (!(e instanceof GroupError)) throw e;
      out = e.message;
    }
  }
  a.cache.set(key, out);
  return out;
}

function showCaret(s: Slot | null, why = "") {
  const c = $("caret");
  document.querySelectorAll(".frame.drop").forEach((x) => x.classList.remove("drop"));
  if (!s) {
    c.style.display = "none";
    $("cv-why").style.display = "none";
    return;
  }
  Object.assign(c.style, { display: "block", left: `${s.x - 2}px`, top: `${s.y}px`, height: `${s.h}px` });
  c.className = `caret${why ? " bad" : ""}`;
  const w = $("cv-why");
  if (why) {
    w.textContent = why;
    Object.assign(w.style, { display: "block", left: `${s.x + 8}px`, top: `${s.y + s.h + 6}px` });
  } else w.style.display = "none";
  if (s.group && !why) document.querySelector(`.frame[data-gid="${CSS.escape(s.group)}"]`)?.classList.add("drop");
}

function startDrag(a: Extract<Active, { kind: "drag" }>, cx: number, cy: number) {
  const f = flow()!;
  a.slots = dropSlots(f, L, a.drag);
  a.ghost = h("div", { class: "drag-ghost", "aria-hidden": "true" }, a.label);
  // the trash: for steps, groups and draft cards (not for a saved flow from the sidebar)
  $("cv-trash").hidden = a.drag.kind === "piece" && !a.piece?.draft;
  if (!$("cv-trash").hidden) $("toast").className = "toast"; // the trash takes its place
  document.body.append(a.ghost);
  moveGhost(a, cx, cy);
  if (a.drag.kind === "step") for (const id of a.drag.ids) document.querySelector(`.node[data-sid="${CSS.escape(id)}"]`)?.classList.add("dragging");
  if (a.drag.kind === "group") document.querySelector(`.frame[data-gid="${CSS.escape(a.drag.groupId)}"]`)?.classList.add("dragging");
}
const moveGhost = (a: Extract<Active, { kind: "drag" }>, cx: number, cy: number) => a.ghost && Object.assign(a.ghost.style, { left: `${cx + 10}px`, top: `${cy + 10}px` });

document.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || stackBox) return;
  const t = e.target as Element;
  const f = flow();
  if (!f) return;
  const ro = readOnly();
  // pressing on the canvas or the sidebar leaves an inspector field: its change is kept (change
  // event on blur), and the inspector can show the next step (preventDefault below keeps focus)
  if ((t.closest("#vp") || t.closest("[data-piece]")) && document.activeElement instanceof HTMLElement && document.activeElement.closest("#insp")) document.activeElement.blur();
  const toggle = t.closest<HTMLElement>("[data-toggle]");
  if (toggle) {
    toggleCollapse(toggle.dataset.toggle!);
    return;
  }
  if (t.closest("[data-drafts-clear]")) {
    drafts = [];
    saveDrafts();
    render();
    return;
  }
  const piece = t.closest<HTMLElement>("[data-piece]");
  if (piece) {
    const draft = piece.dataset.draft;
    if (draft && t.closest("[data-draft-x]")) return dropDraft(draft);
    const p = flows[piece.dataset.piece!];
    if (!p) return;
    const gid = piece.dataset.pieceGroup;
    const sid = piece.dataset.pieceStep;
    const st = sid ? p.steps.find((x) => x.id === sid) : undefined;
    const label = st ? `${stepNumber(p, st.id)} · ${st.label || st.type}` : gid ? `${p.name} › ${groupById(p, gid)?.name}` : p.name;
    // a click opens the saved flow here; a drag stacks it (not while recording)
    active = { kind: "drag", drag: { kind: "piece" }, label: `⧉ ${label}`, start: { x: e.clientX, y: e.clientY }, moved: false, slots: [], slot: null, cache: new Map(), piece: { id: p.id, ...(gid ? { groupId: gid } : {}), ...(st ? { stepId: st.id } : {}), ...(draft ? { draft } : {}) } };
    e.preventDefault();
    return;
  }
  if (!t.closest("#vp")) return;
  if (t.closest(".zoom")) return;
  const node = t.closest<HTMLElement>(".node");
  const head = t.closest<HTMLElement>(".fhead");
  if (node) {
    const sid = node.dataset.sid!;
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      if (selected.has(sid)) selected.delete(sid);
      else selected.add(sid);
      selGroup = null;
      render();
      return;
    }
    if (!selected.has(sid) || selected.size > 1) {
      selected = new Set([sid]);
      selGroup = null;
      render();
    }
    if (ro) return;
    let ids: string[];
    try {
      ids = unitIds(f, sid);
    } catch (err) {
      if (err instanceof GroupError) return; // else / end: selected, not dragged
      throw err;
    }
    const s = f.steps.find((x) => x.id === sid)!;
    active = { kind: "drag", drag: { kind: "step", ids }, label: `${stepNumber(f, sid)} · ${s.label || s.type}${ids.length > 1 ? ` (+${ids.length - 1})` : ""}`, start: { x: e.clientX, y: e.clientY }, moved: false, slots: [], slot: null, cache: new Map() };
  } else if (head) {
    const gid = head.dataset.gid!;
    selGroup = gid;
    selected.clear();
    render();
    if (ro) return;
    if (L.frames.find((x) => x.groupId === gid)?.empty) return;
    active = { kind: "drag", drag: { kind: "group", groupId: gid }, label: `▦ ${groupById(f, gid)?.name}`, start: { x: e.clientX, y: e.clientY }, moved: false, slots: [], slot: null, cache: new Map() };
  } else if (e.shiftKey) {
    active = { kind: "marquee", start: toWorld(e.clientX, e.clientY), cx: e.clientX, cy: e.clientY, hit: [] };
  } else {
    if (selected.size || selGroup) {
      selected.clear();
      selGroup = null;
      render();
    }
    active = { kind: "pan", sx: e.clientX - view.x, sy: e.clientY - view.y };
    $("vp").classList.add("panning");
  }
  e.preventDefault();
});

document.addEventListener("pointermove", (e) => {
  const a = active;
  if (!a) return;
  if (a.kind === "pan") {
    view = { ...view, x: e.clientX - a.sx, y: e.clientY - a.sy };
    applyView();
    return;
  }
  if (a.kind === "marquee") {
    const r = $("vp").getBoundingClientRect();
    Object.assign($("marquee").style, { display: "block", left: `${Math.min(e.clientX, a.cx) - r.left}px`, top: `${Math.min(e.clientY, a.cy) - r.top}px`, width: `${Math.abs(e.clientX - a.cx)}px`, height: `${Math.abs(e.clientY - a.cy)}px` });
    const p = toWorld(e.clientX, e.clientY);
    const x1 = Math.min(p.x, a.start.x), x2 = Math.max(p.x, a.start.x), y1 = Math.min(p.y, a.start.y), y2 = Math.max(p.y, a.start.y);
    a.hit = (flow()?.steps ?? []).filter((s) => { const n = L.nodes[s.id]; return n && !n.hidden && n.x < x2 && n.x + n.w > x1 && n.y < y2 && n.y + n.h > y1; }).map((s) => s.id);
    document.querySelectorAll<HTMLElement>(".node").forEach((el) => el.classList.toggle("sel", a.hit.includes(el.dataset.sid!)));
    return;
  }
  if (!a.moved && Math.hypot(e.clientX - a.start.x, e.clientY - a.start.y) < 6) return;
  if (!a.moved && readOnly()) {
    active = null;
    return void toast("Recording: the canvas is read-only. Stop recording to edit.", "bad");
  }
  if (!a.moved) {
    a.moved = true;
    startDrag(a, e.clientX, e.clientY);
  }
  moveGhost(a, e.clientX, e.clientY);
  const trash = inTrash(e.clientX, e.clientY);
  $("cv-trash").classList.toggle("over", trash);
  // a saved flow held over the Not connected row (or far from the line) waits there
  const inDrafts = a.drag.kind === "piece" && !a.piece?.draft && overViewport(e.clientX, e.clientY) && toWorld(e.clientX, e.clientY).y > draftTop - 8;
  $("vp").classList.toggle("draft-over", inDrafts);
  a.slot = !trash && !inDrafts && overViewport(e.clientX, e.clientY) ? nearestSlot(a.slots, toWorld(e.clientX, e.clientY)) : null;
  if (!a.slot) return showCaret(null);
  const r = resultOf(a, a.slot);
  showCaret(a.slot, typeof r === "string" ? r : "");
});

document.addEventListener("pointerup", (e) => {
  const a = active;
  active = null;
  const trash = inTrash(e.clientX, e.clientY);
  $("cv-trash").hidden = true;
  $("cv-trash").classList.remove("over");
  $("vp").classList.remove("draft-over");
  $("vp").classList.remove("panning");
  $("marquee").style.display = "none";
  if (!a) return;
  if (a.kind === "marquee") {
    selected = new Set(a.hit);
    selGroup = null;
    render();
    return;
  }
  if (a.kind !== "drag") return;
  if (!a.moved) {
    if (a.piece && !a.piece.draft) openFlow(a.piece.id);
    return;
  }
  a.ghost?.remove();
  showCaret(null);
  document.querySelectorAll(".dragging").forEach((x) => x.classList.remove("dragging"));
  if (trash) return dropInTrash(a);
  const f = flow()!;
  if (a.drag.kind === "piece") {
    if (a.slot) return openStack(a.piece!, a.slot);
    if (!a.piece!.draft && overViewport(e.clientX, e.clientY)) addDrafts(a.piece!);
    return;
  }
  if (!a.slot) return;
  const r = resultOf(a, a.slot);
  if (typeof r === "string") {
    toast(r, "bad");
    announce(r);
    return;
  }
  if (r === f || sameContent(r, f)) return;
  void save(r, describeMove(f, r, a.drag));
});

// ---- stacking from the palette (F6.4 variable check, sites, denylist) ---------------------------------------
function openStack(piece: PieceRef, slot: Slot) {
  // one step goes in as a step: a group cannot go inside a subgroup, a step can
  if (slot.bad && !(piece.stepId && slot.level <= 2)) return toast(slot.bad, "bad");
  stackBox = { pieceId: piece.id, groupId: piece.groupId, ...(piece.stepId ? { stepId: piece.stepId } : {}), ...(piece.draft ? { draft: piece.draft } : {}), slot, choices: {}, renames: {} };
  const plan = stackPlan();
  if (plan && !("error" in plan) && !plan.rows.length && !plan.sitesAdded.length) {
    void doStack(plan);
    return;
  }
  renderStack();
}

/** One step of a saved flow, as a flow of its own (for the variable check). */
function stepPiece(p: Flow, sid: string): Flow {
  const s = p.steps.find((x) => x.id === sid)!;
  const { group: _g, ...plain } = s as Step & { group?: string };
  return { ...p, name: `${p.name} step ${stepNumber(p, sid)}`, groups: [], steps: [plain as Step] };
}
const stackName = (box: { pieceId: string; groupId?: string; stepId?: string }) => {
  const p = flows[box.pieceId];
  if (!p) return "";
  if (box.stepId) {
    const s = p.steps.find((x) => x.id === box.stepId);
    return s ? `step ${stepNumber(p, s.id)} (${s.label || s.type}) of ${p.name}` : p.name;
  }
  return box.groupId ? groupById(p, box.groupId)?.name ?? p.name : p.name;
};

function stackPlan(): (StackPlan & { finalFlow: Flow }) | { error: string } | null {
  const box = stackBox;
  const f = flow();
  if (!box || !f || !flows[box.pieceId]) return null;
  if (box.stepId && !flows[box.pieceId].steps.some((s) => s.id === box.stepId)) return { error: "That step is no longer in the saved flow." };
  // a step dropped inside a subgroup: stack it in the top-level group, then move it there
  const slotGroup = box.slot.group ? groupById(f, box.slot.group) : undefined;
  const into = slotGroup?.parent && box.stepId ? groupById(f, slotGroup.parent) : slotGroup;
  try {
    const source = box.stepId ? { flow: stepPiece(flows[box.pieceId], box.stepId) } : { flow: flows[box.pieceId], ...(box.groupId ? { groupId: box.groupId } : {}) };
    const plan = planStack(f, [source], {
      position: into ? { kind: "inside", groupId: into.id } : { kind: "end" },
      nest: { 0: "group" },
      keptKeys: (id) => keptNames[id] ?? [],
    }, box.choices, box.renames);
    // the stacked group lands where it was dropped
    const fresh = (plan.flow.groups ?? []).filter((g) => !(f.groups ?? []).some((x) => x.id === g.id));
    const top = fresh.find((g) => (into ? g.parent === into.id : !g.parent));
    let finalFlow = top ? moveGroupTo(plan.flow, top.id, box.slot.at, into ? into.id : null) : plan.flow;
    let kept = plan.kept;
    if (box.stepId && top) {
      // one step: no group of its own. Its variables join the group (or the flow) around it.
      const r = ungroup(finalFlow, top.id);
      finalFlow = r.flow;
      kept = kept.map((k) => ({ ...k, to: r.keys[k.to] ?? k.to }));
      const sid = finalFlow.steps.find((x) => !f.steps.some((y) => y.id === x.id))?.id;
      if (sid && slotGroup?.parent) finalFlow = moveStepTo(finalFlow, sid, { at: box.slot.at, group: slotGroup.id });
    }
    return { ...plan, kept, finalFlow };
  } catch (e) {
    if (e instanceof GroupError) return { error: e.message };
    throw e;
  }
}

async function doStack(plan: StackPlan & { finalFlow: Flow }) {
  const box = stackBox!;
  const name = stackName(box);
  stackBox = null;
  renderStack();
  const before = JSON.stringify(drafts);
  const base = flow();
  await save(plan.finalFlow, `Stacked ${box.stepId ? name : `"${name}"`} (a copy).`, true, async (id) => {
    if (plan.kept.length) await send({ type: "values:copy", toFlowId: id, items: plan.kept });
    if (box.draft) {
      useDraft({ id: box.pieceId, ...(box.groupId ? { groupId: box.groupId } : {}), ...(box.stepId ? { stepId: box.stepId } : {}), draft: box.draft });
      if (base && history.at(-1) === base) draftsBefore.set(base, before);
    }
  });
  render();
}

function renderStack() {
  const root = $("cv-modal");
  const box = stackBox;
  if (!box) {
    root.replaceChildren();
    root.hidden = true;
    return;
  }
  const plan = stackPlan();
  const ok = plan && !("error" in plan) ? plan : null;
  const denied = ok ? ok.sitesAdded.filter((o) => hostDenied(o, deny)) : [];
  const close = () => { stackBox = null; renderStack(); };
  root.hidden = false;
  root.replaceChildren(h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "cv-stack-h", testid: "cv-stack" },
    h("h2", { id: "cv-stack-h" }, `Stack ${box.stepId ? stackName(box) : `"${stackName(box)}"`} here`),
    plan && "error" in plan && h("p", { class: "bad" }, plan.error),
    ok && h("ul", { class: "rows" }, ...ok.rows.map((r) => h("li", { class: r.kind === "conflict" ? "conflict" : "" },
      h("span", null, r.text),
      r.choices && h("select", { testid: `cv-stack-choice-${r.id}`, "aria-label": `Choice for ${r.name}`, onchange: (e: Event) => { box.choices[r.id] = (e.target as HTMLSelectElement).value; renderStack(); } },
        ...(r.blocking ? [h("option", { value: "" }, "Choose…")] : []),
        ...r.choices.map((c) => { const o = h("option", { value: c.value }, c.label); o.selected = (r.choice ?? "") === c.value; return o; })),
      r.choice === "rename" && h("input", { value: box.renames[r.id] ?? r.renameTo ?? "", "aria-label": `New name for ${r.name}`, onchange: (e: Event) => { box.renames[r.id] = (e.target as HTMLInputElement).value; renderStack(); } })))),
    ok && ok.sitesAdded.length > 0 && h("p", { class: denied.length ? "bad" : "muted" }, denied.length ? `Blocked: ${denied.join(", ")} is on the production denylist.` : `Sites added to this flow: ${ok.sitesAdded.join(", ")}`),
    ok && !ok.rows.length && !ok.sitesAdded.length && h("p", { class: "muted" }, "No variable questions."),
    h("div", { class: "row end" },
      h("button", { class: "btn", testid: "cv-stack-cancel", onclick: close }, "Cancel"),
      h("button", { class: "btn primary", testid: "cv-stack-confirm", disabled: !ok || ok.open > 0 || denied.length > 0, onclick: () => ok && void doStack(ok) }, ok && ok.open ? `Answer ${ok.open} question${ok.open > 1 ? "s" : ""}` : "Stack"))));
  root.querySelector<HTMLElement>("select, button.primary")?.focus();
}

// ---- toolbar, keyboard, open / close ------------------------------------------------------------------------
function backToPanel() {
  // sidePanel.open only works inside the click / key handler (a user gesture): call it first
  if (backTab !== undefined) {
    chrome.sidePanel?.open?.({ tabId: backTab }).catch(() => undefined);
    void chrome.tabs.update(backTab, { active: true }).catch(() => undefined);
  }
  void chrome.tabs.getCurrent().then((t) => (t?.id !== undefined ? chrome.tabs.remove(t.id) : window.close()), () => window.close());
}

$("cv-back").addEventListener("click", backToPanel);
const searchBox = $("cv-search") as HTMLInputElement;
searchBox.addEventListener("input", () => {
  search = searchBox.value.trim();
  searchAt = -1;
  render();
});
searchBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    searchStep(e.shiftKey ? -1 : 1);
  } else if (e.key === "Escape" && searchBox.value) {
    e.preventDefault();
    e.stopPropagation();
    searchBox.value = "";
    search = "";
    searchAt = -1;
    render();
  }
});
$("cv-group").addEventListener("click", groupSelected);
$("cv-undo").addEventListener("click", () => void undoLast());
$("cv-redo").addEventListener("click", () => void redoLast());
$("cv-fit").addEventListener("click", fit);
$("cv-zoom-in").addEventListener("click", () => { const r = $("vp").getBoundingClientRect(); zoomAt(view.k * 1.2, r.width / 2, r.height / 2); });
$("cv-zoom-out").addEventListener("click", () => { const r = $("vp").getBoundingClientRect(); zoomAt(view.k / 1.2, r.width / 2, r.height / 2); });
$("cv-full").addEventListener("click", () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => undefined));
$("cv-collapse-all").addEventListener("click", () => {
  const f = flow();
  if (!f) return;
  const tops = groupTree(f).map((t) => t.group.id);
  const all = tops.every((id) => collapsed.has(id));
  for (const id of tops) if (all) collapsed.delete(id); else collapsed.add(id);
  saveCollapsed();
  render();
});
$("cv-run").addEventListener("click", () => {
  if (running()) void send({ type: "run:cmd", cmd: "stop" });
  else void send({ type: "run:start", flowId, mode: RUN_MODE }).then((r) => {
    if (!r.ok) return toast(r.error ?? "The run did not start.", "bad");
    // the page runs best in front (Chrome slows timers in background tabs): show it while it runs
    const page = ui?.target?.tabId;
    if (page !== undefined) void chrome.tabs.update(page, { active: true }).catch(() => undefined);
  });
});
$("vp").addEventListener("wheel", (e) => {
  e.preventDefault();
  const r = $("vp").getBoundingClientRect();
  if (e.metaKey || e.ctrlKey) zoomAt(view.k * Math.exp(-e.deltaY / 300), e.clientX - r.left, e.clientY - r.top);
  else {
    view = { ...view, x: view.x - e.deltaX - (e.shiftKey ? e.deltaY : 0), y: view.y - (e.shiftKey ? 0 : e.deltaY) };
    applyView();
  }
}, { passive: false });
window.addEventListener("resize", () => applyView());

document.addEventListener("keydown", (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const typing = (e.target as Element).matches?.("input, textarea, select");
  if (stackBox) {
    if (e.key === "Escape") { stackBox = null; renderStack(); }
    return;
  }
  if (mod && e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); backToPanel(); return; }
  if (typing) {
    if (e.key === "Escape") (e.target as HTMLElement).blur();
    return;
  }
  if (e.key === "/") {
    e.preventDefault();
    ($("cv-search") as HTMLInputElement).focus();
    return;
  }
  if (e.key === "Escape") {
    if (selected.size || selGroup) { selected.clear(); selGroup = null; render(); }
    else backToPanel();
  } else if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); void (e.shiftKey ? redoLast() : undoLast()); }
  else if (mod && e.key.toLowerCase() === "g") { e.preventDefault(); groupSelected(); }
  else if (e.key === "Delete" || e.key === "Backspace") { if (selected.size) { e.preventDefault(); deleteSelected(); } }
  else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); nudge(e.key === "ArrowLeft" ? -1 : 1); }
  else if (e.key.startsWith("Arrow") && !e.altKey) {
    const d = 60;
    view = { ...view, x: view.x + (e.key === "ArrowLeft" ? d : e.key === "ArrowRight" ? -d : 0), y: view.y + (e.key === "ArrowUp" ? d : e.key === "ArrowDown" ? -d : 0) };
    applyView();
  } else if ((e.key === "Enter" || e.key === " ") && (e.target as Element).closest?.(".node, .fhead, [data-piece]")) {
    // keyboard select: same as a click
    const el = e.target as HTMLElement;
    e.preventDefault();
    if (el.dataset.piece && !el.dataset.draft) openFlow(el.dataset.piece);
    else if (el.dataset.sid) { selected = new Set([el.dataset.sid]); selGroup = null; render(); document.querySelector<HTMLElement>(`.node[data-sid="${CSS.escape(el.dataset.sid)}"]`)?.focus(); }
    else if (el.dataset.gid) { selGroup = el.dataset.gid; selected.clear(); render(); }
  }
});
// The inspector waits while a field has the focus; it catches up when the field is left.
// A field's change fires before the focus reaches the next field: hold the rebuild until it lands,
// or the field clicked into would be replaced and its edit lost.
$("insp").addEventListener("change", () => { inspHold = true; setTimeout(() => { inspHold = false; const f = flow(); if ($("insp").dataset.stale && f) renderInspector(f); }, 0); }, true);
document.addEventListener("focusout", () => setTimeout(() => { if ($("insp").dataset.stale) { const f = flow(); if (f) renderInspector(f); } }, 0));

// keep the first fit right after the window gets its real size
window.addEventListener("load", () => setTimeout(() => { if (!history.length) fit(); }, 50));
/** Never a blank window: a failure to load or draw shows its reason on the page. */
function showFailure(e: unknown) {
  const text = e instanceof Error ? e.message : String(e);
  console.error("[saber canvas]", e);
  const el = document.getElementById("cv-fail") ?? document.body.appendChild(h("div", { id: "cv-fail", class: "bar bad", role: "alert", testid: "cv-fail" }));
  el.textContent = `The canvas could not show this flow: ${text}. Reload the extension, then open the canvas again.`;
  document.querySelector(".ctool")?.after(el);
}
window.addEventListener("error", (e) => showFailure(e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => showFailure(e.reason));
load().catch(showFailure);
if (!flowId) showFailure(new Error("no flow was given (canvas.html?flow=…)"));
