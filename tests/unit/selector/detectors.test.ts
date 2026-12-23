// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { detect } from "../../../src/selector";

const codes = (value: string, kind: "machine" | "human" = "machine", attr?: string, el?: Element) =>
  detect({ value, kind, attr, el }).map((v) => `${v.level}:${v.code}`);

describe("H1 random ids (real values seen in the Phase 0 spike)", () => {
  it.each(["Qpl", "oqh", "fqm", "Sdv", "odB", "tbP", "Jdh", "ZUN", "mYz", "kWb", "aam", "tuv", "Kgb"])(
    "rejects bare token %s",
    (v) => expect(codes(v)).toEqual(["reject:random:short-token"]),
  );
  it.each(["checkbox-drlg", "checkbox-RIgX", "checkbox-DfmY", "popover-id-zXz-trigger", "datepicker-id-abc", "modal-zNen", "tooltip-mhZA"])(
    "rejects Pixel useId %s",
    (v) => expect(codes(v)[0]).toBe("reject:random:pixel-useid"),
  );
  it.each(["JYE-input", "EkZ-control-label", "Qpl-list-item-0", "fCF-control-label"])("rejects Pixel control id %s", (v) =>
    expect(codes(v)[0]).toMatch(/^reject:(random:pixel-control|derived:control-id)$/),
  );
  it.each(["popper-portal-app-autocomplete-0-1-popover-autocomplete-content", "pixel-popper_qix-popover-autocomplete-content"])(
    "rejects Pixel wrapper %s",
    (v) => expect(codes(v)).toEqual(["reject:random:pattern"]),
  );
  it.each([":r1f:", "ember123", "el-id-1024-12", "mui-42", "radix-:r3:", "headlessui-menu-button-7", "react-select-3-input", "css-1k4pdkn", "jss42",
    "item-3f2a9c1b-77aa-4c1e-9f00-1234567890ab", "row-507f1f77bcf86cd799439011"])("rejects framework/generic %s", (v) =>
    expect(codes(v)[0]).toMatch(/^reject:/),
  );
  it("rejects hash-like segments", () => expect(codes("btn-a8f3k29x7")[0]).toBe("reject:random:hash-like"));
});

describe("no false positives on words", () => {
  it.each(["memo-input", "modal-body", "checkbox-auto", "tooltip-info", "scroll-area", "subId", "rowId", "submit", "Cancel", "order-tags-search", "css-grid"])(
    "keeps %s",
    (v) => expect(codes(v)).toEqual([]),
  );
  it("keeps every static semantic test-id of a typical form-heavy app (precision)", () => {
    const { testids } = JSON.parse(readFileSync("tests/fixtures/selector/semantic-testids.json", "utf8")) as { testids: string[] };
    expect(testids.length).toBeGreaterThan(40);
    const flagged = testids.map((t) => ({ t, v: codes(t, "machine", "data-testid") })).filter((x) => x.v.some((c) => c.startsWith("reject")));
    expect(flagged, `false rejects: ${JSON.stringify(flagged)}`).toEqual([]);
  });
});

describe("numbers: ordinal, data-bound, counter (H2–H4)", () => {
  it("ordinal suffix", () => expect(codes("order-create-shipping-information-section-mp-button-1")).toEqual(["warn:ordinal"]));
  it("3+ digit record id", () => expect(codes("company-item-123")).toEqual(["warn:data-bound"]));
  it("two adjacent numbers = counter", () => {
    expect(codes("app-autocomplete-0-2")).toEqual(["warn:counter"]);
    expect(codes("app-autocomplete-0-1-list-item-1")).toEqual(["warn:counter"]);
  });

  it("sibling diff: lockstep numbers across rows are rejected as a runtime counter (H2)", () => {
    document.body.innerHTML = ["0-2", "1-3", "2-4"].map((s) => `<input id="app-autocomplete-${s}">`).join("");
    const el = document.getElementById("app-autocomplete-1-3")!;
    expect(codes("app-autocomplete-1-3", "machine", "id", el)).toEqual(["reject:dynamic:counter"]);
  });
  it("sibling diff: contiguous index = ordinal, sparse ids = data-bound (H4)", () => {
    document.body.innerHTML =
      ["0", "1", "2"].map((i) => `<b data-testid="company-item-${i}"></b>`).join("") +
      ["11", "12", "21"].map((i) => `<i data-testid="order-tag-option-${i}"></i>`).join("");
    const ord = document.querySelector('[data-testid="company-item-1"]')!;
    const tag = document.querySelector('[data-testid="order-tag-option-11"]')!;
    expect(codes("company-item-1", "machine", "data-testid", ord)).toEqual(["warn:ordinal"]);
    expect(codes("order-tag-option-11", "machine", "data-testid", tag)).toEqual(["warn:data-bound"]);
  });
});

describe("human text", () => {
  it("flags record data in text", () => expect(codes("123123 - PT. Example Corp", "human")).toEqual(["warn:text:data-bound"]));
  it("treats id-shaped 'names' as ids", () => expect(codes("app-autocomplete-0-1-control-label", "human")[0]).toBe("reject:derived:control-id"));
  it("keeps short human words that are not ids", () => expect(codes("Add", "human")).toEqual([]));
});

describe("user and learned rules", () => {
  it("allow wins, deny rejects, learned rejects", () => {
    expect(detect({ value: "Qpl", kind: "machine", rules: { allow: [/^Qpl$/] } })[0].code).toBe("user:allow");
    expect(detect({ value: "invoice-form", kind: "machine", rules: { deny: [/^invoice-/] } })[0].code).toBe("user:deny");
    expect(detect({ value: "invoice-form", kind: "machine", rules: { learnedDynamic: ["invoice-form"] } })[0].code).toBe("learned:dynamic");
  });
  it("every verdict has a message for the Why? panel", () => {
    for (const v of ["Qpl", "checkbox-drlg", "company-item-123", "app-autocomplete-0-2"])
      for (const verdict of detect({ value: v, kind: "machine" })) expect(verdict.message.length).toBeGreaterThan(10);
  });
});
