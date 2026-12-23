// Content script (ISOLATED world, all frames, document_start).
// Phase 0 raw capture (spike) + Phase 2–5 recorder, executor, overlay, pick and stability reads.
import { scrubTarget } from "../flow/io";
import { generateTarget, matchLocator, resolveTarget } from "../selector";
import { describeElement, retarget } from "../shared/describe";
import { NET_SOURCE, type CapturedEvent, type NetMessage, type ToBackground, type ToContent } from "../shared/messages";
import type { ContentCmd, PickResult, StabilityRead } from "../shared/protocol";
import { maskValue, stripPii } from "../shared/sanitize";
import { isOptionLike, norm } from "./dom-actions";
import { annotate, evalCondition, execute, inspect, settle } from "./executor";
import { startNetTracker } from "./net-tracker";
import { setHoverFind, pauseHoverFind } from "./hover-find";
import { cancelPick, clearCaptureAnnotations, clearOverlay, highlight, highlightGroup, pick } from "./overlay";
import { runProbe } from "./probes";
import { setRecording, startRecorder } from "./recorder";
import { engineOptions, setRules } from "./rules";

declare global {
  interface Window {
    __smartRecorderContent?: boolean;
  }
}

if (!window.__smartRecorderContent) {
  window.__smartRecorderContent = true;
  main();
}

function main() {
  const isTop = window.top === window;
  const send = (msg: unknown) => chrome.runtime.sendMessage(msg).catch(() => undefined);

  startNetTracker();
  startRecorder((r) => send({ type: "rec:step", ...r }));

  // ---- Phase 0 spike raw capture (kept for the spike harness) ----------------------------------
  let spikeRecording = false;
  let stateKnown = false;
  const pending: ToBackground[] = [];
  const CAPTURED = ["pointerdown", "click", "input", "change", "keydown", "submit"] as const;
  const RECORDED_KEYS = new Set(["Enter", "Tab", "Escape"]);
  const onDomEvent = (ev: Event) => {
    if (!spikeRecording || !ev.isTrusted) return;
    const raw = ev.composedPath()[0];
    if (!(raw instanceof Element)) return;
    if (ev.type === "keydown") {
      const k = ev as KeyboardEvent;
      if (!RECORDED_KEYS.has(k.key) && !k.ctrlKey && !k.metaKey) return;
    }
    const target = retarget(raw);
    const entry: CapturedEvent = { kind: "dom", t: Date.now(), type: ev.type, url: `${location.origin}${location.pathname}`, frame: isTop ? "top" : "child", target: describeElement(target) };
    if (target !== raw) entry.rawTag = raw.tagName.toLowerCase();
    if (ev.type === "keydown") entry.key = (ev as KeyboardEvent).key;
    if ((ev.type === "input" || ev.type === "change") && "value" in target) entry.value = maskValue(String((target as HTMLInputElement).value), target.getAttribute("type"));
    send({ type: "captured", entry } satisfies ToBackground);
  };
  for (const type of CAPTURED) window.addEventListener(type, onDomEvent, { capture: true });
  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== window) return;
    const d = ev.data as Partial<NetMessage> | null;
    if (!d || d.source !== NET_SOURCE || (d.kind !== "start" && d.kind !== "end")) return;
    const msg: ToBackground = {
      type: "captured",
      entry: { kind: "net", t: Date.now(), phase: d.kind, id: Number(d.id), ops: Array.isArray(d.ops) ? d.ops.filter((o) => typeof o === "string") : [], url: String(d.url), status: typeof d.status === "number" ? d.status : undefined },
    };
    if (!stateKnown) pending.push(msg);
    else if (spikeRecording) send(msg);
  });
  const applySpike = (on: boolean) => {
    spikeRecording = on;
    stateKnown = true;
    const queued = pending.splice(0);
    if (on) queued.forEach(send);
  };

  // ---- Commands ----------------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg: ToContent | ContentCmd, _sender, sendResponse) => {
    const reply = (p: Promise<unknown> | unknown) => {
      Promise.resolve(p).then(sendResponse, (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      return true;
    };
    switch (msg.type) {
      case "state":
        applySpike(msg.recording);
        return false;
      case "probe":
        return isTop ? reply(runProbe(msg.request)) : false;
      case "ping":
        return reply({ ok: true, url: location.href, top: isTop });
      case "rec:state":
        setRecording(msg.recording);
        return reply({ ok: true });
      case "rules:set":
        setRules(msg.rules);
        return reply({ ok: true });
      case "exec":
        return reply(execute(msg.step, msg.opts));
      case "inspect":
        return reply(inspect(msg.step));
      case "condition":
        return reply(evalCondition(msg.condition));
      case "annotate":
        return isTop ? reply(Promise.resolve(annotate(msg))) : false;
      case "annotate:clear":
        if (isTop) clearCaptureAnnotations();
        return isTop ? reply(Promise.resolve({ ok: true })) : false;
      case "settle":
        return isTop ? reply(settle(msg)) : false;
      case "highlight:group": {
        if (!isTop) return false;
        groupLit = msg.items.length ? msg.items : null;
        const r = drawGroup(true);
        return reply(r);
      }
      case "highlight": {
        groupLit = null; // a step's outline takes the place of a group's
        if (!msg.target) {
          clearOverlay();
          return reply({ count: 0 });
        }
        const m = matchLocator(msg.target.candidates[msg.target.active], document);
        const els = m.final.length ? m.final : m.all;
        // hovering a step card: bring an off-screen element into view first (the overlay is fixed, drawn after)
        if (msg.scroll && els[0]) {
          // Scroll unless the element is wholly on screen and not clipped by a scroll container or covered edge:
          // a partly visible element (or one inside an inner scroller) is outlined but cannot be seen.
          const el = els[0];
          const r = el.getBoundingClientRect();
          const inView = r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
          const at = inView ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
          const seen = !!at && (at === el || el.contains(at) || at.contains(el));
          if (!seen) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
        highlight(els, msg.label ? `${msg.label} · ${m.all.length} match${m.all.length === 1 ? "" : "es"}` : undefined, msg.ms ?? 2500, msg.yellow);
        return reply({ count: m.final.length, all: m.all.length });
      }
      case "count":
        return reply({ counts: msg.target.candidates.map((c) => matchLocator(c, document).final.length) });
      case "hoverfind:set":
        setHoverFind(msg.targets);
        return isTop ? reply({ ok: true }) : false;
      case "pick":
        pauseHoverFind(true);
        return reply(
          pick(msg.message).then((el): PickResult => {
            pauseHoverFind(false);
            if (!el) return { cancelled: true };
            return {
              spec: scrubTarget(generateTarget(el, engineOptions())),
              isOption: isOptionLike(el),
              optionText: stripPii(norm((el as HTMLElement).innerText ?? el.textContent)),
              isTextField: el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement,
              frameUrl: isTop ? undefined : `${location.origin}${location.pathname}`,
            };
          }),
        );
      case "pick:cancel":
        cancelPick();
        return reply({ ok: true });
      case "stability:read":
        return reply(
          msg.targets.map(({ stepId, target }): StabilityRead => {
            const r = resolveTarget(target, document);
            if (!r.ok) return { stepId, found: false, attrs: [] };
            const attrs = target.candidates.flatMap((c, index) => {
              const attr = c.strategy === "id" ? "id" : c.strategy === "testid" && !c.inner ? "data-testid" : c.strategy === "name" ? "name" : c.strategy === "aria" ? (c.attr ?? "aria-label") : null;
              return attr && c.value ? [{ index, strategy: c.strategy, stored: c.value, current: r.el.getAttribute(attr) }] : [];
            });
            return { stepId, found: true, attrs };
          }),
        );
    }
    return false;
  });

  if (isTop) {
    send({ type: "hello", url: location.href } satisfies ToBackground).then((state: unknown) => {
      const s = state as { recording?: boolean; flowRecording?: boolean; rules?: Parameters<typeof setRules>[0]; hover?: Parameters<typeof setHoverFind>[0] } | undefined;
      applySpike(Boolean(s?.recording));
      if (s?.rules) setRules(s.rules);
      if (s?.hover) setHoverFind(s.hover);
      if (s?.flowRecording) setRecording(true);
    });
  } else {
    applySpike(false);
    send({ type: "frame:hello" }).then((s: unknown) => {
      const st = s as { flowRecording?: boolean; rules?: Parameters<typeof setRules>[0]; hover?: Parameters<typeof setHoverFind>[0] } | undefined;
      if (st?.rules) setRules(st.rules);
      if (st?.hover) setHoverFind(st.hover);
      if (st?.flowRecording) setRecording(true);
    });
  }
}

// ---- a group's elements, outlined until cleared (they follow scrolling and resizing) ------------------------
let groupLit: Array<{ target: import("../selector/types").TargetSpec; label: string }> | null = null;
let groupFrame = 0;
function drawGroup(scroll = false): { found: number; missing: number } {
  if (!groupLit) {
    clearOverlay();
    return { found: 0, missing: 0 };
  }
  const items = groupLit.map((it) => {
    const m = matchLocator(it.target.candidates[it.target.active], document);
    return { els: m.final.length ? m.final : m.all, label: it.label };
  });
  const shown = items.filter((x) => x.els.length);
  if (scroll && shown.length) {
    // bring the first element into view when none of them is on screen
    const on = shown.some((x) => { const r = x.els[0].getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth; });
    if (!on) shown[0].els[0].scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
  highlightGroup(shown);
  return { found: shown.length, missing: items.length - shown.length };
}
const redrawGroup = () => {
  if (!groupLit || groupFrame) return;
  groupFrame = requestAnimationFrame(() => { groupFrame = 0; drawGroup(); });
};
addEventListener("scroll", redrawGroup, { capture: true, passive: true });
addEventListener("resize", redrawGroup, { passive: true });
