import { defineConfig } from "@playwright/test";

// The e2e specs serve their own local test pages; the extension is loaded from dist/.
export default defineConfig({
  testDir: "./tests",
  testMatch: ["spike/**/*.spec.ts", "e2e/**/*.spec.ts"],
  timeout: 300_000,
  // The dev machine can be heavily loaded (security agent, containers): generous waits.
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.BASE_URL ?? "http://localhost:8091",
    timezoneId: "Asia/Jakarta",
    // A missing element should fail fast instead of waiting for the whole test timeout.
    actionTimeout: 60_000,
  },
});
