import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";
import { validateE2eEnvironment } from "./e2e/safety";

// Validation runs on config load, before any global setup, login or test mutation.
const guarded = validateE2eEnvironment(process.env);
process.env.PW_E2E_RUN_ID ??= randomBytes(24).toString("hex");
const CHROMIUM = process.env.PW_CHROMIUM ?? "/opt/pw-browsers/chromium";

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  retries: 0,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [["list"], ["json", { outputFile: "test-results/results.json" }]],
  use: {
    baseURL: guarded.baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: { executablePath: CHROMIUM },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: { executablePath: CHROMIUM } } }],
  webServer: {
    command: "npx tsx e2e/guarded-server.ts",
    url: guarded.baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { ...process.env as Record<string, string>, DATABASE_URL: guarded.databaseUrl, PW_BASE_URL: guarded.baseURL, GEMINI_API_KEY: "" },
  },
});
