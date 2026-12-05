import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
export default defineConfig({
  testDir: "<SCRATCH>/task5/e2e",
  testMatch: /isolation\.spec\.ts/,
  workers: 1, retries: 0, reporter: "list",
  outputDir: "<SCRATCH>/task5/run/pw-output",
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "off" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
