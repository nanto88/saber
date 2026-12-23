// The store-only ZIP writer used for step-capture images: CRCs and layout must be valid for real unzip tools.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 as zlibCrc } from "node:zlib";
import { crc32, zip } from "../../src/shared/zip";

describe("zip", () => {
  it("crc32 matches zlib", () => {
    for (const s of ["", "a", "hello world", "Step 3 · click ✓"]) {
      const b = new TextEncoder().encode(s);
      expect(crc32(b)).toBe(zlibCrc(b) >>> 0);
    }
  });

  it("writes an archive that unzip can list, test and extract byte-for-byte", () => {
    const files = [
      { name: "001-Step-1-navigate-passed.png", data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) },
      { name: "002-Step-2-click-failed.png", data: new Uint8Array(70_000).map((_, i) => i % 251) },
      { name: "empty.txt", data: new Uint8Array(0) },
    ];
    const dir = mkdtempSync(join(tmpdir(), "sr-zip-"));
    const file = join(dir, "steps.zip");
    writeFileSync(file, zip(files.map((f) => ({ ...f, date: new Date(2026, 10, 26, 12, 30, 10) }))));
    expect(execFileSync("unzip", ["-l", file], { encoding: "utf8" })).toMatch(/3 files/);
    execFileSync("unzip", ["-tq", file]);
    execFileSync("unzip", ["-q", file, "-d", join(dir, "out")]);
    for (const f of files) expect(new Uint8Array(readFileSync(join(dir, "out", f.name)))).toEqual(f.data);
  });
});
