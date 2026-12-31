import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { contentHash, initializeCore } from "../../core/src/index.ts";
import { captureDetails } from "../src/capture.ts";
import { importDetailCapture } from "../src/sql.ts";
import { sampleDetails, writeDetailCapture } from "./fixtures/detail-capture.ts";

const wasm = new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url);
const seed = new Uint8Array(32).fill(42);
const api = "/api/jbovlaste";
const catalog = "/api/language/languages";
const detail = (id: number) => `${api}/definition/${id}`;
const list = (page: number) => `${api}/definitions/list?page=${page}`;

test("capture resumes a batch and imports the same public evidence without a second signature", async (t) => {
  await initializeCore(await readFile(wasm));
  const scratch = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "jvc-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = join(root, "journal");
  const output = join(root, "capture");
  const [base] = sampleDetails(await readFile(new URL("../fixtures/lensisku-sample.json", import.meta.url)));
  const row = (id: number, fields = {}) => ({ ...base, definitionid: id, valsiid: id, official_rafsi: null, ...fields });
  const old = row(4, { official_rafsi: "bajr" });
  const sibling = row(998, { valsiid: 4, definition: "A sibling.", official_rafsi: "bajr" });
  const absent = row(999);
  const importManifest = (manifestPath: string) => importDetailCapture({ output: journal, seed, roots: [], manifestPath });
  await importManifest(await writeDetailCapture(root, [old, sibling, absent]));
  const storedJournal = await readFile(join(journal, "journal.sqlite"));
  const changed = { ...old, definition: "A correction with the same timestamp.", official_rafsi: "baj bajr" };
  const updatedSibling = { ...sibling, official_rafsi: changed.official_rafsi };
  const fresh = row(100);
  const pages = [
    [changed, updatedSibling, fresh, row(101), row(200)],
    [row(102), row(103), row(200, { definition: "Conflicting row." })],
  ];
  const requests: string[] = [];
  let secondPageFailed = false;
  let limited = false;
  let interrupt = false;
  let onInterrupt: () => void = () => {};
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const page = Number(url.searchParams.get("page"));
    const path = page ? list(page) : url.pathname;
    requests.push(path);
    assert.equal(request.headers["user-agent"], "Jbovlacku-Capture/1.0");
    let body: unknown;
    if (path === catalog) body = [{ id: 1, tag: "jbo" }, { id: 2, tag: "en" }];
    else if (path === list(2) && !secondPageFailed) {
      secondPageFailed = true;
      response.writeHead(500).end("Unavailable");
      return;
    } else if (page) {
      assert.equal(url.searchParams.get("source_langid"), "1");
      assert.equal(url.searchParams.get("per_page"), page === 1 ? "100" : "5");
      body = { definitions: pages[page - 1], total: page === 1 ? 9 : 10, page, per_page: 5 };
    } else if (path === detail(4) && !limited) {
      limited = true;
      response.writeHead(429, { "Retry-After": "1" }).end("Slow down");
      return;
    } else if (path === detail(100) && interrupt) {
      interrupt = false;
      onInterrupt();
      return;
    } else if (path === detail(101) || path === detail(102)) {
      response.writeHead(path === detail(101) ? 404 : 500).end("No detail");
      return;
    } else if (path === detail(103)) {
      response.writeHead(200, { "Content-Length": 100 });
      response.write("{");
      setTimeout(() => response.destroy(), 20);
      return;
    } else {
      body = [changed, updatedSibling, fresh].find((entry) => path === detail(entry.definitionid));
    }
    assert.ok(body);
    response.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = `http://127.0.0.1:${address.port}`;
  const fetcher: typeof fetch = (url, init) => fetch(new URL(new URL(String(url)).pathname + new URL(String(url)).search, host), init);
  const messages: string[] = [];
  const run = (batch = output, refreshIds?: number[]) => captureDetails({
    output: batch, journal, pauseMs: 10, fetcher, refreshIds, progress: (message) => messages.push(message),
  });
  await assert.rejects(run(), /HTTP 500.*run the same capture/);
  assert.deepEqual(requests, [catalog, list(1), list(2)]);
  await assert.rejects(run(), /pause.*after /);
  assert.deepEqual(requests.slice(3), [list(2), detail(4)]);
  await assert.rejects(run(), /pause.*after /);
  assert.equal(requests.length, 5);
  await delay(1100);

  interrupt = true;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { readFile } from "node:fs/promises";
    import { initializeCore } from ${JSON.stringify(new URL("../../core/src/index.ts", import.meta.url).href)};
    import { captureDetails } from ${JSON.stringify(new URL("../src/capture.ts", import.meta.url).href)};
    await initializeCore(await readFile(new URL(${JSON.stringify(wasm.href)})));
    await captureDetails({
      output: ${JSON.stringify(output)}, journal: ${JSON.stringify(journal)}, pauseMs: 0,
      fetcher: (url, init) => fetch(new URL(new URL(url).pathname + new URL(url).search, ${JSON.stringify(host)}), init),
    });
  `], { stdio: ["ignore", "ignore", "inherit"] });
  onInterrupt = () => { child.kill("SIGKILL"); };
  assert.deepEqual(await once(child, "exit"), [null, "SIGKILL"]);
  assert.deepEqual(requests.slice(5), [detail(4), detail(100)]);
  const unfinished = join(output, `definition-100.${Date.now()}.200.json.next`);
  await writeFile(unfinished, "{");
  const manifestPath = await run();
  assert.deepEqual(requests.slice(7), [detail(100), detail(101), detail(102), detail(103), detail(998)]);
  assert.match(messages.join("\n"), /5 candidate details.*4 requests/);
  assert.match(messages.join("\n"), /cut off definition-103/);
  assert.deepEqual(await readFile(join(journal, "journal.sqlite")), storedJournal);

  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.journal_run, 1);
  assert.deepEqual(manifest.details.map(({ id }: { id: number }) => id), [4, 100, 101, 102, 998]);
  assert.deepEqual(manifest.diagnostics.conflicts, [200]);
  assert.match(JSON.stringify(manifest.diagnostics), /short page or a changing total/);
  assert.match(JSON.stringify(manifest.diagnostics), /103/);
  for (const entry of [manifest.catalog, ...manifest.pages, ...manifest.details]) {
    assert.equal(contentHash(await readFile(join(output, entry.file))), entry.sha256);
    assert.ok(entry.url.startsWith("https://lensisku.lojban.org/"));
    assert.ok(Number.isFinite(Date.parse(entry.retrieved_at)));
  }
  assert.equal(await readFile(unfinished, "utf8"), "{");
  assert.equal(await run(), manifestPath);
  await t.test("a finished batch refuses different refresh IDs", async () => {
    await assert.rejects(run(output, [4]), /different journal run or refresh list/);
    assert.equal(requests.length, 12);
  });
  const first = await importManifest(manifestPath);
  assert.equal(first.report.added, 1);
  assert.equal(first.report.revised, 2);
  assert.equal(first.report.fidelity.official_rafsi_claims, 2);
  assert.ok(first.report.omitted.includes(999));
  const before = await readFile(join(journal, "carriers.jsonl"));
  await t.test("a finished batch refuses a different journal run", async () => {
    await assert.rejects(run(), /different journal run or refresh list/);
    assert.equal(requests.length, 12);
  });
  assert.equal(requests.length, 12);
  const again = await importManifest(await run(join(root, "next-capture")));
  assert.deepEqual(requests.slice(12), [catalog, list(1), list(2), detail(101), detail(102), detail(103)]);
  assert.equal(again.report.added + again.report.revised, 0);
  assert.deepEqual(await readFile(join(journal, "carriers.jsonl")), before);

  await run(join(root, "forced"), [4]);
  assert.deepEqual(requests.slice(18), [catalog, list(1), list(2), detail(4), detail(101), detail(102), detail(103)]);
});

test("capture stops on a broken service and retries saved failures in the next batch", async (t) => {
  await initializeCore(await readFile(wasm));
  const root = await mkdtemp(join(tmpdir(), "jvc-capture-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = join(root, "journal");
  const [base] = sampleDetails(await readFile(new URL("../fixtures/lensisku-sample.json", import.meta.url)));
  const rows = [4, 5, 6, 7, 8].map((id) => ({ ...base, definitionid: id, valsiid: id, official_rafsi: null }));
  const importManifest = (manifestPath: string) => importDetailCapture({ output: journal, seed, roots: [], manifestPath });
  await importManifest(await writeDetailCapture(root, rows));

  const hits: number[] = [];
  let requests = 0;
  let answer: (id: number) => { status: number; body: string; cut?: boolean };
  const ok = (id: number) => ({ status: 200, body: JSON.stringify(rows.find((row) => row.definitionid === id)) });
  const definitions = `${api}/definitions/list`;
  const server = createServer((request, response) => {
    requests++;
    const { pathname } = new URL(request.url!, "http://localhost");
    if (pathname === catalog) {
      response.end(JSON.stringify([{ id: 1, tag: "jbo" }, { id: 2, tag: "en" }]));
    } else if (pathname === definitions) {
      response.end(JSON.stringify({ definitions: rows, total: rows.length, page: 1, per_page: 100 }));
    } else {
      const id = Number(pathname.split("/").at(-1));
      hits.push(id);
      const { status, body, cut } = answer(id);
      if (cut) {
        response.writeHead(status, { "Content-Length": 100 });
        response.write(body);
        setTimeout(() => response.destroy(), 20);
      } else {
        response.writeHead(status).end(body);
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = `http://127.0.0.1:${address.port}`;
  const fetcher: typeof fetch = (url, init) => {
    const { pathname, search } = new URL(String(url));
    return fetch(new URL(pathname + search, host), init);
  };
  const capture = (output: string, refreshIds?: number[]) =>
    captureDetails({ output, journal, refreshIds, fetcher, pauseMs: 1 });

  for (const [label, body] of [["HTML", "<html>Maintenance</html>"], ["array", "[]"], ["scalar", "1"]] as const) {
    await t.test(`a detail with a 200 ${label} response stops before saving it`, async () => {
      hits.length = 0;
      answer = () => ({ status: 200, body });
      const output = join(root, label);
      await assert.rejects(capture(output, [4, 5]), /run the same capture again/);
      assert.deepEqual(hits, [4]);
      assert.ok(!(await readdir(output)).some((name) => name.startsWith("definition-") || name === "manifest.json"));
    });
  }

  await t.test("three consecutive server failures stop and leave the saved failures pending after import", async () => {
    hits.length = 0;
    const output = join(root, "streak");
    const refresh = rows.map(({ definitionid }) => definitionid);
    answer = (id) => id === 6 ? { status: 200, body: "{", cut: true } : { status: 500, body: "Unavailable" };
    await assert.rejects(capture(output, refresh), /run the same capture again/);
    assert.deepEqual(hits, [4, 5, 6]);
    assert.equal((await readdir(output)).filter((name) => name.endsWith(".500.json")).length, 2);
    answer = ok;
    hits.length = 0;
    const { report } = await importManifest(await capture(output, refresh));
    assert.deepEqual(hits, [6, 7, 8]);
    assert.deepEqual(report.unresolved.map(({ record }) => record), [4, 5]);
    hits.length = 0;
    await capture(join(root, "next"));
    assert.deepEqual(hits, [4, 5]);
  });

  await t.test("a second start counts the saved failures while the service is down", async () => {
    hits.length = 0;
    const output = join(root, "still-down");
    const refresh = [4, 5, 6, 7];
    answer = () => ({ status: 500, body: "Unavailable" });
    await assert.rejects(capture(output, refresh), /run the same capture again/);
    assert.deepEqual(hits, [4, 5, 6]);
    const saved = await readdir(output);
    const before = requests;
    await assert.rejects(capture(output, refresh), /run the same capture again/);
    assert.deepEqual(hits.slice(3), [6]);
    assert.equal(requests - before, 1);
    assert.deepEqual(await readdir(output), saved);
  });

  await t.test("a healthy response clears three saved failures", async () => {
    hits.length = 0;
    const output = join(root, "recovered");
    const refresh = [4, 5, 6, 7, 8];
    answer = () => ({ status: 500, body: "Unavailable" });
    await assert.rejects(capture(output, refresh), /run the same capture again/);
    // A batch from the earlier capture code can hold a third saved 500.
    await writeFile(join(output, `definition-6.${Date.now()}.500.json`), "Unavailable");
    const before = requests;
    await assert.rejects(capture(output, refresh), /run the same capture again/);
    assert.equal(requests - before, 1);
    assert.deepEqual(hits.slice(3), [7]);
    answer = ok;
    const manifestPath = await capture(output, refresh);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.deepEqual(hits.slice(4), [7, 8]);
    assert.equal(requests - before, 3);
    assert.deepEqual(manifest.details.map(({ status }: { status: number }) => status), [500, 500, 500, 200, 200]);
  });
});
