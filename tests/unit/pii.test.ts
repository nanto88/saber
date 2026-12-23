// Regression for the Phase 5 finding: personal data in PAGE text (option labels, button names)
// must not be stored either. All values are invented.
import { describe, expect, it } from "vitest";
import { scrubPii, scrubTarget, stripSensitive } from "../../src/flow/io";
import { hasPii, stripPii } from "../../src/shared/sanitize";
import type { Flow } from "../../src/flow/types";

const C = (c: Record<string, unknown>) => ({ baseScore: 90, score: 90, verdicts: [], matchCount: 1, ...c });

describe("stripPii", () => {
  it.each([
    ["Budi Contoh budi.contoh@example.test", "Budi Contoh"],
    ["Sales A · 081234567890", "Sales A"],
    ["Card 4111 1111 1111 1111", "Card"],
    ["someone@example.test", ""],
    ["Jurnal Enterprise+", "Jurnal Enterprise+"],
  ])("%s → %s", (input, want) => expect(stripPii(input)).toBe(want));
  it("hasPii", () => {
    expect(hasPii("a@b.example.test")).toBe(true);
    expect(hasPii("123123 - PT. Example")).toBe(false);
  });
});

describe("scrubTarget", () => {
  it("drops candidates and rejected entries carrying personal data and keeps the active one stable", () => {
    const t = { active: 1, candidates: [C({ strategy: "text", value: "Budi budi@example.test" }), C({ strategy: "testid", value: "sales-option-1" })], rejected: [{ strategy: "id", value: "x", verdicts: [] }, { strategy: "role", role: "button", name: "budi@example.test", verdicts: [] }] } as never;
    const out = scrubTarget(t);
    expect(out.candidates.map((c) => c.value)).toEqual(["sales-option-1"]);
    expect(out.active).toBe(0);
    expect(out.rejected).toHaveLength(1);
  });
  it("masks instead of dropping when every candidate is dirty", () => {
    const out = scrubTarget({ active: 0, rejected: [], candidates: [C({ strategy: "text", value: "budi@example.test" })] } as never);
    expect(out.candidates[0].value).toBe("<email>");
  });
});

describe("storage safety net (stripSensitive → scrubPii)", () => {
  it("masks literal personal data in step text before anything is stored", () => {
    const flow = {
      $schema: "smart-recorder/flow/v1", id: "f", name: "f", version: 1, meta: { allowedOrigins: ["http://localhost:*"] }, variables: {},
      steps: [
        { id: "a", type: "selectOption", option: "Budi budi@example.test", target: { active: 0, rejected: [], candidates: [C({ strategy: "placeholder", value: "Select salesperson" })] } },
        { id: "b", type: "checkpoint", message: "Send to 081234567890?" },
        { id: "c", type: "fill", value: "{{memo}}", target: { active: 0, rejected: [], candidates: [C({ strategy: "testid", value: "memo-input" })] } },
      ],
    } as unknown as Flow;
    const out = JSON.stringify(stripSensitive(flow).flow);
    expect(out).not.toMatch(/@example\.test|081234567890/);
    expect(out).toContain("{{memo}}");
    expect(scrubPii(flow).steps[1]).toMatchObject({ message: "Send to <phone>?" });
  });
});
