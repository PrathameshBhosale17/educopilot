import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";

// Scratchpad-only config for the restoration-race check: same browser and
// baseURL as team4c/playwright.config.ts, reuses the already-running dev
// server (no build), and bounds navigation waits so an auth hiccup fails
// fast instead of consuming the whole test timeout.
export default defineConfig({
  testDir: "D:/Accion-Project/integration/team4c/tests/e2e",
  testMatch: /history-restoration\.spec\.ts/,
  workers: 1,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: "http://localhost:3000",
    navigationTimeout: 60_000,
    actionTimeout: 30_000,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
