// Bundles the MV3 extension into dist/ with esbuild.
// Usage: node scripts/build.mjs [--watch] [--release]
//   --release: no source maps (the store zip must not carry the original source and comments).
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");
const out = join(root, "dist");
const watch = process.argv.includes("--watch");
const release = process.argv.includes("--release");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const entries = {
  background: join(src, "background/index.ts"),
  content: join(src, "content/index.ts"),
  "network-hook": join(src, "main-world/network-hook.ts"),
  sidepanel: join(src, "sidepanel/sidepanel.ts"),
  canvas: join(src, "canvas/canvas.ts"),
  spike: join(src, "sidepanel/spike.ts"),
};

const options = {
  entryPoints: entries,
  outdir: out,
  bundle: true,
  format: "esm",
  target: "chrome116",
  sourcemap: release ? false : "inline",
  logLevel: "warning",
};

function copyStatic() {
  // Parse first so a broken manifest fails the build instead of failing at load time.
  JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
  cpSync(join(src, "manifest.json"), join(out, "manifest.json"));
  cpSync(join(src, "managed_schema.json"), join(out, "managed_schema.json"));
  cpSync(join(src, "sidepanel/index.html"), join(out, "sidepanel.html"));
  cpSync(join(src, "sidepanel/sidepanel.css"), join(out, "sidepanel.css"));
  cpSync(join(src, "canvas/index.html"), join(out, "canvas.html"));
  cpSync(join(src, "canvas/canvas.css"), join(out, "canvas.css"));
  cpSync(join(src, "sidepanel/spike.html"), join(out, "spike.html"));
  cpSync(join(src, "sidepanel/spike.css"), join(out, "spike.css"));
  for (const size of [16, 32, 48, 128]) cpSync(join(src, `icons/icon-${size}.png`), join(out, `icons/icon-${size}.png`));
}

// Content scripts cannot be ES modules: build them as IIFE.
const iife = ["content", "network-hook"];
const esm = Object.keys(entries).filter((k) => !iife.includes(k));
const builds = [
  { ...options, entryPoints: Object.fromEntries(esm.map((k) => [k, entries[k]])) },
  { ...options, format: "iife", entryPoints: Object.fromEntries(iife.map((k) => [k, entries[k]])) },
  // Standalone selector engine (window.SmartSelector) for in-browser tests; not in the manifest.
  { ...options, format: "iife", globalName: "SmartSelector", entryPoints: { "selector-engine": join(src, "selector/index.ts") } },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  copyStatic();
  console.log(`Watching src/ -> dist/`);
} else {
  for (const b of builds) await esbuild.build(b);
  copyStatic();
  console.log(`OK: built ${Object.keys(entries).length + 1} bundles + manifest into dist/${release ? " (release: no source maps)" : ""}`);
}
