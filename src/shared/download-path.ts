// Where exports are saved. Chrome only lets an extension save inside the user's Downloads folder,
// optionally in a subfolder; it never reveals the folder itself until a download has a filename.

/**
 * Cleans a user-typed subfolder ("Saber/runs") into a path chrome.downloads accepts: relative,
 * no "." or ".." parts, no characters Windows or macOS refuse. Empty means the Downloads folder.
 */
export function cleanSubfolder(raw: string | undefined): string {
  return (raw ?? "")
    .split(/[\\/]+/)
    .map((p) => p.replace(/[<>:"|?*\x00-\x1f]+/g, "").trim().replace(/^\.+$/, "").replace(/[. ]+$/, ""))
    .filter(Boolean)
    .join("/")
    .slice(0, 120);
}

/** The relative filename to hand to chrome.downloads.download: "<subfolder>/<name>". */
export function downloadTarget(subfolder: string | undefined, name: string): string {
  const dir = cleanSubfolder(subfolder);
  const file = name.replace(/[\\/]+/g, "-");
  return dir ? `${dir}/${file}` : file;
}

/** The folder part of an absolute path from DownloadItem.filename (either separator). */
export function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : path;
}

/**
 * The Downloads folder itself, from the folder of a finished export and the subfolder it was saved
 * in ("/Users/me/Downloads/Saber" with "Saber" gives "/Users/me/Downloads").
 */
export function downloadsRoot(dir: string, subfolder: string | undefined): string {
  const sub = cleanSubfolder(subfolder);
  if (!sub) return dir;
  const norm = dir.replace(/\\/g, "/");
  return norm.toLowerCase().endsWith(`/${sub.toLowerCase()}`) ? dir.slice(0, dir.length - sub.length - 1) : dir;
}

/**
 * The folder exports go to: the Downloads folder learned from an earlier export (plus the current
 * subfolder) or, before any export, a description of it.
 */
export function describeDownloadDir(subfolder: string | undefined, root: string | undefined): { path: string; known: boolean } {
  const dir = cleanSubfolder(subfolder);
  if (root) {
    const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
    return { path: dir ? `${root.replace(/[\\/]+$/, "")}${sep}${dir.split("/").join(sep)}` : root, known: true };
  }
  return { path: dir ? `<Downloads folder>/${dir}` : "<Downloads folder>", known: false };
}
