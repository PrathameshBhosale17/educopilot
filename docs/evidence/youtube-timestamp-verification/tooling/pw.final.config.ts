import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
// Scratchpad-only: same browser/baseURL as team4c/playwright.config.ts; reuses the running dev server.
export default defineConfig({
  testDir: "<SCRATCH>/task4/e2e",
  testMatch: /pdf-smoke\.spec\.ts/,
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: "<SCRATCH>/task4/run-final/pw-output",
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
