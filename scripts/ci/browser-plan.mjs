import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const mark = "browser-seconds\t";
const place = (item) => `${item.file}\0${item.line}\0${item.column}\0${item.title}`;

export function casesFrom(report) {
  const cases = [];
  const walk = (suite, titles) => {
    const next = suite.title ? titles.concat(suite.title) : titles;
    for (const spec of suite.specs ?? []) {
      if (!spec.file) throw new Error(`A test has no file: ${spec.title}`);
      for (const test of spec.tests ?? []) cases.push({
        project: test.projectName, file: spec.file, line: spec.line, column: spec.column,
        title: next.concat(spec.title).join(" › "), skip: test.expectedStatus === "skipped",
        grepTitle: [test.projectName, ...next, spec.title].join(" "),
        duration: test.results?.at(-1)?.duration ?? 0,
      });
    }
    for (const child of suite.suites ?? []) walk(child, next);
  };
  for (const suite of report.suites ?? []) walk(suite, []);
  return cases;
}
export function assertUnique(cases) {
  const seen = new Set();
  for (const item of cases) {
    if (seen.has(place(item))) throw new Error(`Duplicate test ${item.file}:${item.line}:${item.column} ${item.title}`);
    seen.add(place(item));
  }
}

// Each pattern in a project's grep list selects one runnable case by title.
function assertTitleFilters(projects, cases) {
  for (const { name, grep } of projects) {
    if (!Array.isArray(grep)) continue;
    const selected = cases.filter((item) => item.project === name);
    const used = new Set();
    for (const pattern of grep) {
      const matches = selected.filter((item) => pattern.test(item.grepTitle));
      const [item] = matches;
      if (matches.length !== 1 || item.skip)
        throw new Error(`${name} pattern ${pattern} matched ${matches.length} cases. Expected one runnable case.`);
      if (used.has(item))
        throw new Error(`${name} pattern ${pattern} matches a case already selected: ${item.title}`);
      used.add(item);
    }
  }
}
export function assertCovered(cases, groups) {
  const key = (item) => `${item.project}\0${place(item)}`;
  const want = cases.map(key).sort();
  const got = [];
  for (const group of groups) for (const item of cases) if (group.includes(item.file)) got.push(key(item));
  got.sort();
  if (want.join("\n") !== got.join("\n")) throw new Error(`The jobs cover ${got.length} tests and discovery has ${want.length}.`);
}
export function assertCount(cases, expected) {
  if (cases.length !== expected) throw new Error(`The file list has ${cases.length} tests and the plan has ${expected}.`);
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function weightRows(text, browser, files) {
  const known = new Set(files);
  const measured = new Map();
  for (const raw of text.split(/\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("browser\t")) continue;
    const [rowBrowser, file, seconds] = line.split("\t");
    if (rowBrowser !== browser || !known.has(file)) continue;
    if (measured.has(file)) throw new Error(`Duplicate weight for ${browser} ${file}`);
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Bad weight for ${file}`);
    measured.set(file, value);
  }
  const samples = [...measured.values()];
  const fallback = samples.length ? Math.max(1, median(samples)) : 1;
  return files.map((file) => ({ file, seconds: measured.get(file) ?? fallback }));
}

// Equal loads stay with the lower job index.
export function assignFiles(rows, jobs) {
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`Bad job count ${jobs}`);
  const ms = (row) => Math.round(row.seconds * 1000);
  const ordered = [...rows].sort((a, b) => ms(b) - ms(a) || a.file.localeCompare(b.file));
  const load = Array(jobs).fill(0);
  const groups = Array.from({ length: jobs }, () => []);
  for (const row of ordered) {
    let best = 0;
    for (let index = 1; index < jobs; index += 1) if (load[index] < load[best]) best = index;
    groups[best].push(row.file);
    load[best] += ms(row);
  }
  return groups;
}

export function planJobs(cases, weightText, browser, jobs) {
  assertUnique(cases);
  const files = [...new Set(cases.map((item) => item.file))].sort();
  const groups = assignFiles(weightRows(weightText, browser, files), jobs);
  assertCovered(cases, groups);
  return groups;
}

export function filePattern(files) {
  if (!files.length) return "";
  const body = files.map((file) => file.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&")).join("|");
  return `(?:^|/)(?:${body})$`;
}

// The list report names each project and omits its browser. The configuration has the browser.
export function casesForBrowser(projects, cases, browser, served) {
  if (!served.includes(browser)) throw new Error(`No job serves ${browser}.`);
  const known = new Map();
  for (const project of projects) {
    if (!served.includes(project.browser)) throw new Error(`No job serves ${project.browser} for ${project.name}.`);
    known.set(project.name, project.browser);
  }
  return cases.filter((item) => {
    const owner = known.get(item.project);
    if (!owner) throw new Error(`The list has no project ${item.project}.`);
    return owner === browser;
  });
}

export function listingText(stdout, stderr) {
  let message = (stdout ?? "").trim();
  try {
    message = (JSON.parse(stdout ?? "").errors ?? []).map((error) => error.message).filter(Boolean).join("\n");
  } catch { /* The listing is text, not a JSON report. */ }
  return [(stderr ?? "").trim(), message].filter(Boolean).join("\n");
}

export function writeJobPlan(cases, weights, browser, jobs, index) {
  if (!Number.isInteger(jobs) || !Number.isInteger(index) || index < 0 || index >= jobs) throw new Error(`Bad job index ${index}.`);
  const files = planJobs(cases, weights, browser, jobs)[index];
  const mine = cases.filter((item) => files.includes(item.file));
  const skips = mine.filter((item) => item.skip).map((item) => `${item.project} ${item.file}:${item.line}:${item.column} ${item.title}`);
  return { count: mine.length, regex: filePattern(files), skips };
}

export function durationLines(report, browsers) {
  const totals = new Map();
  for (const item of casesFrom(report)) {
    const browser = browsers.get(item.project);
    if (!browser) throw new Error(`No browser for ${item.project}.`);
    const key = `${browser}\0${item.file}`;
    totals.set(key, (totals.get(key) ?? 0) + item.duration / 1000);
  }
  return [...totals].map(([key, seconds]) => `${mark}${key.replace("\0", "\t")}\t${seconds.toFixed(3)}`).sort();
}

export function weightTableFromLogs(texts) {
  const samples = new Map();
  for (const text of texts) {
    const last = new Map();
    for (const raw of text.split("\n")) {
      const at = raw.lastIndexOf(mark);
      if (at < 0) continue;
      const [browser, file, seconds] = raw.slice(at + mark.length).trim().split("\t");
      const value = Number(seconds);
      if (!browser || !file || !Number.isFinite(value) || value < 0) throw new Error(`Bad weight line ${raw.trim()}`);
      last.set(`${browser}\0${file}`, value);
    }
    for (const [key, value] of last) samples.set(key, [...(samples.get(key) ?? []), value]);
  }
  if (!samples.size) throw new Error("The log has no browser-seconds lines.");
  const lines = ["browser\tfile\tseconds"];
  for (const key of [...samples.keys()].sort()) {
    const [browser, file] = key.split("\0");
    lines.push(`${browser}\t${file}\t${median(samples.get(key)).toFixed(3)}`);
  }
  return `${lines.join("\n")}\n`;
}

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing ${name}.`);
}
function runPlaywright(config, args, outFile, extraEnv) {
  const cli = join(dirname(require.resolve("@playwright/test/package.json")), "cli.js");
  const fd = outFile ? openSync(outFile, "w") : null;
  const result = spawnSync(process.execPath, [cli, "test", "--config", config, ...args], {
    encoding: "utf8", stdio: ["ignore", fd ?? "inherit", outFile ? "pipe" : "inherit"], env: { ...process.env, ...extraEnv },
  });
  if (fd !== null) closeSync(fd);
  if (result.error) throw result.error;
  const stdout = outFile && existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
  return { status: result.status ?? 1, stdout, stderr: result.stderr ?? "" };
}
async function loadProjects(configFile) {
  const root = dirname(require.resolve("playwright/package.json"));
  const { loadConfigFromFile } = require(join(root, "lib/common/configLoader.js"));
  const saved = ["JVC_PLAYWRIGHT_RUN_ROOT", "JVC_FIXTURE_FILE"].map((name) => [name, process.env[name]]);
  const config = await loadConfigFromFile(configFile);
  for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  return config.projects.map((entry) => {
    const browser = entry.project.use?.browserName;
    if (!browser) throw new Error(`Project ${entry.project.name} has no browser.`);
    return { name: entry.project.name, browser, grep: entry.project.grep };
  });
}
function servedBrowsers() {
  const names = (process.env.JVC_BROWSER_JOBS ?? "").split(/[\s,]+/).filter(Boolean);
  if (!names.length) throw new Error("JVC_BROWSER_JOBS is empty.");
  return names;
}
function listedReport(config, args, file) {
  const result = runPlaywright(config, ["--list", "--reporter=json", "--forbid-only", ...args], file);
  if (result.status === 0) return JSON.parse(result.stdout);
  process.stderr.write(`${listingText(result.stdout, result.stderr) || "Playwright list failed."}\n`);
  process.exit(result.status || 1);
}
async function runJob() {
  const browser = option("--browser");
  const jobs = Number(option("--jobs"));
  const index = Number(option("--index"));
  const config = option("--config", "apps/web/playwright.config.ts");
  const weights = readFileSync(option("--weights", "scripts/ci/browser-weights.tsv"), "utf8");
  const projects = await loadProjects(config);
  const browsers = new Map(projects.map((project) => [project.name, project.browser]));
  // --project takes every following argument, so the name stays on that flag.
  const projectArgs = projects.filter((item) => item.browser === browser).map((item) => `--project=${item.name}`);
  const out = join(process.env.RUNNER_TEMP ?? tmpdir(), `browser-plan-${browser}-${index}`);
  mkdirSync(out, { recursive: true });
  const found = listedReport(config, [], join(out, "list.json"));
  const discovered = casesFrom(found);
  const cases = casesForBrowser(projects, discovered, browser, servedBrowsers());
  assertTitleFilters(projects, discovered);
  const plan = writeJobPlan(cases, weights, browser, jobs, index);
  if (plan.skips.length) process.stdout.write(`Conditional skips:\n${plan.skips.join("\n")}\n`);
  if (!plan.regex) {
    if (plan.count !== 0) throw new Error(`This job has no files and expects ${plan.count} tests.`);
    return;
  }
  const assigned = listedReport(config, [...projectArgs, plan.regex], join(out, "assigned.json"));
  assertCount(casesFrom(assigned), plan.count);
  const jsonPath = join(out, "results.json");
  const ran = runPlaywright(config, ["--reporter=list,json", "--forbid-only", ...projectArgs, plan.regex], null, { PLAYWRIGHT_JSON_OUTPUT_NAME: jsonPath });
  if (existsSync(jsonPath)) {
    const lines = durationLines(JSON.parse(readFileSync(jsonPath, "utf8")), browsers);
    if (lines.length) process.stdout.write(`${lines.join("\n")}\n`);
  } else if (ran.status === 0) throw new Error("The browser report is missing.");
  process.exit(ran.status);
}

async function main() {
  if (process.argv[2] === "run") return runJob();
  if (process.argv[2] !== "write-weights") throw new Error("Use run or write-weights.");
  const paths = process.argv.slice(3);
  if (!paths.length) throw new Error("Write-weights needs at least one log.");
  process.stdout.write(weightTableFromLogs(paths.map((file) => readFileSync(file, "utf8"))));
}
const invoked = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invoked) main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
