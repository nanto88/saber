// Packages dist/ into releases/smart-recorder-<version>.zip (P5-15). Fails if the build is stale.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, "dist", "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (manifest.version !== pkg.version) {
  console.error(`FAIL: manifest version ${manifest.version} != package.json ${pkg.version} - bump both`);
  process.exit(1);
}
// Chrome Web Store limits (the upload is rejected past them).
for (const [field, max] of [["name", 75], ["short_name", 12], ["description", 132]]) {
  const len = [...(manifest[field] ?? "")].length;
  if (len > max) {
    console.error(`FAIL: manifest ${field} is ${len} characters; the Chrome Web Store allows ${max} - shorten it in src/manifest.json`);
    process.exit(1);
  }
}
const newestSrc = Math.max(...walk(join(root, "src")).map((f) => statSync(f).mtimeMs));
const built = statSync(join(root, "dist", "background.js")).mtimeMs;
if (newestSrc > built) {
  console.error("FAIL: dist/ is older than src/ - run npm run build first");
  process.exit(1);
}
const withMaps = readdirSync(join(root, "dist")).filter((f) => f.endsWith(".js") && readFileSync(join(root, "dist", f), "utf8").includes("sourceMappingURL="));
if (withMaps.length) {
  console.error(`FAIL: dist/ has source maps (${withMaps.join(", ")}) - run npm run package, which builds with --release`);
  process.exit(1);
}
mkdirSync(join(root, "releases"), { recursive: true });
const out = join(root, "releases", `smart-recorder-${manifest.version}.zip`);
if (existsSync(out)) execFileSync("rm", [out]);
execFileSync("zip", ["-qr", "-X", out, ".", "-x", "selector-engine.js", "spike.*"], { cwd: join(root, "dist") });
console.log(`OK: ${out} (${(statSync(out).size / 1024).toFixed(1)} KB, no source maps, test-only bundles excluded)`);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}
