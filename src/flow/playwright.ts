// Flow -> Playwright .spec.ts (P5-1..P5-5). Uses each step's active candidate; checkpoints become
// comments; sensitive variables become process.env references; waitForNetwork wraps the action
// before it in Promise.all with page.waitForResponse (the usual "click, then wait for its request" pattern).
import type { Locator } from "../selector/types";
import { groupById, scopeFlow } from "./groups";
import { TARGET_STEPS, type Flow, type Step } from "./types";
import type { TargetSpec } from "../selector/types";

export interface PlaywrightOptions {
  /** code inserted at the start of the test body (e.g. auth or scope stubs) */
  setup?: string;
  /** add .filter({ visible: true }) to non-role locators (needs Playwright ≥ 1.51) */
  visibleFilter?: boolean;
}

const q = (s: string) => JSON.stringify(s);
const envName = (v: string) => `SR_${v.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;

/** "a {{x}} b" -> `a ${vars.x} b`; plain strings stay JSON strings. */
function tpl(s: string): string {
  if (!/\{\{/.test(s)) return q(s);
  const body = s
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\$\{/g, "\\${")
    .replace(/\{\{\s*([^}|]+?)\s*(?:\|\s*([^}]+?)\s*)?\}\}/g, (_m, name: string, fmt?: string) =>
      /^(today|startOfMonth|endOfMonth)([+-]\d+[dwmy])?$/.test(name) ? `\${srDate(${q(name)}${fmt ? `, ${q(fmt)}` : ""})}` : name === "origin" ? "${origin}" : `\${vars[${q(name)}]}`,
    );
  return `\`${body}\``;
}

function one(c: Locator, base: string, visible: boolean): string {
  const vis = visible ? ".filter({ visible: true })" : "";
  let out: string;
  switch (c.strategy) {
    case "testid":
      out = `${base}.getByTestId(${tpl(c.value!)})${c.inner ? `.getByRole(${q(c.inner)})` : ""}`;
      break;
    case "role":
      out = `${base}.getByRole(${q(c.role!)}, { name: ${tpl(c.name!)}, exact: true })`;
      break;
    case "label":
      out = `${base}.getByLabel(${tpl(c.value!)}, { exact: true })${vis}`;
      break;
    case "placeholder":
      out = `${base}.getByPlaceholder(${tpl(c.value!)}, { exact: true })${vis}`;
      break;
    case "aria":
      out = c.attr === "title" ? `${base}.getByTitle(${tpl(c.value!)}, { exact: true })${vis}` : `${base}.locator(${q(`[aria-label=${JSON.stringify(c.value)}]`)})${vis}`;
      break;
    case "name":
      out = `${base}.locator(${q(`[name=${JSON.stringify(c.value)}]`)})${vis}`;
      break;
    case "id":
      out = `${base}.locator(${q(`[id=${JSON.stringify(c.value)}]`)})${vis}`;
      break;
    case "text":
      out = `${base}.getByText(${tpl(c.value!)}, { exact: true })${vis}`;
      break;
    case "css":
      out = `${base}.locator(${q(c.value!)})${vis}`;
      break;
    case "xpath":
      out = `${base}.locator(${q(`xpath=${c.value}`)})${vis}`;
      break;
  }
  return c.nth !== undefined ? `${out}.nth(${c.nth})` : out;
}

/** Frame steps: locate the iframe by the last segment of its document path (src may be relative). */
function frameBase(frameUrl?: string): string {
  if (!frameUrl) return "page";
  const last = new URL(frameUrl).pathname.split("/").filter(Boolean).pop() ?? "";
  return `page.frameLocator(${q(`iframe[src$="${last}"]`)})`;
}

/**
 * The engine's "label" means the text of <label for>/<label> wrapping; Playwright's getByLabel uses
 * the accessible name, where Pixel's aria-label="<random>-control-label" wins. Export the next
 * candidate that maps 1:1 instead, or an exact label[for] XPath as last resort.
 */
function exportable(spec: TargetSpec) {
  const c = spec.candidates[spec.active];
  if (c.strategy !== "label") return c;
  const alt = spec.candidates.filter((x) => x.strategy !== "label" && x.strategy !== "xpath" && x.strategy !== "css").sort((a, b) => b.score - a.score)[0];
  if (alt) return alt;
  const text = (c.value ?? "").replace(/"/g, "");
  return { ...c, strategy: "xpath" as const, value: `//*[@id=(//label[starts-with(normalize-space(.), "${text}")]/@for)]` };
}

export function locatorCode(spec: TargetSpec, visible = true, frameUrl?: string): string {
  const c = exportable(spec);
  let base = frameBase(frameUrl);
  for (const s of c.scope ?? []) base = one(s, base, visible);
  return one(c, base, visible);
}

const DATE_HELPER = `
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Same date expressions as Smart Recorder ({{today+7d}} …), evaluated in Asia/Jakarta. */
function srDate(expr: string, format = "D MMM YYYY"): string {
  const m = /^(today|startOfMonth|endOfMonth)(?:([+-])(\\d+)([dwmy]))?$/.exec(expr)!;
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  let [y, mo, d] = ["year", "month", "day"].map((t) => Number(p.find((x) => x.type === t)!.value));
  const days = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (m[1] === "startOfMonth") d = 1;
  if (m[2]) {
    const n = Number(m[3]) * (m[2] === "-" ? -1 : 1);
    if (m[4] === "d" || m[4] === "w") {
      const t = new Date(Date.UTC(y, mo - 1, d + n * (m[4] === "w" ? 7 : 1)));
      [y, mo, d] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
    } else {
      const total = y * 12 + mo - 1 + (m[4] === "y" ? n * 12 : n);
      [y, mo] = [Math.floor(total / 12), (total % 12) + 1];
      d = Math.min(d, days(y, mo));
    }
  }
  if (m[1] === "endOfMonth") d = days(y, mo);
  return format.replace(/YYYY|MMM|MM|M|DD|D/g, (t) =>
    t === "YYYY" ? String(y) : t === "MMM" ? MONTHS[mo - 1] : t === "MM" ? String(mo).padStart(2, "0") : t === "M" ? String(mo) : t === "DD" ? String(d).padStart(2, "0") : String(d));
}
/** Dataset cells: resolve date expressions ({{today+7d|DD/MM/YYYY}}), leave any other text as it is. */
function srDates(value: string): string {
  return value.replace(/\\{\\{\\s*((?:today|startOfMonth|endOfMonth)(?:[+-]\\d+[dwmy])?)\\s*(?:\\|\\s*([^}]+?)\\s*)?\\}\\}/g, (_all, expr: string, fmt?: string) => srDate(expr, fmt));
}
`;

const OPTION_LOCATOR = `page.locator("[role=option], [role=dropdownitem], [role=menuitem], li, button")`;

function action(step: Step, vis: boolean): string | null {
  const L = "target" in step && step.target ? locatorCode(step.target, vis, step.frame?.url) : "";
  switch (step.type) {
    case "navigate":
      return `page.goto(${tpl(step.url)})`;
    case "click":
      return `${L}.click()`;
    case "dblclick":
      return `${L}.dblclick()`;
    case "hover":
      return `${L}.hover()`;
    case "scroll":
      return `${L}.scrollIntoViewIfNeeded()`;
    case "check":
      return `${L}.setChecked(${step.checked}, { force: true })`;
    case "fill":
      return `${L}.fill(${tpl(step.value)})`;
    case "type":
      return `${L}.pressSequentially(${tpl(step.value)})`;
    case "press":
      return step.target ? `${L}.press(${q(step.key)})` : `page.keyboard.press(${q(step.key)})`;
    default:
      return null;
  }
}

function opsWait(ops: string[]): string {
  return ops.map((op) => `waitOp(page, ${q(op)})`).join(", ");
}

export function flowToPlaywright(saved: Flow, opts: PlaywrightOptions = {}): string {
  // Group variables (Phase 6) become vars["Create order.qty"]; each step already points at its scope.
  const names = (saved.groups ?? []).filter((g) => !g.parent).map((g) => g.name);
  const flow = scopeFlow(saved, (g, n) => (names.filter((x) => x === g.name).length > 1 ? `${g.name}#${g.id}.${n}` : `${g.name}.${n}`));
  const vis = opts.visibleFilter ?? true;
  const lines: string[] = [];
  let depth = 1;
  const emit = (s: string) => lines.push(`${"  ".repeat(depth)}${s}`);
  const steps = flow.steps;
  // Groups become nested test.step blocks (groups and if / repeat / forEachRow blocks nest).
  const openSteps: string[] = [];
  const closeTo = (n: number) => {
    while (openSteps.length > n) {
      openSteps.pop();
      depth--;
      emit("});");
    }
  };

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const g = groupById(flow, s.group);
    const path = g ? (g.parent ? [g.parent, g.id] : [g.id]) : [];
    let same = 0;
    while (same < path.length && openSteps[same] === path[same]) same++;
    closeTo(same);
    for (const id of path.slice(same)) {
      emit(`await test.step(${q(groupById(flow, id)!.name)}, async () => {`);
      openSteps.push(id);
      depth++;
    }
    const next = steps[i + 1];
    const label = s.label ? ` — ${s.label}` : "";
    const comment = `// ${s.id} ${s.type}${label}`;
    const act = action(s, vis);
    if (act) {
      emit(comment);
      // Only mutations are awaited: queries recorded once may not repeat (e.g. an autocomplete search),
      // and Playwright locators already auto-wait for the UI they load (ADR-005 §1).
      const required = next?.type === "waitForNetwork" ? next.required ?? [] : [];
      if (next?.type === "waitForNetwork") {
        const optional = (next.ops ?? []).filter((o) => !required.includes(o));
        if (optional.length) emit(`// queries seen after this step (not awaited): ${optional.join(", ")}`);
        i++;
      }
      emit(required.length ? `await Promise.all([${opsWait(required)}, ${act}]);` : `await ${act};`);
      continue;
    }
    const L = "target" in s && s.target ? locatorCode(s.target, vis, s.frame?.url) : "";
    switch (s.type) {
      case "waitForNetwork":
        emit(comment);
        emit(s.ops?.length ? `// operations ${s.ops.join(", ")} were already awaited with the previous action` : `await page.waitForLoadState("networkidle");`);
        break;
      case "selectOption":
        emit(comment);
        emit(`await selectFrom(page, ${L}, ${tpl(s.option)}, ${s.optionMatch === "prefix"}${s.typed ? `, ${tpl(s.typed)}` : ""});`);
        break;
      case "setDate":
        emit(comment);
        emit(`await ${L}.fill(${tpl(s.value)});`);
        emit(`await ${L}.press("Enter");`);
        break;
      case "wait":
        emit(`await page.waitForTimeout(${s.ms}); ${comment}`);
        break;
      case "waitForPage":
        if (s.urlIncludes) emit(`await page.waitForURL((u) => u.href.includes(${tpl(s.urlIncludes)})); ${comment}`);
        emit(`await page.waitForLoadState("networkidle").catch(() => undefined);${s.urlIncludes ? "" : ` ${comment}`}`);
        break;
      case "waitFor":
        emit(`await ${L}.waitFor({ state: ${q(s.state)} }); ${comment}`);
        break;
      case "assert": {
        emit(comment);
        const exp = s.expected ?? "";
        const re = /^\/(.*)\/([a-z]*)$/.exec(exp);
        const matcher = re ? `new RegExp(${q(re[1])}, ${q(re[2])})` : tpl(exp);
        if (s.kind === "url") emit(`await expect(page).toHaveURL(${re ? matcher : `new RegExp(escapeRe(${tpl(exp)}))`});`);
        else if (s.kind === "visible") emit(`await expect(${L}).toBeVisible();`);
        else if (s.kind === "hidden") emit(`await expect(${L}).toBeHidden();`);
        else if (s.kind === "text") emit(`await expect(${L}).toContainText(${matcher});`);
        else if (s.kind === "value") emit(`await expect(${L}).toHaveValue(${matcher});`);
        else emit(`await expect(${L}).toHaveCount(${Number(exp)});`);
        break;
      }
      case "extract": {
        emit(comment);
        const src = s.from === "url" ? "page.url()" : s.from === "text" ? `await ${L}.innerText()` : s.from === "value" ? `await ${L}.inputValue()` : `(await ${L}.getAttribute(${q(s.from.slice(5))})) ?? ""`;
        emit(s.pattern ? `{ const m = new RegExp(${q(s.pattern)}).exec(${src}); vars[${q(s.variable)}] = m ? (m[1] ?? m[0]) : ""; }` : `vars[${q(s.variable)}] = ${src};`);
        break;
      }
      case "setVar":
        emit(`vars[${q(s.variable)}] = ${tpl(s.value)}; ${comment}`);
        break;
      case "prompt":
        emit(`vars[${q(s.variable)}] = process.env.${envName(s.variable)} ?? ""; ${comment} (was a run-time prompt: ${s.message.replace(/\n/g, " ")})`);
        break;
      case "checkpoint":
        emit(`// CHECKPOINT ${s.id}: ${s.message.replace(/\n/g, " ")} (confirmation is skipped in automated runs)`);
        break;
      case "if": {
        const c = s.condition;
        const cond = c.kind === "exists" ? `(await ${locatorCode(c.target, vis)}.count()) > 0` : c.kind === "equals" ? `vars[${q(c.variable)}] === ${tpl(c.value)}` : `new RegExp(${q(c.pattern.replace(/^\/|\/[a-z]*$/g, ""))}).test(page.url())`;
        emit(`if (${cond}) { ${comment}`);
        depth++;
        break;
      }
      case "else":
        depth--;
        emit("} else {");
        depth++;
        break;
      case "end":
        depth--;
        emit("}");
        break;
      case "repeat":
        emit(`for (let i = 1; i <= ${s.times}; i++) { ${comment}`);
        depth++;
        emit(`vars.i = String(i);`);
        break;
      case "forEachRow":
        emit(`for (const [index, row] of ROWS.entries()) { ${comment}`);
        depth++;
        emit(`vars.row = String(index + 1);`);
        emit(`for (const [col, value] of Object.entries(row)) vars[MAPPING[col] ?? col] = srDates(String(value));`);
        break;
      case "upload":
        emit(comment);
        emit(`await ${L}.setInputFiles(process.env.${envName(s.fileName)} ?? ${q(s.fileName)});`);
        break;
      default:
        if (!TARGET_STEPS.has(s.type)) emit(`// ${s.id}: ${s.type} not exported`);
    }
  }
  closeTo(0);

  const varLines = Object.entries(flow.variables).map(([k, v]) =>
    v.sensitive ? `  ${q(k)}: process.env.${envName(k)} ?? "",` : `  ${q(k)}: ${q(v.default ?? "")},`,
  );
  const usesRows = steps.some((s) => s.type === "forEachRow");
  const columns = flow.dataset?.columns ?? [];
  return [
    `// Generated by Saber (smart browser recorder) from flow "${flow.name}" (id ${flow.id}, version ${flow.version}).`,
    `// Selectors are each step's active candidate. Checkpoints are comments; sensitive values come from env.`,
    `import { test, expect, type Page } from "@playwright/test";`,
    "",
    `const vars: Record<string, string> = {`,
    ...varLines,
    `};`,
    usesRows ? `// Fill in dataset rows (columns: ${columns.join(", ") || "-"}), or load them from a file.\nconst ROWS: Array<Record<string, string>> = JSON.parse(process.env.SR_ROWS ?? "[]");\nconst MAPPING: Record<string, string> = ${JSON.stringify(flow.dataset?.mapping ?? {})};` : "",
    `const escapeRe = (s: string) => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");`,
    `/**`,
    ` * Option as recorded (innerText). Playwright's hasText uses textContent, which can differ (hidden`,
    ` * parts, missing spaces), so also accept an option that contains an element with exactly that text.`,
    ` */`,
    `const pickOption = (page: Page, text: string, prefix: boolean) => {`,
    `  const options = ${OPTION_LOCATOR};`,
    `  const exactText = prefix ? page.getByText(new RegExp(\`^\\\\s*\${escapeRe(text)}\`)) : page.getByText(text, { exact: true });`,
    `  return options.filter({ hasText: optionRe(text, prefix) }).or(options.filter({ has: exactText })).filter({ visible: true }).first();`,
    `};`,
    `/** Opens a dropdown and picks an option. A click can toggle an already-open list closed: retry once. */`,
    `async function selectFrom(page: Page, trigger: ReturnType<Page["locator"]>, text: string, prefix: boolean, typed?: string) {`,
    `  const option = pickOption(page, text, prefix);`,
    `  await trigger.click();`,
    `  if (typed !== undefined) await trigger.fill(typed);`,
    `  if (!(await option.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false))) await trigger.click();`,
    `  await option.click();`,
    `}`,
    `/** Option text as recorded (innerText); textContent may drop the spaces between parts. */`,
    `const optionRe = (text: string, prefix: boolean) => new RegExp(\`^\\\\s*\${text.split(/\\s+/).map(escapeRe).join("\\\\s*")}\${prefix ? "" : "\\\\s*$"}\`);`,
    `const waitOp = (page: Page, op: string) =>`,
    `  page.waitForResponse((r) => { try { return r.request().postDataJSON()?.operationName === op; } catch { return false; } });`,
    DATE_HELPER.trim(),
    "",
    `test(${q(flow.name)}, async ({ page, baseURL }) => {`,
    `  // The flow's fixed site (variable "origin"), else the configured baseURL.`,
    `  const origin = new URL(vars.origin || baseURL || "http://localhost").origin;`,
    ...(opts.setup ? opts.setup.split("\n").map((l) => `  ${l}`) : []),
    ...lines,
    `});`,
    "",
  ].join("\n");
}
