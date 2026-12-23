// Step evidence: turns the run's step captures into annotated images (.zip), a video (.webm) or a
// chronophotograph (every step in one .png). Everything happens in the panel page; nothing is
// uploaded or stored.
import { chronoLayout, chronoSections } from "../shared/chrono-layout";
import type { StepCapture } from "../shared/protocol";
import { zip } from "../shared/zip";

const BAR = 56;
const COLORS: Record<StepCapture["status"], string> = { passed: "#1f7a4d", failed: "#c4314b", skipped: "#5b6472", pending: "#2f6fde", end: "#1c1f24" };
const STATUS_TEXT: Record<StepCapture["status"], string> = { passed: "passed", failed: "FAILED", skipped: "skipped", pending: "running", end: "finished" };

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("capture could not be decoded"));
    img.src = src;
  });
}

function fit(ctx: CanvasRenderingContext2D, text: string, max: number) {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t}…`;
}

/** Draws one capture with a caption bar: "Step 3 · click · … — passed · 120 ms", plus the error or selector. */
export function drawFrame(ctx: CanvasRenderingContext2D, img: HTMLImageElement, c: StepCapture, index: number, total: number, k = 1) {
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const bar = BAR * k;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  const scale = Math.min(w / img.width, (h - bar) / img.height);
  const iw = img.width * scale;
  const ih = img.height * scale;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, (w - iw) / 2, bar, iw, ih);
  ctx.fillStyle = COLORS[c.status];
  ctx.fillRect(0, 0, w, bar);
  ctx.fillStyle = "#ffffff";
  ctx.font = `600 ${18 * k}px system-ui, sans-serif`;
  ctx.textBaseline = "top";
  const right = `${STATUS_TEXT[c.status]}${c.ms !== undefined ? ` · ${c.ms} ms` : ""} · ${index + 1}/${total}`;
  const rw = ctx.measureText(right).width;
  ctx.fillText(right, w - rw - 14 * k, 8 * k);
  ctx.fillText(fit(ctx, c.label, w - rw - 44 * k), 14 * k, 8 * k);
  ctx.font = `${14 * k}px ui-monospace, monospace`;
  const sub = c.error ? c.error : c.locator ? `selector: ${c.locator}` : new Date(c.at).toLocaleTimeString();
  ctx.fillText(fit(ctx, sub, w - 28 * k), 14 * k, 33 * k);
}

const fileSafe = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

/** One PNG per capture, in step order, zipped. */
export async function imagesZip(captures: StepCapture[], onProgress?: (done: number) => void): Promise<Blob> {
  const entries = [];
  for (let i = 0; i < captures.length; i++) {
    const c = captures[i];
    const img = await loadImage(c.image);
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height + BAR;
    drawFrame(canvas.getContext("2d") as CanvasRenderingContext2D, img, c, i, captures.length);
    const blob = await new Promise<Blob>((r, j) => canvas.toBlob((b) => (b ? r(b) : j(new Error("PNG encoding failed"))), "image/png"));
    const num = String(i + 1).padStart(3, "0");
    entries.push({ name: `${num}-${fileSafe(c.label)}-${c.status}.png`, data: new Uint8Array(await blob.arrayBuffer()), date: new Date(c.at) });
    onProgress?.(i + 1);
  }
  return new Blob([zip(entries) as BlobPart], { type: "application/zip" });
}

/**
 * A step-by-step video (WebM): each annotated capture is shown for `perStepMs` (failures longer).
 * MediaRecorder works in real time, so this takes about as long as the video plays.
 */
export async function stepsVideo(captures: StepCapture[], perStepMs = 1500, onProgress?: (done: number) => void): Promise<Blob> {
  if (!captures.length) throw new Error("no captures");
  const first = await loadImage(captures[0].image);
  const canvas = document.createElement("canvas");
  canvas.width = Math.min(1280, first.width) & ~1;
  canvas.height = (Math.round((first.height * canvas.width) / first.width) + BAR) & ~1;
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
  const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((t) => MediaRecorder.isTypeSupported(t));
  if (!type) throw new Error("this browser cannot record WebM video");
  drawFrame(ctx, first, captures[0], 0, captures.length);
  const stream = canvas.captureStream(10);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2_500_000 });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
  rec.start(500);
  for (let i = 0; i < captures.length; i++) {
    const img = i === 0 ? first : await loadImage(captures[i].image);
    const hold = captures[i].status === "failed" ? perStepMs * 2 : perStepMs;
    const end = Date.now() + hold;
    // Repaint while holding, so the stream keeps producing frames.
    while (Date.now() < end) {
      drawFrame(ctx, img, captures[i], i, captures.length);
      await new Promise((r) => setTimeout(r, 100));
    }
    onProgress?.(i + 1);
  }
  rec.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  return new Blob(chunks, { type: "video/webm" });
}

const CHRONO_HEADER = 64;
const CHRONO_SECTION = 44;
const CHRONO_GAP = 12;

/**
 * A chronophotograph: every step capture, annotated as in the images export, laid out in one PNG
 * in step order (left to right, top to bottom) under a title band with the run's totals.
 * With `groupOf`, frames are split into one section per group, each under a band with the group
 * name and its own totals.
 * Frames keep the size they were captured at (Retina captures stay 2×, with captions scaled to
 * match); only a run too long for one canvas is scaled down, and one that would become
 * unreadable is refused with a pointer to the images export.
 */
export async function chronophotograph(captures: StepCapture[], meta: { title: string; startedAt: number; groupOf?: (stepId: string) => string[] }, onProgress?: (done: number) => void): Promise<Blob> {
  if (!captures.length) throw new Error("no captures");
  const first = await loadImage(captures[0].image);
  const sections = meta.groupOf ? chronoSections(captures, meta.groupOf) : [{ path: [] as string[], items: captures }];
  // captions grow with the capture (a 2560 px Retina frame gets 2× text), never shrink below 1×
  const k = Math.max(1, first.width / 1280);
  const g = chronoLayout(sections.map((x) => x.items.length), first.width, first.height, { header: CHRONO_HEADER * k, sectionHeader: meta.groupOf ? CHRONO_SECTION * k : 0, gap: CHRONO_GAP, bar: BAR * k });
  if (!g.fits) throw new Error(`${captures.length} steps do not fit legibly in one image; download the images (.zip) instead`);
  const sheet = document.createElement("canvas");
  sheet.width = g.width;
  sheet.height = g.height;
  const ctx = sheet.getContext("2d") as CanvasRenderingContext2D;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#eef0f3";
  ctx.fillRect(0, 0, g.width, g.height);
  const textW = g.width - 2 * CHRONO_GAP - 8;
  const totalsOf = (list: StepCapture[], frames: string) => {
    const count = (s: StepCapture["status"]) => list.filter((c) => c.status === s).length;
    return [frames, `${count("passed")} passed`, count("failed") && `${count("failed")} failed`, count("skipped") && `${count("skipped")} skipped`].filter(Boolean).join(" · ");
  };

  // Title band: flow, start time, totals.
  const hk = k * g.scale;
  const header = Math.round(CHRONO_HEADER * hk);
  ctx.fillStyle = "#1c1f24";
  ctx.fillRect(0, 0, g.width, header);
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "top";
  ctx.font = `600 ${22 * hk}px system-ui, sans-serif`;
  ctx.fillText(fit(ctx, meta.title, textW), CHRONO_GAP + 4, 10 * hk);
  ctx.font = `${15 * hk}px system-ui, sans-serif`;
  const groupNote = meta.groupOf ? ` · ${sections.length} section${sections.length === 1 ? "" : "s"} by group` : "";
  ctx.fillText(fit(ctx, `${new Date(meta.startedAt).toLocaleString()} · ${totalsOf(captures, `${captures.length} frames`)}${groupNote}`, textW), CHRONO_GAP + 4, 39 * hk);

  // Each capture is annotated at its own size, then placed (scaled only if the sheet had to shrink).
  const cell = document.createElement("canvas");
  cell.width = first.width;
  cell.height = first.height + Math.round(BAR * k);
  const cctx = cell.getContext("2d") as CanvasRenderingContext2D;
  const secH = meta.groupOf ? Math.round(CHRONO_SECTION * hk) : 0;
  let index = 0;
  for (let si = 0; si < sections.length; si++) {
    const { path, items } = sections[si];
    const top = g.sections[si].y;
    if (secH) {
      // Group band: "Create order › Fill form · 4 frames · 3 passed · 1 failed", red when a step failed.
      const failed = items.some((c) => c.status === "failed");
      ctx.fillStyle = failed ? "#7a1f2e" : "#34495e";
      ctx.fillRect(CHRONO_GAP, top, g.width - 2 * CHRONO_GAP, secH - Math.round(6 * hk));
      ctx.fillStyle = "#ffffff";
      ctx.font = `600 ${17 * hk}px system-ui, sans-serif`;
      const name = path.length ? path.join(" › ") : "Not in a group";
      const right = totalsOf(items, `${items.length} frame${items.length === 1 ? "" : "s"}`);
      const rw = ctx.measureText(right).width;
      ctx.fillText(right, g.width - CHRONO_GAP - 12 * hk - rw, top + 10 * hk);
      ctx.fillText(fit(ctx, name, textW - rw - 40 * hk), CHRONO_GAP + 12 * hk, top + 10 * hk);
    }
    for (let j = 0; j < items.length; j++, index++) {
      const img = index === 0 ? first : await loadImage(items[j].image);
      drawFrame(cctx, img, items[j], index, captures.length, k);
      const x = CHRONO_GAP + (j % g.cols) * (g.cellW + CHRONO_GAP);
      const y = top + secH + Math.floor(j / g.cols) * (g.cellH + CHRONO_GAP);
      ctx.drawImage(cell, x, y, g.cellW, g.cellH);
      // Status-coloured frame, thicker for failures, so they stand out on the sheet.
      ctx.strokeStyle = COLORS[items[j].status];
      ctx.lineWidth = items[j].status === "failed" ? 4 : 2;
      ctx.strokeRect(x - ctx.lineWidth / 2, y - ctx.lineWidth / 2, g.cellW + ctx.lineWidth, g.cellH + ctx.lineWidth);
      onProgress?.(index + 1);
    }
  }
  return new Promise<Blob>((r, j) => sheet.toBlob((b) => (b ? r(b) : j(new Error("PNG encoding failed (the image may be too large)"))), "image/png"));
}
