// Talking to the target tab: readiness after navigation, frame lookup, typed sends.
import type { ContentCmd } from "../shared/protocol";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const commits = new Map<number, number>();

chrome.webNavigation?.onCommitted.addListener((d) => {
  if (d.frameId === 0) commits.set(d.tabId, Date.now());
});

export const lastCommit = (tabId: number) => commits.get(tabId) ?? 0;

export async function send<T>(tabId: number, cmd: ContentCmd, frameId = 0): Promise<T> {
  return (await chrome.tabs.sendMessage(tabId, cmd, { frameId })) as T;
}

/** Adds the extension's scripts to a tab that has none (opened earlier, or not registered for its site). */
export async function inject(tabId: number): Promise<boolean> {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["network-hook.js"], world: "MAIN" });
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
    return true;
  } catch {
    return false;
  }
}

const ping = (tabId: number) => send<{ ok: boolean; url: string }>(tabId, { type: "ping" }).then((r) => (r?.ok ? r.url : null), () => null);

/**
 * Waits until the top frame's content script answers (after a navigation or reload). If the page has
 * finished loading but nobody answers, the scripts are injected (once): Chrome only adds registered
 * scripts at load time, so a site granted after the fact, or a stale registration, would otherwise
 * leave the run waiting for nothing.
 */
export async function waitReady(tabId: number, timeoutMs = 30_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let completeSince = 0;
  let injected: boolean | null = null;
  let last: chrome.tabs.Tab | null = null;
  for (;;) {
    last = await chrome.tabs.get(tabId).catch(() => null);
    if (!last) throw new Error("the tab was closed");
    const url = await ping(tabId);
    if (url) return url;
    if (last.status === "complete") {
      completeSince ||= Date.now();
      if (injected === null && Date.now() - completeSince > 1000) {
        injected = await inject(tabId);
        const after = await ping(tabId);
        if (after) return after;
      }
    } else completeSince = 0;
    if (Date.now() > end) {
      const where = last.url ? new URL(last.url).origin : "the page";
      const why =
        last.status !== "complete"
          ? `${where} was still loading`
          : injected === false
            ? `Saber has no access to ${where} (use "Allow on this site")`
            : `the extension could not talk to ${where}`;
      throw new Error(`page not ready after ${Math.round(timeoutMs / 1000)} s: ${why}`);
    }
    await sleep(150);
  }
}

/** Frame whose document URL (origin + path) matches the step's frame; 0 = top frame. */
export async function frameFor(tabId: number, frameUrl?: string): Promise<number> {
  if (!frameUrl) return 0;
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const hit = frames.find((f) => {
    try {
      const u = new URL(f.url);
      return `${u.origin}${u.pathname}` === frameUrl;
    } catch {
      return false;
    }
  });
  if (!hit) throw new Error(`frame ${frameUrl} is not on the page`);
  return hit.frameId;
}

export async function navigate(tabId: number, url: string) {
  const before = lastCommit(tabId);
  await chrome.tabs.update(tabId, { url });
  const end = Date.now() + 30_000;
  while (lastCommit(tabId) === before && Date.now() < end) await sleep(50);
  return waitReady(tabId);
}

/** Sends to every frame; a frame that never answers (bfcache, prerender) cannot block the caller. */
export async function broadcast(tabId: number, cmd: ContentCmd, timeoutMs = 2000) {
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [{ frameId: 0 }];
  const withTimeout = (p: Promise<unknown>) => Promise.race([p.catch(() => undefined), sleep(timeoutMs)]);
  await Promise.all(frames.map((f) => withTimeout(send(tabId, cmd, f.frameId))));
}
