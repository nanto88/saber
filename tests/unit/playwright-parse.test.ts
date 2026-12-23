// Node environment (esbuild cannot run under jsdom): the generated spec must be valid TypeScript.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { transform } from "esbuild";
import { flowToPlaywright } from "../../src/flow/playwright";
import type { Flow } from "../../src/flow/types";

describe("Playwright export parses", () => {
  it("every step type renders to TypeScript that esbuild accepts", async () => {
    const T = { active: 0, rejected: [], candidates: [{ strategy: "testid", value: "x", baseScore: 100, score: 100, verdicts: [], matchCount: 1 }] };
    const steps = [
      { id: "a", type: "navigate", url: "{{origin}}/x?q={{v}}" },
      { id: "b", type: "click", target: T }, { id: "c", type: "dblclick", target: T }, { id: "d", type: "hover", target: T },
      { id: "e", type: "scroll", target: T }, { id: "f", type: "check", target: T, checked: true },
      { id: "g", type: "fill", target: T, value: "`back${tick}`" }, { id: "h", type: "type", target: T, value: "abc" },
      { id: "i", type: "press", key: "Enter" }, { id: "j", type: "selectOption", target: T, option: "Opt (1)", typed: "op" },
      { id: "k", type: "setDate", target: T, value: "{{endOfMonth+1m|DD/MM/YYYY}}" }, { id: "l", type: "wait", ms: 10 },
      { id: "l2", type: "waitForPage", urlIncludes: "v={{v}}" }, { id: "l3", type: "waitForPage" },
      { id: "m", type: "waitFor", target: T, state: "visible" }, { id: "n", type: "waitForNetwork" },
      { id: "o", type: "assert", kind: "text", target: T, expected: "/^ok$/i" }, { id: "p", type: "assert", kind: "count", target: T, expected: "2" },
      { id: "q", type: "extract", variable: "v", from: "attr:href", target: T }, { id: "r", type: "setVar", variable: "w", value: "{{v}}" },
      { id: "s", type: "prompt", variable: "pw", message: "Password?", sensitive: true }, { id: "t", type: "checkpoint", message: "Go?" },
      { id: "u", type: "if", condition: { kind: "exists", target: T } }, { id: "u2", type: "else" }, { id: "u3", type: "end" },
      { id: "v1", type: "repeat", times: 2 }, { id: "v2", type: "end" },
      { id: "w", type: "upload", target: T, fileName: "contract.pdf" },
    ];
    const flow = { $schema: "smart-recorder/flow/v1", id: "all", name: "All steps", version: 1, meta: { allowedOrigins: ["http://localhost:*"] }, variables: { v: { type: "string", default: "1" } }, steps } as unknown as Flow;
    const code = flowToPlaywright(flow);
    await expect(transform(code, { loader: "ts" })).resolves.toBeTruthy();
    expect(code).toContain("page.waitForURL(");
    expect(code).toContain('page.waitForLoadState("networkidle")');
    expect(readFileSync("package.json", "utf8")).toContain("@playwright/test");
  });
});
