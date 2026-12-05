import { defineConfig, devices } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
// Task 9 scratchpad config: traces OFF (no cookies in artefacts); spec chosen with T9_SPEC. Runs against the
// already-running production server (next start) — no webServer block, nothing is built here.
const S = "<SCRATCH>/t9";
export default defineConfig({
  testDir: `${S}/e2e`, testMatch: new RegExp((process.env.T9_SPEC ?? "none") + "\\.spec\\.ts$"),
  workers: 1, retries: 0, reporter: "list", outputDir: `${S}/run/pw-output`,
  use: { baseURL: "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000, trace: "off", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
});
