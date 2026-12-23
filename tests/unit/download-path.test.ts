// Export locations (Settings → Downloads, "Saved to …" notice).
import { describe, expect, it } from "vitest";
import { cleanSubfolder, describeDownloadDir, dirOf, downloadsRoot, downloadTarget } from "../../src/shared/download-path";

describe("cleanSubfolder", () => {
  it("keeps a plain relative path", () => {
    expect(cleanSubfolder("Saber")).toBe("Saber");
    expect(cleanSubfolder("Saber/runs")).toBe("Saber/runs");
  });
  it("drops absolute roots, traversal and characters Chrome refuses", () => {
    expect(cleanSubfolder("/etc/passwd")).toBe("etc/passwd");
    expect(cleanSubfolder("../../x")).toBe("x");
    expect(cleanSubfolder("a\\b//c")).toBe("a/b/c");
    expect(cleanSubfolder('run<1>:"x"?')).toBe("run1x");
    expect(cleanSubfolder("trailing. ")).toBe("trailing");
    expect(cleanSubfolder("  ")).toBe("");
    expect(cleanSubfolder(undefined)).toBe("");
  });
});

describe("downloadTarget", () => {
  it("joins subfolder and file name, never letting the name add folders", () => {
    expect(downloadTarget("", "a.png")).toBe("a.png");
    expect(downloadTarget("Saber", "a.png")).toBe("Saber/a.png");
    expect(downloadTarget("../Saber", "x/../a.png")).toBe("Saber/x-..-a.png");
  });
});

describe("download folder", () => {
  it("dirOf handles both separators", () => {
    expect(dirOf("/Users/me/Downloads/a.png")).toBe("/Users/me/Downloads");
    expect(dirOf("C:\\Users\\me\\Downloads\\a.png")).toBe("C:\\Users\\me\\Downloads");
  });
  it("downloadsRoot strips the subfolder the export was saved in", () => {
    expect(downloadsRoot("/Users/me/Downloads/Saber/runs", "Saber/runs")).toBe("/Users/me/Downloads");
    expect(downloadsRoot("C:\\Users\\me\\Downloads\\Saber", "Saber")).toBe("C:\\Users\\me\\Downloads");
    expect(downloadsRoot("/Users/me/Downloads", "")).toBe("/Users/me/Downloads");
    // saved elsewhere (subfolder not at the end): the folder is kept as is
    expect(downloadsRoot("/Users/me/Desktop", "Saber")).toBe("/Users/me/Desktop");
  });
  it("describeDownloadDir shows the real path once known, a placeholder before", () => {
    expect(describeDownloadDir("", undefined)).toEqual({ path: "<Downloads folder>", known: false });
    expect(describeDownloadDir("Saber", undefined)).toEqual({ path: "<Downloads folder>/Saber", known: false });
    expect(describeDownloadDir("Saber/runs", "/Users/me/Downloads")).toEqual({ path: "/Users/me/Downloads/Saber/runs", known: true });
    expect(describeDownloadDir("Saber", "C:\\Users\\me\\Downloads")).toEqual({ path: "C:\\Users\\me\\Downloads\\Saber", known: true });
    expect(describeDownloadDir("", "/Users/me/Downloads/")).toEqual({ path: "/Users/me/Downloads/", known: true });
  });
});
