// Shared e2e helpers: the built extension path, the panel's storage, and run control.
import { expect, type Page } from "@playwright/test";
import { join } from "node:path";
import type { UiState } from "../../src/shared/protocol";

export const DIST = join(process.cwd(), "dist");
export const REPORTS = join(process.cwd(), "reports", "e2e");

export const uiState = (panel: Page) => panel.evaluate(async () => (await chrome.storage.session.get("ui")).ui as UiState);
/** Clicks a run button and waits until a NEW run (different runId) is published. */
export async function startRun(panel: Page, testid = "sr-run"): Promise<string> {
  const prev = (await uiState(panel)).run?.runId;
  await panel.getByTestId(testid).click();
  await expect.poll(async () => (await uiState(panel)).run?.runId, { timeout: 15_000 }).not.toBe(prev);
  return (await uiState(panel)).run!.runId;
}

/** Runs until done, answering checkpoints with Continue. Returns the final ui state. */
export async function runToEnd(panel: Page, timeoutMs = 10 * 60_000): Promise<UiState> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await uiState(panel);
    const st = s.run?.status;
    if (st === "done" || st === "stopped") return s;
    if (st === "failed") throw new Error(`run failed: ${s.run?.error}`);
    if (st === "checkpoint") await panel.getByTestId("sr-checkpoint-continue").click();
    if (Date.now() > end) throw new Error(`run timed out in status ${st} at ${s.run?.stepId}`);
    await panel.waitForTimeout(150);
  }
}

export async function waitStatus(panel: Page, statuses: string[], timeoutMs = 400_000): Promise<UiState> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await uiState(panel);
    if (s.run && statuses.includes(s.run.status)) return s;
    if (Date.now() > end) throw new Error(`status ${s.run?.status} not in ${statuses.join("/")} (${s.run?.error ?? ""})`);
    await panel.waitForTimeout(100);
  }
}
