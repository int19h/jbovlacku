import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertCount,
  assertCovered,
  assertUnique,
  casesForBrowser,
  casesFrom,
  filePattern,
  listingText,
  durationLines,
  planJobs,
  weightTableFromLogs,
  writeJobPlan,
} from "./browser-plan.mjs";

const script = new URL("./browser-plan.mjs", import.meta.url);

function item(file, title, project = "chromium", line = 1) {
  return { project, file, line, column: 1, title, skip: false };
}

test("firefox-key-pages keeps its four tests without a workflow edit", () => {
  const projects = [
    { name: "chromium", browser: "chromium" },
    { name: "firefox-editor", browser: "firefox" },
    { name: "firefox-key-pages", browser: "firefox" },
  ];
  const cases = [
    item("key-notice.test.ts", "keyboard opens the older retired key", "firefox-key-pages"),
    item("key-notice.test.ts", "brodu branch and excludes the sibling", "firefox-key-pages", 2),
    item("key-recovery.test.ts", "transfer learned on Trust", "firefox-key-pages"),
    item("key-recovery.test.ts", "backup for another key", "firefox-key-pages", 2),
    item("other.test.ts", "chromium only"),
  ];
  const firefox = casesForBrowser(projects, cases, "firefox", ["chromium", "firefox"]);
  assert.equal(firefox.length, 4);
  const groups = planJobs(firefox, "browser\tfile\tseconds\n", "firefox", 4);
  assert.equal(new Set(groups.flat()).size, 2);
  assert.ok(groups.flat().includes("key-notice.test.ts"));
  assert.ok(groups.flat().includes("key-recovery.test.ts"));
  assert.throws(
    () => casesForBrowser(
      [...projects, { name: "webkit-extra", browser: "webkit" }],
      cases,
      "chromium",
      ["chromium", "firefox"],
    ),
    /No job serves webkit for webkit-extra/,
  );
});

test("a failed listing shows the Playwright message", () => {
  const only = JSON.stringify({
    errors: [{ message: "Error: item focused with '.only' is not allowed due to the '--forbid-only' CLI flag: \"a.test.ts kept\"" }],
  });
  assert.match(listingText(only, ""), /forbid-only/);
  const broken = JSON.stringify({
    errors: [{ message: "Error: Cannot find module './missing-helper.ts'\nRequire stack:\n- t/broken.test.ts" }],
  });
  assert.match(listingText(broken, ""), /missing-helper\.ts/);
  assert.match(listingText("", "Error: Cannot find module '@playwright/test'\n"), /@playwright\/test/);
});

test("a missing file fails the coverage check", () => {
  const cases = [item("test/a.test.ts", "one"), item("test/b.test.ts", "two")];
  assert.throws(() => assertCovered(cases, [["test/a.test.ts"]]), /discovery has 2/);
});

test("the same test in two projects fails", () => {
  const report = {
    suites: [
      {
        title: "",
        specs: [
          {
            title: "same",
            file: "test/a.test.ts",
            line: 4,
            column: 1,
            tests: [
              { projectName: "firefox-one", expectedStatus: "passed" },
              { projectName: "firefox-two", expectedStatus: "passed" },
            ],
          },
        ],
      },
    ],
  };
  assert.throws(() => assertUnique(casesFrom(report)), /Duplicate test/);
});

test("a new file runs in one job and a stale row adds nothing", () => {
  const cases = [
    item("test/old.test.ts", "old"),
    item("test/new-file.test.ts", "new"),
    item("test/new-file.test.ts", "other", "chromium", 8),
  ];
  const weights = "browser\tfile\tseconds\nchromium\ttest/old.test.ts\t9\nchromium\ttest/gone.test.ts\t40\n";
  const groups = planJobs(cases, weights, "chromium", 2);
  const flat = groups.flat();
  assert.equal(flat.length, 2);
  assert.equal(new Set(flat).size, 2);
  assert.ok(flat.includes("test/new-file.test.ts"));
  assert.ok(!flat.includes("test/gone.test.ts"));
});

test("equal basenames in different directories match once", () => {
  const first = "dir/reading.test.ts";
  const second = "other/reading.test.ts";
  const cases = [item(first, "one"), item(second, "two")];
  const groups = planJobs(cases, "browser\tfile\tseconds\n", "chromium", 2);
  assert.equal(groups.flat().length, 2);
  const pattern = new RegExp(filePattern([first]), "i");
  assert.equal(pattern.test("/work/apps/web/dir/reading.test.ts"), true);
  assert.equal(pattern.test("/work/apps/web/other/reading.test.ts"), false);
  assert.equal(pattern.test("/work/apps/web/dir/reading-design.test.ts"), false);
  assert.equal(new RegExp(filePattern([second]), "i").test("other/reading.test.ts"), true);
});

test("an equal load stays with the lower job index", () => {
  const cases = [item("test/a.test.ts", "a"), item("test/b.test.ts", "b"), item("test/c.test.ts", "c")];
  const weights = [
    "browser\tfile\tseconds",
    "chromium\ttest/a.test.ts\t5",
    "chromium\ttest/b.test.ts\t5",
    "chromium\ttest/c.test.ts\t5",
  ].join("\n");
  const groups = planJobs(cases, weights, "chromium", 2);
  assert.deepEqual(groups[0], ["test/a.test.ts", "test/c.test.ts"]);
  assert.deepEqual(groups[1], ["test/b.test.ts"]);
});

test("the longest files are placed first", () => {
  const cases = [
    item("test/a-short.test.ts", "short"),
    item("test/b-mid.test.ts", "mid"),
    item("test/c-long.test.ts", "long"),
  ];
  const weights = [
    "browser\tfile\tseconds",
    "chromium\ttest/a-short.test.ts\t1",
    "chromium\ttest/b-mid.test.ts\t5",
    "chromium\ttest/c-long.test.ts\t9",
  ].join("\n");
  const groups = planJobs(cases, weights, "chromium", 2);
  assert.deepEqual(groups[0], ["test/c-long.test.ts"]);
  assert.deepEqual(groups[1], ["test/b-mid.test.ts", "test/a-short.test.ts"]);
});

test("a skipped case stays in the job and is listed on its own", () => {
  const report = {
    suites: [
      {
        specs: [
          {
            title: "later",
            file: "a.test.ts",
            line: 2,
            column: 1,
            tests: [{ projectName: "chromium", expectedStatus: "skipped", results: [] }],
          },
        ],
      },
    ],
  };
  const plan = writeJobPlan(casesFrom(report), "browser\tfile\tseconds\n", "chromium", 1, 0);
  assert.equal(plan.count, 1);
  assert.equal(plan.regex, filePattern(["a.test.ts"]));
  assert.match(plan.skips.join("\n"), /^chromium a\.test\.ts:2:1 later$/);
});

test("write-weights keeps the median and expect rejects a short list", () => {
  const report = (seconds, file = "a.test.ts") => ({
    suites: [
      {
        specs: [
          {
            title: "case",
            file,
            line: 1,
            column: 1,
            tests: [
              {
                projectName: "chromium",
                expectedStatus: "passed",
                results: [{ duration: seconds * 1000, status: "passed" }],
              },
            ],
          },
        ],
      },
    ],
  });
  const browsers = new Map([["chromium", "chromium"]]);
  const line = (seconds) => durationLines(report(seconds), browsers)[0];
  const paired = report(1);
  paired.suites[0].specs[0].tests.push({
    projectName: "chromium", expectedStatus: "passed", results: [{ duration: 2000, status: "passed" }],
  });
  assert.match(durationLines(paired, browsers)[0], /browser-seconds\tchromium\ta\.test\.ts\t3\.000/);
  const table = weightTableFromLogs([line(1), line(9), line(4)]);
  assert.match(table, /chromium\ta\.test\.ts\t4\.000/);
  assert.throws(() => assertCount(casesFrom(report(1)), 0), /has 1 tests and the plan has 0/);
});

test("two weight rows for one file fail", () => {
  const cases = [item("a.test.ts", "one")];
  const weights = "browser\tfile\tseconds\nchromium\ta.test.ts\t1\nchromium\ta.test.ts\t2\n";
  assert.throws(() => planJobs(cases, weights, "chromium", 1), /Duplicate weight/);
});

test("write-weights reads browser-seconds lines from a log", () => {
  const first = [
    "chromium-browser (1)\tTest browser behavior\t2026-12-27T00:00:00.0000000Z browser-seconds\tchromium\ta.test.ts\t1.000",
    "chromium-browser (1)\tTest browser behavior\t2026-12-27T00:00:01.0000000Z browser-seconds\tchromium\ta.test.ts\t9.000",
    "noise",
  ].join("\n");
  const second = "firefox (2)\tTest\t2026-12-27T00:00:02.0000000Z browser-seconds\tchromium\ta.test.ts\t4.000\n";
  assert.match(weightTableFromLogs([first]), /chromium\ta\.test\.ts\t9\.000/);
  assert.match(weightTableFromLogs([first, second]), /chromium\ta\.test\.ts\t6\.500/);
  assert.throws(() => weightTableFromLogs(["no weights here\n"]), /no browser-seconds/);
});

test("the saved weights cover every current file once", () => {
  const text = readFileSync(new URL("./browser-weights.tsv", import.meta.url), "utf8");
  const rows = text.trim().split("\n").slice(1).map((line) => line.split("\t"));
  const higher = weightTableFromLogs([
    rows.map((row) => `browser-seconds\t${row[0]}\t${row[1]}\t${(Number(row[2]) * 1.01).toFixed(3)}`).join("\n"),
  ]);
  for (const [browser, jobs] of [
    ["chromium", 6],
    ["firefox", 4],
  ]) {
    const files = rows.filter((row) => row[0] === browser).map((row) => row[1]);
    const cases = files.map((file, index) => item(file, `t${index}`, browser === "chromium" ? "chromium" : "firefox-editor"));
    cases.push(item("test/unmeasured.test.ts", "new", cases[0].project, 2));
    for (const weights of [text, higher]) {
      const groups = planJobs(cases, weights, browser, jobs);
      assert.equal(groups.flat().length, files.length + 1);
      assert.equal(new Set(groups.flat()).size, files.length + 1);
    }
  }
});

test("the workflow does not name browser projects", () => {
  const text = readFileSync(new URL("../../.github/workflows/test.yml", import.meta.url), "utf8");
  assert.doesNotMatch(text, /--project/);
  assert.match(text, /JVC_BROWSER_JOBS: chromium firefox webkit\n/);
});

test("a failed Playwright list prints its message", () => {
  const repo = new URL("../..", import.meta.url);
  const dir = mkdtempSync(join(repo.pathname, "scripts/ci/.plan-test-"));
  try {
    writeFileSync(join(dir, "playwright.config.mjs"), [
      "import { defineConfig } from '@playwright/test';",
      "export default defineConfig({",
      "  testDir: './t',",
      "  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],",
      "});",
      "",
    ].join("\n"));
    mkdirSync(join(dir, "t"));
    writeFileSync(join(dir, "t/a.test.ts"), "import { test } from '@playwright/test'; test.only('kept', () => {});\n");
    const result = spawnSync(process.execPath, [
      script.pathname, "run",
      "--browser", "chromium",
      "--jobs", "1",
      "--index", "0",
      "--config", join(dir, "playwright.config.mjs"),
    ], {
      encoding: "utf8",
      cwd: repo.pathname,
      env: { ...process.env, JVC_BROWSER_JOBS: "chromium" },
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}`, /forbid-only/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [mistake, titles, count] of [
  ["a renamed case", ["search works offline"], 0],
  ["a second matching case", ["finds a word offline", "finds a word offline after refresh"], 2],
]) {
  test(`a title filter rejects ${mistake}`, () => {
    const repo = new URL("../..", import.meta.url);
    const dir = mkdtempSync(join(repo.pathname, "scripts/ci/.plan-test-"));
    try {
      writeFileSync(join(dir, "playwright.config.mjs"), [
        "export default {",
        "  testDir: './t',",
        "  projects: [{ name: 'webkit', use: { browserName: 'webkit' },",
        "    grep: [/opens a word/, /finds a word offline/] }],",
        "};",
      ].join("\n"));
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t/smoke.test.ts"), [
        "import { test } from '@playwright/test';",
        ...["opens a word", ...titles].map((title) => `test(${JSON.stringify(title)}, () => {});`),
      ].join("\n"));
      const result = spawnSync(process.execPath, [
        script.pathname, "run", "--browser", "webkit", "--jobs", "1", "--index", "0",
        "--config", join(dir, "playwright.config.mjs"),
      ], {
        encoding: "utf8",
        cwd: repo.pathname,
        env: { ...process.env, JVC_BROWSER_JOBS: "webkit", RUNNER_TEMP: dir },
      });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, new RegExp(`webkit pattern /finds a word offline/ matched ${count} cases`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
