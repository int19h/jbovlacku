import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const minimumSeconds = 1;

export function casesFrom(report) {
  const cases = [];
  const walk = (suite, titles) => {
    const next = suite.title ? titles.concat(suite.title) : titles;
    for (const spec of suite.specs ?? []) {
      if (!spec.file) throw new Error(`A test has no file: ${spec.title}`);
      for (const test of spec.tests ?? []) {
        cases.push({
          project: test.projectName,
          file: spec.file,
          line: spec.line,
          column: spec.column,
          title: next.concat(spec.title).join(" › "),
          skip: test.expectedStatus === "skipped",
          duration: test.results?.at(-1)?.duration ?? 0,
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, next);
  };
  for (const suite of report.suites ?? []) walk(suite, []);
  return cases;
}

const place = (item) => `${item.file}\0${item.line}\0${item.column}\0${item.title}`;

export function assertUnique(cases) {
  const seen = new Set();
  for (const item of cases) {
    if (seen.has(place(item))) throw new Error(`Duplicate test ${item.file}:${item.line}:${item.column} ${item.title}`);
    seen.add(place(item));
  }
}

export function assertCovered(cases, groups) {
  const key = (item) => `${item.project}\0${place(item)}`;
  const want = cases.map(key).sort();
  const got = [];
  for (const group of groups) {
    const files = new Set(group);
    for (const item of cases) if (files.has(item.file)) got.push(key(item));
  }
  got.sort();
  if (want.join("\n") !== got.join("\n")) {
    throw new Error(`The jobs cover ${got.length} tests and discovery has ${want.length}.`);
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Playwright's report path is relative to the test directory.
const reportFile = (file) => file.replace(/^(?:apps\/web\/)?test\//, "");

export function weightRows(text, browser, files) {
  const known = new Map();
  for (const file of files) {
    const key = reportFile(file);
    if (known.has(key)) throw new Error(`Two files share the weight path ${key}`);
    known.set(key, file);
  }
  const measured = new Map();
  for (const raw of text.split(/\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("browser\t")) continue;
    const [rowBrowser, file, seconds] = line.split("\t");
    const discovered = known.get(reportFile(file));
    if (rowBrowser !== browser || !discovered) continue;
    if (measured.has(discovered)) throw new Error(`Duplicate weight for ${browser} ${discovered}`);
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Bad weight for ${file}`);
    measured.set(discovered, value);
  }
  const samples = [...measured.values()];
  const fallback = samples.length ? Math.max(minimumSeconds, median(samples)) : minimumSeconds;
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

function browserName(project) {
  if (project === "chromium") return "chromium";
  if (project.startsWith("firefox")) return "firefox";
  throw new Error(`Unknown browser project ${project}.`);
}

function summed(reports) {
  const samples = new Map();
  for (const report of reports) {
    const totals = new Map();
    for (const item of casesFrom(report)) {
      const key = `${browserName(item.project)}\0${item.file}`;
      totals.set(key, (totals.get(key) ?? 0) + item.duration);
    }
    for (const [key, duration] of totals) {
      const list = samples.get(key) ?? [];
      list.push(duration / 1000);
      samples.set(key, list);
    }
  }
  return samples;
}

export function sumLines(report) {
  return [...summed([report])].map(([key, values]) => {
    const [browser, file] = key.split("\0");
    return `${browser}\t${file}\t${values[0].toFixed(3)}`;
  }).sort();
}

export function weightTable(reports) {
  const samples = summed(reports);
  const lines = ["browser\tfile\tseconds"];
  for (const key of [...samples.keys()].sort()) {
    const [browser, file] = key.split("\0");
    lines.push(`${browser}\t${file}\t${median(samples.get(key)).toFixed(3)}`);
  }
  return `${lines.join("\n")}\n`;
}

function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`Missing ${name}.`);
  return process.argv[index + 1];
}

function main() {
  const command = process.argv[2];
  const read = (flag) => JSON.parse(readFileSync(option(flag), "utf8"));
  if (command === "plan") {
    const cases = casesFrom(read("--list"));
    const jobs = Number(option("--jobs"));
    const index = Number(option("--index"));
    const groups = planJobs(cases, readFileSync(option("--weights"), "utf8"), option("--browser"), jobs);
    if (!Number.isInteger(index) || index < 0 || index >= jobs) throw new Error(`Bad job index ${index}.`);
    const files = groups[index];
    const selected = new Set(files);
    const mine = cases.filter((item) => selected.has(item.file));
    const out = option("--out");
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/count`, `${mine.length}\n`);
    writeFileSync(`${out}/regex`, filePattern(files));
    const skips = mine.filter((item) => item.skip);
    writeFileSync(`${out}/skips`, skips.map((item) => `${item.project} ${item.file}:${item.line}:${item.column} ${item.title}`).join("\n"));
    return;
  }
  if (command === "expect") {
    const count = casesFrom(read("--list")).length;
    const expected = Number(option("--count"));
    if (count !== expected) throw new Error(`The file list has ${count} tests and the plan has ${expected}.`);
    return;
  }
  if (command === "sum") {
    process.stdout.write(`${sumLines(read("--list")).join("\n")}\n`);
    return;
  }
  if (command === "write-weights") {
    const reports = process.argv.slice(3).map((path) => JSON.parse(readFileSync(path, "utf8")));
    if (!reports.length) throw new Error("Write-weights needs at least one report.");
    process.stdout.write(weightTable(reports));
    return;
  }
  throw new Error("Use plan, expect, sum, or write-weights.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
