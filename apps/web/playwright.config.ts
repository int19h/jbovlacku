import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const apiPort = process.env.JVC_TEST_API_PORT ?? "8797";
const webPort = process.env.JVC_WEB_PORT ?? "5177";
// The fixture server's readiness listener. It answers 200 only after every
// fixture record is admitted and the fixture file is written.
const readyPort = process.env.JVC_READY_PORT ?? String(Number(apiPort) + 1000);
// Tests also use this listener to hold a build of the server.
process.env.JVC_READY_PORT = readyPort;
import { mkdirSync, mkdtempSync } from "node:fs";
// The runner creates one directory. Workers inherit its exact path.
const parent = resolve(process.env.JVC_TEST_ROOT ?? tmpdir());
if (process.env.TEST_WORKER_INDEX === undefined) {
  mkdirSync(parent, { recursive: true });
  process.env.JVC_PLAYWRIGHT_RUN_ROOT = mkdtempSync(
    resolve(parent, "browser-run-"),
  );
}
const testRoot = process.env.JVC_PLAYWRIGHT_RUN_ROOT;
if (!testRoot) throw new Error("The Playwright worker has no run directory.");
process.env.JVC_FIXTURE_FILE = resolve(testRoot, "fixture.json");
export default defineConfig({
  testDir: "./test",
  testMatch: /.*\.test\.ts/,
  testIgnore: "**/unit/**",
  timeout: 90000,
  expect: { timeout: 10000 },
  workers: 1,
  reporter: "list",
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    {
      name: "webkit",
      grep: [
        "reading\\.test\\.ts .*search rows show headword, rafsi, type",
        "reading\\.test\\.ts .*the word page orders definitions by the two-root view",
        "reading\\.test\\.ts .*SPA routes update the title",
        "authoring\\.test\\.ts .*a first-time contributor writes a short literal definition",
        "authoring\\.test\\.ts .*the draft survives reload and browser back",
        "search\\.test\\.ts .*a downloaded package finds a word offline",
        "package-search\\.test\\.ts .*built assets start a static local-search worker",
        "pattern-search\\.test\\.ts .*a padded rafsi pattern at the cap still finds its word",
        "ux-polish-identity\\.test\\.ts .*unlock uses its own message",
        "ux-polish-settings\\.test\\.ts .*a package download and refresh show progress",
        "personal-ranker-states\\.test\\.ts .*the definition page shows the personal score",
      ].map((pattern) => new RegExp(pattern)),
      use: { browserName: "webkit" },
    },
    {
      name: "firefox-editor",
      testMatch: /rich-editor(?:-r\d+)?\.test\.ts/,
      // Only this case requires Chromium's debugging protocol.
      grepInvert:
        /Chromium IME composition converts once and Backspace restores the token/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-wizard",
      testMatch:
        /(?:wizard-explanations|place-numbering|wizard-polish|wizard-remote-search|wizard-parts-packages|saved-package-language|saved-package-guard)\.test\.ts/,
      // Chromium covers all saved package guards. Firefox also runs the shape cases.
      grepInvert: /saved-package-guard\.test\.ts (?!saved shapes )/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-ux-word",
      testMatch:
        /(?:ux-polish-word|judgment-history-intent|conversion-judgments|word-reading)\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-offline",
      testMatch:
        /(?:offline-publish|receipt-retry|lifecycle|reading-trust|history-load|history-others)\.test\.ts/,
      grepInvert:
        /(?:lifecycle\.test\.ts (?!one planned handover gives each failed record one turn)|reading-trust\.test\.ts (?!a complete negative acceptance scan))/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-ux",
      testMatch:
        /(?:ux-regressions|ux-fixes|ai-budget|retire-presses|status-message)\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-publish",
      testMatch: /ux-polish-publish\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-authoring",
      testMatch: /authoring\.test\.ts/,
      grep: [
        /a first-time contributor writes a short literal definition/,
        /the full editor preserves every structured field/,
        /revision details show comparison and receipt/,
      ],
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-editor-values",
      testMatch: /editor-values\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-page-corrections",
      testMatch: /page-corrections\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-kept-reports",
      testMatch: /kept-reports\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-kept-drafts",
      testMatch: /kept-drafts\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-format",
      testMatch: /format-validity\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-cutoffs",
      testMatch: /cutoffs\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-identity",
      testMatch: /ux-polish-identity\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-ux-polish",
      testMatch: /(?:ux-polish-search|search-row|search-choice|search-errors|show-more|served-views)\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-ux-polish-settings",
      testMatch: /ux-polish-settings\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-key-pages",
      testMatch: /(?:key-notice|key-recovery)\.test\.ts/,
      grep: [
        /keyboard opens the older retired key/,
        /brodu branch and excludes the sibling/,
        /transfer learned on Trust/,
        /backup for another key/,
      ],
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-ux-trust",
      testMatch:
        /(?:ux-polish-trust|private-names|personal-ranker(?:-states)?|store-versions|names-and-text|double-press)\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-page-again",
      testMatch: /page-(?:again|old)\.test\.ts/,
      use: { browserName: "firefox" },
    },
    {
      name: "firefox-recent",
      testMatch: /recent-page\.test\.ts/,
      use: { browserName: "firefox" },
    },
  ],
  outputDir: resolve(testRoot, "results"),
  use: {
    baseURL: `http://127.0.0.1:${webPort}`,
    browserName: "chromium",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "node --import tsx apps/web/test/server-fixture.ts",
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      url: `http://127.0.0.1:${readyPort}/ready`,
      env: {
        PORT: apiPort,
        JVC_READY_PORT: readyPort,
        HOST: "127.0.0.1",
        JVC_DATA_DIR: resolve(testRoot, "service"),
        JVC_SERVER_ID: "browser-test",
        JVC_PUBLIC_ORIGIN: `http://127.0.0.1:${webPort}`,
        JVC_FIXTURE: "seeded",
        // Every test of a job shares this one server and one client network.
        // The seed posts import selections, and the job sends far more than
        // the public allowance, so the development routes are open and the
        // shared windows are off here. The public defaults have their own test.
        JVC_PROTOTYPE_BATCH: "enabled",
        JVC_WRITE_LIMIT_MINUTE: "off",
        JVC_WRITE_LIMIT_DAY: "off",
        JVC_FIXTURE_OUT: process.env.JVC_FIXTURE_FILE,
        JVC_FIXTURE_DELAY_MS: process.env.JVC_FIXTURE_DELAY_MS ?? "0",
      },
      reuseExistingServer: false,
      timeout: 120000,
    },
    {
      command: "npm run dev:web -- --configLoader runner",
      url: `http://127.0.0.1:${webPort}`,
      env: {
        JVC_WEB_API_TARGET: `http://127.0.0.1:${apiPort}`,
        JVC_WEB_PORT: webPort,
      },
      reuseExistingServer: false,
    },
  ],
});
