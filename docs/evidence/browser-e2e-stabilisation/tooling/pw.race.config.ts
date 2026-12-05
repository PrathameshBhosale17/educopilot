import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
export default defineConfig({
  testDir: "<SCRATCH>/task7/e2e", testMatch: /logout-race\.spec\.ts/, workers: 1, retries: 0, reporter: "list",
  outputDir: "<SCRATCH>/task7/run/pw-output",
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "off", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
});
