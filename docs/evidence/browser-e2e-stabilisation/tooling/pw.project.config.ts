import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
// Scratchpad config for the project's own E2E suite: same browser/baseURL as team4c/playwright.config.ts,
// reuses the running dev server (no build), one worker, no retries, traces OFF (no cookies in artifacts).
export default defineConfig({
  testDir: "D:/Accion-Project/integration/team4c/tests/e2e",
  workers: 1, retries: 0, reporter: "list",
  outputDir: "<SCRATCH>/task7/run/pw-output-project",
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "off", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
