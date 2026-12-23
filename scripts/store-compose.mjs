// Chrome Web Store screenshots, step 2: lays raw scenes from scripts/store-shots.mjs out as 1280x800 PNGs.
// Usage: node scripts/store-compose.mjs <raw-dir> store/screenshots
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs"; import { join } from "node:path";
const [IN, OUT] = process.argv.slice(2);
const urls = JSON.parse(readFileSync(join(IN, "urls.json"), "utf8"));
const img = (f) => `data:image/png;base64,${readFileSync(join(IN, f)).toString("base64")}`;
const scenes = [
  ["01-record", "s1", "Record once. Replay reliably.", "Press Record, use your web app, press Stop. Every click and field becomes an editable step.", "localhost/invoices/new"],
  ["02-selectors", "s2", "Selectors that survive.", "Each step keeps ranked selectors with a stability score. Random IDs are refused. Switch with one click.", "localhost/invoices/new"],
  ["03-dataset", "s3", "One flow. Many rows.", "Load CSV or JSON, map columns to variables, and use dates such as {{today+7d}}.", "localhost/invoices/new"],
  ["04-checkpoint", "s4", "You stay in control.", "A checkpoint asks before Create, Submit or Delete, once for the whole batch.", "localhost/invoices/new"],
  ["05-results", "s5", "Every row, accounted for.", "See each row's status and the values it used, then export a results CSV.", "localhost/invoices/INV-0003"],
];
const css = `*{box-sizing:border-box;margin:0} body{width:1280px;height:800px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:linear-gradient(135deg,#17203a 0%,#243068 100%);position:relative}
.h{position:absolute;left:24px;top:30px;width:732px;color:#fff} .h h1{font-size:34px;letter-spacing:-.5px;line-height:1.15} .h p{margin-top:10px;font-size:17px;line-height:1.45;color:#c9d1ea}
.win{position:absolute;border-radius:12px;overflow:hidden;background:#fff;box-shadow:0 18px 50px rgba(0,0,0,.35)}
.bar{height:30px;background:#e9ecf1;display:flex;align-items:center;gap:7px;padding:0 12px;font:12px ui-monospace,Menlo,monospace;color:#5b6270} .bar i{width:10px;height:10px;border-radius:50%;background:#c8ccd4;display:block} .bar span{margin-left:10px;background:#fff;border-radius:6px;padding:3px 10px;flex:1}
.app{left:24px;top:150px;width:732px;height:650px;border-bottom-left-radius:0;border-bottom-right-radius:0} .panel{left:776px;top:20px;width:480px;height:780px;border-bottom-left-radius:0;border-bottom-right-radius:0}
.ptitle{height:20px;background:#e9ecf1;font:11px -apple-system,sans-serif;color:#5b6270;display:flex;align-items:center;padding-left:10px}
.win img{display:block}`;
const b = await chromium.launch({ channel: "chromium" });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
for (const [name, s, h1, sub] of scenes) {
  const url = urls[s];
  await p.setContent(`<style>${css}</style><div class="h"><h1>${h1}</h1><p>${sub}</p></div>
  <div class="win app"><div class="bar"><i></i><i></i><i></i><span>${url}</span></div><img src="${img(`${s}-app.png`)}" width="732" height="620"></div>
  <div class="win panel"><div class="ptitle">Saber · side panel</div><img src="${img(`${s}-panel.png`)}" width="480" height="760"></div>`);
  await p.waitForTimeout(200); await p.screenshot({ path: join(OUT, `saber-${name}.png`) });
}
await p.setContent(`<style>${css}</style><div class="h" style="width:1232px"><h1>See the whole flow on a canvas.</h1><p>Drag steps and groups, stack saved flows, and edit values in the inspector. Every edit can be undone.</p></div>
  <div class="win app" style="width:1232px"><div class="bar"><i></i><i></i><i></i><span>Saber canvas</span></div><img src="${img("s6-canvas.png")}" width="1232" height="620"></div>`);
await p.waitForTimeout(200); await p.screenshot({ path: join(OUT, "saber-06-canvas.png") });
await b.close();
