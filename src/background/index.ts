// Service worker: routes messages between side panel and content scripts, owns recording,
// runs, pick-on-page and the stability probe. Phase 0 spike handlers are kept for its harness.
import { FLOW_SCHEMA, newId, TARGET_STEPS, type Flow, type Step, type VariableDef } from "../flow/types";
import { collectVars } from "../flow/template";
import { freeName } from "../flow/var-name";
import { groupById, GroupError, makeGroup, groupEnd, moveVariable, renameVars, scopeFlow, scopedKey, topOf } from "../flow/groups";
import { copyValues, forgetValues, keepTyped, keepValues, keptValues, noteTyped, renameValues, typedNames } from "./secrets";
import { stepLabel, stepNumber } from "../flow/describe-step";
import { inGroup } from "../flow/groups";
import { validateFlow } from "../flow/validate";
import { LOG_KEY, LOG_LIMIT, type BackgroundState, type LogEntry, type ProbeResult, type ToBackground, type ToContent } from "../shared/messages";
import { PANEL_PORT, type ContentCmd, type HoverTarget, type PanelCmd, type PickResult, type RecStepMsg, type SiteRules, type StabilityRead } from "../shared/protocol";
import { RunError, Runner, testStep } from "./runner";
import { maskText } from "../shared/sanitize";
import { getFlow, getSettings, notify, publish, purgeRuns, restoreUi, saveFlow, saveSettings, StaleFlowError, ui, updateFlows, saveRun, deleteRuns } from "./store";
import { broadcast, inject, send, waitReady } from "./tab";

const spike: BackgroundState = { recording: false, targetTabId: null, targetUrl: null };
let runner: Runner | null = null;

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
void purgeRuns();
const restored = restoreUi()
  .catch(() => undefined)
  .then(() => publish());

const isWebUrl = (url?: string) => !!url && /^https?:/.test(url);
const originOf = (url: string) => new URL(url).origin;

async function rulesFor(origin: string): Promise<SiteRules> {
  return (await getSettings()).origins[origin] ?? {};
}

// ---- Phase 0 spike log ------------------------------------------------------------------------
let writeChain: Promise<void> = Promise.resolve();
function appendLog(entry: LogEntry) {
  writeChain = writeChain.then(async () => {
    const got = await chrome.storage.session.get(LOG_KEY);
    const log = (got[LOG_KEY] as LogEntry[] | undefined) ?? [];
    log.push(entry);
    if (log.length > LOG_LIMIT) log.splice(0, log.length - LOG_LIMIT);
    await chrome.storage.session.set({ [LOG_KEY]: log });
  });
  return writeChain;
}

// ---- target tab ---------------------------------------------------------------------------------
const busy = () => !!ui.recording || (!!runner && ["running", "paused", "checkpoint", "prompt", "failed"].includes(runner.view.status));

/** True when the tab's top frame has our content script; injects it if Chrome lets us. */
async function reachable(tabId: number): Promise<boolean> {
  const ping = () => send<{ ok: boolean }>(tabId, { type: "ping" }).then((r) => !!r?.ok, () => false);
  if (await ping()) return true;
  // Tab opened before the extension was (re)loaded: content scripts are only injected on page load.
  return (await inject(tabId)) && ping();
}

const setTarget = (tab: chrome.tabs.Tab) => {
  if (tab.id == null || !tab.url) return;
  ui.target = { tabId: tab.id, origin: originOf(tab.url), url: tab.url };
  spike.targetTabId = tab.id;
  spike.targetUrl = ui.target.origin;
};

/**
 * Picks the tab to work on: the active web tab of the last-focused window, else the previous
 * target if it is still open. Never switches while recording or running.
 */
async function ensureTarget(): Promise<NonNullable<typeof ui.target>> {
  const current = ui.target ? await chrome.tabs.get(ui.target.tabId).catch(() => null) : null;
  if (busy() && ui.target && current) return ui.target;
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const candidates = [focused, current, ...(await chrome.tabs.query({ active: true, windowType: "normal" }))].filter(
    (t): t is chrome.tabs.Tab => !!t && t.id != null && isWebUrl(t.url),
  );
  let blocked: string | null = null;
  for (const tab of candidates) {
    if (await reachable(tab.id as number)) {
      const changed = ui.target?.tabId !== tab.id || ui.target?.url !== tab.url || !!ui.needsAccess;
      setTarget(tab);
      ui.needsAccess = null;
      if (changed) await publish();
      return ui.target as NonNullable<typeof ui.target>;
    }
    blocked ??= originOf(tab.url as string);
  }
  // Offer the first visible (active) tab we could not use; background tabs are never candidates.
  const want = blocked;
  if (ui.target || (ui.needsAccess ?? null) !== want) {
    ui.target = null;
    ui.needsAccess = want;
    await publish();
  }
  throw new Error(
    blocked
      ? `Saber has no access to ${blocked} yet. Press "Allow on this site" or "Allow on all sites" at the top of the panel.`
      : "No target tab: open the page to record in a normal browser tab, then try again.",
  );
}

/** Best-effort refresh when the user switches tabs or windows; errors only clear nothing. */
function refreshTarget() {
  if (busy()) return;
  void restored.then(() => ensureTarget()).catch(() => undefined);
}
chrome.tabs.onActivated.addListener(refreshTarget);
chrome.windows.onFocusChanged.addListener((w) => w !== chrome.windows.WINDOW_ID_NONE && refreshTarget());
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete" && !busy() && tabId === ui.target?.tabId) refreshTarget();
});

// ---- recording ----------------------------------------------------------------------------------
async function startRecording(flowId?: string, groupId?: string) {
  if (ui.recording) throw new Error("Already recording. Stop the current recording first.");
  const { tabId, origin, url } = await ensureTarget();
  let id = flowId;
  if (groupId && !groupById((await getFlow(flowId ?? "")) ?? {}, groupId)) throw new RunError("That group is no longer in the flow.");
  if (!id) {
    const u = new URL(url);
    const flow: Flow = {
      $schema: FLOW_SCHEMA,
      id: `flow-${Date.now().toString(36)}`,
      name: `Recorded ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
      version: 1,
      meta: { allowedOrigins: [origin], createdWith: "smart-recorder@1.0.0", createdAt: new Date().toISOString() },
      variables: {},
      steps: [{ id: newId(), type: "navigate", url: `{{origin}}${u.pathname}${u.search}` }],
    };
    await saveFlow(flow);
    id = flow.id;
  }
  // Steps from `from` on are not in a saved group yet (Save group & continue groups them).
  ui.recording = { flowId: id, ...(groupId ? { groupId } : {}), from: flowId ? ((await getFlow(id))?.steps.length ?? 0) : 0, newVars: [] };
  if (ui.keepAsk?.flowId === id) ui.keepAsk = null; // asked again, with all typed values, when this recording stops
  await publish();
  await broadcast(tabId, { type: "rules:set", rules: await rulesFor(origin) });
  await broadcast(tabId, { type: "rec:state", recording: true });
  return id;
}

async function stopRecording() {
  if (ui.target) await broadcast(ui.target.tabId, { type: "rec:state", recording: false });
  const flowId = ui.recording?.flowId;
  ui.recording = null;
  if (flowId) {
    // Passwords / personal data typed while recording: ask whether to keep them (still used by a step only).
    const saved = await getFlow(flowId);
    const f = saved && scopeFlow(saved); // group variables as "<group>.<name>", as their values are stored
    const used = collectVars(f?.steps ?? []);
    const names = (await typedNames(flowId)).filter((n) => used.has(n) && f?.variables[n]?.sensitive);
    if (names.length) ui.keepAsk = { flowId, names };
    else await keepTyped(flowId, []);
  }
  await publish();
}

const typedVar = (s: Step | undefined) => (s?.type === "fill" ? s.value : s?.type === "selectOption" ? s.option : "").match(/^\{\{(\w+)\}\}$/)?.[1];

async function onRecStep(msg: RecStepMsg, tabId?: number, tabUrl?: string) {
  if (!ui.recording || tabId !== ui.target?.tabId) return;
  const flowId = ui.recording.flowId;
  // The page the step happened on (the top page, also for steps in an iframe), shown on its card.
  if (msg.step.type !== "navigate" && tabUrl && !msg.step.page) {
    try {
      const u = new URL(tabUrl);
      const page = `${u.origin === ui.target?.origin ? "{{origin}}" : u.origin}${u.pathname}${u.search}`;
      msg = { ...msg, step: { ...msg.step, page: maskText(page) } };
    } catch {
      /* not a URL */
    }
  }
  let typed = msg.typed;
  const rec = ui.recording;
  await updateFlows((all) => {
    const f = all[flowId];
    if (!f) return;
    const at = msg.mode === "replaceLast" ? f.steps.map((s) => s.id).lastIndexOf(msg.step.id) : -1;
    let step = msg.step;
    // Recording into a group: the step joins it (and goes after its last step).
    const into = at >= 0 ? f.steps[at].group : rec.groupId && groupById(f, rec.groupId) ? rec.groupId : undefined;
    if (into) step = { ...step, group: into };
    // Passwords / personal data typed while recording into a group belong to that group (decision 6).
    const scope = topOf(f, into);
    const g = scope ? groupById(f, scope) : undefined;
    const vars = g ? (g.variables ??= {}) : f.variables;
    if (msg.newVariables) {
      // The variable is named after the field. The same field typed again keeps its variable; another
      // field whose name the scope already uses gets email2, email3 …
      const before = at >= 0 && f.steps[at].type === step.type ? typedVar(f.steps[at]) : undefined;
      const map: Record<string, string> = {};
      const add: Record<string, VariableDef> = {};
      for (const [name, def] of Object.entries(msg.newVariables)) {
        const to = before && vars[before]?.sensitive ? before : freeName(name, (n) => n in vars || n in add || (!g && !!f.groups?.some((x) => x.variables?.[n])));
        map[name] = to;
        add[to] = vars[to] ?? def;
        if (!g && !rec.newVars?.includes(to)) rec.newVars = [...(rec.newVars ?? []), to];
      }
      step = renameVars(step, map);
      // values are stored under the run-time key: "<group>.<name>" for a group variable
      typed = typed && Object.fromEntries(Object.entries(typed).map(([n, v]) => [g ? scopedKey(g.id, map[n] ?? n) : map[n] ?? n, v]));
      Object.assign(vars, add);
    }
    if (at >= 0) f.steps[at] = step;
    else if (into) f.steps.splice(groupEnd(f, into), 0, step);
    else f.steps.push(step);
    f.version++;
  });
  if (typed && Object.keys(typed).length) await noteTyped(flowId, typed);
  if (msg.newVariables) await publish(); // keeps the recording's new variables if the worker restarts
}

/**
 * "Save group & continue": the steps recorded since the last saved group become a group, named by
 * the person (default: the page title, masked). Passwords / personal data typed in those steps
 * become the group's variables. Recording goes on; the next steps go into the next group.
 */
async function saveRecordedGroup(name?: string) {
  const rec = ui.recording;
  if (!rec) throw new RunError("Not recording.");
  if (rec.groupId) throw new RunError("You are recording into a group: press Stop when it is done.");
  const flow = await getFlow(rec.flowId);
  if (!flow) throw new RunError("Flow not found.");
  const seg = flow.steps.slice(rec.from ?? flow.steps.length).filter((s) => !s.group);
  if (!seg.length) throw new RunError("No new steps since the last group: record some steps first.");
  let title = "";
  if (ui.target) title = maskText((await chrome.tabs.get(ui.target.tabId).catch(() => null))?.title ?? "").slice(0, 60).trim();
  const label = name?.trim() || title || `Group ${(flow.groups?.filter((g) => !g.parent).length ?? 0) + 1}`;
  let grouped = flow;
  try {
    grouped = makeGroup(flow, seg.map((s) => s.id), label);
  } catch (e) {
    throw new RunError(e instanceof GroupError ? e.message : String(e));
  }
  const gid = grouped.groups!.at(-1)!.id;
  const keys: Record<string, string> = {};
  for (const v of rec.newVars ?? []) {
    if (!grouped.variables[v]?.sensitive) continue;
    try {
      const r = moveVariable(grouped, v, null, gid);
      grouped = r.flow;
      Object.assign(keys, r.keys);
    } catch {
      /* also used outside these steps: it stays a flow variable */
    }
  }
  await updateFlows((all) => {
    if (!all[rec.flowId]) return;
    all[rec.flowId] = { ...grouped, version: all[rec.flowId].version + 1 };
  });
  if (Object.keys(keys).length) await renameValues(rec.flowId, keys);
  rec.from = grouped.steps.length;
  rec.newVars = [];
  await publish();
  return { groupId: gid, name: label };
}

chrome.webNavigation?.onCommitted.addListener(async (d) => {
  // A URL typed during recording becomes a navigate step; link clicks are already click steps.
  if (d.frameId !== 0 || !ui.recording || d.tabId !== ui.target?.tabId) return;
  if (!["typed", "auto_bookmark", "generated"].includes(d.transitionType)) return;
  const u = new URL(d.url);
  await onRecStep({ type: "rec:step", mode: "append", step: { id: newId(), type: "navigate", url: `{{origin}}${u.pathname}${u.search}` } }, d.tabId);
});

// ---- runs -----------------------------------------------------------------------------------------
async function startRun(cmd: Extract<PanelCmd, { type: "run:start" }>) {
  // ▶ Run during a run (or a run that hangs) starts again from the beginning: stop the old one first.
  if (runner && ["running", "paused", "checkpoint", "prompt", "failed"].includes(runner.view.status)) await runner.command("stop");
  const target = await ensureTarget();
  const flow = await getFlow(cmd.flowId);
  if (!flow) throw new Error("Flow not found.");
  let r: Runner;
  try {
    r = new Runner(flow, target.tabId, target.origin, cmd.mode, await withKept(flow, cmd.vars), cmd.rows, cmd.select);
  } catch (e) {
    throw new RunError(e instanceof Error ? e.message : String(e));
  }
  await r.preflight();
  void purgeRuns();
  runner = r;
  ui.run = r.view;
  await publish();
  void r.loop().catch(async (e) => {
    r.view.status = "failed";
    r.view.error = e instanceof Error ? e.message : String(e);
    await publish();
    await saveRun(r.view);
  });
  return r.view.runId;
}

// ---- Find step on hover --------------------------------------------------------------------------
/** The flow the panel shows, while Find step on hover is on (the panel turns it off during runs and recording). */
let hoverFlowId: string | null = null;

/**
 * Open side panels: each holds a port named PANEL_PORT. Hover-find and the step/group outlines
 * belong to the panel, so when the last one closes they are switched off and wiped from the page.
 */
const panelPorts = new Set<chrome.runtime.Port>();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT) return;
  panelPorts.add(port);
  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    if (!panelPorts.size) void panelClosed();
  });
});

async function panelClosed() {
  hoverFlowId = null;
  if (!ui.target) return;
  const tabId = ui.target.tabId;
  await chrome.tabs.sendMessage(tabId, { type: "hoverfind:set", targets: null } satisfies ContentCmd).catch(() => undefined);
  // a lit group or a hovered step card (drawn with no timeout); a live run, pick or capture keeps its overlay
  if (!ui.picking && !busy()) await send(tabId, { type: "highlight" }).catch(() => undefined);
}

async function hoverTargets(): Promise<HoverTarget[] | null> {
  if (!hoverFlowId) return null;
  const flow = await getFlow(hoverFlowId);
  if (!flow) return null;
  return flow.steps.flatMap((s) => {
    const target = (s as { target?: HoverTarget["target"] }).target;
    if (!target?.candidates?.length) return [];
    return [{ stepId: s.id, index: stepNumber(flow, s.id), label: stepLabel(flow, s), target, ...(s.frame ? { frameUrl: s.frame.url } : {}) }];
  });
}

async function setHoverFlow(flowId: string | null) {
  hoverFlowId = flowId;
  if (!ui.target) return;
  const targets = await hoverTargets();
  // No frameId: every frame of the tab gets it, and each keeps the steps recorded in it.
  await chrome.tabs.sendMessage(ui.target.tabId, { type: "hoverfind:set", targets } satisfies ContentCmd).catch(() => undefined);
}

/** Stop pressed while no run is in memory: mark the shown run (if any) as stopped and publish. */
async function stopLostRun() {
  if (ui.run && !["done", "stopped"].includes(ui.run.status)) {
    ui.run = { ...ui.run, status: "stopped", endedAt: Date.now(), inspector: undefined };
    await saveRun(ui.run);
  }
  await publish();
}

/** Values typed in the panel win; kept values fill the flow's sensitive variables that were left empty. */
async function withKept(saved: Flow, typed: Record<string, string> = {}) {
  const flow = scopeFlow(saved); // group variables are kept as "<group>.<name>"
  const kept = await keptValues(flow.id, (n) => !!flow.variables[n]?.sensitive).catch(() => ({}));
  return { ...kept, ...Object.fromEntries(Object.entries(typed).filter(([, v]) => v !== "")) };
}

// ---- pick on page (P3-10, P3-10b, P3-11, P3-13) ------------------------------------------------
async function startPick(cmd: Extract<PanelCmd, { type: "pick:start" }>) {
  await ensureTarget();
  if (!ui.target) throw new Error("No target tab.");
  const flow = await getFlow(cmd.flowId);
  if (!flow) throw new Error("Flow not found.");
  const step = cmd.stepId ? flow.steps.find((s) => s.id === cmd.stepId) : undefined;
  ui.picking = { flowId: flow.id, stepId: cmd.stepId, purpose: cmd.purpose };
  await publish();
  const label = cmd.purpose === "add" ? "Click the element for the new step" : `Click the element for ${step ? stepLabel(flow, step) : "the step"}`;
  let res: PickResult;
  try {
    await broadcast(ui.target.tabId, { type: "rules:set", rules: await rulesFor(ui.target.origin) });
    res = await send<PickResult>(ui.target.tabId, { type: "pick", message: label });
  } finally {
    ui.picking = null;
  }
  if (!res || res.cancelled || !res.spec) {
    await publish();
    return { cancelled: true };
  }
  let stepId = cmd.stepId ?? "";
  await updateFlows((all) => {
    const f = all[flow.id];
    if (!f) return;
    if (cmd.purpose === "add") {
      const action = cmd.action ?? (res.isTextField ? "fill" : "click");
      const ns = makeStep(action, res);
      // a step added after a grouped step joins its group; "Pick to add step" in a group panel adds at that group's end
      const gid = step?.group ?? (cmd.groupId && groupById(f, cmd.groupId) ? cmd.groupId : undefined);
      if (gid) ns.group = gid;
      stepId = ns.id;
      const at = step ? f.steps.findIndex((s) => s.id === step.id) + 1 : gid ? groupEnd(f, gid) : f.steps.length;
      f.steps.splice(at, 0, ns);
    } else {
      const i = f.steps.findIndex((s) => s.id === cmd.stepId);
      if (i < 0) return;
      const s = f.steps[i] as Step & { target?: unknown; option?: string };
      if (s.type === "selectOption" && res.isOption) s.option = res.optionText ?? s.option;
      else if (TARGET_STEPS.has(s.type) || s.type === "assert" || s.type === "extract" || s.type === "press") (s as { target?: unknown }).target = res.spec;
      if (res.frameUrl) s.frame = { url: res.frameUrl };
      else delete s.frame;
    }
    f.version++;
  });
  ui.lastPick = { flowId: flow.id, stepId, at: Date.now() };
  await publish();
  // Pick-to-repair: resume the failed run from this step with the new target.
  if (cmd.purpose === "repair" && runner && runner.view.status === "failed") {
    const fresh = await getFlow(flow.id);
    if (fresh) runner.replaceFlow(fresh);
    runner.command("retry");
  }
  return { stepId };
}

function makeStep(action: Step["type"], res: PickResult): Step {
  const target = res.spec!;
  const id = newId();
  switch (action) {
    case "fill":
    case "type":
      return { id, type: action, target, value: "" };
    case "assert":
      return { id, type: "assert", kind: res.isTextField ? "value" : "text", target, expected: res.isTextField ? "" : (res.optionText ?? "") };
    case "extract":
      return { id, type: "extract", variable: "extracted", from: res.isTextField ? "value" : "text", target };
    case "selectOption":
      return { id, type: "selectOption", target, option: "" };
    case "hover":
    case "dblclick":
      return { id, type: action, target };
    default:
      return { id, type: "click", target };
  }
}

// ---- stability probe (P3-14) ---------------------------------------------------------------------
function learnedPattern(stored: string, current: string): string | null {
  const a = stored.split(/([-_])/);
  const b = current.split(/([-_])/);
  if (a.length !== b.length || a.length < 3) return null;
  let fixed = 0;
  const parts = a.map((p, i) => {
    if (p === b[i]) {
      if (!/^[-_]$/.test(p)) fixed++;
      return p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return /^\d+$/.test(p) && /^\d+$/.test(b[i]) ? "\\d+" : "[A-Za-z0-9]+";
  });
  return fixed ? `^${parts.join("")}$` : null;
}

async function stabilityProbe(flowId: string) {
  if (!ui.target) throw new Error("No target tab.");
  const flow = await getFlow(flowId);
  if (!flow) throw new Error("Flow not found.");
  const { tabId, origin } = ui.target;
  await chrome.tabs.reload(tabId);
  await new Promise((r) => setTimeout(r, 300));
  await waitReady(tabId);
  await send(tabId, { type: "exec", step: { id: "probe-wait", type: "waitForNetwork", idleMs: 600 }, opts: { since: Date.now() } }).catch(() => undefined);
  const withTargets = flow.steps.flatMap((s) => {
    const t = (s as { target?: Flow["steps"] extends never ? never : unknown }).target;
    if (!t || !TARGET_STEPS.has(s.type)) return [];
    const spec = t as import("../selector/types").TargetSpec;
    // include rejected attribute values too, to confirm the engine's rejections
    const all = { ...spec, candidates: [...spec.candidates, ...spec.rejected.map((r) => ({ ...r, baseScore: 0, score: -1, matchCount: 0 }))] };
    return [{ stepId: s.id, target: all }];
  });
  const reads = await send<StabilityRead[]>(tabId, { type: "stability:read", targets: withTargets });
  const changes: NonNullable<typeof ui.probe>["changes"] = [];
  const learned: string[] = [];
  const settings = await getSettings();
  const site = (settings.origins[origin] ??= {});
  await updateFlows((all) => {
    const f = all[flowId];
    for (const r of reads) {
      if (!r.found) continue;
      const step = f.steps.find((s) => s.id === r.stepId) as Step & { target?: import("../selector/types").TargetSpec };
      const spec = step?.target;
      if (!spec) continue;
      for (const a of r.attrs) {
        if (a.current === a.stored) continue;
        changes.push({ stepId: r.stepId, strategy: a.strategy, stored: a.stored, current: a.current });
        const ci = spec.candidates.findIndex((c) => c.value === a.stored && c.strategy === a.strategy);
        // Values the engine already rejected only confirm the rejection: nothing to learn.
        if (ci < 0) continue;
        site.learned = [...new Set([...(site.learned ?? []), a.stored, ...(a.current ? [a.current] : [])])];
        // A deny rule is learned only when the moving part is a number (a counter); a regex over a
        // random word part ("[A-Za-z0-9]+-input") would also reject semantic ids like "memo-input".
        const p = a.current ? learnedPattern(a.stored, a.current) : null;
        if (p && !p.includes("[A-Za-z0-9]+") && !(site.deny ?? []).includes(p)) {
          site.deny = [...(site.deny ?? []), p];
          learned.push(p);
        }
        {
          const [c] = spec.candidates.splice(ci, 1);
          spec.rejected.push({ ...c, verdicts: [{ level: "reject", detector: "stability-probe", code: "learned:dynamic", message: `"${a.stored}" became "${a.current ?? "(missing)"}" after a reload` }] });
          if (spec.active >= spec.candidates.length || spec.active === ci) spec.active = 0;
          else if (spec.active > ci) spec.active--;
        }
      }
    }
    f.version++;
  });
  await saveSettings(settings);
  ui.probe = { flowId, at: Date.now(), changes, learned };
  await publish();
  return ui.probe;
}

// ---- site permissions for non-localhost origins (P2 deviation from Phase 0) ------------------
const ALL_SITES = ["https://*/*", "http://*/*"];
const matchesFor = (origin: string) => (origin === "*" ? ALL_SITES : [`${origin}/*`]);
const keyFor = (origin: string) => (origin === "*" ? "all" : origin.replace(/[^a-z0-9]/gi, "_"));

async function unregisterOrigin(origin: string) {
  const key = keyFor(origin);
  await chrome.scripting.unregisterContentScripts({ ids: [`main_${key}`, `iso_${key}`] }).catch(() => undefined);
}

/** One registration at a time: a grant fires both the panel's site:grant and permissions.onAdded,
 *  and two overlapping check-then-register calls failed with "Duplicate script ID". */
let registering: Promise<unknown> = Promise.resolve();

async function registerScripts(origin: string) {
  const matches = matchesFor(origin);
  const key = keyFor(origin);
  const ids = (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id);
  const scripts: chrome.scripting.RegisteredContentScript[] = [];
  if (!ids.includes(`main_${key}`)) scripts.push({ id: `main_${key}`, matches, js: ["network-hook.js"], runAt: "document_start", allFrames: true, world: "MAIN", persistAcrossSessions: true });
  if (!ids.includes(`iso_${key}`)) scripts.push({ id: `iso_${key}`, matches, js: ["content.js"], runAt: "document_start", allFrames: true, persistAcrossSessions: true });
  if (!scripts.length) return;
  try {
    await chrome.scripting.registerContentScripts(scripts);
  } catch (e) {
    // Registered by another path in the meantime (for example a second worker start): that is the goal.
    if (!/Duplicate script ID/i.test(String(e instanceof Error ? e.message : e))) throw e;
  }
}

async function registerOrigin(origin: string, injectOpenTabs = true) {
  const matches = matchesFor(origin);
  const run = registering.then(() => registerScripts(origin));
  registering = run.catch(() => undefined);
  await run;
  if (!injectOpenTabs) return;
  // Inject into tabs that are already open on that origin.
  for (const tab of await chrome.tabs.query({ url: matches })) {
    if (tab.id == null) continue;
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["network-hook.js"], world: "MAIN" }).catch(() => undefined);
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] }).catch(() => undefined);
  }
}

const originsOf = (p: chrome.permissions.Permissions) =>
  (p.origins ?? []).map((o) => (ALL_SITES.includes(o) || o === "<all_urls>" ? "*" : o.replace(/\/\*$/, ""))).filter((o, i, a) => o !== "*" || a.indexOf(o) === i);
/** Registrations must match what the user granted, including grants made in chrome://extensions. */
async function syncRegistrations() {
  // localhost is covered by the manifest's own content scripts.
  const granted = originsOf(await chrome.permissions.getAll()).filter((o) => o === "*" || (/^https?:\/\/[^*]+$/.test(o) && !/^http:\/\/(localhost|127\.0\.0\.1)$/.test(o)));
  const all = granted.includes("*");
  for (const o of all ? ["*"] : granted) await registerOrigin(o, false).catch(() => undefined);
}
void restored.then(syncRegistrations);
chrome.permissions.onAdded.addListener((p) => void Promise.all(originsOf(p).filter((o) => o === "*" || /^https?:\/\/[^*]+$/.test(o)).map((o) => registerOrigin(o))).then(refreshTarget));
chrome.permissions.onRemoved.addListener((p) => void Promise.all(originsOf(p).map(unregisterOrigin)));

// ---- router -------------------------------------------------------------------------------------
type Incoming = ToBackground | PanelCmd | RecStepMsg | { type: "frame:hello" } | { type: "hover:step"; stepIds: string[] };

let isRestored = false;
void restored.then(() => (isRestored = true));

chrome.runtime.onMessage.addListener((msg: Incoming, sender, sendResponse) => {
  if (isRestored) return route(msg, sender, sendResponse);
  // Worker just woke up: answer once the saved target/recording is back in memory.
  void restored.then(() => {
    if (!route(msg, sender, sendResponse)) sendResponse(undefined);
  });
  return true;
});

function route(msg: Incoming, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void): boolean {
  const reply = (p: Promise<unknown>) => {
    p.then(
      (v) => sendResponse({ ok: true, value: v }),
      async (e: unknown) => {
        const text = e instanceof Error ? e.message : String(e);
        if (!(e instanceof RunError) && !(e instanceof StaleFlowError)) console.warn("[smart-recorder]", text);
        // a stale save is shown by the window that sent it (canvas or panel), not by every window
        if (!(e instanceof StaleFlowError)) await notify("error", text);
        sendResponse({ ok: false, error: text });
      },
    );
    return true;
  };

  switch (msg.type) {
    // content -> background
    case "hello": {
      if (sender.tab?.id != null && isWebUrl(msg.url) && (!ui.recording || sender.tab.id === ui.target?.tabId || !ui.target)) {
        spike.targetTabId = sender.tab.id;
        spike.targetUrl = originOf(msg.url);
        ui.target = { tabId: sender.tab.id, origin: originOf(msg.url), url: msg.url };
        void publish();
      }
      const tabIsTarget = sender.tab?.id === ui.target?.tabId;
      const origin = isWebUrl(msg.url) ? originOf(msg.url) : "";
      void Promise.all([rulesFor(origin), tabIsTarget ? hoverTargets() : null]).then(([rules, hover]) => sendResponse({ recording: spike.recording, flowRecording: tabIsTarget && !!ui.recording, rules, hover }));
      return true;
    }
    case "frame:hello": {
      const tabIsTarget = sender.tab?.id === ui.target?.tabId;
      void Promise.all([rulesFor(ui.target?.origin ?? ""), tabIsTarget ? hoverTargets() : null]).then(([rules, hover]) => sendResponse({ flowRecording: tabIsTarget && !!ui.recording, rules, hover }));
      return true;
    }
    case "rec:step":
      void onRecStep(msg, sender.tab?.id, sender.tab?.url);
      return false;
    case "captured":
      if (spike.recording && sender.tab?.id === spike.targetTabId) void appendLog(msg.entry);
      return false;

    // spike panel
    case "getState":
      sendResponse({ ...spike });
      return false;
    case "setRecording":
      spike.recording = msg.recording;
      if (spike.targetTabId != null) void broadcast(spike.targetTabId, { type: "state", recording: spike.recording } as never).then(() => sendResponse({ ...spike }));
      else sendResponse({ ...spike });
      return true;
    case "clearLog":
      writeChain = writeChain.then(() => chrome.storage.session.set({ [LOG_KEY]: [] }));
      void writeChain.then(() => sendResponse({ ok: true }));
      return true;
    case "runProbe": {
      if (spike.targetTabId == null) {
        sendResponse({ ok: false, probe: msg.request.probe, detail: {}, error: "no target tab" });
        return false;
      }
      const req: ToContent = { type: "probe", request: msg.request };
      chrome.tabs
        .sendMessage(spike.targetTabId, req, { frameId: 0 })
        .then((res: ProbeResult) => sendResponse(res))
        .catch((e: unknown) => sendResponse({ ok: false, probe: msg.request.probe, detail: {}, error: String(e) }));
      return true;
    }

    // side panel
    case "state:get":
      return reply(ensureTarget().then(() => ui, () => ui));
    case "rec:start":
      return reply(startRecording(msg.flowId, msg.groupId));
    case "rec:group":
      return reply(saveRecordedGroup(msg.name));
    case "rec:stop":
      return reply(stopRecording());
    case "flow:save":
      return reply(
        (async () => {
          const v = validateFlow(msg.flow);
          if (!v.ok) throw new RunError(`Flow not saved: ${v.problems.slice(0, 3).map((p) => `${p.path}: ${p.message}`).join("; ")}`);
          await saveFlow(v.flow, msg.baseVersion);
          if (runner && runner.view.flowId === v.flow.id) runner.replaceFlow(v.flow);
          return v.flow.id;
        })(),
      );
    case "flow:delete":
      return reply(updateFlows((all) => void delete all[msg.flowId]).then(() => forgetValues(msg.flowId)));
    case "values:keep":
      return reply(
        (async () => {
          const kept = await keepTyped(msg.flowId, msg.names);
          if (ui.keepAsk?.flowId === msg.flowId) ui.keepAsk = null;
          await publish();
          return kept;
        })(),
      );
    case "values:save":
      return reply(
        (async () => {
          const f = await getFlow(msg.flowId);
          if (!f) throw new RunError("Flow not found.");
          const scoped = scopeFlow(f);
          const values = Object.fromEntries(Object.entries(msg.values).filter(([n, v]) => scoped.variables[n]?.sensitive && v !== ""));
          await keepValues(f.id, values);
          return Object.keys(values);
        })(),
      );
    case "values:forget":
      return reply(forgetValues(msg.flowId, msg.names));
    case "values:rename":
      return reply(renameValues(msg.flowId, msg.keys));
    case "values:copy":
      return reply(copyValues(msg.toFlowId, msg.items));
    case "run:start":
      return reply(startRun(msg));
    case "run:cmd":
      if (!runner) {
        // The worker restarted and lost the run (or the panel shows an old state): Stop clears it
        // instead of failing, so the panel never stays stuck on a run that no longer exists.
        if (msg.cmd !== "stop") return reply(Promise.reject(new RunError("No run in progress: it ended when the extension restarted. Press ▶ Run to start again.")));
        return reply(stopLostRun().then(() => true));
      }
      runner.command(msg.cmd);
      return reply(Promise.resolve(true));
    case "run:checkpoint":
      runner?.answerCheckpoint(msg.answer, !!msg.skipRest);
      return reply(Promise.resolve(true));
    case "run:autoContinue":
      runner?.setAutoContinue(msg.on);
      return reply(Promise.resolve(true));
    case "runs:delete":
      // Not the live run: its log is still being written.
      if (msg.runId && runner?.view.runId === msg.runId && !["done", "stopped"].includes(runner.view.status)) return reply(Promise.reject(new RunError("This run is still going. Stop it first.")));
      return reply(deleteRuns(msg.runId));
    case "run:mode":
      // Speed, "Pause before every step" and "Highlight target" also apply to a run that is going.
      runner?.setMode(msg.patch);
      return reply(Promise.resolve(true));
    case "run:captures":
      // Images stay in the service worker until the panel asks for them (never in storage).
      return reply(Promise.resolve(runner && runner.view.runId === msg.runId ? runner.captures : []));
    case "run:prompt":
      runner?.answerPrompt(msg.value);
      return reply(Promise.resolve(true));
    case "step:test":
      return reply(
        (async () => {
          await ensureTarget().catch((e: unknown) => {
            throw new RunError(e instanceof Error ? e.message : String(e));
          });
          if (!ui.target) throw new RunError("No target tab.");
          const flow = await getFlow(msg.flowId);
          const step = flow?.steps.find((s) => s.id === msg.stepId);
          if (!flow || !step) throw new RunError("Step not found.");
          return testStep(flow, step, ui.target.tabId, ui.target.origin, await withKept(flow, msg.vars));
        })(),
      );
    case "hoverfind":
      return reply(setHoverFlow(msg.flowId).then(() => true));
    case "hover:step":
      return false; // for the side panel, which listens to runtime messages itself
    case "step:highlight":
    case "step:count":
      return reply(
        (async () => {
          if (!ui.target) throw new RunError("No target tab.");
          const step = (await getFlow(msg.flowId))?.steps.find((s) => s.id === msg.stepId) as { target?: import("../selector/types").TargetSpec } | undefined;
          if (!step?.target) return { count: 0, counts: [] };
          if (msg.type === "step:count") return send(ui.target.tabId, { type: "count", target: step.target });
          return send(ui.target.tabId, { type: "highlight", target: step.target, label: msg.stepId });
        })(),
      );
    case "step:hover":
      return reply(
        (async () => {
          // the overlay belongs to a live run, a pick or a recording; a finished run (done / stopped) keeps `runner` but no longer owns it
          if (!ui.target || ui.picking || busy()) return false;
          if (!msg.stepId) return send(ui.target.tabId, { type: "highlight" }).catch(() => false);
          const f = await getFlow(msg.flowId);
          const step = f?.steps.find((s) => s.id === msg.stepId) as (Step & { target?: import("../selector/types").TargetSpec }) | undefined;
          if (!f || !step?.target) return false;
          // top page only: a step recorded in an iframe is not outlined from the panel
          if (step.frame) return { found: false, frame: true };
          const r = await send<{ all: number }>(ui.target.tabId, { type: "highlight", target: step.target, label: stepLabel(f, step), ms: 0, scroll: true, yellow: true }).catch(() => ({ all: 0 }));
          // the tab's URL now (a single-page app changes it without a reload): the card says whether this is the step's page
          const url = (await chrome.tabs.get(ui.target.tabId).catch(() => null))?.url;
          return { found: (r?.all ?? 0) > 0, ...(url ? { url } : {}) };
        })(),
      );
    case "group:highlight":
      return reply(
        (async () => {
          if (!ui.target || ui.picking || busy()) return false;
          if (!msg.groupId) return send(ui.target.tabId, { type: "highlight:group", items: [] }).catch(() => false);
          const f = await getFlow(msg.flowId);
          if (!f) return false;
          const steps = f.steps.filter((s) => inGroup(f, s, msg.groupId!)) as Array<Step & { target?: import("../selector/types").TargetSpec }>;
          // top page only, like the step card hover
          const items = steps.filter((s) => s.target && !s.frame).map((s) => ({ target: s.target!, label: `Step ${stepNumber(f, s.id)}` })); // short: many labels share the page
          const r = await send<{ found: number; missing: number }>(ui.target.tabId, { type: "highlight:group", items }).catch(() => ({ found: 0, missing: items.length }));
          return { found: r?.found ?? 0, missing: r?.missing ?? items.length, frame: steps.filter((s) => s.target && s.frame).length, total: items.length };
        })(),
      );
    case "pick:start":
      return reply(startPick(msg));
    case "pick:cancel":
      if (ui.target) void send(ui.target.tabId, { type: "pick:cancel" }).catch(() => undefined);
      return reply(Promise.resolve(true));
    case "stability:probe":
      return reply(stabilityProbe(msg.flowId));
    case "origin:grant":
      return reply(registerOrigin(msg.origin).then(() => ensureTarget().catch(() => undefined)).then(() => true));
    case "origin:revoke":
      return reply(unregisterOrigin(msg.origin).then(() => true));
  }
  return false;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === ui.target?.tabId) {
    ui.target = null;
    void publish();
  }
  if (tabId === spike.targetTabId) {
    spike.targetTabId = null;
    spike.targetUrl = null;
  }
});
