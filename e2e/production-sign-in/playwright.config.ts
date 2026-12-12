import { defineConfig, devices } from "@playwright/test";

// The production sign-in proof: a real browser signs the test address in at the live site,
// reading its codes from the test inbox (infra/test-inbox-worker). It drives production, so it
// runs one browser, one test at a time and never retries: each try spends a real email and
// counts against the address's sign-in limits.
//
//   TEST_INBOX_TOKEN=… npx playwright test -c e2e/production-sign-in/playwright.config.ts

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  // Waiting for the email takes most of a run.
  timeout: 180_000,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: process.env.PRODUCTION_SIGN_IN_BASE_URL ?? "https://evermatter.ai",
    // No trace in CI: it would hold the test account's session cookie in a downloadable artifact.
    trace: process.env.CI ? "off" : "retain-on-failure",
  },
  projects: [{ name: "production sign-in", use: { ...devices["Desktop Chrome"] } }],
});
