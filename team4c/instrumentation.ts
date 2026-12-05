/**
 * Task 10 — runs once when a Next.js server instance starts, before it serves requests.
 * In production (`next start`) it refuses to start with an unsafe configuration; see lib/productionEnv.ts.
 * The validator is Node-only, so it is imported only in the Node.js runtime (never the edge bundle).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { enforceProductionEnv } = await import("./lib/productionEnv");
    await enforceProductionEnv();
  }
}
