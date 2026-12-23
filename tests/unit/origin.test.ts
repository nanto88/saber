import { describe, expect, it } from "vitest";
import { originMismatch, runOrigin, toOrigin } from "../../src/flow/io";
import type { Flow } from "../../src/flow/types";

const flow = (variables: Flow["variables"] = {}): Flow => ({ $schema: "smart-recorder/flow/v1", id: "f", name: "f", version: 1, meta: { allowedOrigins: ["https://a.example.test"] }, variables, steps: [] });

describe("site of a flow ({{origin}})", () => {
  it("toOrigin keeps scheme + host + port and drops the path; rejects other schemes", () => {
    expect(toOrigin("https://www.example.test/login?x=1")).toBe("https://www.example.test");
    expect(toOrigin(" http://localhost:8082/ ")).toBe("http://localhost:8082");
    expect(toOrigin("javascript:alert(1)")).toBeNull();
    expect(toOrigin("file:///etc/passwd")).toBeNull();
    expect(toOrigin("not a url")).toBeNull();
    expect(toOrigin("")).toBeNull();
  });

  it("runOrigin: the tab's site, unless the flow (or this run) fixes one", () => {
    expect(runOrigin(flow(), "https://tab.example.test")).toEqual({ origin: "https://tab.example.test", fixed: false });
    expect(runOrigin(flow({ origin: { type: "string", default: "https://a.example.test/x" } }), "https://tab.example.test")).toEqual({ origin: "https://a.example.test", fixed: true });
    expect(runOrigin(flow({ origin: { type: "string", default: "https://a.example.test" } }), "https://tab.example.test", { origin: "https://b.example.test" })).toEqual({ origin: "https://b.example.test", fixed: true });
    expect(runOrigin(flow({ origin: { type: "string", default: "ftp://x" } }), "https://tab.example.test").fixed).toBe(false);
  });

  it("the mismatch message names both sites and where to fix it", () => {
    const m = originMismatch(flow(), "https://tab.example.test");
    expect(m).toContain("set to run on https://a.example.test, but the open tab is https://tab.example.test");
    expect(m).toContain("Allow on this site too");
    expect(m).toContain("Variables & data → Site");
  });
});
