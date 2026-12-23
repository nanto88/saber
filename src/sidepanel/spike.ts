import {
  LOG_KEY,
  type BackgroundState,
  type LogEntry,
  type ProbeRequest,
  type ProbeResult,
  type ToBackground,
} from "../shared/messages";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <R>(msg: ToBackground) => chrome.runtime.sendMessage(msg) as Promise<R>;

function renderState(s: BackgroundState) {
  $("target").textContent = s.targetUrl ? `Target: ${s.targetUrl} (tab ${s.targetTabId})` : "No target tab";
  $<HTMLButtonElement>("record").disabled = s.recording;
  $<HTMLButtonElement>("stop").disabled = !s.recording;
}

function summary(e: LogEntry): { text: string; cls: string } {
  if (e.kind === "net") {
    const ops = e.ops.length ? e.ops.join(",") : "(no op)";
    return { text: `net ${e.phase} #${e.id} ${ops}${e.status != null ? ` ${e.status}` : ""}`, cls: "net" };
  }
  const t = e.target;
  const sel =
    (t.testid && `[data-testid=${t.testid}]`) ||
    (t.placeholder && `placeholder="${t.placeholder}"`) ||
    (t.ariaLabel && `aria-label="${t.ariaLabel}"`) ||
    (t.text && `text="${t.text}"`) ||
    t.tag;
  const extras = [
    e.key && `key=${e.key}`,
    e.value != null && `value="${e.value}"`,
    t.outsideAppRoot && "portal",
    t.dialog && `dialog="${t.dialog}"`,
    t.id && `id=${t.id}`,
  ].filter(Boolean);
  return { text: `${e.type} <${t.tag}> ${sel} ${extras.join(" ")}`, cls: "" };
}

function renderLog(log: LogEntry[]) {
  $("count").textContent = String(log.length);
  const ol = $("log");
  ol.replaceChildren(
    ...log.map((e) => {
      const li = document.createElement("li");
      const s = summary(e);
      li.textContent = s.text;
      if (s.cls) li.className = s.cls;
      return li;
    }),
  );
}

async function refreshLog() {
  const got = await chrome.storage.session.get(LOG_KEY);
  renderLog((got[LOG_KEY] as LogEntry[] | undefined) ?? []);
}

$("record").addEventListener("click", async () =>
  renderState(await send<BackgroundState>({ type: "setRecording", recording: true })),
);
$("stop").addEventListener("click", async () =>
  renderState(await send<BackgroundState>({ type: "setRecording", recording: false })),
);
$("clear").addEventListener("click", async () => {
  await send({ type: "clearLog" });
  await refreshLog();
});
$("export").addEventListener("click", async () => {
  const got = await chrome.storage.session.get(LOG_KEY);
  const blob = new Blob([JSON.stringify(got[LOG_KEY] ?? [], null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "smart-recorder-spike-log.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

function bindProbe(formId: string, build: (f: FormData) => ProbeRequest) {
  $<HTMLFormElement>(formId).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const out = $("probe-out");
    out.textContent = "running…";
    const res = await send<ProbeResult>({ type: "runProbe", request: build(new FormData(ev.target as HTMLFormElement)) });
    out.textContent = JSON.stringify(res, null, 2);
  });
}
const str = (f: FormData, k: string) => String(f.get(k) ?? "");
bindProbe("probe-fill", (f) => ({ probe: "fill", testid: str(f, "testid"), value: str(f, "value") }));
bindProbe("probe-select", (f) => ({
  probe: "selectOption",
  placeholder: str(f, "placeholder"),
  typed: str(f, "typed") || undefined,
  option: str(f, "option"),
}));
bindProbe("probe-date", (f) => ({ probe: "date", testid: str(f, "testid"), value: str(f, "value") || undefined }));

chrome.storage.session.onChanged.addListener((changes) => {
  if (LOG_KEY in changes) renderLog((changes[LOG_KEY].newValue as LogEntry[] | undefined) ?? []);
});

send<BackgroundState>({ type: "getState" }).then(renderState);
setInterval(() => send<BackgroundState>({ type: "getState" }).then(renderState), 2000);
refreshLog();
