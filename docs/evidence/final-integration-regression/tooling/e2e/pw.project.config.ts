import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
// Task 9: the project's own E2E suite against the running PRODUCTION server (next start), one worker, no retries,
// traces OFF. Same browser/baseURL as team4c/playwright.config.ts; no webServer (the server is already up).
const S = "<SCRATCH>/t9";
export default defineConfig({
  testDir: "D:/Accion-Project/integration/team4c/tests/e2e",
  workers: 1, retries: 0, reporter: "list", outputDir: `${S}/run/pw-output-project`,
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "off", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
