import { describe, expect, it } from "vitest";
import { validateFlow } from "../../src/flow/validate";
import { exportFlowJson, hostDenied, importFlowJson, originAllowed } from "../../src/flow/io";
import { collectVars, evalDate, formatDate, resolveDates, substitute, TemplateError } from "../../src/flow/template";
import { transformSync } from "esbuild";
import { flowToPlaywright } from "../../src/flow/playwright";
import { parseCsv, parseJsonRows, toCsv } from "../../src/flow/csv";
import { buildProgram, StructureError } from "../../src/flow/program";
import type { Flow } from "../../src/flow/types";

const target = { active: 0, rejected: [], candidates: [{ strategy: "testid", value: "memo-input", inner: "textbox", baseScore: 100, score: 100, verdicts: [], matchCount: 1 }] };
const base = (): Flow =>
  ({
    $schema: "smart-recorder/flow/v1",
    id: "create-order",
    name: "Create order",
    version: 1,
    meta: { allowedOrigins: ["http://localhost:*"] },
    variables: { memo: { type: "string", default: "hello" }, token: { type: "string", sensitive: true, default: "secret-value" } },
    steps: [
      { id: "s1", type: "navigate", url: "{{origin}}/orders/create?id={{subscriptionId}}" },
      { id: "s2", type: "fill", target, value: "{{memo}}" },
      { id: "s3", type: "checkpoint", message: "Create?" },
    ],
  }) as unknown as Flow;

describe("waitForPage step", () => {
  const withStep = (step: object) => ({ ...base(), steps: [...base().steps, step] });
  it("accepts an empty one and one with URL and quiet time", () => {
    expect(validateFlow(withStep({ id: "w1", type: "waitForPage" })).ok).toBe(true);
    expect(validateFlow(withStep({ id: "w2", type: "waitForPage", urlIncludes: "v=shorts", quietMs: 300, timeoutMs: 5000 })).ok).toBe(true);
  });
  it("rejects a bad quiet time and a non-string URL part, with the path", () => {
    const r = validateFlow(withStep({ id: "w3", type: "waitForPage", quietMs: -1, urlIncludes: 5 }));
    expect(r.ok).toBe(false);
    const paths = r.ok ? [] : r.problems.map((p) => p.path);
    expect(paths).toEqual(expect.arrayContaining(["steps[3].quietMs", "steps[3].urlIncludes"]));
  });
});

describe("validateFlow", () => {
  it("accepts a valid flow", () => expect(validateFlow(base()).ok).toBe(true));
  it("reports every problem with a path", () => {
    const bad = { ...base(), version: 0, meta: { allowedOrigins: ["localhost"] }, steps: [{ id: "a", type: "magic" }, { id: "a", type: "fill", target: { candidates: [] } }, { id: "b", type: "end" }] };
    const r = validateFlow(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const paths = r.problems.map((p) => `${p.path}: ${p.message}`);
    expect(paths).toEqual(
      expect.arrayContaining([
        "version: must be an integer ≥ 1",
        "meta.allowedOrigins[0]: must be an origin like https://host or http://localhost:*",
        'steps[0].type: unknown step type "magic"',
        'steps[1].id: duplicate step id "a"',
        "steps[1].target.candidates: must be a non-empty array",
        'steps: steps[2] (b): "end" without an open block',
      ]),
    );
  });
  it("migrates unversioned flows", () => {
    const { $schema: _s, ...old } = base();
    const r = validateFlow(old);
    expect(r.ok && r.migratedFrom).toBe("unversioned");
  });
  it("rejects non-objects and invalid regex patterns", () => {
    expect(validateFlow([]).ok).toBe(false);
    const f = base();
    f.steps.push({ id: "x", type: "extract", variable: "v", from: "url", pattern: "(" } as never);
    const r = validateFlow(f);
    expect(!r.ok && r.problems[0].path).toBe("steps[3].pattern");
  });
});

describe("JSON import/export", () => {
  it("export never contains sensitive values; import round-trips and summarises", () => {
    const json = exportFlowJson(base());
    expect(json).not.toContain("secret-value");
    const r = importFlowJson(json);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.summary).toMatchObject({ steps: 3, checkpoints: 1, origins: ["http://localhost:*"], sensitiveVariables: ["token"], strippedValues: [], undefinedVariables: ["subscriptionId"] });
  });
  it("import strips sensitive values that a hand-edited file carries", () => {
    const r = importFlowJson(JSON.stringify(base()));
    expect(r.ok && r.summary.strippedValues).toEqual(["token"]);
    expect(r.ok && r.flow.variables.token.default).toBeUndefined();
  });
  it("flags literal personal data in steps", () => {
    const f = base();
    (f.steps[1] as { value: string }).value = "user@example.test";
    const r = importFlowJson(JSON.stringify(f));
    expect(r.ok && r.summary.piiLiterals).toEqual([{ stepId: "s2", field: "value" }]);
  });
  it("broken JSON gives a clear problem", () => {
    const r = importFlowJson("{oops");
    expect(!r.ok && r.problems[0].message).toMatch(/^not valid JSON/);
  });
});

describe("origin rules", () => {
  it.each([
    ["http://localhost:8082", ["http://localhost:*"], true],
    ["http://localhost", ["http://localhost:*"], true],
    ["http://localhost.evil.test:80", ["http://localhost:*"], false],
    ["https://staging.example.test", ["https://staging.example.test"], true],
    ["https://example.test", ["https://staging.example.test"], false],
  ])("originAllowed(%s)", (o, a, want) => expect(originAllowed(o, a)).toBe(want));
  it("denylist matches host and *. subdomains", () => {
    expect(hostDenied("https://billing.example.test", ["billing.example.test"])).toBe("billing.example.test");
    expect(hostDenied("https://a.prod.example.test", ["*.prod.example.test"])).toBe("*.prod.example.test");
    expect(hostDenied("https://staging.example.test", ["*.prod.example.test", "https://billing.example.test/"])).toBeNull();
  });
});

describe("templates and dates", () => {
  const now = new Date("2026-01-31T20:00:00Z"); // 1 Feb 2026 03:00 in Asia/Jakarta
  it("substitutes variables and fails on undefined ones before running", () => {
    expect(substitute("id={{ id }}", { id: "100231" })).toBe("id=100231");
    expect(() => substitute("{{a}}-{{b}}-{{a}}", {})).toThrow(new TemplateError(["a", "b"]));
    expect([...collectVars([{ v: "{{x}}{{today+1d}}" }, "{{y}}"])]).toEqual(["x", "y"]);
  });
  it.each([
    ["{{today}}", "1 Feb 2026"],
    ["{{today+7d}}", "8 Feb 2026"],
    ["{{today-1d}}", "31 Jan 2026"],
    ["{{today+1m}}", "1 Mar 2026"],
    ["{{endOfMonth}}", "28 Feb 2026"],
    ["{{startOfMonth-1m|YYYY-MM-DD}}", "2026-01-01"],
    ["{{endOfMonth+1m|DD/MM/YYYY}}", "31/03/2026"],
    ["{{today+1y}}", "1 Feb 2027"],
  ])("%s → %s (Asia/Jakarta, across a month boundary)", (expr, want) => expect(substitute(expr, {}, { now })).toBe(want));
  it("clamps month arithmetic to the month length", () => {
    expect(formatDate(evalDate("today+1m", new Date("2026-01-31T03:00:00Z"))!)).toBe("28 Feb 2026");
  });
});

describe("date expressions in dataset cells", () => {
  const now = new Date("2026-02-01T03:00:00Z"); // 1 Feb 2026 in Asia/Jakarta
  it.each([
    ["{{today+7d}}", "8 Feb 2026"],
    ["{{ endOfMonth | DD/MM/YYYY }}", "28/02/2026"],
    ["due {{today}} / {{today+1m|YYYY-MM-DD}}", "due 1 Feb 2026 / 2026-03-01"],
    ["{{customer}} on {{today}}", "{{customer}} on 1 Feb 2026"], // not a date: left as written, no error
    ["{{today+7x}}", "{{today+7x}}"], // bad unit: left as written
    ["Customer A", "Customer A"],
    ["", ""],
  ])("%j → %j", (cell, want) => expect(resolveDates(cell, { now })).toBe(want));

  it("the exported Playwright script resolves them the same way", () => {
    const code = flowToPlaywright({ $schema: "", id: "f", name: "t", version: 1, meta: { allowedOrigins: [] }, variables: {}, dataset: { columns: ["due"] },
      steps: [{ id: "a", type: "forEachRow" }, { id: "b", type: "end" }] } as never);
    expect(code).toContain("vars[MAPPING[col] ?? col] = srDates(String(value));");
    const helper = code.slice(code.indexOf("const MONTHS"), code.indexOf("\n}\n", code.indexOf("function srDates")) + 3);
    const js = transformSync(helper, { loader: "ts" }).code;
    const srDates = new Function(`${js}; return srDates;`)() as (v: string) => string;
    expect(srDates("{{today+7d|YYYY-MM-DD}}")).toBe(resolveDates("{{today+7d|YYYY-MM-DD}}"));
    expect(srDates("{{customer}} · 1500000")).toBe("{{customer}} · 1500000");
  });
});

describe("CSV and JSON datasets", () => {
  it("parses quotes, commas, CRLF and BOM", () => {
    const r = parseCsv('﻿subscriptionId,memo\r\n100231,"Hello, ""PT"""\r\n100232,\r\n');
    expect(r).toEqual({ columns: ["subscriptionId", "memo"], rows: [{ subscriptionId: "100231", memo: 'Hello, "PT"' }, { subscriptionId: "100232", memo: "" }] });
  });
  it.each([
    ["", "CSV: no header row"],
    ["a,a\n1,2", "CSV: duplicate column names in header"],
    ["a,b\n1", "CSV: row 2 has 1 fields, header has 2"],
    ['a\n"x', "CSV: unterminated quoted field"],
  ])("rejects %j", (text, msg) => expect(() => parseCsv(text)).toThrow(msg));
  it("serialises with quoting", () => expect(toCsv(["a", "b"], [{ a: "x,y", b: undefined }])).toBe('a,b\r\n"x,y",\r\n'));
  it("reads JSON arrays", () => {
    expect(parseJsonRows('[{"id":1,"ok":true},{"id":2,"memo":null}]')).toEqual({ columns: ["id", "ok", "memo"], rows: [{ id: "1", ok: "true" }, { id: "2", memo: "" }] });
    expect(() => parseJsonRows('{"a":1}')).toThrow("expected a non-empty array");
  });
});

describe("program structure", () => {
  const s = (type: string, extra = {}) => ({ id: `${type}${Math.random()}`, type, ...extra }) as never;
  it("matches nested blocks", () => {
    const p = buildProgram([s("forEachRow"), s("if"), s("else"), s("end"), s("repeat"), s("end"), s("end")]);
    expect(p.blockAt.get(0)!.end).toBe(6);
    expect(p.blockAt.get(1)!.else).toBe(2);
    expect(p.blockAt.get(4)!.end).toBe(5);
  });
  it.each([
    [[s("if")], /never closed/],
    [[s("else")], /without a matching "if"/],
    [[s("forEachRow"), s("end"), s("forEachRow"), s("end")], /only one forEachRow/],
  ])("rejects bad structure %#", (steps, msg) => expect(() => buildProgram(steps)).toThrow(msg));
  it("is a StructureError", () => expect(() => buildProgram([s("end")])).toThrow(StructureError));
});
