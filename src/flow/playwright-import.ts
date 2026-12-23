// Playwright .spec.ts -> Flow. Reads the statements of the first test() (or the whole file) and maps
// the Playwright calls Smart Recorder can replay: page.goto, locator actions, expect(...) matchers,
// waits, and the helpers our own export writes (selectFrom, waitOp). Everything else is listed as a
// skipped line, never run. The result goes through the same validation as a JSON import.
// No code is executed: this is a small tokenizer + call-chain parser, not eval.
import type { Candidate, Locator, TargetSpec } from "../selector/types";
import { importFlowJson, type ImportResult } from "./io";
import { renameVars } from "./groups";
import { FLOW_SCHEMA, newId, type Flow, type Group, type Step, type VariableDef } from "./types";

// ---- tokens ---------------------------------------------------------------------------------------
type Tok =
  | { k: "id"; v: string; line: number }
  | { k: "str"; v: string; line: number }
  | { k: "tpl"; v: string; line: number } // flow template text ("a {{x}} b")
  | { k: "num"; v: number; line: number }
  | { k: "re"; v: string; flags: string; line: number }
  | { k: "p"; v: string; line: number };

const PUNCT = ["===", "!==", "=>", "??", "?.", "...", "==", "!=", "<=", ">=", "&&", "||", "++", "--", "+=", "-="];

function unescape(s: string) {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_m, e: string) => {
    if (e[0] === "u") return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ""), 16));
    if (e[0] === "x") return String.fromCharCode(parseInt(e.slice(1), 16));
    return ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" } as Record<string, string>)[e] ?? e;
  });
}

/** `${vars["x"]}` / `${vars.x}` -> {{x}}, `${origin}` -> {{origin}}, `${srDate("today+1d", "D MMM")}` -> {{today+1d|D MMM}}. */
function templateText(raw: string, onUnknown: (expr: string) => void): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\\") {
      out += unescape(raw.slice(i, i + 2));
      i += 2;
    } else if (raw.startsWith("${", i)) {
      let depth = 1;
      let j = i + 2;
      while (j < raw.length && depth) {
        if (raw[j] === "{") depth++;
        else if (raw[j] === "}") depth--;
        j++;
      }
      const expr = raw.slice(i + 2, j - 1).trim();
      const v = /^vars(?:\.(\w+)|\[\s*["'`]([^"'`]+)["'`]\s*\])$/.exec(expr);
      const d = /^srDate\(\s*["']([^"']+)["']\s*(?:,\s*["']([^"']+)["'])?\s*\)$/.exec(expr);
      if (v) out += `{{${v[1] ?? v[2]}}}`;
      else if (expr === "origin" || expr === "baseURL") out += "{{origin}}";
      else if (d) out += `{{${d[1]}${d[2] ? `|${d[2]}` : ""}}}`;
      else if (/^process\.env\.(\w+)$/.test(expr)) out += `{{${envVar(expr.slice(12))}}}`;
      else {
        onUnknown(expr);
        out += `{{${expr.replace(/[^\w]+/g, "_").replace(/^_|_$/g, "") || "value"}}}`;
      }
      i = j;
    } else {
      out += raw[i++];
    }
  }
  return out;
}

/** SR_MY_PASSWORD -> myPassword (the name our export gives a sensitive variable is reversed loosely). */
function envVar(name: string) {
  const n = name.replace(/^SR_/, "").toLowerCase();
  return n.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

function tokenize(src: string, onUnknown: (expr: string) => void): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  const regexAllowed = () => {
    const t = out[out.length - 1];
    return !t || (t.k === "p" && !")]}".includes(t.v)) || (t.k === "id" && ["return", "typeof", "await"].includes(t.v));
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (src.startsWith("//", i)) { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      line += (src.slice(i, stop).match(/\n/g) ?? []).length;
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      out.push({ k: "str", v: unescape(src.slice(i + 1, j)), line });
      i = j + 1;
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      let depth = 0;
      while (j < src.length && (src[j] !== "`" || depth > 0)) {
        if (src[j] === "\\") j++;
        else if (src.startsWith("${", j)) { depth++; j++; }
        else if (src[j] === "}" && depth > 0) depth--;
        j++;
      }
      const raw = src.slice(i + 1, j);
      out.push({ k: "tpl", v: templateText(raw, onUnknown), line });
      line += (raw.match(/\n/g) ?? []).length;
      i = j + 1;
      continue;
    }
    if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let cls = false;
      while (j < src.length && src[j] !== "\n" && (src[j] !== "/" || cls)) {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") cls = true;
        else if (src[j] === "]") cls = false;
        j++;
      }
      let k = j + 1;
      while (k < src.length && /[a-z]/.test(src[k])) k++;
      out.push({ k: "re", v: src.slice(i + 1, j), flags: src.slice(j + 1, k), line });
      i = k;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9][0-9_]*(\.[0-9]+)?/.exec(src.slice(i))!;
      out.push({ k: "num", v: Number(m[0].replace(/_/g, "")), line });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))!;
      out.push({ k: "id", v: m[0], line });
      i += m[0].length;
      continue;
    }
    const p = PUNCT.find((x) => src.startsWith(x, i)) ?? c;
    out.push({ k: "p", v: p, line });
    i += p.length;
  }
  return out;
}

// ---- expressions ------------------------------------------------------------------------------------
type Expr =
  | { t: "str"; v: string } // plain or template text
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "re"; v: string; flags: string }
  | { t: "obj"; v: Record<string, Expr> }
  | { t: "arr"; v: Expr[] }
  | { t: "fn"; text: string }
  | { t: "chain"; root: string; rootArgs?: Expr[]; parts: Array<{ name: string; args?: Expr[] }> }
  | { t: "env"; name: string; fallback?: Expr }
  | { t: "other"; text: string };

class Parser {
  i = 0;
  constructor(private toks: Tok[]) {}
  peek(o = 0) { return this.toks[this.i + o]; }
  isP(v: string, o = 0) { const t = this.peek(o); return !!t && t.k === "p" && t.v === v; }
  isId(v: string, o = 0) { const t = this.peek(o); return !!t && t.k === "id" && t.v === v; }
  eat(v: string) { if (this.isP(v)) { this.i++; return true; } return false; }
  text(from: number, to: number) {
    return this.toks.slice(from, to).map((t) => (t.k === "str" || t.k === "tpl" ? JSON.stringify(t.v) : t.k === "re" ? `/${t.v}/${t.flags}` : String(t.v))).join(" ");
  }
  /** Skips to the token after the matching close bracket of the one at i. */
  skipGroup() {
    const open = this.peek()!.v as string;
    const close = ({ "(": ")", "[": "]", "{": "}" } as Record<string, string>)[open];
    let depth = 0;
    do {
      const t = this.peek();
      if (!t) return;
      if (t.k === "p" && t.v === open) depth++;
      else if (t.k === "p" && t.v === close) depth--;
      this.i++;
    } while (depth > 0);
  }

  expr(): Expr {
    const start = this.i;
    let e = this.unary();
    while (this.isP("??") || this.isP("||") || this.isP("&&") || this.isP("===") || this.isP("!==") || this.isP("==") || this.isP("!=") || this.isP(">") || this.isP("<") || this.isP("+")) {
      const op = this.peek()!.v;
      this.i++;
      const right = this.unary();
      if (op === "??" && e.t === "env") e = { ...e, fallback: right };
      else if (op === "??" || op === "||") e = e.t === "other" ? right : e;
      else e = { t: "other", text: this.text(start, this.i) };
    }
    return e;
  }

  unary(): Expr {
    if (this.isId("await") || this.isId("void") || this.isP("!")) { this.i++; return this.unary(); }
    return this.postfix(this.primary());
  }

  args(): Expr[] {
    const out: Expr[] = [];
    this.eat("(");
    while (this.peek() && !this.isP(")")) {
      out.push(this.expr());
      if (!this.eat(",")) break;
    }
    this.eat(")");
    return out;
  }

  primary(): Expr {
    const t = this.peek();
    if (!t) return { t: "other", text: "" };
    const start = this.i;
    // Arrow functions: keep their text (waitForURL((u) => u.href.includes("x"))).
    if (t.k === "p" && t.v === "(") {
      let j = this.i;
      let depth = 0;
      do {
        const x = this.toks[j];
        if (!x) break;
        if (x.k === "p" && x.v === "(") depth++;
        else if (x.k === "p" && x.v === ")") depth--;
        j++;
      } while (depth > 0);
      if (this.toks[j]?.k === "p" && this.toks[j].v === "=>") {
        this.i = j + 1;
        if (this.isP("{")) this.skipGroup();
        else this.expr();
        return { t: "fn", text: this.text(start, this.i) };
      }
      this.i++;
      const e = this.expr();
      this.eat(")");
      return e;
    }
    if (t.k === "id" && this.isP("=>", 1)) {
      this.i += 2;
      if (this.isP("{")) this.skipGroup();
      else this.expr();
      return { t: "fn", text: this.text(start, this.i) };
    }
    if (t.k === "str" || t.k === "tpl") { this.i++; return { t: "str", v: t.v }; }
    if (t.k === "num") { this.i++; return { t: "num", v: t.v }; }
    if (t.k === "re") { this.i++; return { t: "re", v: t.v, flags: t.flags }; }
    if (t.k === "p" && t.v === "-" && this.peek(1)?.k === "num") { this.i += 2; return { t: "num", v: -(this.toks[this.i - 1] as { v: number }).v }; }
    if (t.k === "p" && t.v === "{") {
      this.i++;
      const v: Record<string, Expr> = {};
      while (this.peek() && !this.isP("}")) {
        const key = this.peek()!;
        this.i++;
        const name = String(key.v);
        if (this.eat(":")) v[name] = this.expr();
        else v[name] = { t: "chain", root: name, parts: [] };
        if (!this.eat(",")) break;
      }
      this.eat("}");
      return { t: "obj", v };
    }
    if (t.k === "p" && t.v === "[") {
      this.i++;
      const v: Expr[] = [];
      while (this.peek() && !this.isP("]")) {
        v.push(this.expr());
        if (!this.eat(",")) break;
      }
      this.eat("]");
      return { t: "arr", v };
    }
    if (t.k === "id") {
      if (t.v === "true" || t.v === "false") { this.i++; return { t: "bool", v: t.v === "true" }; }
      if (t.v === "new" && this.isId("RegExp", 1)) {
        this.i += 2;
        const a = this.args();
        const src = a[0];
        // new RegExp(escapeRe(X)) is how our export writes "URL contains X".
        if (src?.t === "chain" && src.root === "escapeRe" && src.rootArgs?.[0]?.t === "str") return { t: "str", v: src.rootArgs[0].v };
        return src?.t === "str" ? { t: "re", v: src.v, flags: a[1]?.t === "str" ? a[1].v : "" } : { t: "other", text: this.text(start, this.i) };
      }
      if (t.v === "process" && this.isP(".", 1) && this.isId("env", 2) && this.isP(".", 3)) {
        this.i += 5;
        return { t: "env", name: String(this.toks[this.i - 1].v) };
      }
      this.i++;
      const chain: Extract<Expr, { t: "chain" }> = { t: "chain", root: t.v, parts: [] };
      if (this.isP("(")) chain.rootArgs = this.args();
      return chain;
    }
    this.i++;
    return { t: "other", text: this.text(start, this.i) };
  }

  postfix(e: Expr): Expr {
    for (;;) {
      if ((this.isP(".") || this.isP("?.")) && this.peek(1)?.k === "id") {
        const name = String(this.peek(1)!.v);
        this.i += 2;
        const part: { name: string; args?: Expr[] } = { name };
        if (this.isP("(")) part.args = this.args();
        if (e.t === "chain") e.parts.push(part);
        else e = { t: "other", text: name };
      } else if (this.isP("[") && e.t === "chain") {
        this.i++;
        const k = this.expr();
        this.eat("]");
        e.parts.push({ name: k.t === "str" ? k.v : k.t === "num" ? String(k.v) : "?" });
      } else if (this.isP("(") && e.t === "chain" && e.parts.length) {
        e.parts[e.parts.length - 1].args = this.args();
      } else return e;
    }
  }
}

// ---- mapping to steps ---------------------------------------------------------------------------------
const BASE: Record<string, number> = { testid: 100, role: 90, label: 80, placeholder: 75, aria: 70, name: 65, id: 55, text: 50, css: 30, xpath: 20 };
const LOCATOR_METHODS = new Set(["getByTestId", "getByRole", "getByLabel", "getByPlaceholder", "getByText", "getByTitle", "getByAltText", "locator", "filter", "first", "last", "nth", "frameLocator", "contentFrame", "and", "or"]);

const str = (e?: Expr): string | undefined => (e?.t === "str" ? e.v : e?.t === "num" ? String(e.v) : e?.t === "env" ? `{{${envVar(e.name)}}}` : e?.t === "re" ? e.v : undefined);

function fromSelector(sel: string): Locator {
  if (sel.startsWith("xpath=")) return { strategy: "xpath", value: sel.slice(6) };
  if (sel.startsWith("//") || sel.startsWith("(//")) return { strategy: "xpath", value: sel };
  if (sel.startsWith("css=")) return { strategy: "css", value: sel.slice(4) };
  const attr = /^\[(aria-label|name|id|data-testid|data-test-id|title)=["']?([^"'\]]*)["']?\]$/.exec(sel);
  if (attr) {
    const [, a, v] = attr;
    if (a === "aria-label") return { strategy: "aria", attr: "aria-label", value: v };
    if (a === "title") return { strategy: "aria", attr: "title", value: v };
    if (a === "name") return { strategy: "name", value: v };
    if (a === "id") return { strategy: "id", value: v };
    return { strategy: "testid", value: v };
  }
  if (/^#[\w-]+$/.test(sel)) return { strategy: "id", value: sel.slice(1) };
  if (sel.startsWith("text=")) return { strategy: "text", value: sel.slice(5).replace(/^["']|["']$/g, "") };
  return { strategy: "css", value: sel };
}

interface Ctx {
  notes: string[];
  line: number;
}

/** page.getByRole(...).nth(1) … → TargetSpec (+ frame). Returns null when the chain holds no locator. */
function toTarget(parts: Array<{ name: string; args?: Expr[] }>, ctx: Ctx): { target: TargetSpec; frame?: { url: string } } | null {
  const chain: Locator[] = [];
  let frame: { url: string } | undefined;
  for (const p of parts) {
    const a = p.args ?? [];
    const opts = a[1]?.t === "obj" ? a[1].v : {};
    const last = chain[chain.length - 1];
    switch (p.name) {
      case "frameLocator": {
        const sel = str(a[0]) ?? "";
        const m = /src\$?\*?=["']?([^"'\]]+)["']?\]/.exec(sel);
        if (m) frame = { url: `*/${m[1].split("/").filter(Boolean).pop()}` };
        else ctx.notes.push(`line ${ctx.line}: frame "${sel}" is not a src match; the step runs in the top page`);
        break;
      }
      case "contentFrame":
        break;
      case "getByTestId":
        chain.push({ strategy: "testid", value: str(a[0]) ?? "" });
        break;
      case "getByRole": {
        const role = str(a[0]) ?? "";
        const name = str(opts.name);
        if (!name && last?.strategy === "testid" && !last.inner) last.inner = role;
        else chain.push({ strategy: "role", role, name: name ?? "" });
        break;
      }
      case "getByLabel":
        chain.push({ strategy: "label", value: str(a[0]) ?? "" });
        break;
      case "getByPlaceholder":
        chain.push({ strategy: "placeholder", value: str(a[0]) ?? "" });
        break;
      case "getByText":
        if (a[0]?.t === "re") ctx.notes.push(`line ${ctx.line}: getByText with a regular expression became exact text "${a[0].v}"`);
        chain.push({ strategy: "text", value: str(a[0]) ?? "" });
        break;
      case "getByTitle":
        chain.push({ strategy: "aria", attr: "title", value: str(a[0]) ?? "" });
        break;
      case "getByAltText":
        chain.push({ strategy: "css", value: `[alt=${JSON.stringify(str(a[0]) ?? "")}]` });
        break;
      case "locator":
        chain.push(fromSelector(str(a[0]) ?? ""));
        break;
      case "first":
        if (last) last.nth = 0;
        break;
      case "nth":
        if (last && a[0]?.t === "num") last.nth = a[0].v;
        break;
      case "last":
        ctx.notes.push(`line ${ctx.line}: .last() is not supported; the step uses the first match`);
        if (last) last.nth = 0;
        break;
      case "filter":
        if (!(a[0]?.t === "obj" && Object.keys(a[0].v).every((k) => k === "visible"))) ctx.notes.push(`line ${ctx.line}: .filter(...) was ignored`);
        break;
      default:
        ctx.notes.push(`line ${ctx.line}: .${p.name}() was ignored`);
    }
  }
  if (!chain.length) return null;
  const main = chain[chain.length - 1];
  if (chain.length > 1) main.scope = chain.slice(0, -1);
  const base = BASE[main.strategy] ?? 30;
  const cand: Candidate = { ...main, baseScore: base, score: base, verdicts: [], matchCount: 1 };
  return { target: { active: 0, candidates: [cand], rejected: [] }, frame };
}

function splitLocatorAndAction(parts: Array<{ name: string; args?: Expr[] }>) {
  let k = 0;
  while (k < parts.length && LOCATOR_METHODS.has(parts[k].name)) k++;
  return { loc: parts.slice(0, k), act: parts.slice(k) };
}

export interface PlaywrightImportOptions {
  /** origin for relative URLs (page.goto("/x")) and for flows with no absolute URL */
  defaultOrigin?: string;
  /** used for the flow name when the file has no test("name") */
  fileName?: string;
}

/** Parses Playwright code into a flow (not validated yet). */
export function playwrightToFlow(code: string, opts: PlaywrightImportOptions = {}): { flow: Flow; notes: string[] } {
  const notes: string[] = [];
  const unknownExpr = new Set<string>();
  const toks = tokenize(code, (e) => unknownExpr.add(e));
  const ctx: Ctx = { notes, line: 0 };
  const steps: Step[] = [];
  const variables: Record<string, VariableDef> = {};
  const origins = new Set<string>();
  let name = "";

  // const vars = { "a": "1", "pw": process.env.SR_PW ?? "" }
  for (let i = 0; i < toks.length - 3; i++) {
    const t = toks[i];
    if (t.k === "id" && t.v === "vars" && toks[i - 1]?.k === "id" && ["const", "let", "var"].includes(String(toks[i - 1].v))) {
      let j = i + 1;
      while (j < toks.length && !(toks[j].k === "p" && toks[j].v === "=")) j++;
      const p = new Parser(toks);
      p.i = j + 1;
      const obj = p.expr();
      if (obj.t === "obj")
        for (const [k, v] of Object.entries(obj.v)) variables[k] = v.t === "env" ? { type: "string", sensitive: true } : { type: "string", default: str(v) ?? "" };
      break;
    }
  }

  // Body of the first test(...) if there is one.
  let from = 0;
  let to = toks.length;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === "id" && t.v === "test" && toks[i + 1]?.k === "p" && toks[i + 1].v === "(") {
      const title = toks[i + 2];
      if (title && (title.k === "str" || title.k === "tpl")) name = title.v;
      let j = i + 2;
      while (j < toks.length && !(toks[j].k === "p" && toks[j].v === "=>")) j++;
      if (toks[j + 1]?.k === "p" && toks[j + 1].v === "{") {
        const p = new Parser(toks);
        p.i = j + 1;
        p.skipGroup();
        from = j + 2;
        to = p.i - 1;
      }
      break;
    }
  }

  const absolute = (u: string) => {
    const m = /^(https?:\/\/[^/?#]+)(.*)$/.exec(u);
    if (!m) return u.startsWith("{{origin}}") ? u : `{{origin}}${u.startsWith("/") ? "" : "/"}${u}`;
    origins.add(m[1]);
    return m[1] === [...origins][0] ? `{{origin}}${m[2] || "/"}` : u;
  };
  // test.step("Name", async () => { … }) blocks become groups (Phase 6): two levels at most.
  const groups: Group[] = [];
  const open: Array<{ kind: "block" } | { kind: "step"; group?: string }> = [];
  const currentGroup = () => [...open].reverse().find((o): o is { kind: "step"; group?: string } => o.kind === "step" && !!o.group)?.group;
  type NewStep = { type: Step["type"] } & Record<string, unknown>;
  const push = (s: NewStep, frame?: { url: string }) => {
    const group = currentGroup();
    steps.push({ id: newId(), ...s, ...(frame ? { frame } : {}), ...(group ? { group } : {}) } as Step);
  };

  const p = new Parser(toks.slice(from, to));
  const body = toks.slice(from, to);
  /** `[await] test.step("Name", async () => {` at p.i: the name and the index after "{". */
  const stepOpen = (): { name: string; next: number } | null => {
    const at = (k: number) => body[k];
    const isP = (k: number, v: string) => at(k)?.k === "p" && at(k).v === v;
    const isId = (k: number, v: string) => at(k)?.k === "id" && at(k).v === v;
    let k = p.i;
    if (isId(k, "await")) k++;
    if (!(isId(k, "test") && isP(k + 1, ".") && isId(k + 2, "step") && isP(k + 3, "("))) return null;
    const title = at(k + 4);
    if (!title || (title.k !== "str" && title.k !== "tpl") || !isP(k + 5, ",")) return null;
    k += 6;
    if (isId(k, "async")) k++;
    if (!isP(k, "(") || !isP(k + 1, ")") || !isP(k + 2, "=>") || !isP(k + 3, "{")) return null;
    return { name: String(title.v), next: k + 4 };
  };
  while (p.peek()) {
    const start = p.i;
    ctx.line = p.peek()!.line;
    const st = stepOpen();
    if (st) {
      const parents = open.filter((o): o is { kind: "step"; group?: string } => o.kind === "step" && !!o.group).map((o) => o.group!);
      if (parents.length >= 2) {
        notes.push(`line ${ctx.line}: test.step "${st.name}" is a third level: its steps stay in the group around it (2 levels at most)`);
        open.push({ kind: "step" });
      } else {
        const g: Group = { id: newId("g"), name: st.name.trim() || `Group ${groups.length + 1}`, ...(parents.length ? { parent: parents[parents.length - 1] } : {}) };
        groups.push(g);
        open.push({ kind: "step", group: g.id });
      }
      p.i = st.next;
      continue;
    }
    // Control flow: flattened (steps inside run once, unconditionally). Our own export's if/for come back as plain steps.
    if (p.isId("if") || p.isId("for") || p.isId("while")) {
      p.i++;
      if (p.isP("(")) p.skipGroup();
      if (p.isP("{")) { p.i++; open.push({ kind: "block" }); }
      notes.push(`line ${ctx.line}: "${String(body[start].v)}" block was flattened; its steps run once, in order`);
      continue;
    }
    if (p.isP("}")) {
      p.i++;
      // the end of a test.step body: "});"
      if (open.pop()?.kind === "step") { p.eat(")"); p.eat(";"); }
      continue;
    }
    if (p.isP(";")) { p.i++; continue; }
    if (p.isId("else")) { p.i++; if (p.isP("{")) { p.i++; open.push({ kind: "block" }); } continue; }
    if (p.isId("const") || p.isId("let") || p.isId("var") || p.isId("return") || p.isId("try")) {
      skipStatement(p);
      notes.push(`line ${ctx.line}: "${p.text(start, Math.min(p.i, start + 12))}…" skipped (not a page action)`);
      continue;
    }
    const e = p.expr();
    if (p.i === start) { p.i++; continue; }
    p.eat(";");
    const before = steps.length;
    handle(e);
    if (steps.length === before) notes.push(`line ${ctx.line}: "${p.text(start, Math.min(p.i, start + 14))}…" skipped (not supported)`);
  }

  function handle(e: Expr, waitOps?: string[]) {
    if (e.t !== "chain") return;
    // Promise.all([waitOp(page, "Op"), action]) (our export) / [page.waitForResponse(...), action]
    if (e.root === "Promise" && e.parts[0]?.name === "all" && e.parts[0].args?.[0]?.t === "arr") {
      const items = e.parts[0].args[0].v;
      const ops = items.flatMap((x) => (x.t === "chain" && x.root === "waitOp" && x.rootArgs?.[1]?.t === "str" ? [x.rootArgs[1].v] : []));
      for (const x of items) if (!(x.t === "chain" && x.root === "waitOp")) handle(x, ops);
      return;
    }
    if (e.root === "selectFrom" && e.rootArgs) {
      const [, trig, opt, prefix, typed] = e.rootArgs;
      const t = trig?.t === "chain" ? toTarget(trig.parts, ctx) : null;
      if (t) push({ type: "selectOption", target: t.target, option: str(opt) ?? "", ...(prefix?.t === "bool" && prefix.v ? { optionMatch: "prefix" } : {}), ...(str(typed) !== undefined ? { typed: str(typed) } : {}) }, t.frame);
      return;
    }
    if (e.root === "expect") {
      const subject = e.rootArgs?.[0];
      let parts = e.parts;
      let negate = false;
      if (parts[0]?.name === "soft") parts = parts.slice(1);
      if (parts[0]?.name === "not") { negate = true; parts = parts.slice(1); }
      const m = parts[0];
      if (!m) return;
      const arg = m.args?.[0];
      const expected = arg?.t === "re" ? `/${arg.v}/${arg.flags}` : str(arg);
      if (subject?.t === "chain" && subject.root === "page" && !subject.parts.length) {
        if (m.name === "toHaveURL" && expected !== undefined && !negate) push({ type: "assert", kind: "url", expected: arg?.t === "str" && /^https?:\/\//.test(arg.v) ? new URL(arg.v).pathname + new URL(arg.v).search : expected });
        else if (m.name === "toHaveTitle") notes.push(`line ${ctx.line}: toHaveTitle is not supported`);
        return;
      }
      if (subject?.t !== "chain" || subject.root !== "page") return;
      const t = toTarget(subject.parts, ctx);
      if (!t) return;
      const kind = m.name === "toBeVisible" ? (negate ? "hidden" : "visible") : m.name === "toBeHidden" ? (negate ? "visible" : "hidden") : m.name === "toContainText" || m.name === "toHaveText" ? "text" : m.name === "toHaveValue" ? "value" : m.name === "toHaveCount" ? "count" : null;
      if (!kind || (negate && !["visible", "hidden"].includes(kind))) return;
      push({ type: "assert", kind, target: t.target, ...(expected !== undefined && kind !== "visible" && kind !== "hidden" ? { expected } : {}) }, t.frame);
      return;
    }
    if (e.root !== "page") return;
    const [first] = e.parts;
    const a0 = first?.args?.[0];
    if (first?.name === "goto") {
      const url = str(a0);
      if (url !== undefined) push({ type: "navigate", url: absolute(url) });
      return;
    }
    if (first?.name === "waitForTimeout") {
      if (a0?.t === "num") push({ type: "wait", ms: a0.v });
      return;
    }
    if (first?.name === "waitForURL") {
      let inc = a0?.t === "str" ? a0.v.replace(/^https?:\/\/[^/]+/, "") : a0?.t === "re" ? a0.v.replace(/\\/g, "") : undefined;
      if (a0?.t === "fn") inc = /includes\s*\(\s*"([^"]*)"\s*\)/.exec(a0.text)?.[1];
      push({ type: "waitForPage", ...(inc ? { urlIncludes: inc } : {}) });
      return;
    }
    if (first?.name === "waitForLoadState") {
      const prev = steps[steps.length - 1];
      if (prev?.type !== "waitForPage") push({ type: "waitForPage" });
      return;
    }
    if (first?.name === "keyboard" && e.parts[1]?.name === "press") {
      const key = str(e.parts[1].args?.[0]);
      if (key) push({ type: "press", key });
      return;
    }
    const { loc, act } = splitLocatorAndAction(e.parts);
    const t = toTarget(loc, ctx);
    const m = act[0];
    if (!t || !m) return;
    const v = m.args?.[0];
    const T = { target: t.target };
    const base = (() => {
      switch (m.name) {
        case "click": return { type: m.args?.[0]?.t === "obj" && str(m.args[0].v.clickCount) === "2" ? "dblclick" : "click", ...T };
        case "dblclick": return { type: "dblclick", ...T };
        case "hover": return { type: "hover", ...T };
        case "scrollIntoViewIfNeeded": return { type: "scroll", ...T };
        case "fill": return { type: "fill", value: str(v) ?? "", ...T };
        case "clear": return { type: "fill", value: "", ...T };
        case "type":
        case "pressSequentially": return { type: "type", value: str(v) ?? "", ...T };
        case "press": return { type: "press", key: str(v) ?? "Enter", ...T };
        case "check": return { type: "check", checked: true, ...T };
        case "uncheck": return { type: "check", checked: false, ...T };
        case "setChecked": return { type: "check", checked: v?.t === "bool" ? v.v : true, ...T };
        case "selectOption": return { type: "selectOption", option: str(v) ?? (v?.t === "obj" ? str(v.v.label) ?? str(v.v.value) ?? "" : ""), ...T };
        case "setInputFiles": {
          const f = v?.t === "env" ? str(v.fallback) ?? envVar(v.name) : str(v) ?? "file";
          return { type: "upload", fileName: f.split(/[\\/]/).pop() ?? f, ...T };
        }
        case "waitFor": {
          const st = v?.t === "obj" ? str(v.v.state) : undefined;
          return { type: "waitFor", state: st && ["visible", "hidden", "attached", "detached"].includes(st) ? st : "visible", ...T };
        }
        default: return null;
      }
    })();
    if (!base) return;
    push(base as unknown as NewStep, t.frame);
    if (waitOps?.length) push({ type: "waitForNetwork", ops: waitOps, required: waitOps });
  }

  // vars["Create order.qty"] (our export of a group variable) -> qty, a variable of group "Create order"
  for (const key of Object.keys(variables)) {
    const m = /^(.+?)(?:#[\w-]+)?\.([A-Za-z_]\w*)$/.exec(key);
    const g = m && groups.find((x) => !x.parent && x.name === m[1]);
    if (!m || !g) {
      if (/^[A-Za-z_]\w*$/.test(key)) continue;
      const fixed = key.replace(/[^\w]+/g, "_").replace(/^(\d)/, "_$1");
      variables[fixed] = variables[key];
      delete variables[key];
      for (let k = 0; k < steps.length; k++) steps[k] = renameVars(steps[k], { [key]: fixed });
      notes.push(`variable "${key}" was renamed ${fixed}`);
      continue;
    }
    g.variables = { ...(g.variables ?? {}), [m[2]]: variables[key] };
    delete variables[key];
    for (let k = 0; k < steps.length; k++) if (steps[k].group && (steps[k].group === g.id || groups.find((x) => x.id === steps[k].group)?.parent === g.id)) steps[k] = renameVars(steps[k], { [key]: m[2] });
  }
  for (const expr of unknownExpr) notes.push(`\`\${${expr}}\` in a text became a variable; give it a value in Variables & data`);
  const origin = [...origins][0] ?? opts.defaultOrigin;
  if (!origin) notes.push("no absolute URL in the file and no tab open: set the flow's origin after import");
  const allowed = origin ? [...new Set([origin, ...origins])] : [];
  const fallbackName = (opts.fileName ?? "Imported spec").replace(/\.(spec|test)\.[jt]s$|\.[jt]s$/, "");
  const flow: Flow = {
    $schema: FLOW_SCHEMA,
    id: `flow-${Date.now().toString(36)}`,
    name: name || fallbackName,
    version: 1,
    meta: { allowedOrigins: allowed, createdWith: "playwright-import" },
    variables,
    ...(groups.length ? { groups: groups.filter((g) => steps.some((x) => x.group === g.id || groups.find((y) => y.id === x.group)?.parent === g.id)) } : {}),
    steps,
  };
  return { flow, notes };
}

function skipStatement(p: Parser) {
  while (p.peek() && !p.isP(";")) {
    if (p.isP("(") || p.isP("[") || p.isP("{")) p.skipGroup();
    else p.i++;
    // A statement can end at a line break with no semicolon.
    const prev = p.peek(-1);
    const next = p.peek();
    if (prev && next && next.line > prev.line && !next.v.toString().match(/^[.?)\]}]/)) break;
  }
  p.eat(";");
}

/** Playwright file -> validated flow + summary, like a JSON import, plus what was skipped. */
export function importPlaywright(code: string, opts: PlaywrightImportOptions = {}): ImportResult & { notes: string[] } {
  const { flow, notes } = playwrightToFlow(code, opts);
  if (!flow.steps.length) return { ok: false, problems: [{ path: "file", message: "no Playwright steps found (page.goto, locator actions, expect …)" }], notes };
  const r = importFlowJson(JSON.stringify(flow));
  return { ...r, notes };
}
