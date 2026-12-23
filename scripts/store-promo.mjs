// Chrome Web Store promo tiles: small 440x280 and marquee 1400x560, same look as the screenshots.
// Usage: node scripts/store-promo.mjs <raw-dir from scripts/store-shots.mjs> store/promo
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs"; import { join } from "node:path";
const [IN, OUT] = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });
const img = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;
const icon = img(new URL("../src/icons/saber-source.png", import.meta.url).pathname);
const base = `*{box-sizing:border-box;margin:0} body{overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#fff;background:linear-gradient(135deg,#17203a 0%,#243068 100%);position:relative}
.icon{border-radius:22%;box-shadow:0 10px 30px rgba(0,0,0,.35);display:block} h1{font-weight:800;letter-spacing:-1px} .tag{color:#c9d1ea}`;
const tiles = [
  ["saber-promo-small-440x280.png", 440, 280, `<style>${base}
    .wrap{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;text-align:center}
    h1{font-size:44px;line-height:1} .tag{font-size:19px;font-weight:600}</style>
    <div class="wrap"><img class="icon" src="${icon}" width="96" height="96"><h1>Saber</h1><p class="tag">Record once. Replay reliably.</p></div>`],
  ["saber-promo-marquee-1400x560.png", 1400, 560, `<style>${base}
    .left{position:absolute;left:80px;top:0;bottom:0;width:560px;display:flex;flex-direction:column;justify-content:center}
    .brand{display:flex;align-items:center;gap:22px} h1{font-size:64px;line-height:1} .tag{font-size:30px;font-weight:600;margin-top:26px;color:#fff}
    ul{list-style:none;padding:0;margin-top:26px;display:grid;gap:12px} li{font-size:21px;color:#c9d1ea;padding-left:30px;position:relative} li:before{content:"";position:absolute;left:0;top:9px;width:12px;height:12px;border-radius:50%;background:#5b7cff}
    .win{position:absolute;border-radius:12px;overflow:hidden;background:#fff;box-shadow:0 22px 60px rgba(0,0,0,.45)} .win img{display:block}
    .bar{height:26px;background:#e9ecf1;display:flex;align-items:center;gap:6px;padding:0 10px} .bar i{width:9px;height:9px;border-radius:50%;background:#c8ccd4;display:block}
    .app{left:700px;top:96px;width:560px} .panel{left:1020px;top:40px;width:340px;border-bottom-left-radius:0;border-bottom-right-radius:0}</style>
    <div class="left"><div class="brand"><img class="icon" src="${icon}" width="104" height="104"><h1>Saber</h1></div>
      <p class="tag">Record once. Replay reliably.</p>
      <ul><li>Selectors that survive re-renders</li><li>CSV / JSON batch runs, one checkpoint per batch</li><li>Step-by-step debugging and results CSV</li></ul></div>
    <div class="win app"><div class="bar"><i></i><i></i><i></i></div><img src="${img(join(IN, "s1-app.png"))}" width="560" height="474"></div>
    <div class="win panel"><img src="${img(join(IN, "s5-panel.png"))}" width="340" height="538"></div>`],
];
const b = await chromium.launch({ channel: "chromium" });
for (const [name, w, h, html] of tiles) {
  const p = await b.newPage({ viewport: { width: w, height: h } });
  await p.setContent(html); await p.waitForTimeout(200);
  await p.screenshot({ path: join(OUT, name) }); await p.close();
  console.log(`OK: ${join(OUT, name)} (${w}x${h})`);
}
await b.close();
