// Values typed into password / personal-data fields, kept for a flow only when the person confirms.
// - While recording they wait in chrome.storage.session (memory only, cleared when Chrome closes).
// - Kept ones go to chrome.storage.local "kept".
// Both are encrypted with AES-GCM under a non-extractable key that this browser profile holds in
// IndexedDB, and bound to their flow + variable. They are never part of a flow, an export, a run log
// or the panel's view: only the variable names are visible.

const PENDING = "typed";
const KEPT = "kept";
type Blobs = Record<string, Record<string, string>>; // flowId -> variable -> base64(iv | ciphertext)

let keyP: Promise<CryptoKey> | null = null;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, fail) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}

function key(): Promise<CryptoKey> {
  keyP ??= (async () => {
    const open = indexedDB.open("sr-keys", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    const db = await req(open);
    const found = (await req(db.transaction("keys").objectStore("keys").get("values"))) as CryptoKey | undefined;
    if (found) return found;
    const k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await req(db.transaction("keys", "readwrite").objectStore("keys").put(k, "values"));
    return k;
  })().catch((e: unknown) => {
    keyP = null;
    throw e;
  });
  return keyP;
}

const enc = new TextEncoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function seal(value: string, bind: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(bind) }, await key(), enc.encode(value)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64(out);
}

async function open(blob: string, bind: string): Promise<string | null> {
  try {
    const raw = unb64(blob);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: enc.encode(bind) }, await key(), raw.slice(12));
    return new TextDecoder().decode(pt);
  } catch {
    return null; // the key was cleared with the browser data, or the blob was changed
  }
}

const area = (which: typeof PENDING | typeof KEPT) => (which === PENDING ? chrome.storage.session : chrome.storage.local);
const bindOf = (which: string, flowId: string, name: string) => `${which}:${flowId}:${name}`;
async function read(which: typeof PENDING | typeof KEPT): Promise<Blobs> {
  return ((await area(which).get(which))[which] as Blobs | undefined) ?? {};
}

let chain: Promise<unknown> = Promise.resolve();
/** One change at a time, so a typed value and a "keep" cannot overwrite each other. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn);
  chain = p.catch(() => undefined);
  return p;
}

async function writeTo(which: typeof PENDING | typeof KEPT, flowId: string, values: Record<string, string>) {
  const all = await read(which);
  const mine = (all[flowId] ??= {});
  for (const [name, v] of Object.entries(values)) mine[name] = await seal(v, bindOf(which, flowId, name));
  await area(which).set({ [which]: all });
}

async function openAll(which: typeof PENDING | typeof KEPT, flowId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, blob] of Object.entries((await read(which))[flowId] ?? {})) {
    const v = await open(blob, bindOf(which, flowId, name));
    if (v !== null) out[name] = v;
  }
  return out;
}

async function drop(which: typeof PENDING | typeof KEPT, flowId: string, names?: string[]) {
  const all = await read(which);
  if (!all[flowId]) return;
  if (names) for (const n of names) delete all[flowId][n];
  if (!names || !Object.keys(all[flowId]).length) delete all[flowId];
  await area(which).set({ [which]: all });
}

/** While recording: the latest value typed for each variable (waits for the person's answer). */
export const noteTyped = (flowId: string, values: Record<string, string>) => serial(() => writeTo(PENDING, flowId, values));

/** Variables with a typed value waiting for the "keep?" answer. */
export const typedNames = async (flowId: string) => Object.keys((await read(PENDING))[flowId] ?? {});

/** The answer: keep `names` (encrypted, this computer only); every other typed value is dropped. */
export const keepTyped = (flowId: string, names: string[]) =>
  serial(async () => {
    const typed = await openAll(PENDING, flowId);
    const keep = Object.fromEntries(Object.entries(typed).filter(([n]) => names.includes(n)));
    if (Object.keys(keep).length) await writeTo(KEPT, flowId, keep);
    await drop(PENDING, flowId);
    return Object.keys(keep);
  });

/** Keep values typed in the panel. */
export const keepValues = (flowId: string, values: Record<string, string>) => serial(() => writeTo(KEPT, flowId, values));

/** Kept values of a flow, for a run (only names `use` accepts, e.g. the flow's sensitive variables). */
export const keptValues = async (flowId: string, use: (name: string) => boolean) =>
  Object.fromEntries(Object.entries(await serial(() => openAll(KEPT, flowId))).filter(([n, v]) => use(n) && v !== ""));

/** Forget kept (and waiting) values: some names, or all of the flow's. */
export const forgetValues = (flowId: string, names?: string[]) =>
  serial(async () => {
    await drop(KEPT, flowId, names);
    await drop(PENDING, flowId, names);
  });

/**
 * A variable changed scope (Phase 6), e.g. "email" -> "g4.email": its kept and waiting values move
 * to the new key. Each is decrypted and encrypted again, because the key is part of what binds it.
 */
export const renameValues = (flowId: string, keys: Record<string, string>) =>
  serial(async () => {
    for (const which of [PENDING, KEPT] as const) {
      const all = await read(which);
      const mine = all[flowId];
      if (!mine) continue;
      let changed = false;
      for (const [from, to] of Object.entries(keys)) {
        if (from === to || !(from in mine)) continue;
        const v = await open(mine[from], bindOf(which, flowId, from));
        delete mine[from];
        if (v !== null) mine[to] = await seal(v, bindOf(which, flowId, to));
        changed = true;
      }
      if (changed) await area(which).set({ [which]: all });
    }
  });

/** Stacking: the kept values the person ticked, copied to the stacked flow under their new keys. */
export const copyValues = (toFlowId: string, items: Array<{ fromFlowId: string; from: string; to: string }>) =>
  serial(async () => {
    const out: Record<string, string> = {};
    for (const it of items) {
      const v = (await openAll(KEPT, it.fromFlowId))[it.from];
      if (v !== undefined && v !== "") out[it.to] = v;
    }
    if (Object.keys(out).length) await writeTo(KEPT, toFlowId, out);
    return Object.keys(out);
  });
