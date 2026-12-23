// Films the Saber promo: drives the REAL extension (dist/) on an invented car-listing site, streams the
// browser tab and the side panel into director.html, and records the stage straight into an H.264 MP4.
// Usage (from the repository root): npm run build && node promo/kit/film.mjs promo/saber-demo.mp4
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join, resolve } from "node:path";
import { startDemo } from "./demo-site.mjs";

const KIT = new URL(".", import.meta.url).pathname, BUILD = resolve(KIT, "../../dist");
// Film-only copy of dist/: the page-capture permission (<all_urls>) is granted up front, because headless Chrome
// cannot show the one-time prompt a real user answers when turning on step capture. dist/ itself is untouched.
const { cpSync, readFileSync: readF, writeFileSync: writeF } = await import("node:fs");
const DIST = mkdtempSync(join(tmpdir(), "saber-film-dist-")); cpSync(BUILD, DIST, { recursive: true });
const man = JSON.parse(readF(join(DIST, "manifest.json"), "utf8"));
man.host_permissions = [...new Set([...(man.host_permissions ?? []), "<all_urls>"])];
writeF(join(DIST, "manifest.json"), JSON.stringify(man, null, 2));
const OUT = resolve(process.argv[2] ?? join(KIT, "../saber-demo.mp4")), FPS = 30, TMP = OUT.replace(/\.mp4$/, ".part.mp4");
const demo = await startDemo(3000);
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "saber-film-")), {
  channel: "chromium", headless: true, viewport: { width: 1240, height: 836 }, deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--hide-scrollbars"],
});
const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent("serviceworker");
const extId = new URL(sw.url()).host;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
ctx.setDefaultTimeout(15000);
const T0 = Date.now(), scene = (name) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] ${name}`);
setTimeout(() => { console.error("FAIL: watchdog, film took over 6 minutes"); process.exit(2); }, 360000).unref();

// ---------- stage ----------
const stage = await ctx.newPage(); await stage.setViewportSize({ width: 1920, height: 1080 });
await stage.goto("file://" + join(KIT, "director.html")); await stage.waitForLoadState();
const D = (fn, ...a) => stage.evaluate(([f, a]) => window.D[f](...a), [fn, a]);

// ---------- sources: latest-frame-wins forwarding of a page's screencast into a stage slot ----------
const live = { main: null, side: null };
async function source(page, slot, maxWidth) {
  const cdp = await ctx.newCDPSession(page); let busy = false, pending = null;
  const push = async (data) => {
    if (busy) { pending = data; return; } busy = true;
    try { if (live[slot] === page) await D("frame", slot, data); } catch {}
    busy = false; if (pending) { const d = pending; pending = null; push(d); }
  };
  cdp.on("Page.screencastFrame", ({ data, sessionId }) => { cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {}); push(data); });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 88, maxWidth, maxHeight: 1672, everyNthFrame: 1 });
  return { show: async () => { live[slot] = page; await D("frame", slot, (await page.screenshot({ type: "jpeg", quality: 88 })).toString("base64")); } };
}

// ---------- recorder: stage screencast -> constant 30 fps -> ffmpeg ----------
const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
  "-vf", "scale=1920:1080:flags=lanczos:in_range=full:out_range=tv,format=yuv420p", "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-tune", "animation", "-movflags", "+faststart", TMP], { stdio: ["pipe", "inherit", "inherit"] });
ff.on("error", (e) => { console.error(`FAIL: cannot start ffmpeg (${e.code}) - install it, e.g. brew install ffmpeg`); process.exit(3); });
const rec = await ctx.newCDPSession(stage); let t0 = null, written = 0, last = null;
const emitUntil = (t) => { const due = Math.round((t - t0) * FPS); while (written < due && last) { ff.stdin.write(last); written++; } };
rec.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
  rec.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  const t = metadata.timestamp; if (t0 === null) t0 = t; emitUntil(t); last = Buffer.from(data, "base64");
});
const nowSec = () => Date.now() / 1000;

// ---------- pointer helpers (coordinates are CSS px of the source page = stage slot px) ----------
const slotOf = new Map();
async function point(loc, dy = 0) {
  const page = loc.page(); await loc.scrollIntoViewIfNeeded().catch(() => {});
  const b = await loc.boundingBox(); await D("cursor", slotOf.get(page), b.x + b.width / 2, b.y + b.height / 2 + dy); await wait(820); return b;
}
async function click(loc) { await point(loc); await D("click"); await loc.click(); await wait(250); }
async function type(loc, text, delay = 55) { await click(loc); await loc.page().keyboard.type(text, { delay }); await wait(250); }
const ring = async (loc, ms) => D("ring", slotOf.get(loc.page()), await loc.boundingBox(), ms);
const panelTop = (page, loc, pad = 120) => loc.evaluate((el, pad) => window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - pad, behavior: "smooth" }), pad);

// ---------- open the tab and the real side panel ----------
const app = await ctx.newPage(); await app.setViewportSize({ width: 1240, height: 836 }); await app.goto(`${demo.base}/listings/new`);
const [panel] = await Promise.all([ctx.waitForEvent("page", (p) => p.url().includes("sidepanel.html")),
  sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL("sidepanel.html"), type: "popup", width: 440, height: 836 }))]);
await panel.setViewportSize({ width: 440, height: 836 }); await panel.waitForLoadState(); await wait(1200);
slotOf.set(app, "main"); slotOf.set(panel, "side");
const appSrc = await source(app, "main", 1860), panelSrc = await source(panel, "side", 880);
await appSrc.show(); await panelSrc.show(); await D("url", `${demo.base}/listings/new`);
const status = () => panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui?.run?.status);
const until = async (ok, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ok()) return true; await wait(120); } return false; };

// ================= FILM =================
await rec.send("Page.startScreencast", { format: "jpeg", quality: 94, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
await wait(300);

scene("0. Title"); // 0. Title
await D("card", `<img class="logo" src="assets/saber.png" alt=""><h1 class="in" style="animation-delay:.35s">Saber</h1>
  <div class="acro"><span class="w" style="animation-delay:.9s"><b>S</b>m<b>A</b>rt</span><span class="w" style="animation-delay:1.15s"><b>B</b>rows<b>E</b>r</span><span class="w" style="animation-delay:1.4s"><b>R</b>ecorder</span></div>
  <p class="in" style="animation-delay:1.9s">Record a browser task once. Replay it reliably.</p>`);
await wait(5200);
scene("1. Problem"); // 1. Problem
await D("card", `<h2 class="in">Same form. <em>Fifty cars.</em> Every Monday.</h2><p class="in" style="animation-delay:.5s">Let Saber do the clicking. You keep the judgement.</p>`);
await wait(3000);
await D("card", ""); await D("win", true); await wait(900);

scene("2. Record"); // 2. Record
await D("caption", "Record", "Click <em>Record</em> and work the way you always do.");
await click(panel.getByTestId("sr-record")); await panel.getByTestId("sr-recording").waitFor();
await app.bringToFront(); await wait(300);
await point(app.getByLabel("Model")); await D("click"); await app.getByLabel("Model").focus(); await app.keyboard.type("C"); await wait(500);
await type(app.getByLabel("Year"), "2023");
await type(app.getByLabel("Price (USD)"), "18900");
await D("caption", "Record", "Every action becomes a readable step — <em>live</em>.");
await type(app.getByLabel("Description"), "One owner, full service history", 28);
await panel.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }));
await click(app.getByRole("button", { name: "Publish listing" })); await wait(900);
await D("url", app.url());
await panel.bringToFront(); await click(panel.getByTestId("sr-stop")); await wait(900);
// a "keep values?" question can appear after Stop; answer it until the Rename button shows
await until(async () => { for (const b of await panel.locator(".modal button.primary").all()) await b.click().catch(() => {});
  if (await panel.getByTestId("sr-recording").count()) await panel.getByTestId("sr-stop").click().catch(() => {});
  return (await panel.getByTestId("sr-rename-flow").count()) > 0; }, 20000);
await panel.getByTestId("sr-rename-flow").click(); // the name field opens behind a Rename button
await panel.getByTestId("sr-flow-name").fill("Publish a listing"); await panel.getByTestId("sr-flow-name").press("Enter"); await wait(500);
let flow = Object.values(await panel.evaluate(async () => (await chrome.storage.local.get("flows")).flows))[0];
console.log("recorded:", flow.steps.map((s) => s.type).join(" "));

scene("3. Selectors"); // 3. Selectors
await D("caption", "Selectors", "Each step keeps <em>ranked selectors</em>, scored for stability.");
await panelTop(panel, panel.getByTestId("sr-expand").nth(1), 90); await wait(900);
await click(panel.getByTestId("sr-expand").nth(1)); await wait(500);
const chips = panel.getByTestId("sr-chips").first();
await panelTop(panel, chips, 260); await wait(900);
const chb = await chips.boundingBox();
await D("zoom", "side", { x: 0, y: chb.y - 150, width: 440, height: chb.height + 260 }, 1.75); await wait(900);
await ring(chips, 2400); await wait(2700);
await panel.getByTestId("sr-expand").nth(1).click(); await D("zoom"); await D("hideCursor"); await wait(700);

scene("4. Redesign"); // 4. Redesign + self-heal
await D("caption", "Self-heal", "Overnight, the site ships a <em>redesign</em>. New ids, new classes.");
demo.redesign(); await app.goto(`${demo.base}/listings/new`); await D("url", app.url()); await wait(300);
await ring(app.locator(".pill"), 2000); await wait(2000);
await D("caption", "Self-heal", "Run it anyway. Saber <em>falls back</em> to the next-best selector.");
await panel.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })); await wait(400);
await click(panel.getByTestId("sr-run"));
await until(async () => ["done", "failed", "stopped"].includes(await status()), 40000);
await D("url", app.url()); await wait(500);
const healed = panel.getByText(/\(Test-id\) found nothing/).first();
await panelTop(panel, healed, 160); await wait(900);
const hb = await healed.boundingBox();
await D("zoom", "side", { x: 0, y: hb.y - 40, width: 440, height: 260 }, 1.7); await wait(700);
await D("caption", "Self-heal", "It passes — and tells you <em>exactly</em> which selector it used.");
await wait(2500);
const promote = panel.getByTestId("sr-promote");
await click(promote.first()); await wait(300);
const nPromote = await promote.count(); // the notes stay until the next run; promote every healed step once
for (let i = 1; i < nPromote; i++) { await promote.nth(i).click().catch(() => {}); await wait(200); }
console.log("promoted:", nPromote);
await D("caption", "Self-heal", "One click promotes the selector that worked.");
await wait(1300); await D("zoom"); await D("hideCursor"); await wait(600);

scene("5. Data"); // 5. Data: variables + dataset + checkpoint (variables set from the recorded values)
flow = Object.values(await panel.evaluate(async () => (await chrome.storage.local.get("flows")).flows))[0];
const VAR = { "2023": "year", "18900": "price", "One owner, full service history": "notes" };
const steps = [];
for (const s of flow.steps) {
  if (s.type === "selectOption") { steps.push({ ...s, option: "{{model}}" }); continue; }
  if (s.type === "fill" && VAR[s.value]) { steps.push({ ...s, value: `{{${VAR[s.value]}}}` }); continue; }
  if (s.type === "click") steps.push({ id: "cp-" + Date.now(), type: "checkpoint", message: "Check the listing before it goes live" });
  steps.push(s);
}
const variables = { model: { type: "string", default: "Comet 2" }, year: { type: "string", default: "2023" }, price: { type: "string", default: "18900" }, notes: { type: "string", default: "" } };
console.log("save:", JSON.stringify(await panel.evaluate((f) => chrome.runtime.sendMessage({ type: "flow:save", flow: f }), { ...flow, steps, variables })));
await wait(600);
await D("caption", "Data", "Swap the typed values for <em>variables</em>, paste a sheet of cars…");
await panel.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })); await wait(500);
await click(panel.getByTestId("sr-tab-data")); await wait(500);
const ta = panel.getByTestId("sr-dataset-paste");
await panelTop(panel, ta, 160); await wait(700);
await click(ta);
await ta.fill("model,year,price,notes\nComet 2,2023,18900,One owner\nAurora GT,2021,32500,Track pack\nNimbus EV,2024,41200,Long range");
await ta.blur(); await wait(900);
await D("caption", "Data", "…and run every step <em>once per row</em>.");
await click(panel.getByTestId("sr-wrap-rows")); await wait(900);
await panel.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })); await wait(400);
await click(panel.getByTestId("sr-tab-steps")); await wait(400);
await D("caption", "Evidence", "Turn on <em>chronophotograph</em> capture: every step, one image.");
await panel.getByTestId("sr-capture").selectOption("chrono"); await wait(1000);
await panel.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })); await wait(400);
await click(panel.getByTestId("sr-run"));
await until(async () => (await status()) === "checkpoint", 40000);
await D("caption", "Checkpoint", "Before anything goes live, Saber <em>pauses for you</em>.");
const cp = panel.getByTestId("sr-checkpoint");
await panelTop(panel, cp, 140).catch(() => {}); await wait(800);
const cb = await cp.boundingBox().catch(() => null);
if (cb) await D("zoom", "side", { x: 0, y: cb.y - 20, width: 440, height: cb.height + 40 }, 1.6);
await wait(2000);
await click(panel.getByTestId("sr-checkpoint-continue")); await D("zoom");
await D("caption", "Data", "One check for the whole batch. Three cars published.");
await until(async () => { const st = await status(); if (st === "checkpoint") await panel.getByTestId("sr-checkpoint-continue").click().catch(() => {}); return ["done", "failed", "stopped"].includes(st); }, 60000);
await D("url", app.url()); await wait(1200);

scene("5b. Evidence"); // the real exported chronophotograph of the batch
await panel.evaluate(() => { const make = URL.createObjectURL; window.__blobs = [];
  URL.createObjectURL = (b) => { if (b instanceof Blob && b.type === "image/png") window.__blobs.push(b); return make.call(URL, b); }; });
const dl = panel.getByTestId("sr-download-chrono");
if (!(await until(async () => (await dl.count()) > 0, 8000))) {
  const t = await panel.locator("body").innerText(); await panel.screenshot({ path: "/private/tmp/claude-501/s/045489379449/scratchpad/chrono-fail.png", fullPage: true });
  console.log("CAPTURE LINES:", t.split("\n").filter((l) => /captur|chrono|evidence|image/i.test(l)).join(" | "));
  console.log("RUN:", JSON.stringify(await panel.evaluate(async () => { const r = (await chrome.storage.session.get("ui")).ui?.run; return r && { status: r.status, captures: r.captures, error: r.error }; })));
  throw new Error("no 'Download chronophotograph' button after the run");
}
await panelTop(panel, dl, 260); await wait(700);
await D("caption", "Evidence", "One click exports the whole run as a <em>chronophotograph</em>.");
await click(dl);
const gotPng = await until(() => panel.evaluate(() => window.__blobs.length > 0), 30000);
if (!gotPng) throw new Error("the chronophotograph was not produced (no PNG blob after 30 s)");
const png = Buffer.from(await panel.evaluate(async () => { const b = window.__blobs.at(-1); const u = new Uint8Array(await b.arrayBuffer()); let s = ""; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); }), "base64");
const { writeFileSync } = await import("node:fs");
writeFileSync(join(KIT, "assets/_chrono.png"), png); writeFileSync(OUT.replace(/\.mp4$/, "-chronophotograph.png"), png);
console.log("chronophotograph:", png.length, "bytes");
await wait(900); await D("hideCursor"); await D("win", false);
await D("photo", "assets/_chrono.png?" + Date.now(), "publish-a-listing-chronophotograph.png", "3 rows · every step", 3600);
await D("caption", "Evidence", "Proof for a reviewer: <em>every step of every row</em>, timed, in one .png.");
await wait(5200);
await D("photoZoom", 0.66, 0.95, 2.8); // the last tile: "finished 19/19", the published listing
await wait(2800);
// the "Saved to <temp path>" note shows the filming machine's temp folder: close it while the viewer covers the window
await until(async () => (await panel.getByTestId("sr-saved-close").count()) > 0, 5000);
await panel.getByTestId("sr-saved-close").click().catch(() => {});
await D("photo", null); await wait(500); await D("win", true); await wait(700);

scene("6. Logs"); // 6. Logs
await panel.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })); await wait(400);
await D("caption", "Logs", "Every run is logged: steps, <em>network calls</em>, heals and errors.");
await click(panel.getByRole("tab", { name: /^Logs/ }).or(panel.getByText(/^Logs \(/)).first()); await wait(800);
const firstRun = panel.locator("[data-testid=sr-log-detail], .log-run, details").first();
if (await firstRun.count()) { await click(firstRun).catch(() => {}); }
await D("zoom", "side", { x: 0, y: 200, width: 440, height: 360 }, 1.6);
await wait(2500); await D("zoom"); await D("hideCursor"); await wait(500);

scene("7. Canvas"); // 7. Canvas
await D("caption", "Canvas", "See the whole flow on a <em>canvas</em>. Group, reorder, reuse.");
await panel.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" })); await wait(300);
await panel.getByTestId("sr-tab-steps").click().catch(() => {}); await wait(300);
await click(panel.getByTestId("sr-auto-group")).catch(() => {}); await wait(700);
const cv = await ctx.newPage(); await cv.setViewportSize({ width: 1680, height: 836 });
await cv.goto(`chrome-extension://${extId}/canvas.html?flow=${flow.id}`); await wait(1200);
slotOf.set(cv, "main"); const cvSrc = await source(cv, "main", 1680 * 2);
await D("win", true, true); await cvSrc.show(); await D("url", "Saber · Flow canvas");
await wait(1200);
const nodes = await cv.locator(".node").evaluateAll((ns) => ns.map((n) => n.getBoundingClientRect()).filter((r) => r.width && r.right > 0 && r.left < innerWidth)
  .reduce((a, r) => ({ x: Math.min(a.x, r.left), y: Math.min(a.y, r.top), r: Math.max(a.r, r.right), b: Math.max(a.b, r.bottom) }), { x: 1e9, y: 1e9, r: -1e9, b: -1e9 }));
console.log("canvas nodes box:", JSON.stringify(nodes));
if (nodes.r > nodes.x) { // camera glides along the row of steps
  const w = (nodes.r - nodes.x) / 2.2, box = (x) => ({ x, y: nodes.y - 40, width: w, height: nodes.b - nodes.y + 80 });
  await D("zoom", "main", box(nodes.x - 40), 2.3); await wait(1700);
  await stage.evaluate(() => { document.getElementById("cam").style.transition = "transform 3.2s cubic-bezier(.45,0,.55,1)"; });
  await D("zoom", "main", box(nodes.r - w + 40), 2.3); await wait(2900);
  await stage.evaluate(() => { document.getElementById("cam").style.transition = ""; });
}
await D("zoom"); await D("hideCursor"); await wait(900);

scene("8. Privacy"); // 8. Privacy + end
await D("caption", null); await D("win", false); await wait(500);
await D("card", `<h2 class="in">Your data <em>stays in your browser.</em></h2>
  <div class="chips"><span class="chip" style="animation-delay:.4s"><b>✓</b>No account</span><span class="chip" style="animation-delay:.6s"><b>✓</b>No Saber servers</span><span class="chip" style="animation-delay:.8s"><b>✓</b>Secrets stay masked</span><span class="chip" style="animation-delay:1s"><b>✓</b>Export flows as JSON</span></div>`);
await wait(3500);
await D("card", `<img class="logo" src="assets/saber.png" alt=""><h1 class="in" style="animation-delay:.3s">Saber</h1>
  <p class="in" style="animation-delay:.6s">Record once. Replay reliably. Free for Chrome.</p>
  <div class="in" style="animation-delay:1s"><span class="url">saber.kantongstudio.com</span></div>`);
await wait(4600);

// ---------- wrap up ----------
await rec.send("Page.stopScreencast"); emitUntil(nowSec()); // hold the last frame up to now
ff.stdin.end(); const code = await new Promise((r) => ff.on("close", r));
if (code !== 0) throw new Error(`ffmpeg exited with ${code}; ${OUT} left unchanged`);
(await import("node:fs")).renameSync(TMP, OUT);
console.log(`OK: ${OUT} (${(written / FPS).toFixed(1)} s, ${written} frames)`);
await ctx.close(); demo.close();
