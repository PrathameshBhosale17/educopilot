import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
// Task 8 scratchpad config: traces OFF (no cookies in artefacts); spec chosen with T8_SPEC.
export default defineConfig({
  testDir: "<SCRATCH>/task8/e2e", testMatch: new RegExp((process.env.T8_SPEC ?? "none") + "\.spec\.ts$"),
  workers: 1, retries: 0, reporter: "list", outputDir: "<SCRATCH>/task8/run/pw-output",
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "off", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
});
