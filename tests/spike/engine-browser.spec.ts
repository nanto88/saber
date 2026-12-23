// Runs the selector engine in real Chromium on the synthetic create-order fixtures (P1-13 budget, P1-2 cross-check).
// Needs only `npm run build`; no app server.
import { test, expect, type Page } from "@playwright/test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ENGINE = join(process.cwd(), "dist", "selector-engine.js");
const fixture = (n: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "forms", `create-order-${n}.html`), "utf8");

async function open(page: Page, name: string) {
  if (!existsSync(ENGINE)) throw new Error("dist/selector-engine.js missing: run `npm run build`");
  await page.setContent(fixture(name));
  await page.addScriptTag({ path: ENGINE });
}

const CONTROLS = "button, input:not([type=hidden]), textarea, [role=dropdownitem]";

test("P1-13: candidate generation under 15 ms per element in Chromium", async ({ page }) => {
  await open(page, "initial");
  const r = await page.evaluate((sel) => {
    const S = (window as any).SmartSelector;
    const els = Array.from(document.querySelectorAll(sel)).filter((e: any) => e.checkVisibility()).slice(0, 40);
    S.generateTarget(els[0]);
    const t0 = performance.now();
    for (const el of els) S.generateTarget(el);
    return { n: els.length, avg: (performance.now() - t0) / els.length, nodes: document.querySelectorAll("*").length };
  }, CONTROLS);
  console.log(`chromium: ${r.n} elements, avg ${r.avg.toFixed(2)} ms on ${r.nodes} nodes`);
  expect(r.n).toBeGreaterThan(20);
  expect(r.avg).toBeLessThan(15);
});

for (const name of ["initial", "dropdown-open", "submit-dialog"]) {
  test(`P1-2: role+name candidates agree with Playwright getByRole (${name})`, async ({ page }) => {
    await open(page, name);
    const roles = await page.evaluate((sel) => {
      const S = (window as any).SmartSelector;
      const els = Array.from(document.querySelectorAll(sel)).filter((e: any) => e.checkVisibility());
      return els.flatMap((el, idx) => {
        el.setAttribute("data-sr-idx", String(idx));
        const c = S.generateTarget(el).candidates.find((x: any) => x.strategy === "role" && !x.scope && x.nth === undefined);
        return c ? [{ idx, role: c.role, name: c.name, active: S.describeLocator(S.generateTarget(el).candidates[0]) }] : [];
      });
    }, CONTROLS);
    expect(roles.length).toBeGreaterThan(5);
    const mismatches: string[] = [];
    for (const r of roles) {
      const loc = page.getByRole(r.role, { name: r.name, exact: true });
      const count = await loc.count();
      const idx = count === 1 ? await loc.getAttribute("data-sr-idx") : null;
      if (count !== 1 || idx !== String(r.idx)) mismatches.push(`${r.role} "${r.name}": playwright count=${count} idx=${idx} want ${r.idx}`);
    }
    console.log(`${name}: ${roles.length} unique role+name candidates checked, ${mismatches.length} mismatches`);
    expect(mismatches).toEqual([]);
  });
}
