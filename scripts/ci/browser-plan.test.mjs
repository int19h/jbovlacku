import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertCovered,
  assertUnique,
  casesFrom,
  filePattern,
  planJobs,
  weightTable,
} from "./browser-plan.mjs";

const script = new URL("./browser-plan.mjs", import.meta.url);

function item(file, title, project = "chromium", line = 1) {
  return { project, file, line, column: 1, title, skip: false };
}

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

test("a skipped case stays in the job and is listed on its own", () => {
  const report = {
    suites: [
      {
        specs: [
          {
            title: "later",
            file: "test/a.test.ts",
            line: 2,
            column: 1,
            tests: [{ projectName: "chromium", expectedStatus: "skipped", results: [] }],
          },
        ],
      },
    ],
  };
  const dir = mkdtempSync(join(tmpdir(), "browser-plan-"));
  const list = join(dir, "list.json");
  const out = join(dir, "out");
  writeFileSync(list, JSON.stringify(report));
  const weights = join(dir, "weights.tsv");
  writeFileSync(weights, "browser\tfile\tseconds\n");
  const result = spawnSync(process.execPath, [
    script.pathname, "plan", "--browser", "chromium", "--jobs", "1", "--index", "0",
    "--list", list, "--weights", weights, "--out", out,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(out, "count"), "utf8").trim(), "1");
  assert.match(readFileSync(join(out, "skips"), "utf8"), /^chromium test\/a\.test\.ts:2:1 later$/);
});

test("write-weights keeps the median and expect rejects a short list", () => {
  const report = (seconds, file = "test/a.test.ts") => ({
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
  const table = weightTable([report(1), report(9), report(4)]);
  assert.match(table, /chromium\ttest\/a\.test\.ts\t4\.000/);
  const dir = mkdtempSync(join(tmpdir(), "browser-plan-"));
  const list = join(dir, "list.json");
  writeFileSync(list, JSON.stringify(report(1)));
  const result = spawnSync(
    process.execPath,
    [script.pathname, "expect", "--list", list, "--count", "0"],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /has 1 tests and the plan has 0/);
});

test("a directory prefix uses the measured time", () => {
  const cases = [item("heavy.test.ts", "heavy"), item("light.test.ts", "light")];
  const weights = [
    "browser\tfile\tseconds",
    "chromium\ttest/heavy.test.ts\t50",
    "chromium\tapps/web/test/light.test.ts\t1",
  ].join("\n");
  const groups = planJobs(cases, weights, "chromium", 2);
  assert.deepEqual(groups[0], ["heavy.test.ts"]);
  assert.deepEqual(groups[1], ["light.test.ts"]);
});

test("two names for one report path fail", () => {
  const cases = [item("a.test.ts", "one")];
  const weights = "browser\tfile\tseconds\nchromium\ta.test.ts\t1\nchromium\ttest/a.test.ts\t2\n";
  assert.throws(() => planJobs(cases, weights, "chromium", 1), /Duplicate weight/);
  const both = [item("a.test.ts", "one"), item("test/a.test.ts", "two")];
  assert.throws(() => planJobs(both, "browser\tfile\tseconds\n", "chromium", 1), /share the weight path/);
});

test("the saved weights cover every current file once", () => {
  const text = readFileSync(new URL("./browser-weights.tsv", import.meta.url), "utf8");
  for (const [browser, jobs] of [
    ["chromium", 6],
    ["firefox", 4],
  ]) {
    const files = text
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split("\t"))
      .filter((row) => row[0] === browser)
      .map((row) => row[1]);
    const cases = files.map((file, index) => item(file, `t${index}`, browser === "chromium" ? "chromium" : "firefox-editor"));
    cases.push(item("test/unmeasured.test.ts", "new", cases[0].project, 2));
    const groups = planJobs(cases, text, browser, jobs);
    assert.equal(groups.flat().length, files.length + 1);
    assert.equal(new Set(groups.flat()).size, files.length + 1);
    const rows = text
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split("\t"))
      .filter((row) => row[0] === browser);
    const seconds = new Map(rows.map((row) => [row[1], Number(row[2])]));
    const prefixed = [
      "browser\tfile\tseconds",
      ...files.map((file) => `${browser}\ttest/${file}\t${seconds.get(file)}`),
    ].join("\n");
    const measured = cases.filter((entry) => entry.file !== "test/unmeasured.test.ts");
    const measuredGroups = planJobs(measured, text, browser, jobs);
    assert.deepEqual(planJobs(measured, prefixed, browser, jobs), measuredGroups);
    const loads = measuredGroups.map((group) => group.reduce((sum, file) => sum + Math.round(seconds.get(file) * 1000), 0));
    const limit = browser === "chromium" ? 713000 : 591000;
    assert.ok(Math.max(...loads) <= limit, `${browser} ${Math.max(...loads)}`);
  }
});
