// Runs in the page's MAIN world at document_start (manifest "world": "MAIN").
// Wraps fetch and XMLHttpRequest to report GraphQL operationName start/end.
// It NEVER reads response bodies and never forwards request bodies.
import { mutationNames, operationNames, safeUrl } from "../shared/graphql";
import { NET_SOURCE, type NetMessage } from "../shared/messages";

declare global {
  interface Window {
    __smartRecorderNetHook?: boolean;
  }
}

(() => {
  if (window.__smartRecorderNetHook) return;
  window.__smartRecorderNetHook = true;

  let seq = 0;
  const post = (msg: Omit<NetMessage, "source">) =>
    window.postMessage({ source: NET_SOURCE, ...msg }, window.location.origin);

  const origFetch = window.fetch;
  window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
    const id = ++seq;
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = safeUrl(rawUrl, window.location.href);
    const ops = operationNames(init?.body);
    post({ kind: "start", id, ops, mutations: mutationNames(init?.body), url });
    return origFetch.call(window, input as RequestInfo, init).then(
      (res) => {
        post({ kind: "end", id, ops, url, status: res.status });
        return res;
      },
      (err: unknown) => {
        post({ kind: "end", id, ops, url, status: 0 });
        throw err;
      },
    );
  } as typeof window.fetch;

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const urls = new WeakMap<XMLHttpRequest, string>();

  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    urls.set(this, safeUrl(String(url), window.location.href));
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;

  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ) {
    const id = ++seq;
    const url = urls.get(this) ?? "<unknown>";
    const ops = operationNames(body);
    post({ kind: "start", id, ops, mutations: mutationNames(body), url });
    this.addEventListener("loadend", () => post({ kind: "end", id, ops, url, status: this.status }), {
      once: true,
    });
    return origSend.call(this, body);
  };
})();
