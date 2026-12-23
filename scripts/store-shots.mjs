// Chrome Web Store screenshots, step 1: records and runs a flow with the real extension on an invented demo
// page (no real data) and saves raw scenes. Usage: node scripts/build.mjs && node scripts/store-shots.mjs "$PWD/dist" <raw-dir>
// Step 2: node scripts/store-compose.mjs <raw-dir> store/screenshots  (1280x800 PNGs).
import { chromium } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
const [DIST, OUT] = process.argv.slice(2);
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Invoices · Demo</title><style>
*{box-sizing:border-box} body{margin:0;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1b1f27;background:#f4f5f7}
header{background:#1b2440;color:#fff;padding:14px 28px;display:flex;gap:28px;align-items:center} header b{font-size:17px} header span{opacity:.7}
main{max-width:640px;margin:32px auto;background:#fff;border:1px solid #e2e5ea;border-radius:12px;padding:28px 32px}
h1{font-size:22px;margin:0 0 4px} p.sub{margin:0 0 22px;color:#5b6270}
label{display:block;font-weight:600;margin:16px 0 6px} input,select,textarea{width:100%;padding:10px 12px;border:1px solid #cfd4dc;border-radius:8px;font:inherit;background:#fff}
.row{display:grid;grid-template-columns:1fr 1fr;gap:16px} .actions{margin-top:24px;display:flex;gap:12px;justify-content:flex-end}
button{padding:10px 18px;border-radius:8px;border:1px solid #cfd4dc;background:#fff;font:inherit;cursor:pointer} button.primary{background:#3355d6;border-color:#3355d6;color:#fff;font-weight:600}
.ok{padding:18px;border-radius:10px;background:#e7f5ec;color:#1e7a45;font-weight:600}
</style></head><body><header><b>Invoices</b><span>Dashboard</span><span>Customers</span><span>Reports</span></header><main id="app"></main>
<script>
let n = Number(sessionStorage.n || 0);
function form(){ document.getElementById("app").innerHTML = \`<h1>Create invoice</h1><p class="sub">Bill a customer for a one-off service.</p>
<label for="customer">Customer</label><select id="customer" data-testid="customer-select"><option value="">Select customer</option><option>Customer A</option><option>Customer B</option><option>Customer C</option></select>
<div class="row"><div><label for="amount">Amount (IDR)</label><input id="amount" data-testid="amount-input" placeholder="0"></div>
<div><label for="due">Due date</label><input id="due" data-testid="due-date-input" placeholder="Select date"></div></div>
<label for="memo">Memo</label><textarea id="memo" data-testid="memo-input" rows="2" placeholder="Optional"></textarea>
<div class="actions"><button type="button">Cancel</button><button type="button" class="primary" id="create">Create invoice</button></div>\`;
document.getElementById("create").onclick = () => { n += 1; sessionStorage.n = n; history.pushState({}, "", "/invoices/INV-" + String(n).padStart(4, "0"));
  document.getElementById("app").innerHTML = '<h1>Invoice INV-' + String(n).padStart(4, "0") + '</h1><p class="sub">Created.</p><div class="ok">✓ Invoice created and sent to the customer.</div>'; }; }
form();
</script></body></html>`;
const srv = createServer((_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(PAGE); });
await new Promise((ok) => srv.once("error", () => srv.listen(0, "127.0.0.1", ok)).listen(3000, "127.0.0.1", ok));
const BASE = `http://localhost:${srv.address().port}`;
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "sr-shots-")), { channel: "chromium", headless: true, viewport: { width: 732, height: 620 }, deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
const app = await ctx.newPage(); await app.goto(`${BASE}/invoices/new`);
const [panel] = await Promise.all([ctx.waitForEvent("page", (p) => p.url().includes("sidepanel.html")), sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL("sidepanel.html"), type: "popup", width: 560, height: 700 }))]);
await panel.setViewportSize({ width: 560, height: 887 }); await panel.waitForLoadState(); await panel.waitForTimeout(1500);
console.log("target:", await panel.getByTestId("sr-target").innerText());
await panel.getByTestId("sr-record").click(); await panel.getByTestId("sr-recording").waitFor();
await app.bringToFront(); await app.waitForTimeout(500);
await app.getByLabel("Customer").focus(); await app.keyboard.type("c"); await app.waitForTimeout(300);
await app.getByLabel("Amount (IDR)").click(); await app.keyboard.type("1500000", { delay: 20 });
await app.getByLabel("Due date").click(); await app.keyboard.type("17 Dec 2026", { delay: 20 });
await app.getByLabel("Memo").click(); await app.keyboard.type("Monthly service", { delay: 20 });
await app.getByRole("button", { name: "Create invoice" }).click(); await app.waitForTimeout(800);
await panel.bringToFront(); await panel.getByTestId("sr-stop").click(); await panel.waitForTimeout(1200);
// a "keep?" question may appear after stop
for (const b of await panel.locator(".modal button.primary").all()) await b.click().catch(() => {});
const flows = await panel.evaluate(async () => (await chrome.storage.local.get("flows")).flows);
writeFileSync(join(OUT, "recorded.json"), JSON.stringify(flows, null, 2));
const f0 = Object.values(flows)[0];
const steps = f0.steps.map((s) => s.type === "selectOption" ? { ...s, option: "{{customer}}" } : s.type === "setDate" ? { ...s, value: "{{due}}" } : s.type === "fill" && s.value === "1500000" ? { ...s, value: "{{amount}}" } : s);
const flow = { ...f0, name: "Invoices", steps, variables: { customer: { type: "string", default: "Customer A" }, amount: { type: "string", default: "1500000" }, due: { type: "date", default: "{{today+7d}}" } } };
console.log("save:", JSON.stringify(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), flow)));
console.log("steps:", steps.map((s) => s.type + ":" + (s.option ?? s.value ?? "")).join(" | "));
await panel.waitForTimeout(800);
const urls = {}; const shot = async (name) => { await panel.screenshot({ path: join(OUT, `${name}-panel.png`) }); await app.screenshot({ path: join(OUT, `${name}-app.png`) }); urls[name] = new URL(app.url()).host.replace("127.0.0.1", "localhost") + new URL(app.url()).pathname; writeFileSync(join(OUT, "urls.json"), JSON.stringify(urls)); };
// S1: steps list, app shows the filled form
await app.goto(`${BASE}/invoices/new`); await app.getByLabel("Customer").selectOption("Customer A"); await app.getByLabel("Amount (IDR)").fill("1500000"); await app.getByLabel("Due date").fill("17 Dec 2026"); await app.getByLabel("Memo").fill("Monthly service");
await panel.locator(".card").first().scrollIntoViewIfNeeded(); await panel.evaluate(() => window.scrollBy(0, 330)); await panel.waitForTimeout(300);
await shot("s1");
// S2: one step opened to its selector options
await panel.getByTestId("sr-expand").nth(2).click(); await panel.waitForTimeout(400);
await panel.getByTestId("sr-expand").nth(2).scrollIntoViewIfNeeded(); await panel.evaluate(() => window.scrollBy(0, 420)); await panel.waitForTimeout(300);
await shot("s2");
await panel.getByTestId("sr-expand").nth(2).click();
// S3: dataset
await panel.evaluate(() => window.scrollTo(0, 0)); await panel.getByTestId("sr-tab-data").click(); await panel.waitForTimeout(400);
const ta = panel.getByTestId("sr-dataset-paste"); await ta.fill("customer,amount,due\nCustomer A,1500000,{{today+7d}}\nCustomer B,2000000,{{today+14d}}\nCustomer C,3500000,{{today+30d}}"); await ta.blur(); await panel.waitForTimeout(500);
await panel.getByTestId("sr-dataset-file").scrollIntoViewIfNeeded(); await panel.evaluate(() => window.scrollBy(0, 420)); await panel.waitForTimeout(300);
await app.goto(`${BASE}/invoices/new`);
await shot("s3");
await panel.getByTestId("sr-wrap-rows").click(); await panel.waitForTimeout(800);
// S4: run, checkpoint for the whole batch
await panel.evaluate(() => window.scrollTo(0, 0)); await panel.getByTestId("sr-tab-steps").click(); await panel.waitForTimeout(300);
await app.bringToFront(); await panel.bringToFront();
await panel.getByTestId("sr-run").click();
const status = () => panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui?.run?.status);
for (let i = 0; i < 200 && (await status()) !== "checkpoint"; i++) await panel.waitForTimeout(150);
console.log("status:", await status()); await panel.waitForTimeout(500);
await shot("s4");
await panel.getByTestId("sr-checkpoint-continue").click();
for (let i = 0; i < 400; i++) { const st = await status(); if (["done", "stopped", "failed"].includes(st)) break; if (st === "checkpoint") await panel.getByTestId("sr-checkpoint-continue").click().catch(() => {}); await panel.waitForTimeout(150); }
const ui = await panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui?.run);
console.log("final:", ui?.status, ui?.error ?? "", JSON.stringify(ui?.results ?? []));
await panel.waitForTimeout(600);
await panel.getByTestId("sr-export-results").scrollIntoViewIfNeeded().catch(() => {}); await panel.evaluate(() => window.scrollBy(0, 260)); await panel.waitForTimeout(300);
await shot("s5");
// S6: canvas
const cv = await ctx.newPage(); await panel.getByTestId("sr-auto-group").click().catch(() => {}); await panel.waitForTimeout(800); await cv.goto(`chrome-extension://${id}/canvas.html?flow=${f0.id}`); await cv.waitForTimeout(1500);
await cv.setViewportSize({ width: 1232, height: 620 }); await cv.waitForTimeout(500);
for (let i = 0; i < 5; i++) { await cv.locator("#cv-zoom-in").click(); await cv.waitForTimeout(250); }
await cv.locator(".node", { hasText: "setDate" }).first().click().catch((e) => console.log("node click:", e.message.slice(0, 80))); await cv.waitForTimeout(500);
console.log("zoom:", await cv.locator("#cv-zoom-level").innerText());
await cv.screenshot({ path: join(OUT, "s6-canvas.png") });
await ctx.close(); srv.close();
