// Extracts GraphQL operationName(s) from a request body WITHOUT keeping the body.
// Supports: JSON object, batched JSON array, apollo-upload-client multipart (FormData "operations").

function namesFromJson(parsed: unknown): string[] {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const out: string[] = [];
  for (const item of list) {
    if (item && typeof item === "object") {
      const name = (item as { operationName?: unknown }).operationName;
      if (typeof name === "string" && name) out.push(name);
    }
  }
  return out;
}

/** Names of operations in the body whose document is a mutation (never optional in waits). */
export function mutationNames(body: unknown): string[] {
  try {
    const text = typeof body === "string" ? body : typeof FormData !== "undefined" && body instanceof FormData ? String(body.get("operations") ?? "") : "";
    const t = text.trimStart();
    if (!t.startsWith("{") && !t.startsWith("[")) return [];
    const parsed = JSON.parse(text) as unknown;
    return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((x) => {
      const o = x as { operationName?: unknown; query?: unknown };
      return typeof o?.operationName === "string" && typeof o.query === "string" && /^\s*mutation\b/.test(o.query) ? [o.operationName] : [];
    });
  } catch {
    return [];
  }
}

export function operationNames(body: unknown): string[] {
  try {
    if (typeof body === "string") {
      const trimmed = body.trimStart();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
      return namesFromJson(JSON.parse(body));
    }
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      const ops = body.get("operations");
      return typeof ops === "string" ? operationNames(ops) : [];
    }
  } catch {
    // Not GraphQL JSON: ignore, the request is still tracked for network idle.
  }
  return [];
}

/** origin + pathname only; query strings may carry identifiers. */
export function safeUrl(raw: string, base: string): string {
  try {
    const u = new URL(raw, base);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}
