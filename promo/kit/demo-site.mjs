// Invented car-listing console used only to film the Saber demo. No real data.
// v=1 is the page as recorded; v=2 is the same page after a redesign (renamed test ids, new button classes)
// so the replay has to self-heal.
import { createServer } from "node:http";
const css = `*{box-sizing:border-box} body{margin:0;font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1b1f27;background:#f4f5f7}
header{background:#14213d;color:#fff;padding:16px 32px;display:flex;gap:30px;align-items:center} header b{font-size:18px;letter-spacing:-.2px} header span{opacity:.68}
header .pill{margin-left:auto;font-size:13px;opacity:1;background:#fca311;color:#14213d;padding:3px 10px;border-radius:99px;font-weight:700}
main{max-width:660px;margin:34px auto;background:#fff;border:1px solid #e2e5ea;border-radius:14px;padding:30px 36px;box-shadow:0 8px 24px -16px rgba(20,33,61,.35)}
h1{font-size:24px;margin:0 0 4px;letter-spacing:-.3px} p.sub{margin:0 0 20px;color:#5b6270}
label{display:block;font-weight:600;margin:16px 0 6px;font-size:15px} input,select,textarea{width:100%;padding:11px 13px;border:1px solid #cfd4dc;border-radius:9px;font:inherit;background:#fff}
.row{display:grid;grid-template-columns:1fr 1fr;gap:16px} .actions{margin-top:26px;display:flex;gap:12px;justify-content:flex-end}
button{padding:11px 20px;border-radius:9px;border:1px solid #cfd4dc;background:#fff;font:inherit;cursor:pointer}
button.primary,button.btn-publish-v2{background:#14213d;border-color:#14213d;color:#fff;font-weight:650}
.ok{padding:18px 20px;border-radius:10px;background:#e7f5ec;color:#1e7a45;font-weight:600} .meta{margin-top:14px;color:#5b6270}`;
const page = (v) => `<!doctype html><html><head><meta charset="utf-8"><title>New listing · Demo Motors</title><style>${css}</style></head>
<body><header><b>Demo Motors</b><span>Listings</span><span>Leads</span><span>Reports</span>${v === 2 ? '<span class="pill">New look</span>' : ""}</header><main id="app"></main>
<script>
const V = ${v};
let n = Number(sessionStorage.n || 0);
const tid = (a, b) => 'data-testid="' + (V === 1 ? a : b) + '"';
function form(){ document.getElementById("app").innerHTML = \`<h1>New listing</h1><p class="sub">Publish a car to the showroom.</p>
<label for="model">Model</label><select id="model" \${tid("model-select","vehicle-model")}><option value="">Select model</option><option>Comet 2</option><option>Aurora GT</option><option>Nimbus EV</option></select>
<div class="row"><div><label for="\${V===1?"year":"yr"}">Year</label><input id="\${V===1?"year":"yr"}" \${tid("year-input","vehicle-year")} placeholder="2024"></div>
<div><label for="\${V===1?"price":"amt"}">Price (USD)</label><input id="\${V===1?"price":"amt"}" \${tid("price-input","listing-amount")} placeholder="0"></div></div>
<label for="notes">Description</label><textarea id="notes" \${tid("notes-input","listing-notes")} rows="2" placeholder="Optional"></textarea>
<div class="actions"><button type="button">Save draft</button><button type="button" class="\${V===1?"primary":"btn-publish-v2"}" id="\${V===1?"publish":"cta-7f3"}">Publish listing</button></div>\`;
document.querySelector(".actions button:last-child").onclick = () => { n += 1; sessionStorage.n = n; const id = "CAR-" + String(n).padStart(4, "0");
  const m = document.getElementById("model").value, p = document.querySelector("[data-testid$=price-input],[data-testid=listing-amount]").value;
  history.pushState({}, "", "/listings/" + id);
  document.getElementById("app").innerHTML = '<h1>Listing ' + id + '</h1><p class="sub">Published to the showroom.</p><div class="ok">✓ ' + m + ' listed at $' + Number(p).toLocaleString("en-US") + '</div>'; }; }
form();
</script></body></html>`;
export async function startDemo(port = 3000) {
  let variant = 1; // switched to 2 mid-film to show the redesign
  const srv = createServer((q, r) => { const v = variant;
    r.writeHead(200, { "content-type": "text/html; charset=utf-8" }); r.end(page(v)); });
  await new Promise((ok) => srv.listen(port, "127.0.0.1", ok));
  return { base: `http://localhost:${port}`, redesign: (on = true) => { variant = on ? 2 : 1; }, close: () => srv.close() };
}
