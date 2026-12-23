// @vitest-environment jsdom
// Fixture matrix on synthetic create-order pages in a Pixel-style component library (random useId ids,
// wrapper test-ids, ordinal test-ids, portal lists, modal dialog), plus small DOMs for scope, resolver,
// serialisation and accessible-name rules.
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import {
  accessibleName,
  describeLocator,
  explain,
  generateTarget,
  resolveTarget,
  roleOf,
  SpecError,
  specFromJSON,
  specToJSON,
  type Candidate,
  type TargetSpec,
} from "../../../src/selector";

const load = (n: string) =>
  new JSDOM(readFileSync(`tests/fixtures/forms/create-order-${n}.html`, "utf8")).window.document;

let initial: Document, dropdown: Document, dialog: Document;
beforeAll(() => {
  initial = load("initial");
  dropdown = load("dropdown-open");
  dialog = load("submit-dialog");
});

const active = (s: TargetSpec): Candidate => s.candidates[s.active];
const rejectedValues = (s: TargetSpec) => s.rejected.map((r) => r.value ?? r.name);
const byText = (doc: Document, sel: string, text: string) =>
  Array.from(doc.querySelectorAll(sel)).find((e) => e.textContent?.trim() === text && !e.closest("[style*='display: none']"))!;

describe("fixture matrix: create-order (Pixel-style DOM)", () => {
  it("H1 duration input: semantic test-id wins; random id and id-derived aria name rejected", () => {
    const el = initial.querySelector("[data-testid=duration-input]")!;
    const s = generateTarget(el);
    expect(describeLocator(active(s))).toBe('testid="duration-input"');
    // Pixel ids are random per page load (e.g. "tuv"), so read them from the fixture.
    expect(el.id).toMatch(/^[A-Za-z]{3}$/);
    expect(rejectedValues(s)).toEqual(expect.arrayContaining([el.id, `${el.id}-control-label`]));
    expect(s.candidates.some((c) => c.strategy === "label" && c.value === "Duration")).toBe(true);
  });

  it("H1 checkbox: random checkbox-XXXX id rejected, wrapper test-id + inner role used", () => {
    const el = initial.querySelector("[data-testid=deliver-later-toggle] input[type=checkbox]")!;
    expect(el.id).toMatch(/^checkbox-[A-Za-z]{4}$/);
    const s = generateTarget(el);
    expect(describeLocator(active(s))).toBe('testid="deliver-later-toggle" >> role=checkbox');
    expect(rejectedValues(s)).toContain(el.id);
    expect(s.candidates.find((c) => c.strategy === "role")?.name).toBe("Deliver later");
  });

  it("H2/H3 Select product: placeholder wins over ordinal test-id and counter id", () => {
    const s = generateTarget(initial.querySelector('input[placeholder="Select product"]')!);
    expect(describeLocator(active(s))).toBe('placeholder="Select product"');
    const tid = s.candidates.find((c) => c.strategy === "testid")!;
    expect(tid.verdicts.map((v) => v.code)).toContain("ordinal");
    expect(tid.score).toBeLessThan(60);
    const id = s.candidates.find((c) => c.strategy === "id")!;
    expect(id.verdicts.map((v) => v.code)).toContain("counter");
    expect(rejectedValues(s)).toContain("product-autocomplete-0-1-control-label");
  });

  it("H3 page Submit: role + name beats ordinal test-id", () => {
    const s = generateTarget(byText(initial, "button", "Submit"));
    expect(describeLocator(active(s))).toBe('role=button[name="Submit"]');
    expect(s.candidates.find((c) => c.strategy === "testid")!.score).toBe(50);
  });

  it("H6/H1 portal option: role+name, ignores hidden lists, counter in id flagged", () => {
    const s = generateTarget(byText(dropdown, "[role=dropdownitem]", "Widget B"));
    // Pixel's role="dropdownitem" is invalid ARIA -> implicit role button (same as Playwright).
    expect(describeLocator(active(s))).toBe('role=button[name="Widget B"]');
    expect(active(s).matchCount).toBe(1); // other rows' lists are display:none
    expect(s.candidates.find((c) => c.strategy === "id")!.verdicts.map((v) => v.code)).toContain("counter");
  });

  it("H5 dialog Cancel: misleading test-id is down-ranked below role+name", () => {
    const s = generateTarget(dialog.querySelector("[data-testid=advanced-filter-cancel]")!);
    expect(describeLocator(active(s))).toBe('role=button[name="Cancel"]');
    const tid = s.candidates.find((c) => c.strategy === "testid")!;
    expect(tid.verdicts.map((v) => v.code)).toEqual(["testid:context-mismatch"]);
    expect(tid.score).toBeLessThan(active(s).score);
  });

  it("dialog Submit: unique role+name; ordinal test-id kept as fallback", () => {
    const s = generateTarget(dialog.querySelector("[data-testid=order-create-submit-confirmation-section-mp-button-1]")!);
    expect(describeLocator(active(s))).toBe('role=button[name="Submit & send receipt"]');
    expect(s.candidates.some((c) => c.strategy === "testid")).toBe(true);
  });

  it("memo / message / order date: wrapper test-id with inner textbox", () => {
    expect(describeLocator(active(generateTarget(dialog.querySelector("[data-testid=memo-input] textarea")!)))).toBe('testid="memo-input" >> role=textbox');
    expect(describeLocator(active(generateTarget(initial.querySelector("[data-testid=message-input] textarea")!)))).toBe('testid="message-input" >> role=textbox');
    const dateEl = initial.querySelector("[data-testid=order-date-input] input")!;
    const date = generateTarget(dateEl);
    expect(describeLocator(active(date))).toBe('testid="order-date-input" >> role=textbox');
    expect(dateEl.id).toMatch(/^[A-Za-z]{3}-input$/);
    expect(rejectedValues(date)).toEqual(expect.arrayContaining([dateEl.id, dateEl.getAttribute("aria-label")]));
  });

  it("every generated candidate resolves back to its element (round trip on all fixture controls)", () => {
    const failures: string[] = [];
    let checked = 0;
    for (const doc of [initial, dropdown, dialog]) {
      const controls = Array.from(doc.querySelectorAll("button, input:not([type=hidden]), textarea, [role=dropdownitem]")).filter(
        (e) => !e.closest("[style*='display: none']"),
      );
      for (const el of controls.slice(0, 60)) {
        const spec = generateTarget(el);
        for (let i = 0; i < spec.candidates.length; i++) {
          checked++;
          const r = resolveTarget({ ...spec, active: i }, doc);
          if (!r.ok || r.el !== el || r.usedCandidateIndex !== i) failures.push(`${describeLocator(spec.candidates[i])}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(300);
    expect(failures, failures.slice(0, 5).join("\n")).toEqual([]);
  });
});

describe("scope chains (P1-10) on synthetic DOM", () => {
  const html = `
    <main>
      <form aria-label="Invoice"><button>Submit</button><button>Cancel</button></form>
      <div role="dialog" aria-modal="true" aria-label="Submit order?">
        <button>Submit</button><button>Cancel</button>
      </div>
      <div role="dialog" aria-modal="false" id="pixel-popper_abc"><button>Submit</button></div>
      <ul data-testid="package-rows">
        <li data-testid="package-row-main"><input placeholder="Select apps"></li>
        <li data-testid="package-row-addon"><input placeholder="Select apps"></li>
      </ul>
    </main>`;
  const doc = () => new JSDOM(html).window.document;

  it("duplicate Submit is scoped to the modal dialog, never to a Pixel popper", () => {
    const d = doc();
    const btn = d.querySelectorAll("[aria-modal=true] button")[0];
    const s = generateTarget(btn, { isVisible: () => true });
    const role = s.candidates.find((c) => c.strategy === "role")!;
    expect(describeLocator(role)).toBe('role=dialog[name="Submit order?"] › role=button[name="Submit"]');
    expect(role.score).toBe(85);
    expect(JSON.stringify(s)).not.toContain("pixel-popper_abc");
  });

  it("form button is scoped to the named form", () => {
    const d = doc();
    const s = generateTarget(d.querySelector("form button")!, { isVisible: () => true });
    expect(describeLocator(active(s))).toBe('role=form[name="Invoice"] › role=button[name="Submit"]');
  });

  it("repeated placeholder is scoped to a semantic row test-id instead of nth", () => {
    const d = doc();
    const s = generateTarget(d.querySelectorAll("input")[1], { isVisible: () => true });
    const ph = s.candidates.find((c) => c.strategy === "placeholder")!;
    expect(describeLocator(ph)).toBe('testid="package-row-addon" › placeholder="Select apps"');
    expect(ph.nth).toBeUndefined();
  });

  it("falls back to nth when no anchor exists", () => {
    const d = new JSDOM(`<div><span><button>Go</button></span><span><button>Go</button></span></div>`).window.document;
    const s = generateTarget(d.querySelectorAll("button")[1], { isVisible: () => true });
    const role = s.candidates.find((c) => c.strategy === "role")!;
    expect(role.nth).toBe(1);
    expect(role.verdicts.map((v) => v.code)).toContain("not-unique");
  });
});

describe("resolver (P1-12)", () => {
  it("uses the active candidate; falls back with drift; reports none / ambiguous", () => {
    const d = new JSDOM(`<button data-testid="save-btn">Save</button><button>Other</button>`).window.document;
    const opts = { isVisible: () => true };
    const spec = generateTarget(d.querySelector("button")!, opts);
    let r = resolveTarget(spec, d, opts);
    expect(r.ok && r.usedCandidateIndex === spec.active && !r.drift).toBe(true);

    d.querySelector("button")!.removeAttribute("data-testid"); // developer renamed the test-id
    r = resolveTarget(spec, d, opts);
    expect(r.ok && r.drift).toBe(true);
    if (r.ok) expect(spec.candidates[r.usedCandidateIndex].strategy).toBe("role");

    d.body.innerHTML = "";
    r = resolveTarget(spec, d, opts);
    expect(r).toMatchObject({ ok: false, error: "none" });

    d.body.innerHTML = `<button>Save</button><button>Save</button>`;
    const onlyRole: TargetSpec = { active: 0, rejected: [], candidates: [{ strategy: "role", role: "button", name: "Save", baseScore: 90, score: 90, verdicts: [], matchCount: 1 }] };
    expect(resolveTarget(onlyRole, d, opts)).toMatchObject({ ok: false, error: "ambiguous" });
  });

  it("explain() lists the active candidate first and rejected values with reasons", () => {
    const lines = explain(generateTarget(initial.querySelector("[data-testid=duration-input]")!));
    expect(lines[0]).toMatch(/^\* 100 testid="duration-input"/);
    expect(lines.join("\n")).toContain("Pixel controlId pattern");
  });
});

describe("serialisation for JSON import/export (P1-1)", () => {
  it("round-trips a real spec unchanged", () => {
    const spec = generateTarget(byText(dropdown, "[role=dropdownitem]", "Widget B"));
    const json = JSON.parse(JSON.stringify(specToJSON(spec)));
    expect(specFromJSON(json)).toEqual(spec);
    expect(resolveTarget(specFromJSON(json), dropdown).ok).toBe(true);
  });
  it.each([
    [{ candidates: [] }, "target.candidates: must be a non-empty array"],
    [{ candidates: [{ strategy: "magic", value: "x" }] }, 'target.candidates[0].strategy: unknown strategy "magic"'],
    [{ candidates: [{ strategy: "role", role: "button" }] }, "target.candidates[0]: role strategy needs role and name"],
    [{ active: 3, candidates: [{ strategy: "id", value: "a" }] }, "target.active: must index candidates (0..0)"],
    [{ candidates: [{ strategy: "id", value: "a", nth: -1 }] }, "target.candidates[0].nth: must be a non-negative integer"],
  ])("rejects invalid import %#", (input, message) => {
    expect(() => specFromJSON(input)).toThrow(SpecError);
    expect(() => specFromJSON(input)).toThrow(message);
  });
});

describe("accessible role and name (P1-2, ADR-004)", () => {
  it("invalid role falls back to implicit; valid explicit role wins", () => {
    const d = new JSDOM(`<button role="dropdownitem">A</button><div role="button">B</div><a href="#">C</a><a>D</a>`).window.document;
    const [a, b, c, dd] = Array.from(d.body.children);
    expect([roleOf(a), roleOf(b), roleOf(c), roleOf(dd)]).toEqual(["button", "button", "link", null]);
  });
  it("name precedence: labelledby > aria-label > label > content > title > placeholder; aria-hidden skipped", () => {
    const d = new JSDOM(`
      <span id="l1">From labelledby</span>
      <input id="a" aria-labelledby="l1 missing" aria-label="x">
      <input id="b" aria-labelledby="missing" aria-label="From aria-label">
      <label for="c">From <span aria-hidden="true">*</span>label</label><input id="c" placeholder="p">
      <button title="t">From <svg aria-hidden="true"></svg>content</button>
      <input id="e" placeholder="From placeholder">`).window.document;
    expect(["a", "b", "c"].map((id) => accessibleName(d.getElementById(id)!))).toEqual(["From labelledby", "From aria-label", "From label"]);
    expect(accessibleName(d.querySelector("button")!)).toBe("From content");
    expect(accessibleName(d.getElementById("e")!)).toBe("From placeholder");
  });
});

describe("performance (P1-13)", () => {
  it("generates candidates for 30 create-order controls within budget (jsdom)", () => {
    const els = Array.from(initial.querySelectorAll("button, input:not([type=hidden]), textarea")).slice(0, 30);
    generateTarget(els[0]); // warm up
    const t0 = performance.now();
    for (const el of els) generateTarget(el);
    const avg = (performance.now() - t0) / els.length;
    console.log(`jsdom: ${els.length} elements, avg ${avg.toFixed(1)} ms, page ${initial.querySelectorAll("*").length} nodes`);
    // jsdom is several times slower than Chrome; the 15 ms browser budget is checked in tests/spike/engine-browser.spec.ts
    expect(avg).toBeLessThan(60);
  });
});
