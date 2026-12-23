// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { operationNames, safeUrl } from "../../src/shared/graphql";
import { maskText, maskValue } from "../../src/shared/sanitize";
import { describeElement, retarget } from "../../src/shared/describe";

describe("operationNames", () => {
  it("reads a single Apollo request", () => {
    expect(operationNames(JSON.stringify({ operationName: "Apps", query: "q" }))).toEqual(["Apps"]);
  });
  it("reads batched requests", () => {
    const body = JSON.stringify([{ operationName: "Apps" }, { operationName: "Salespersons" }]);
    expect(operationNames(body)).toEqual(["Apps", "Salespersons"]);
  });
  it("reads apollo-upload-client multipart bodies", () => {
    const fd = new FormData();
    fd.set("operations", JSON.stringify({ operationName: "CreateOrder" }));
    expect(operationNames(fd)).toEqual(["CreateOrder"]);
  });
  it("returns [] for non-GraphQL or broken bodies", () => {
    expect(operationNames("a=1&b=2")).toEqual([]);
    expect(operationNames("{broken")).toEqual([]);
    expect(operationNames(undefined)).toEqual([]);
    expect(operationNames(JSON.stringify({ query: "q" }))).toEqual([]);
  });
});

describe("safeUrl", () => {
  it("drops the query string", () => {
    expect(safeUrl("/graphql?id=123", "http://localhost:8082/billing/")).toBe("http://localhost:8082/graphql");
  });
  it("labels invalid URLs", () => {
    expect(safeUrl("http://[bad", "not a base")).toBe("<invalid-url>");
  });
});

describe("PII masking", () => {
  // All values below are invented test data.
  it.each([
    ["contact user@example.test now", "contact <email> now"],
    ["NIK 3201011234567890", "NIK <number>"],
    ["card 4111 1111 1111 1111", "card <number>"],
    ["call 081234567890", "call <phone>"],
    ["call +6281234567890", "call <phone>"],
    ["npwp 01.234.567.8-901.000", "npwp <npwp>"],
  ])("masks %s", (input, expected) => {
    expect(maskText(input)).toBe(expected);
  });
  it("keeps ordinary values", () => {
    expect(maskText("Created by Smart Recorder, qty 12, Rp 4.681.081,08")).toBe(
      "Created by Smart Recorder, qty 12, Rp 4.681.081,08",
    );
  });
  it("never keeps password or hidden values", () => {
    expect(maskValue("hunter2", "password")).toBe("<redacted:password>");
    expect(maskValue("x", "hidden")).toBe("<redacted:hidden>");
  });
});

describe("describeElement / retarget", () => {
  it("retargets an icon click to its button and reads ancestors, dialog and portal", () => {
    document.body.innerHTML = `
      <div id="app"><div data-testid="form-section"><input data-testid="memo" placeholder="Memo" /></div></div>
      <div role="dialog" aria-label="Submit order?">
        <div data-testid="dialog-footer"><button id="checkbox-QxZb"><svg><path /></svg>Submit</button></div>
      </div>`;
    const path = document.querySelector("path")!;
    const btn = retarget(path);
    expect(btn.tagName).toBe("BUTTON");
    const d = describeElement(btn);
    expect(d.dialog).toBe("Submit order?");
    expect(d.outsideAppRoot).toBe(true);
    expect(d.ancestorTestIds).toEqual(["dialog-footer"]);
    expect(d.id).toBe("checkbox-QxZb");

    const input = document.querySelector("input")!;
    const di = describeElement(retarget(input));
    expect(di.testid).toBe("memo");
    expect(di.outsideAppRoot).toBe(false);
    expect(di.ancestorTestIds).toEqual(["form-section"]);
  });
});
