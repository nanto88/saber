// Message contracts between main-world hook, content script, background and side panel.

export const NET_SOURCE = "smart-recorder/net" as const;

/** Posted by the main-world hook via window.postMessage. Never carries bodies. */
export interface NetMessage {
  source: typeof NET_SOURCE;
  kind: "start" | "end";
  id: number;
  ops: string[];
  /** subset of ops that are GraphQL mutations */
  mutations?: string[];
  /** origin + pathname only, no query string */
  url: string;
  status?: number;
}

export interface ElementSummary {
  tag: string;
  role: string | null;
  id: string | null;
  testid: string | null;
  name: string | null;
  placeholder: string | null;
  ariaLabel: string | null;
  type: string | null;
  /** visible text, trimmed to 60 chars and PII-masked */
  text: string;
  /** data-testid of up to 5 nearest ancestors, nearest first */
  ancestorTestIds: string[];
  /** true when the element is not inside the app root (portal / teleport) */
  outsideAppRoot: boolean;
  /** nearest ancestor dialog accessible label, if any */
  dialog: string | null;
  /** outerHTML trimmed to 200 chars, PII-masked */
  html: string;
}

export interface CapturedEvent {
  kind: "dom";
  t: number;
  type: string;
  key?: string;
  /** masked value for input/change events */
  value?: string;
  url: string;
  frame: "top" | "child";
  target: ElementSummary;
  /** the raw event target when retargeting moved to an ancestor */
  rawTag?: string;
}

export interface CapturedNet {
  kind: "net";
  t: number;
  phase: "start" | "end";
  id: number;
  ops: string[];
  url: string;
  status?: number;
}

export type LogEntry = CapturedEvent | CapturedNet;

export type ProbeRequest =
  | { probe: "fill"; testid: string; value: string }
  | {
      probe: "selectOption";
      placeholder: string;
      index?: number;
      typed?: string;
      option: string;
    }
  | { probe: "date"; testid: string; value?: string };

export interface ProbeResult {
  ok: boolean;
  probe: ProbeRequest["probe"];
  detail: Record<string, unknown>;
  error?: string;
}

/** Messages sent to the background service worker. */
export type ToBackground =
  | { type: "hello"; url: string }
  | { type: "captured"; entry: LogEntry }
  | { type: "getState" }
  | { type: "setRecording"; recording: boolean }
  | { type: "clearLog" }
  | { type: "runProbe"; request: ProbeRequest };

/** Messages sent from background to content scripts. */
export type ToContent =
  | { type: "state"; recording: boolean }
  | { type: "probe"; request: ProbeRequest };

export interface BackgroundState {
  recording: boolean;
  targetTabId: number | null;
  targetUrl: string | null;
}

export const LOG_KEY = "spikeLog";
export const LOG_LIMIT = 1000;
