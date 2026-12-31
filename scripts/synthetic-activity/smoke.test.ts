import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, mkdir, writeFile, cp, readdir, symlink } from "node:fs/promises";
import { closeSync, existsSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "./server.ts";
import { initializeCore, createEvent, utf8, wordId } from "../../packages/core/src/index.ts";
const run = promisify(execFile);
const cli = new URL("./cli.ts", import.meta.url).pathname;
const tsx = new URL("../../node_modules/.bin/tsx", import.meta.url).pathname;
before(async () => initializeCore(await readFile(new URL("../../packages/core/generated/jvc_runtime_bg.wasm", import.meta.url))));
async function cmd(args: string[]): Promise<string> {
  const { stdout, stderr } = await run(tsx, [cli, ...args], { timeout: 180000 });
  return stdout + stderr;
}
async function cmdFail(args: string[], extra?: { env?: NodeJS.ProcessEnv }): Promise<string> {
  try { await run(tsx, [cli, ...args], { timeout: 180000, ...extra }); } catch (e: any) { return (e.stdout ?? "") + (e.stderr ?? ""); }
  throw new Error("expected failure");
}
async function cmdResult(args: string[], extra?: { env?: NodeJS.ProcessEnv; cwd?: string }): Promise<{ code: number; out: string }> {
  try {
    const r = await run(tsx, [cli, ...args], { timeout: 180000, ...extra });
    return { code: 0, out: (r.stdout ?? "") + (r.stderr ?? "") };
  } catch (e: any) {
    return { code: typeof e.code === "number" ? e.code : -1, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}
const rootOf = async () => mkdtemp(join(process.env.JVC_TEST_ROOT ?? tmpdir(), "synthetic-smoke-"));
/** Bind a test proxy. A busy port rejects, so the test can close its servers. */
function listenLocal(server: { listen(port: number, host: string, cb: () => void): void; once(event: string, cb: (error: Error) => void): void; removeListener(event: string, cb: (error: Error) => void): void }, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => { server.removeListener("error", onError); resolve(); });
  });
}

test("two identities act, capture, restore and reuse-check", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  try {
    const s1 = await startServer(join(root, "base1"), 8795); servers.push(s1);
    const url1 = "http://127.0.0.1:8795";
    const a = join(root, "a"), b = join(root, "b");
    const idA = (await cmd(["--server", url1, "--state", a, "init"])).match(/ed25519:[a-f0-9]{64}/)![0];
    const idB = (await cmd(["--server", url1, "--state", b, "init"])).match(/ed25519:[a-f0-9]{64}/)![0];
    const frame = JSON.stringify({ role: "predicate", arity: { mode: "fixed", count: 3 }, places: [{ index: 1 }, { index: 2 }, { index: 3 }] });
    assert.match(await cmd(["--server", url1, "--state", a, "define", "--word", "smokeone", "--text", "x1 is a smoke test for x2 by x3", "--gloss", "smoke", "--kind", "other", "--frame", frame]), /accepted/);
    const inv = await (await fetch(url1 + "/api/v1/records?limit=50")).json() as any;
    const defId = inv.items.find((i: any) => i.envelope.header.action.kind === "definition.publish").id;
    assert.match(await cmd(["--server", url1, "--state", a, "rafsi", "--word", "smokeone", "--rafsi", "smo"]), /accepted/);
    const inv2 = await (await fetch(url1 + "/api/v1/records?limit=50")).json() as any;
    const pairId = inv2.items.find((i: any) => i.envelope.header.action.kind === "rafsi.publish").envelope.header.action.assignment;
    assert.match(await cmd(["--server", url1, "--state", b, "define", "--word", "smoketwo", "--text", "second smoke word", "--gloss", "smoke2"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "judge", "--target", defId, "--value", "bless", "--explain", "good"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "judge", "--base", defId, "--conversion", "te", "--value", "bless"]), /accepted/);
    const virtualRefusal = await cmdFail(["--server", url1, "--state", b, "judge", "--base", defId, "--conversion", "bogus", "--value", "bless"]);
    assert.match(virtualRefusal, /refused: Draft does not satisfy version 1 action and body rules\./);
    assert.match(await cmd(["--server", url1, "--state", b, "judge", "--target", pairId, "--value", "curse"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "judge", "--target", defId, "--value", "clear"]), /accepted/);
    for (const [value, kind] of [["heed", "*"], ["shun", "definition"], ["clear", "definition"]] as const)
      assert.match(await cmd(["--server", url1, "--state", b, "trust", "--subject", idA, "--value", value, "--scope-kind", kind, "--scope-word", "*", "--scope-language", kind === "*" ? "*" : "en"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "profile", "--name", "Smoke B", "--bio", "test user"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "report", "--subject", idA, "--category", "spam-flooding", "--value", "report", "--text", "synthetic check"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "report", "--subject", idA, "--category", "spam-flooding", "--value", "clear"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", b, "view", "--name", "Smoke view", "--root", `${idB}=1/1`]), /accepted/);
    const inv3 = await (await fetch(url1 + "/api/v1/records?limit=100")).json() as any;
    const viewId = inv3.items.find((i: any) => i.envelope.header.action.kind === "view.publish").id;
    assert.match(await cmd(["--server", url1, "--state", a, "define", "--word", "smokeone", "--text", "revised smoke", "--gloss", "smoke", "--parents", defId]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", a, "status", "--target", defId, "--value", "deprecated"]), /accepted/);
    assert.match(await cmd(["--server", url1, "--state", a, "status", "--target", defId, "--value", "active"]), /accepted/);
    const mergeOut = await cmd(["--server", url1, "--state", a, "merge"]);
    const mergeId = mergeOut.match(/jve1:[a-f0-9]{64}/)![0];
    await s1.close(); servers.splice(servers.indexOf(s1), 1);
    const s1b = await startServer(join(root, "base1"), 8795, viewId); servers.push(s1b);
    // Search prints the full preview event ID and the definition text.
    const searchOut = await cmd(["--server", url1, "--state", a, "--view", viewId, "search", "smokeone"]);
    assert.ok(searchOut.includes(defId), searchOut);
    assert.match(searchOut, /smoke test|revised smoke/);
    assert.ok(!searchOut.includes("…"), searchOut);
    // Show and history print full IDs that other commands can consume.
    const showOut = await cmd(["--server", url1, "--state", a, "--view", viewId, "show", "smokeone"]);
    assert.ok(showOut.includes(defId), showOut);
    assert.ok(showOut.includes(idA), showOut);
    const histOut = await cmd(["--server", url1, "--state", a, "history"]);
    assert.ok(histOut.includes(defId), histOut);
    assert.ok(!histOut.includes("…"), histOut);
    // Recent lists the latest journal entries, not the first page.
    const recentOut = await cmd(["--server", url1, "--state", a, "recent", "--limit", "3"]);
    assert.ok(recentOut.includes(mergeId), recentOut);
    assert.ok(!recentOut.includes("…"), recentOut);
    const bad = await cmdFail(["--server", url1, "--state", b, "judge", "--target", defId, "--value", "bogus"]);
    assert.match(bad, /refused:/);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", url1, "capture", "--state", a, "--state", b, "--out", cap]), /captured \d+ events/);
    const manifest = JSON.parse(await readFile(join(cap, "manifest.json"), "utf8"));
    assert.ok(manifest.event_count >= 15, String(manifest.event_count));
    assert.equal(manifest.public_keys.length, 2);
    assert.ok(manifest.base_event_count >= 0 && manifest.expected_final_event_count === manifest.base_event_count + manifest.event_count);
    const s2 = await startServer(join(root, "base2"), 8796); servers.push(s2);
    assert.match(await cmd(["--server", "http://127.0.0.1:8796", "restore", "--capture", cap]), /restored/);
    const s3 = await startServer(join(root, "base3"), 8797); servers.push(s3);
    assert.match(await cmd(["--server", "http://127.0.0.1:8797", "reuse-check", "--capture", cap]), /reusable/);
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("non-loopback URLs and redirects that leave the host are refused", async () => {
  assert.match(await cmdFail(["--server", "https://example.com", "--state", "/tmp/x", "whoami"]), /refused: server must be a loopback URL/);
  assert.match(await cmdFail(["--server", "http://192.0.2.10:8795", "--state", "/tmp/x", "whoami"]), /refused: server must be a loopback URL/);
  const redirect = createServer((_req, res) => { res.writeHead(302, { location: "https://example.com/" }); res.end(); });
  await listenLocal(redirect, 8798);
  try {
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8798", "--state", "/tmp/x", "search", "word"]), /refused: redirect leaves the loopback server/);
  } finally { await new Promise<void>((r) => redirect.close(() => r())); }
});

test("a server without the disposable marker is refused, and init fails with no base", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 8798, undefined, { marker: false });
  try {
    const state = join(root, "state");
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8798", "--state", state, "init"]), /refused: server does not prove it holds a disposable copy/);
    assert.equal(existsSync(join(state, "identity.json")), false);
  } finally { await s.close(); }
  // No server at all on a loopback port: init fails and writes no identity.
  const state2 = join(root, "state2");
  assert.match(await cmdFail(["--server", "http://127.0.0.1:8799", "--state", state2, "init"]), /refused:/);
  assert.equal(existsSync(join(state2, "identity.json")), false);
  // A data directory with data and no marker is refused at startup.
  await assert.rejects(() => startServer(join(root, "data"), 8798), /no disposable marker/);
  await rm(root, { recursive: true, force: true });
});

test("foreign base, tampered inventory and superset are refused; a partial restore resumes and the original pin continues", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  try {
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    const a = join(root, "a");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "define", "--word", "foreignone", "--text", "first entry"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "A"]);
    const cap = join(root, "capture");
    await cmd(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", cap]);
    // Foreign base: another server with one unrelated event and no synthetic events.
    const foreign = await startServer(join(root, "foreign"), 8796); servers.push(foreign);
    // The default pin sits in the parent of the state folder. A second
    // server needs its own parent, or init reuses the first server's pin.
    const fstate = join(root, "foreign-home", "id");
    await cmd(["--server", "http://127.0.0.1:8796", "--state", fstate, "init"]);
    await cmd(["--server", "http://127.0.0.1:8796", "--state", fstate, "define", "--word", "foreigntwo", "--text", "unrelated entry"]);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "restore", "--capture", cap]), /refused: base inventory does not match the capture pin; refusing to write/);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "reuse-check", "--capture", cap]), /not reusable: base inventory does not match the capture pin; refusing to write/);
    // Tampered base inventory on a fresh server.
    const tampered = join(root, "tampered"); await cp(cap, tampered, { recursive: true });
    const tm = JSON.parse(await readFile(join(tampered, "manifest.json"), "utf8")); tm.base_inventory = "sha256:" + "0".repeat(64);
    await writeFile(join(tampered, "manifest.json"), JSON.stringify(tm, null, 2));
    const s2 = await startServer(join(root, "fresh2"), 8797); servers.push(s2);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8797", "restore", "--capture", tampered, "--wait-ms", "200"]), /refused: identity base_inventory does not match the base pin/);
    // Partial restore: post only the first captured event, then resume.
    const s3 = await startServer(join(root, "fresh3"), 8798); servers.push(s3);
    const lines = (await readFile(join(cap, "events.jsonl"), "utf8")).trim().split("\n");
    const firstPost = await fetch("http://127.0.0.1:8798/api/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: lines[0] });
    assert.ok(firstPost.ok);
    assert.match(await cmd(["--server", "http://127.0.0.1:8798", "restore", "--capture", cap]), /restored .* resumed=1/);
    // The restored target has its own server id. A new identity still
    // uses the original empty pin. An unrelated server does not.
    const pin = join(root, "base-pin.json");
    const extra = join(root, "extra");
    assert.match(await cmd(["--server", "http://127.0.0.1:8798", "--state", extra, "--pin", pin, "init"]), /ed25519:/);
    const continued = JSON.parse(await readFile(join(extra, "identity.json"), "utf8"));
    const original = JSON.parse(await readFile(pin, "utf8"));
    assert.equal(continued.base_snapshot, original.base_snapshot);
    assert.equal(continued.base_inventory, original.base_inventory);
    assert.equal(continued.base_event_count, 0);
    const manifest = JSON.parse(await readFile(join(cap, "manifest.json"), "utf8"));
    assert.equal(manifest.source_server_id, original.server_id);
    const foreignLate = join(root, "foreign-home", "late");
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "--state", foreignLate, "--pin", pin, "init"]), /refused: empty base pin does not match this server/);
    assert.equal(existsSync(join(foreignLate, "identity.json")), false);
    // Superset: one more event from the continued identity, then the reuse check must fail.
    await cmd(["--server", "http://127.0.0.1:8798", "--state", extra, "define", "--word", "foreignthree", "--text", "extra entry"]);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8798", "reuse-check", "--capture", cap]), /not reusable: already restored inventory is not the pinned base plus the capture/);
    // The superset above fails because its count passes the pinned
    // base plus the capture. The exact restored copy passed earlier
    // in this test, before the extra write.
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a crash-remnant lock recovers, a live lock refuses, and a late init joins the capture", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a"), b = join(root, "b");
    await cmd(["--server", url, "--state", a, "init"]);
    await cmd(["--server", url, "--state", a, "define", "--word", "lockone", "--text", "before the crash"]);
    // Crash remnant with a dead owner process.
    await writeFile(join(a, "lock"), JSON.stringify({ pid: 999999, started_at: new Date(0).toISOString() }));
    const recovered = await cmd(["--server", url, "--state", a, "define", "--word", "locktwo", "--text", "after the crash"]);
    assert.match(recovered, /accepted/);
    assert.match(recovered, /recovered stale lock/);
    // The unlock command also clears a dead owner's lock by hand.
    await writeFile(join(a, "lock"), JSON.stringify({ pid: 999999, started_at: new Date(0).toISOString(), token: "dead-again" }));
    assert.match(await cmd(["--server", url, "--state", a, "unlock"]), /lock cleared/);
    // A lock whose owner process is alive refuses. The owner record
    // carries the sleeper's real process start tick.
    const sleeper = spawn("sleep", ["300"]);
    try {
      const statText = await readFile(`/proc/${sleeper.pid}/stat`, "utf8");
      const ticks = Number(statText.slice(statText.lastIndexOf(")") + 2).split(" ")[19]);
      await writeFile(join(a, "lock"), JSON.stringify({ pid: sleeper.pid, proc_start: ticks, started_at: new Date().toISOString(), token: "live" }));
      assert.match(await cmdFail(["--server", url, "--state", a, "define", "--word", "lockthree", "--text", "blocked"]), /refused: another write is in progress/);
      const leftovers = (await readdir(a)).filter((name) => name.startsWith("lock.tmp-") || name.startsWith("lock.stale-"));
      assert.deepEqual(leftovers, []);
      assert.match(await cmdFail(["--server", url, "--state", a, "unlock"]), /refused: the lock owner process .* is still running/);
    } finally { sleeper.kill(); await rm(join(a, "lock"), { force: true }); }
    // Late init: B starts after A has written, and still joins the capture.
    await cmd(["--server", url, "--state", b, "init"]);
    await cmd(["--server", url, "--state", b, "define", "--word", "lockfour", "--text", "late starter"]);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", url, "capture", "--state", a, "--state", b, "--out", cap]), /captured/);
    const manifest = JSON.parse(await readFile(join(cap, "manifest.json"), "utf8"));
    const idA = JSON.parse(await readFile(join(a, "identity.json"), "utf8"));
    assert.equal(manifest.base_snapshot, idA.base_snapshot);
    assert.equal(manifest.public_keys.length, 2);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("recent and history page past one server page, and heads past 64 merge", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    // Seed 1,005 chained merge events in one batch admission.
    const seed = new Uint8Array(32).fill(77);
    const events: any[] = []; let prev: string[] = [];
    for (let i = 0; i < 1005; i++) {
      const ev = createEvent(seed, prev, String(i).padStart(32, "0"), { kind: "identity.merge" }, null);
      events.push(ev); prev = [ev.envelope.id];
    }
    const lastId = events.at(-1).envelope.id;
    await s.service.admitMany(events.map((e) => utf8(JSON.stringify(e))));
    // Seed 65 concurrent heads for a second identity.
    const seed2 = new Uint8Array(32).fill(78);
    const headsEvents = Array.from({ length: 65 }, (_, i) => createEvent(seed2, [], String(10000 + i).padStart(32, "0"), { kind: "identity.merge" }, null));
    await s.service.admitMany(headsEvents.map((e) => utf8(JSON.stringify(e))));
    // A state folder for the seeded identity continues it through the CLI.
    const { identityFromSeed } = await import("../../packages/core/src/index.ts");
    const seededState = join(root, "seeded");
    await mkdir(seededState, { recursive: true });
    // recent keeps the tail of a journal longer than one 1,000 item page.
    const state = join(root, "reader");
    await cmd(["--server", url, "--state", state, "init"]);
    const recentOut = await cmd(["--server", url, "--state", state, "recent", "--limit", "5"]);
    // The true journal tail is the last admitted head event. Read it from the API.
    let tailId = ""; let after: string | null = null;
    for (;;) { const page: any = await (await fetch(url + `/api/v1/changes?limit=1000${after ? `&after=${encodeURIComponent(after)}` : ""}`)).json(); tailId = page.items.at(-1)?.id ?? tailId; if (page.caught_up) break; after = page.next; }
    assert.ok(recentOut.includes(tailId), recentOut.slice(-500));
    assert.ok(!recentOut.includes(events[0].envelope.id), recentOut);
    assert.equal(recentOut.trim().split("\n").length, 5);
    // history pages past one 200 item page for the seeded identity.
    const m = await (await fetch(url + "/api/v1/manifest")).json() as any;
    await writeFile(join(seededState, "identity.json"), JSON.stringify({ seed: Buffer.from(seed).toString("hex"), identity: identityFromSeed(seed), base_snapshot: m.snapshot, base_inventory: m.logical_inventory, server_id: "a".repeat(32) }, null, 2));
    const histOut = await cmd(["--server", url, "--state", seededState, "history", "--limit", "1005"]);
    assert.equal(histOut.trim().split("\n").length, 1005, histOut.slice(0, 300));
    assert.ok(histOut.includes(lastId));
    // A write with 65 heads first combines them in batches of 64.
    const headState = join(root, "heads");
    await mkdir(headState, { recursive: true });
    const headPin = JSON.parse(await readFile(join(root, "base-pin.json"), "utf8"));
    await writeFile(join(headState, "identity.json"), JSON.stringify({
      seed: Buffer.from(seed2).toString("hex"), identity: identityFromSeed(seed2),
      base_snapshot: headPin.base_snapshot, base_inventory: headPin.base_inventory,
      base_event_count: headPin.base_event_count, base_inventory_digest: headPin.base_inventory_digest,
      base_body_count: headPin.base_body_count, base_body_digest: headPin.base_body_digest,
      base_selection_count: headPin.base_selection_count, base_selection_digest: headPin.base_selection_digest,
      server_id: headPin.server_id,
    }, null, 2));
    assert.match(await cmd(["--server", url, "--state", headState, "define", "--word", "headsword", "--text", "after many heads"]), /accepted/);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("many recoverers of one stale lock stay one writer, and a reused PID does not block", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    const identity = (await cmd(["--server", url, "--state", a, "init"])).match(/ed25519:[a-f0-9]{64}/)![0];
    await cmd(["--server", url, "--state", a, "define", "--word", "raceone", "--text", "before the race"]);
    // One dead-owner lock, eight writers at the same time.
    await writeFile(join(a, "lock"), JSON.stringify({ pid: 999999, proc_start: 1, started_at: new Date(0).toISOString(), token: "dead" }));
    const runs = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      run(tsx, [cli, "--server", url, "--state", a, "define", "--word", `race${i}`, "--text", "race write"], { timeout: 180000 })
        .then((r) => (r.stdout + r.stderr)).catch((e: any) => (e.stdout ?? "") + (e.stderr ?? ""))));
    const accepted = runs.filter((r) => r.includes("accepted"));
    assert.ok(accepted.length >= 1 && accepted.length < 8, runs.join("\n"));
    const heads = await (await fetch(`${url}/api/v1/identity-heads/${encodeURIComponent(identity)}?limit=200`)).json() as any;
    assert.equal(heads.heads.length, 1, JSON.stringify(heads));
    // A live PID with an old start time is a reused PID, not the owner.
    const sleeper = spawn("sleep", ["300"]);
    try {
      await writeFile(join(a, "lock"), JSON.stringify({ pid: sleeper.pid, started_at: new Date(0).toISOString() }));
      assert.match(await cmd(["--server", url, "--state", a, "define", "--word", "raceafter", "--text", "after pid reuse"]), /accepted/);
      // The same reused-PID lock can be cleared by hand.
      await writeFile(join(a, "lock"), JSON.stringify({ pid: sleeper.pid, started_at: new Date(0).toISOString() }));
      assert.match(await cmd(["--server", url, "--state", a, "unlock"]), /lock cleared/);
    } finally { sleeper.kill(); }
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a paused recoverer does not steal a lock won during its wait", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 8795);
  const sleeper = spawn("sleep", ["300"]);
  let w2: ReturnType<typeof spawn> | undefined;
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    const identity = (await cmd(["--server", url, "--state", a, "init"])).match(/ed25519:[a-f0-9]{64}/)![0];
    await cmd(["--server", url, "--state", a, "define", "--word", "pauseone", "--text", "before the pause"]);
    // Stale lock: a live process whose start tick does not match.
    await writeFile(join(a, "lock"), JSON.stringify({ pid: sleeper.pid, proc_start: 1, started_at: new Date(0).toISOString(), token: "stale-token" }));
    // Writer two judges the lock stale, then pauses on the test hook.
    const pauseFile = join(root, "pause");
    await writeFile(pauseFile, "pause");
    w2 = spawn(tsx, [cli, "--server", url, "--state", a, "define", "--word", "pausedword", "--text", "paused writer"], { env: { ...process.env, SYNTHETIC_ACTIVITY_TEST_PAUSE: pauseFile } });
    let w2Out = ""; w2.stdout!.on("data", (d) => (w2Out += d)); w2.stderr!.on("data", (d) => (w2Out += d));
    const w2Done = new Promise<number>((r) => w2!.on("exit", (code) => r(code ?? -1)));
    let w2AtLock = false;
    for (let i = 0; i < 3000 && !w2AtLock; i++) {
      if (w2.exitCode !== null) break;
      w2AtLock = (await readdir(a).catch(() => [] as string[])).some((n) => n.startsWith("lock.tmp-"));
      if (!w2AtLock) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(w2AtLock, `paused writer never reached lock recovery: ${w2Out}`);
    await new Promise((r) => setTimeout(r, 50));
    // Hold writer one's post until writer two wakes and observes writer one's lock.
    let reachedWinnerPost = false;
    let markWinnerPost!: () => void;
    const atWinnerPost = new Promise<void>((r) => { markWinnerPost = () => { reachedWinnerPost = true; r(); }; });
    let releaseWinnerPost!: () => void;
    const allowWinnerPost = new Promise<void>((r) => { releaseWinnerPost = r; });
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      if (req.method === "POST" && req.url === "/api/v1/events") { markWinnerPost(); await allowWinnerPost; }
      const upstream = await fetch(`http://127.0.0.1:8795${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
    await listenLocal(proxy, 8796);
    let w1Out = "", w1Code = -1, w2Code = -1;
    let w1: ReturnType<typeof spawn> | undefined;
    try {
      w1 = spawn(tsx, [cli, "--server", "http://127.0.0.1:8796", "--state", a, "define", "--word", "winnerword", "--text", "winning writer"]);
      w1.stdout!.on("data", (d) => (w1Out += d)); w1.stderr!.on("data", (d) => (w1Out += d));
      const w1Done = new Promise<number>((resolve, reject) => {
        w1!.once("error", reject);
        w1!.once("close", (code) => resolve(code ?? -1));
      });
      try {
        await Promise.race([
          atWinnerPost,
          w1Done.then((code) => {
            if (!reachedWinnerPost)
              throw new Error(`winning writer ended (code ${code}) before reaching POST /api/v1/events: ${w1Out}`);
          }),
        ]);
        const owner = JSON.parse(await readFile(join(a, "lock"), "utf8"));
        assert.notEqual(owner.token, "stale-token", "writer one never owned the lock");
        await rm(pauseFile, { force: true });
        w2Code = await w2Done;
      } finally {
        releaseWinnerPost();
      }
      w1Code = await w1Done;
    } finally { w1?.kill(); await new Promise<void>((r) => proxy.close(() => r())); }
    assert.equal(w1Code, 0, w1Out);
    assert.match(w1Out, /accepted/);
    // Writer two woke while writer one held the lock, so it refused without stealing.
    assert.equal(w2Code, 3, w2Out);
    // No two events of this identity share one previous list.
    const activity = await (await fetch(`${url}/api/v1/identities/${encodeURIComponent(identity)}/activity?accepted=1&limit=1000`)).json() as any;
    const own = [];
    for (const item of activity.items) own.push({ id: item.id, envelope: await (await fetch(`${url}/api/v1/events/${encodeURIComponent(item.id)}`)).json() });
    const seen = new Map<string, string>();
    for (const item of own) {
      const key = JSON.stringify(item.envelope.header.previous);
      assert.ok(!seen.has(key), `shared previous ${key} by ${seen.get(key)} and ${item.id}`);
      seen.set(key, item.id);
    }
    const heads = await (await fetch(`${url}/api/v1/identity-heads/${encodeURIComponent(identity)}?limit=200`)).json() as any;
    assert.equal(heads.heads.length, 1);
  } finally { sleeper.kill(); w2?.kill(); await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a writer killed at each lock step leaves a lock the next writer recovers", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    const identity = (await cmd(["--server", url, "--state", a, "init"])).match(/ed25519:[a-f0-9]{64}/)![0];
    await cmd(["--server", url, "--state", a, "define", "--word", "killbase", "--text", "before the kills"]);
    const killWriterAt = async (watch: (names: string[]) => boolean, word: string) => {
      const child = spawn(tsx, [cli, "--server", url, "--state", a, "define", "--word", word, "--text", "killed writer"], { detached: true });
      const done = new Promise((r) => child.on("exit", r));
      const deadline = Date.now() + 30000;
      let matched = false;
      while (Date.now() < deadline) {
        const names = await readdir(a).catch(() => [] as string[]);
        if (watch(names)) { matched = true; break; }
        await new Promise((r) => setTimeout(r, 1));
      }
      assert.ok(matched, `kill point for ${word} was never observed`);
      try { process.kill(-child.pid!, "SIGSTOP"); } catch {}
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
      await done;
    };
    // The first kill lands at whichever remnant of lock creation
    // exists when the watch fires: the private temp record, or the
    // published lock just after it. The second kill lands on the
    // published lock. Each remnant is one the next writer
    // recovers from.
    await killWriterAt((names) => names.some((n) => n.startsWith("lock.tmp-")) || names.includes("lock"), "killstep1");
    assert.match(await cmd(["--server", url, "--state", a, "define", "--word", "killstep1", "--text", "recovery one"]), /accepted/);
    await killWriterAt((names) => names.includes("lock"), "killstep2");
    assert.match(await cmd(["--server", url, "--state", a, "define", "--word", "killstep2", "--text", "recovery two"]), /accepted/);
    // No fork through any kill point.
    const activity = await (await fetch(`${url}/api/v1/identities/${encodeURIComponent(identity)}/activity?accepted=1&limit=1000`)).json() as any;
    const seen = new Map<string, string>();
    for (const item of activity.items) {
      const env = await (await fetch(`${url}/api/v1/events/${encodeURIComponent(item.id)}`)).json() as any;
      const key = JSON.stringify(env.header.previous);
      assert.ok(!seen.has(key), `shared previous ${key}`);
      seen.set(key, item.id);
    }
    const heads = await (await fetch(`${url}/api/v1/identity-heads/${encodeURIComponent(identity)}?limit=200`)).json() as any;
    assert.equal(heads.heads.length, 1);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a pin without evidence and a larger unrelated server are refused at init", async () => {
  const root = await rootOf();
  const s1 = await startServer(join(root, "one"), 8795);
  const s2 = await startServer(join(root, "two"), 8796);
  try {
    const a = join(root, "a");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "define", "--word", "evidone", "--text", "base event one"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "define", "--word", "evidtwo", "--text", "base event two"]);
    const pinFile = join(root, "pins", "base-pin.json");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "--pin", pinFile, "pin-base"]);
    // The second server holds more events, and none of the pinned base.
    // Own parent: the pin from server 8795 lives beside state "a".
    const b = join(root, "unrelated", "id");
    await cmd(["--server", "http://127.0.0.1:8796", "--state", b, "init"]);
    for (const w of ["unrelone", "unreltwo", "unrelthree"]) await cmd(["--server", "http://127.0.0.1:8796", "--state", b, "define", "--word", w, "--text", "unrelated event"]);
    const c = join(root, "c");
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "--state", c, "--pin", pinFile, "init"]), /refused: base pin does not match this server/);
    assert.equal(existsSync(join(c, "identity.json")), false);
    // A pin file with no base evidence is refused as well.
    const barePin = join(root, "pins", "bare.json");
    await mkdir(join(root, "pins"), { recursive: true });
    await writeFile(barePin, JSON.stringify({ base_snapshot: "sha256:" + "0".repeat(64), base_inventory: "sha256:" + "0".repeat(64) }));
    const d = join(root, "d");
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8795", "--state", d, "--pin", barePin, "init"]), /refused: pin base_inventory_digest is missing/);
    assert.equal(existsSync(join(d, "identity.json")), false);
  } finally { await s1.close(); await s2.close(); await rm(root, { recursive: true, force: true }); }
});

test("an inventory that changes during the manifest wait is refused with no post", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  try {
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    const a = join(root, "a");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "define", "--word", "waitone", "--text", "waiting capture"]);
    const cap = join(root, "capture");
    await cmd(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", cap]);
    const target = await startServer(join(root, "target"), 8796); servers.push(target);
    const pinManifest = await (await fetch("http://127.0.0.1:8796/api/v1/manifest")).json();
    const staleManifest = { ...pinManifest, snapshot: "sha256:" + "f".repeat(64) };
    const foreign = createEvent(new Uint8Array(32).fill(105), [], "3".repeat(32), { kind: "identity.merge" }, null);
    let foreignAdmitted = false;
    const proxy = createServer(async (req, res) => {
      if (req.url === "/synthetic-disposable") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ disposable: true })); return; }
      if (req.url === "/api/v1/manifest") {
        if (!foreignAdmitted) {
          foreignAdmitted = true;
          const posted = await fetch("http://127.0.0.1:8796/api/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(foreign) });
          assert.ok(posted.ok, await posted.text());
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(staleManifest));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(pinManifest));
        return;
      }
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const upstream = await fetch(`http://127.0.0.1:8796${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
    await listenLocal(proxy, 8797);
    try {
      const restore = await cmdFail(["--server", "http://127.0.0.1:8797", "restore", "--capture", cap, "--wait-ms", "60000"]);
      assert.match(restore, /refused: inventory changed while waiting for the manifest: events: server holds \d+ digest sha256:[0-9a-f]+, expected \d+ digest sha256:[0-9a-f]+/);
      assert.ok(foreignAdmitted);
      const ids = ((await (await fetch("http://127.0.0.1:8796/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
      assert.equal(ids.length, 1);
    } finally { await new Promise<void>((r) => proxy.close(() => r())); }
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("envelope-only inventory is repaired and proved, foreign partial writes nothing, delayed manifest resumes", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  try {
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    const a = join(root, "a");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "define", "--word", "bodyone", "--text", "a body that must be present"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Body A"]);
    const cap = join(root, "capture");
    await cmd(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", cap]);
    const transports = (await readFile(join(cap, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const defTransport = transports.find((t: any) => t.envelope.header.action.kind === "definition.publish");
    // Envelope-only target: same IDs, no bodies.
    const s2 = await startServer(join(root, "envonly"), 8796); servers.push(s2);
    await s2.service.admitMany(transports.map((t: any) => utf8(JSON.stringify({ envelope: t.envelope, body: null }))));
    const hash = defTransport.envelope.header.content.hash;
    assert.equal((await fetch(`http://127.0.0.1:8796/api/v1/bodies/${encodeURIComponent(hash)}`)).status, 404);
    // The reuse check reposts the full transports, then proves bodies.
    assert.match(await cmd(["--server", "http://127.0.0.1:8796", "reuse-check", "--capture", cap]), /^reusable$/m);
    assert.equal((await fetch(`http://127.0.0.1:8796/api/v1/bodies/${encodeURIComponent(hash)}`)).status, 200);
    // Foreign partial: a foreign event and one captured event. No write may happen.
    const s3 = await startServer(join(root, "foreign"), 8797); servers.push(s3);
    const f = join(root, "foreign-home", "id");
    await cmd(["--server", "http://127.0.0.1:8797", "--state", f, "init"]);
    await cmd(["--server", "http://127.0.0.1:8797", "--state", f, "define", "--word", "foreignword", "--text", "not the base"]);
    assert.ok((await fetch("http://127.0.0.1:8797/api/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(transports[0]) })).ok);
    const countBefore = ((await (await fetch("http://127.0.0.1:8797/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids.length;
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8797", "restore", "--capture", cap]), /refused: partial restore does not hold the pinned base; refusing to write/);
    const idsAfter = ((await (await fetch("http://127.0.0.1:8797/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.equal(idsAfter.length, countBefore);
    assert.ok(!idsAfter.includes(transports[1].envelope.id));
    // Delayed manifest: a proxy reports the pinned base manifest while
    // the target already holds one captured event.
    const s4 = await startServer(join(root, "delayed"), 8798); servers.push(s4);
    const baseManifest = await (await fetch("http://127.0.0.1:8798/api/v1/manifest")).json();
    assert.ok((await fetch("http://127.0.0.1:8798/api/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(transports[0]) })).ok);
    const proxy = createServer(async (req, res) => {
      if (req.url === "/synthetic-disposable") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ disposable: true })); return; }
      if (req.url === "/api/v1/manifest") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(baseManifest)); return; }
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const upstream = await fetch(`http://127.0.0.1:8798${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
    await listenLocal(proxy, 8799);
    try {
      assert.match(await cmd(["--server", "http://127.0.0.1:8799", "restore", "--capture", cap]), /restored .* resumed=1/);
    } finally { await new Promise<void>((r) => proxy.close(() => r())); }
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a bad loaded-view file and a pin for another server are refused", async () => {
  const root = await rootOf();
  // Unparsable loaded-view file.
  const bad = join(root, "bad"); await mkdir(bad, { recursive: true });
  await writeFile(join(bad, "disposable.json"), JSON.stringify({ disposable: true }));
  await writeFile(join(bad, "loaded-view.json"), "{");
  await assert.rejects(() => startServer(bad, 8795));
  // A loaded view that names no retained event or selection.
  const ghost = join(root, "ghost"); await mkdir(ghost, { recursive: true });
  await writeFile(join(ghost, "disposable.json"), JSON.stringify({ disposable: true }));
  await writeFile(join(ghost, "loaded-view.json"), JSON.stringify({ version: 1, view: "jve1:" + "0".repeat(64), selection: "sha256:" + "0".repeat(64) }));
  await assert.rejects(() => startServer(ghost, 8795), /not retained|invalid/);
  // Two servers on one data directory: the second start is refused.
  const s = await startServer(join(root, "data"), 8795);
  try {
    await assert.rejects(() => startServer(join(root, "data"), 8796), /in use/);
    // A pin taken on one server refuses a fresh identity on another.
    // The pin is taken after a first event, so its snapshot differs
    // from a fresh empty server.
    const a = join(root, "run", "a");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "define", "--word", "pinone", "--text", "pin source event"]);
    const pinFile = join(root, "run", "base-pin2.json");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "--pin", pinFile, "pin-base"]);
    const s2 = await startServer(join(root, "other"), 8796);
    try {
      const b = join(root, "run2", "b");
      assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "--state", b, "--pin", pinFile, "init"]), /refused: base pin does not match this server/);
      assert.equal(existsSync(join(b, "identity.json")), false);
    } finally { await s2.close(); }
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("marker content, capture base proof, pin evidence, manifest fields, unlock, disconnect, history, guard forms", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  try {
    // A marker that says false, and a marker that does not parse, refuse startup.
    for (const [name, content] of [["false", JSON.stringify({ disposable: false })], ["corrupt", "{"]] as const) {
      const dir = join(root, name); await mkdir(join(dir, "objects"), { recursive: true });
      await writeFile(join(dir, "disposable.json"), content);
      await assert.rejects(() => startServer(dir, 8795), /disposable/);
    }
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a"), b = join(root, "b");
    await cmd(["--server", url, "--state", a, "init"]);
    await cmd(["--server", url, "--state", b, "init"]);
    const longText = "x1 " + "is a very long rehearsal definition ".repeat(12) + "for x2";
    const defOut = await cmd(["--server", url, "--state", a, "define", "--word", "guardword", "--text", longText, "--gloss", "guard"]);
    const defId = defOut.match(/jve1:[a-f0-9]{64}/)![0];
    await cmd(["--server", url, "--state", b, "define", "--word", "guardtwo", "--text", "second guard word"]);
    // Capture with one folder left out refuses and names the mismatch.
    assert.match(await cmdFail(["--server", url, "capture", "--state", a, "--out", join(root, "capbad")]), /refused: capture base does not match the pin/);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", url, "capture", "--state", a, "--state", b, "--out", cap]), /captured/);
    // A manifest that misses one required field refuses with no post.
    const broken = join(root, "broken"); await cp(cap, broken, { recursive: true });
    const bm = JSON.parse(await readFile(join(broken, "manifest.json"), "utf8")); delete bm.expected_final_inventory_digest;
    await writeFile(join(broken, "manifest.json"), JSON.stringify(bm, null, 2));
    const s2 = await startServer(join(root, "fresh"), 8796); servers.push(s2);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "restore", "--capture", broken, "--wait-ms", "200"]), /refused: capture manifest is missing a required field/);
    const freshIds = ((await (await fetch("http://127.0.0.1:8796/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.equal(freshIds.length, 0);
    // A corrupt capture is a reuse failure, not a plain error.
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "reuse-check", "--capture", join(root, "nope")]), /not reusable: capture cannot be read/);
    // An unreadable lock record counts as live unless forced.
    await writeFile(join(a, "lock"), "garbage-not-json");
    assert.match(await cmdFail(["--server", url, "--state", a, "unlock"]), /refused: the lock record cannot be read/);
    assert.match(await cmd(["--server", url, "--state", a, "unlock", "--force"]), /lock cleared/);
    // A pin list that disagrees with the saved manifest refuses init and pin-base.
    const pinFile = join(root, "base-pin.json");
    const idsPath = pinFile + ".ids";
    const idsText = await readFile(idsPath, "utf8");
    await writeFile(idsPath, "jve1:" + "0".repeat(64) + "\n");
    const late = join(root, "late");
    assert.match(await cmdFail(["--server", url, "--state", late, "--pin", pinFile, "init"]), /refused: pin base_event_count does not match the saved manifest/);
    assert.match(await cmdFail(["--server", url, "--state", a, "--pin", pinFile, "pin-base"]), /refused: pin base_event_count does not match the saved manifest/);
    await writeFile(idsPath, idsText);
    // An explicit missing pin refuses init.
    assert.match(await cmdFail(["--server", url, "--state", late, "--pin", join(root, "missing.json"), "init"]), /refused: base pin file not found/);
    // A client that disconnects during its request body does not crash the adapter.
    await new Promise<void>((resolve) => {
      const sock = connect(8795, "127.0.0.1", () => { sock.write("POST /api/v1/events HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{\"partial\":"); sock.destroy(); resolve(); });
      sock.on("error", () => resolve());
    });
    assert.equal((await fetch(url + "/synthetic-disposable")).status, 200);
    assert.match(await cmd(["--server", url, "--state", a, "define", "--word", "guardthree", "--text", "after the disconnect"]), /accepted/);
    // History prints the latest actions, so the newest event is present.
    let lastId = "";
    for (let i = 0; i < 22; i++) { const out = await cmd(["--server", url, "--state", b, "profile", "--name", `Guard B ${i}`]); lastId = out.match(/jve1:[a-f0-9]{64}/)![0]; }
    const hist = await cmd(["--server", url, "--state", b, "history", "--limit", "5"]);
    assert.equal(hist.trim().split("\n").length, 5, hist);
    assert.ok(hist.includes(lastId), hist);
    // The documented ::1 form passes the loopback guard.
    assert.match(await cmd(["--server", "http://[::1]:8795", "--state", a, "whoami"]), /ed25519:/);
    // An environment proxy setting is refused before any request.
    try { await run(tsx, [cli, "--server", url, "--state", a, "whoami"], { timeout: 60000, env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9" } }); assert.fail("proxy run should refuse"); }
    catch (e: any) { assert.match((e.stdout ?? "") + (e.stderr ?? ""), /refused: environment proxy support is on/); }
    // Invalid limits are refused.
    assert.match(await cmdFail(["--server", url, "--state", a, "recent", "--limit", "abc"]), /refused: --limit must be an integer/);
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("show --full prints a complete long definition", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  try {
    const s1 = await startServer(join(root, "data"), 8795); servers.push(s1);
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    const idA = (await cmd(["--server", url, "--state", a, "init"])).match(/ed25519:[a-f0-9]{64}/)![0];
    const longText = "x1 " + "is a very long rehearsal definition ".repeat(12) + "for x2";
    await cmd(["--server", url, "--state", a, "define", "--word", "fullword", "--text", longText, "--gloss", "full"]);
    await cmd(["--server", url, "--state", a, "view", "--name", "Full view", "--root", `${idA}=1/1`]);
    const inv = await (await fetch(url + "/api/v1/records?limit=50")).json() as any;
    const viewId = inv.items.find((i: any) => i.envelope.header.action.kind === "view.publish").id;
    await s1.close(); servers.splice(servers.indexOf(s1), 1);
    const s2 = await startServer(join(root, "data"), 8795, viewId); servers.push(s2);
    const short = await cmd(["--server", url, "--state", a, "show", "fullword"]);
    assert.ok(!short.includes(longText), short);
    const full = await cmd(["--server", url, "--state", a, "--full", "show", "fullword"]);
    assert.ok(full.includes(longText), full.slice(0, 400));
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("capture takes its snapshot from the admitted inventory, not the lagging manifest", async () => {
  const root = await rootOf();
  const s1 = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    await cmd(["--server", url, "--state", a, "init"]);
    await cmd(["--server", url, "--state", a, "define", "--word", "lagone", "--text", "first lag event"]);
    const staleManifest = await (await fetch(url + "/api/v1/manifest")).json() as any;
    const second = await cmd(["--server", url, "--state", a, "define", "--word", "lagtwo", "--text", "newest lag event"]);
    const secondId = second.match(/jve1:[a-f0-9]{64}/)![0];
    // A proxy that reports the stale manifest snapshot, as a rich
    // server does while materialization lags admission.
    const proxy = createServer(async (req, res) => {
      if (req.url === "/synthetic-disposable") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ disposable: true })); return; }
      if (req.url === "/api/v1/manifest") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(staleManifest)); return; }
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const upstream = await fetch(`http://127.0.0.1:8795${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
    await listenLocal(proxy, 8796);
    try {
      const cap = join(root, "capture");
      assert.match(await cmd(["--server", "http://127.0.0.1:8796", "capture", "--state", a, "--out", cap]), /captured 2 events/);
      const events = await readFile(join(cap, "events.jsonl"), "utf8");
      assert.ok(events.includes(secondId), events);
    } finally { await new Promise<void>((r) => proxy.close(() => r())); }
  } finally { await s1.close(); await rm(root, { recursive: true, force: true }); }
});

test("capture refuses when a writer admits after the first inventory page, and writes no files", async () => {
  const root = await rootOf();
  const s1 = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    await cmd(["--server", url, "--state", a, "init"]);
    await cmd(["--server", url, "--state", a, "define", "--word", "stillone", "--text", "before capture"]);
    // Pre-build a second event from the same identity, to be
    // admitted by the proxy right after capture's first page.
    const identity = JSON.parse(await readFile(join(a, "identity.json"), "utf8"));
    const heads = (await (await fetch(`${url}/api/v1/identity-heads/${encodeURIComponent(identity.identity)}?limit=200`)).json() as any).heads;
    const { createEvent, wordId } = await import("../../packages/core/src/index.ts");
    const body = { word: { language: "jbo", spelling: "stilltwo" }, language: "en", text: [["writer still active"]], frame: null, glosses: [{ language: "en", text: "writer still active", sense: null }], notes: [], classification: { kind: "other", selmaho: [] }, license: { expression: "CC0-1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/", attribution: "" }, legacy: null };
    const late = createEvent(new Uint8Array(Buffer.from(identity.seed, "hex")), heads, "f".repeat(32), { kind: "definition.publish", word: wordId({ language: "jbo", spelling: "stilltwo" }), language: "en", parents: [], origin: "native" }, body);
    let admitted = false;
    const proxy = createServer(async (req, res) => {
      if (req.url === "/synthetic-disposable") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ disposable: true })); return; }
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const upstream = await fetch(`http://127.0.0.1:8795${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (!admitted && req.method === "GET" && req.url?.startsWith("/api/v1/inventory")) {
        admitted = true;
        const posted = await fetch("http://127.0.0.1:8795/api/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(late) });
        assert.ok(posted.ok, await posted.text());
      }
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(bytes);
    });
    await listenLocal(proxy, 8796);
    try {
      const cap = join(root, "capture");
      assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "capture", "--state", a, "--out", cap]), /refused: writers are still active \(the admitted snapshot changed during capture\); stop them and capture again/);
      assert.equal(existsSync(cap), false);
      assert.ok(admitted);
    } finally { await new Promise<void>((r) => proxy.close(() => r())); }
  } finally { await s1.close(); await rm(root, { recursive: true, force: true }); }
});

test("existing-identity backfill checks the pin, and a missing pin prints a note", async () => {
  const root = await rootOf();
  const s1 = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    await cmd(["--server", url, "--state", a, "init"]);
    await cmd(["--server", url, "--state", a, "define", "--word", "backone", "--text", "backfill source"]);
    // An old identity record without the evidence fields.
    const old = JSON.parse(await readFile(join(a, "identity.json"), "utf8"));
    delete old.base_event_count; delete old.base_inventory_digest;
    const b = join(root, "b"); await mkdir(b, { recursive: true });
    await writeFile(join(b, "identity.json"), JSON.stringify(old, null, 2));
    await cmd(["--server", url, "--state", b, "init"]);
    const filled = JSON.parse(await readFile(join(b, "identity.json"), "utf8"));
    assert.ok(Number.isInteger(filled.base_event_count) && typeof filled.base_inventory_digest === "string", JSON.stringify(filled));
    // The backfilled identity joins a capture.
    assert.match(await cmd(["--server", url, "capture", "--state", a, "--state", b, "--out", join(root, "cap")]), /captured/);
    // A missing explicit pin is a refusal. An absent default pin still prints a note.
    const c = join(root, "c"); await mkdir(c, { recursive: true });
    await writeFile(join(c, "identity.json"), JSON.stringify(old, null, 2));
    assert.match(await cmdFail(["--server", url, "--state", c, "--pin", join(root, "missing-pin.json"), "init"]), /refused: base pin file not found/);
    const orphan = join(root, "orphan", "c"); await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, "identity.json"), JSON.stringify(old, null, 2));
    assert.match(await cmd(["--server", url, "--state", orphan, "init"]), /note: no base pin file/);
    // A pin that does not match the identity's base refuses.
    const wrong = JSON.parse(await readFile(join(b, "identity.json"), "utf8"));
    wrong.base_snapshot = "sha256:" + "0".repeat(64);
    delete wrong.base_event_count; delete wrong.base_inventory_digest;
    const d = join(root, "d"); await mkdir(d, { recursive: true });
    await writeFile(join(d, "identity.json"), JSON.stringify(wrong, null, 2));
    assert.match(await cmdFail(["--server", url, "--state", d, "init"]), /refused: identity base_snapshot does not match the base pin/);
  } finally { await s1.close(); await rm(root, { recursive: true, force: true }); }
});

test("a kit writer that starts during capture is refused, and the capture holds exactly snapshot S", async () => {
  const root = await rootOf();
  const s1 = await startServer(join(root, "data"), 8795);
  try {
    const url = "http://127.0.0.1:8795";
    const a = join(root, "a");
    await cmd(["--server", url, "--state", a, "init"]);
    await cmd(["--server", url, "--state", a, "define", "--word", "capone", "--text", "capture point one"]);
    await cmd(["--server", url, "--state", a, "define", "--word", "captwo", "--text", "capture point two"]);
    // Hold capture's first inventory answer until the writer attempts its lock.
    let reachedInventory = false;
    let markAtInventory!: () => void;
    const atInventory = new Promise<void>((r) => { markAtInventory = () => { reachedInventory = true; r(); }; });
    let releaseCapture!: () => void;
    const writerChecked = new Promise<void>((r) => { releaseCapture = r; });
    let pausedOnce = false;
    const proxy = createServer(async (req, res) => {
      if (req.url === "/synthetic-disposable") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ disposable: true })); return; }
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const upstream = await fetch(`http://127.0.0.1:8795${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (!pausedOnce && req.url?.startsWith("/api/v1/inventory")) {
        pausedOnce = true;
        markAtInventory();
        await writerChecked;
      }
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(bytes);
    });
    await listenLocal(proxy, 8796);
    try {
      const cap = join(root, "capture");
      const captureRun = cmdResult(["--server", "http://127.0.0.1:8796", "capture", "--state", a, "--out", cap]);
      let writerOut = "";
      try {
        await Promise.race([
          atInventory,
          captureRun.then(({ code, out }) => {
            if (!reachedInventory)
              throw new Error(`capture ended (code ${code}) before reaching /api/v1/inventory: ${out}`);
          }),
        ]);
        assert.ok(existsSync(join(a, "lock")), "capture never took the write lock");
        writerOut = await cmdFail(["--server", url, "--state", a, "define", "--word", "capthree", "--text", "during capture"]);
      } finally {
        releaseCapture();
      }
      assert.match(writerOut, /refused: another write is in progress for this state folder/);
      const { out: captureOut } = await captureRun;
      const m = captureOut.match(/captured (\d+) events snapshot=(\S+)/);
      assert.ok(m, captureOut);
      // The capture holds every synthetic event of snapshot S, and only those.
      const identity = JSON.parse(await readFile(join(a, "identity.json"), "utf8"));
      const atS = await (await fetch(`${url}/api/v1/identities/${encodeURIComponent(identity.identity)}/activity?accepted=1&limit=200&snapshot=${encodeURIComponent(m[2])}`)).json() as any;
      const want = atS.items.map((i: any) => i.id).sort();
      const got = (await readFile(join(cap, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l).envelope.id).sort();
      assert.deepEqual(got, want);
      const manifest = JSON.parse(await readFile(join(cap, "manifest.json"), "utf8"));
      assert.equal(manifest.capture_snapshot, m[2]);
      // After capture, the same writer succeeds.
      assert.match(await cmd(["--server", url, "--state", a, "define", "--word", "capthree", "--text", "during capture"]), /accepted/);
    } finally { await new Promise<void>((r) => proxy.close(() => r())); }
  } finally { await s1.close(); await rm(root, { recursive: true, force: true }); }
});

test("full base proof: missing or added base bodies and selections refuse before any post", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  const post = async (port: number, ev: any) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev) });
    assert.ok(r.ok, await r.text());
  };
  const eventCount = async (port: number) => ((await (await fetch(`http://127.0.0.1:${port}/api/v1/inventory?kind=events&limit=1000`)).json() as any).ids as string[]).length;
  try {
    // Source: one base profile with body and selection, then two
    // synthetic profiles with bodies of their own.
    const base = createEvent(new Uint8Array(32).fill(103), [], "1".repeat(32), { kind: "identity.profile" }, { name: "Base profile", bio: [], links: [] });
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    await post(8795, base);
    const sel = await fetch("http://127.0.0.1:8795/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(sel.ok, await sel.text());
    const a = join(root, "persona");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Synthetic one"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Synthetic two"]);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", cap]), /captured 2 events/);
    const transports = (await readFile(join(cap, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const baseHash = base.envelope.header.content.hash;

    // Partial restore, base body missing: refuse, and post nothing.
    const s2 = await startServer(join(root, "missing-body"), 8796); servers.push(s2);
    await post(8796, { ...base, body: null });
    const selM = await fetch("http://127.0.0.1:8796/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(selM.ok, await selM.text());
    await post(8796, transports[0]);
    const beforeMissing = await eventCount(8796);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "reuse-check", "--capture", cap]), /not reusable: base bodies do not match the pin/);
    assert.equal(await eventCount(8796), beforeMissing);
    // Completed restore, base body missing: refuse too.
    await post(8796, transports[1]);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "reuse-check", "--capture", cap]), /not reusable: base bodies do not match the pin/);
    assert.equal((await fetch(`http://127.0.0.1:8796/api/v1/bodies/${baseHash}`)).status, 404);

    // Partial restore, base selection missing: refuse, post nothing.
    const s3 = await startServer(join(root, "missing-selection"), 8797); servers.push(s3);
    await post(8797, base);
    await post(8797, transports[0]);
    const beforeSel = await eventCount(8797);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8797", "reuse-check", "--capture", cap]), /not reusable: base import selections do not match the pin/);
    assert.equal(await eventCount(8797), beforeSel);
    // Completed restore, base selection missing: refuse too.
    for (const t of transports.slice(1)) await post(8797, t);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8797", "reuse-check", "--capture", cap]), /not reusable: base import selections do not match the pin/);

    // Missing captured bodies stay repairable when the base is exact.
    const s4 = await startServer(join(root, "repair"), 8798); servers.push(s4);
    await post(8798, base);
    const sel2 = await fetch("http://127.0.0.1:8798/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(sel2.ok, await sel2.text());
    for (const t of transports) await post(8798, { ...t, body: null });
    assert.match(await cmd(["--server", "http://127.0.0.1:8798", "reuse-check", "--capture", cap]), /^reusable$/m);
    assert.equal((await fetch(`http://127.0.0.1:8798/api/v1/bodies/${baseHash}`)).status, 200);

    // Shared body hash: a synthetic profile with the same body as the
    // base. A target that holds the envelopes without any of the
    // bodies is repaired by the repost, shared hash included.
    const base2 = createEvent(new Uint8Array(32).fill(105), [], "3".repeat(32), { kind: "identity.profile" }, { name: "Base profile", bio: [], links: [] });
    const s5 = await startServer(join(root, "shared-src"), 8799); servers.push(s5);
    await post(8799, base2);
    const e = join(root, "shared-run", "persona");
    await cmd(["--server", "http://127.0.0.1:8799", "--state", e, "init"]);
    await cmd(["--server", "http://127.0.0.1:8799", "--state", e, "profile", "--name", "Base profile"]);
    await cmd(["--server", "http://127.0.0.1:8799", "--state", e, "profile", "--name", "Shared other"]);
    const sharedCap = join(root, "shared-capture");
    assert.match(await cmd(["--server", "http://127.0.0.1:8799", "capture", "--state", e, "--out", sharedCap]), /captured 2 events/);
    const sharedTransports = (await readFile(join(sharedCap, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(sharedTransports.some((t: any) => t.envelope.header?.content?.hash === base2.envelope.header.content.hash), "no captured event shares the base body hash");
    await s5.close(); servers.splice(servers.indexOf(s5), 1);
    const s6 = await startServer(join(root, "shared-repair"), 8799); servers.push(s6);
    await post(8799, { ...base2, body: null });
    for (const t of sharedTransports) await post(8799, { ...t, body: null });
    assert.match(await cmd(["--server", "http://127.0.0.1:8799", "reuse-check", "--capture", sharedCap]), /^reusable$/m);
    assert.equal((await fetch(`http://127.0.0.1:8799/api/v1/bodies/${base2.envelope.header.content.hash}`)).status, 200);
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("changed base before capture refuses, added base body refuses restore, empty capture enforces the pin", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  const post = async (port: number, ev: any) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev) });
    assert.ok(r.ok, await r.text());
  };
  try {
    const base = createEvent(new Uint8Array(32).fill(104), [], "2".repeat(32), { kind: "identity.profile" }, { name: "Base profile", bio: [], links: [] });
    // Base body supplied after the pin: capture must refuse.
    const s1 = await startServer(join(root, "late-body"), 8795); servers.push(s1);
    await post(8795, { ...base, body: null });
    const a = join(root, "run-a", "persona");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await post(8795, base);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Late body synthetic"]);
    const lateCap = join(root, "late-capture");
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", lateCap]), /refused: capture base bodies do not match the pin/);
    assert.equal(existsSync(join(lateCap, "manifest.json")), false);

    // Capture from the envelope-only base, then a target that holds
    // the base body the pin does not have: refuse before any post.
    const s2 = await startServer(join(root, "env-base"), 8796); servers.push(s2);
    await post(8796, { ...base, body: null });
    const b = join(root, "run-b", "persona");
    await cmd(["--server", "http://127.0.0.1:8796", "--state", b, "init"]);
    await cmd(["--server", "http://127.0.0.1:8796", "--state", b, "profile", "--name", "Env base synthetic"]);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", "http://127.0.0.1:8796", "capture", "--state", b, "--out", cap]), /captured 1 events/);
    const transports = (await readFile(join(cap, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const s3 = await startServer(join(root, "added-body"), 8797); servers.push(s3);
    await post(8797, base);
    await post(8797, transports[0]);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8797", "reuse-check", "--capture", cap]), /not reusable: base bodies do not match the pin/);

    // Base selection added after the pin: capture must refuse.
    const s4 = await startServer(join(root, "late-selection"), 8798); servers.push(s4);
    await post(8798, base);
    const c = join(root, "run-c", "persona");
    await cmd(["--server", "http://127.0.0.1:8798", "--state", c, "init"]);
    const sel = await fetch("http://127.0.0.1:8798/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(sel.ok, await sel.text());
    await cmd(["--server", "http://127.0.0.1:8798", "--state", c, "profile", "--name", "Late selection synthetic"]);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8798", "capture", "--state", c, "--out", join(root, "sel-capture")]), /refused: capture base import selections do not match the pin/);

    // Empty capture: no synthetic events, still the full pin proof.
    const s5 = await startServer(join(root, "empty-src"), 8799); servers.push(s5);
    await post(8799, base);
    const selE = await fetch("http://127.0.0.1:8799/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(selE.ok, await selE.text());
    const d = join(root, "run-d", "persona");
    await cmd(["--server", "http://127.0.0.1:8799", "--state", d, "init"]);
    const emptyCap = join(root, "empty-capture");
    assert.match(await cmd(["--server", "http://127.0.0.1:8799", "capture", "--state", d, "--out", emptyCap]), /captured 0 events/);
    await s5.close(); servers.splice(servers.indexOf(s5), 1);
    const s6 = await startServer(join(root, "empty-exact"), 8799); servers.push(s6);
    await post(8799, base);
    const selE2 = await fetch("http://127.0.0.1:8799/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(selE2.ok, await selE2.text());
    assert.match(await cmd(["--server", "http://127.0.0.1:8799", "reuse-check", "--capture", emptyCap]), /^reusable$/m);
    await s6.close(); servers.splice(servers.indexOf(s6), 1);
    const s7 = await startServer(join(root, "empty-wrong"), 8799); servers.push(s7);
    await post(8799, { ...base, body: null });
    const selE3 = await fetch("http://127.0.0.1:8799/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([base.envelope.id]) });
    assert.ok(selE3.ok, await selE3.text());
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8799", "reuse-check", "--capture", emptyCap]), /not reusable: base bodies do not match the pin/);
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("fresh target missing a base body shared with the capture refuses by component, with no post", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  const post = async (port: number, ev: any) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev) });
    assert.ok(r.ok, await r.text());
  };
  const eventCount = async (port: number) => ((await (await fetch(`http://127.0.0.1:${port}/api/v1/inventory?kind=events&limit=1000`)).json() as any).ids as string[]).length;
  try {
    // Pin a base with one profile body. Capture two profiles, one
    // with the identical body and one with another body.
    const base = createEvent(new Uint8Array(32).fill(106), [], "4".repeat(32), { kind: "identity.profile" }, { name: "Base profile", bio: [], links: [] });
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    await post(8795, base);
    const a = join(root, "persona");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Base profile"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Other body"]);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", cap]), /captured 2 events/);
    // Fresh target: only the base envelope, without its body. A
    // fresh target must be exactly the pinned base, so restore
    // refuses, names the missing component, and posts nothing.
    // Repair of the shared hash applies only to a restore that
    // already started on a correct base.
    const s2 = await startServer(join(root, "fresh"), 8796); servers.push(s2);
    await post(8796, { ...base, body: null });
    const before = await eventCount(8796);
    assert.match(await cmdFail(["--server", "http://127.0.0.1:8796", "restore", "--capture", cap, "--wait-ms", "0"]), /refused: base bodies do not match the pin/);
    assert.equal(await eventCount(8796), before);
    assert.equal((await fetch(`http://127.0.0.1:8796/api/v1/bodies/${base.envelope.header.content.hash}`)).status, 404);
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("shared body supplied during the fresh manifest wait refuses, with zero restore posts", async () => {
  const root = await rootOf();
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  const post = async (port: number, ev: any) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev) });
    assert.ok(r.ok, await r.text());
  };
  try {
    // Pin a base event whose body is absent. Capture one synthetic
    // profile whose body uses the same hash.
    const base = createEvent(new Uint8Array(32).fill(107), [], "5".repeat(32), { kind: "identity.profile" }, { name: "Shared late body", bio: [], links: [] });
    const s1 = await startServer(join(root, "src"), 8795); servers.push(s1);
    await post(8795, { ...base, body: null });
    const a = join(root, "persona");
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "init"]);
    await cmd(["--server", "http://127.0.0.1:8795", "--state", a, "profile", "--name", "Shared late body"]);
    const cap = join(root, "capture");
    assert.match(await cmd(["--server", "http://127.0.0.1:8795", "capture", "--state", a, "--out", cap]), /captured 1 events/);
    // Exact fresh target: only the base envelope, no body. A proxy
    // returns the real manifest, then an outside post supplies the
    // shared body before restore reads the inventory again. The
    // second fresh read must compare the complete body set, so
    // restore refuses and posts nothing.
    const s2 = await startServer(join(root, "target"), 8796); servers.push(s2);
    await post(8796, { ...base, body: null });
    let injected = false, restorePosts = 0;
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      if (req.method === "POST") restorePosts++;
      const upstream = await fetch(`http://127.0.0.1:8796${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (req.url === "/api/v1/manifest" && !injected) { injected = true; await post(8796, base); }
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(bytes);
    });
    await listenLocal(proxy, 8797);
    try {
      const changed = await cmdFail(["--server", "http://127.0.0.1:8797", "restore", "--capture", cap, "--wait-ms", "0"]);
      assert.match(changed, /refused: inventory changed while waiting for the manifest: bodies: server holds \d+ digest sha256:[0-9a-f]+, expected \d+ digest sha256:[0-9a-f]+/);
      assert.doesNotMatch(changed, /events: server holds/);
      assert.equal(restorePosts, 0);
      const inv = await (await fetch("http://127.0.0.1:8796/api/v1/inventory?kind=events&limit=1000")).json() as any;
      assert.equal(inv.ids.length, 1);
    } finally { await new Promise<void>((r) => proxy.close(() => r())); }
  } finally { for (const s of servers) await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a crash during identity backfill keeps the old identity file", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 9620);
  try {
    const url = "http://127.0.0.1:9620";
    const state = join(root, "a");
    await cmd(["--server", url, "--state", state, "init"]);
    const path = join(state, "identity.json");
    const original = JSON.parse(await readFile(path, "utf8"));
    for (const key of ["base_event_count", "base_inventory_digest", "base_body_count", "base_body_digest", "base_selection_count", "base_selection_digest"]) delete original[key];
    await writeFile(path, JSON.stringify(original, null, 2) + "\n");
    const crashed = await cmdResult(["--server", url, "--state", state, "init"], { env: { ...process.env, SYNTHETIC_ACTIVITY_TEST_CRASH: "identity.json" } });
    assert.equal(crashed.code, 86, crashed.out);
    assert.match(crashed.out, /test crash: stopped before publishing the file/);
    const kept = JSON.parse(await readFile(path, "utf8"));
    assert.equal(kept.identity, original.identity);
    assert.equal(Object.hasOwn(kept, "base_event_count"), false);
    const again = await cmd(["--server", url, "--state", state, "init"]);
    assert.match(again, new RegExp(original.identity));
    const filled = JSON.parse(await readFile(path, "utf8"));
    assert.equal(filled.base_event_count, 0);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("capture of one folder under two names takes one lock", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 9621);
  try {
    const url = "http://127.0.0.1:9621";
    const abs = join(root, "a");
    await cmd(["--server", url, "--state", abs, "init"]);
    await cmd(["--server", url, "--state", abs, "define", "--word", "captwo", "--text", "one folder"]);
    const out1 = join(root, "cap1");
    const relative = await cmdResult(["--server", url, "capture", "--state", "a", "--state", abs, "--out", out1], { cwd: root });
    assert.equal(relative.code, 0, relative.out);
    assert.match(relative.out, /captured/);
    assert.doesNotMatch(relative.out, /another write is in progress/);
    const link = join(root, "alink");
    await symlink(abs, link);
    const out2 = join(root, "cap2");
    const viaLink = await cmd(["--server", url, "capture", "--state", abs, "--state", link, "--out", out2]);
    assert.match(viaLink, /captured/);
    assert.doesNotMatch(viaLink, /another write is in progress/);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("an empty base pin refuses a larger unrelated server", async () => {
  const root = await rootOf();
  const s1 = await startServer(join(root, "a-data"), 9622);
  const s2 = await startServer(join(root, "b-data"), 9623);
  try {
    const a = join(root, "home", "a");
    const pin = join(root, "home", "base-pin.json");
    await cmd(["--server", "http://127.0.0.1:9622", "--state", a, "init"]);
    const pinJson = JSON.parse(await readFile(pin, "utf8"));
    assert.match(pinJson.server_id, /^[0-9a-f]{32}$/);
    assert.equal(pinJson.base_event_count, 0);
    await cmd(["--server", "http://127.0.0.1:9622", "--state", a, "define", "--word", "laterone", "--text", "after the pin"]);
    const a2 = join(root, "home", "a2");
    assert.match(await cmd(["--server", "http://127.0.0.1:9622", "--state", a2, "init"]), /ed25519:[a-f0-9]{64}/);
    const b = join(root, "away", "b");
    await cmd(["--server", "http://127.0.0.1:9623", "--state", b, "init"]);
    await cmd(["--server", "http://127.0.0.1:9623", "--state", b, "define", "--word", "otherone", "--text", "other server"]);
    const c = join(root, "away", "c");
    const foreign = await cmdFail(["--server", "http://127.0.0.1:9623", "--state", c, "--pin", pin, "init"]);
    assert.match(foreign, /refused: empty base pin does not match this server/);
    assert.equal(existsSync(join(c, "identity.json")), false);
    const pin2 = join(root, "away", "noserver.json");
    const bare = JSON.parse(await readFile(pin, "utf8"));
    delete bare.server_id;
    await writeFile(pin2, JSON.stringify(bare) + "\n");
    for (const ext of [".ids", ".bodies", ".selections", ".manifest"]) await writeFile(pin2 + ext, await readFile(pin + ext));
    const d = join(root, "away", "d");
    const noId = await cmdFail(["--server", "http://127.0.0.1:9622", "--state", d, "--pin", pin2, "init"]);
    assert.match(noId, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(existsSync(join(d, "identity.json")), false);
  } finally { await s1.close(); await s2.close(); await rm(root, { recursive: true, force: true }); }
});

test("show keeps place variables in short definition text", async () => {
  const root = await rootOf();
  const data = join(root, "data");
  let s = await startServer(data, 9624);
  try {
    const url = "http://127.0.0.1:9624";
    const state = join(root, "a");
    await cmd(["--server", url, "--state", state, "init"]);
    const idn = JSON.parse(await readFile(join(state, "identity.json"), "utf8"));
    const spelling = "placeone";
    const wid = wordId({ language: "jbo", spelling });
    const body = {
      word: { language: "jbo", spelling }, language: "en",
      text: [[1, " goes to ", 2]],
      frame: { role: "predicate", arity: { mode: "fixed", count: 2 }, places: [{ index: 1 }, { index: 2 }] },
      glosses: [{ language: "en", text: "place", sense: null }],
      notes: [], classification: { kind: "other", selmaho: [] },
      license: { expression: "CC0-1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/", attribution: "" }, legacy: null,
    };
    const ev = createEvent(new Uint8Array(Buffer.from(idn.seed, "hex")), [], "a".repeat(32), { kind: "definition.publish", word: wid, language: "en", parents: [], origin: "native" }, body);
    const posted = await fetch(url + "/api/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev) });
    const postedText = await posted.text();
    assert.ok(posted.ok, postedText);
    const viewOut = await cmd(["--server", url, "--state", state, "view", "--name", "Places"]);
    const viewId = viewOut.match(/jve1:[a-f0-9]{64}/)![0];
    await s.close();
    s = await startServer(data, 9624, viewId);
    const shown = await cmd(["--server", url, "--view", viewId, "show", spelling]);
    assert.match(shown, /x1 goes to x2/);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a closed output pipe exits quietly", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 9625);
  try {
    const state = join(root, "a");
    const child = spawn(tsx, [cli, "--server", "http://127.0.0.1:9625", "--state", state, "init"], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.destroy();
    const chunks: Buffer[] = [];
    child.stderr!.on("data", (chunk) => chunks.push(chunk as Buffer));
    const code = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("closed-pipe command hung")); }, 60000);
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("exit", (status) => { clearTimeout(timer); resolve(status ?? -1); });
    });
    const err = Buffer.concat(chunks).toString();
    assert.equal(code, 0, err);
    assert.equal(/EPIPE/.test(err), false, err);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("view stores repeated import sets in sorted order", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 9626);
  try {
    const url = "http://127.0.0.1:9626";
    const state = join(root, "a");
    const created = await cmd(["--server", url, "--state", state, "init"]);
    const importer = created.match(/ed25519:[a-f0-9]{64}/)![0];
    await cmd(["--server", url, "--state", state, "define", "--word", "importone", "--text", "one imported word"]);
    const records = await (await fetch(url + "/api/v1/records?limit=20")).json() as any;
    const eventId = records.items.find((item: any) => item.envelope.header.action.kind === "definition.publish").id;
    const selection = await fetch(url + "/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([eventId]) });
    const selectionText = await selection.text();
    assert.ok(selection.ok, selectionText);
    const hash = JSON.parse(selectionText).hash as string;
    assert.match(hash, /^sha256:[a-f0-9]{64}$/);
    const sourceA = "https://a.example";
    const sourceB = "https://b.example";
    const published = await cmd(["--server", url, "--state", state, "view", "--name", "Imported", "--import-set", `${sourceB}|${importer}|${hash}`, "--import-set", `${sourceA}|${importer}|${hash}`]);
    const viewId = published.match(/jve1:[a-f0-9]{64}/)![0];
    const env = await (await fetch(`${url}/api/v1/events/${viewId}`)).json() as any;
    const body = await (await fetch(`${url}/api/v1/bodies/${encodeURIComponent(env.header.content.hash)}`)).json() as any;
    assert.deepEqual(body.import_sets, [
      { source: sourceA, importer, selection: hash },
      { source: sourceB, importer, selection: hash },
    ]);
    const plain = await cmd(["--server", url, "--state", state, "view", "--name", "Local only"]);
    const plainId = plain.match(/jve1:[a-f0-9]{64}/)![0];
    const plainEnv = await (await fetch(`${url}/api/v1/events/${plainId}`)).json() as any;
    const plainBody = await (await fetch(`${url}/api/v1/bodies/${encodeURIComponent(plainEnv.header.content.hash)}`)).json() as any;
    assert.deepEqual(plainBody.import_sets, []);
    const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids.length;
    const bad = await cmdFail(["--server", url, "--state", state, "view", "--import-set", "nope"]);
    assert.match(bad, /refused: --import-set must be source\|importer\|selection/);
    const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids.length;
    assert.equal(after, before);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("the guide lists trust scope kinds and the view import set", async () => {
  const text = await readFile(new URL("./README.md", import.meta.url), "utf8");
  assert.match(text, /--scope-kind` is `definition`, `rafsi`, or `\*`/);
  assert.match(text, /--scope-word` is `\*` or one `jvw1:` word id/);
  assert.match(text, /--scope-language` is `\*` or one lowercase BCP 47 language tag/);
  assert.match(text, /`--value` is `heed`,\s*`shun`, or `clear`/);
  assert.match(text, /A persona\s+view of the imported dictionary must repeat the import sets/);
});

/** A published path must show a temp-file sync, then the rename, then a directory sync. */
function assertSyncedReplace(trace: string, finalPath: string): void {
  const events: { kind: "sync" | "rename"; at: number; path?: string; src?: string; dest?: string }[] = [];
  for (const line of trace.split("\n")) {
    const sync = line.match(/\b(?:fsync|fdatasync)\(\d+<([^>]+)>\)/);
    if (sync) { events.push({ kind: "sync", at: events.length, path: sync[1] }); continue; }
    // renameat2 is the call this kernel records. rename and renameat remain covered.
    const renamed = line.match(/\brename(?:at2?)?\((.*)\) = 0/);
    if (!renamed) continue;
    const quoted = [...renamed[1].matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => m[1]);
    if (quoted.length < 2) continue;
    let src = quoted[quoted.length - 2];
    let dest = quoted[quoted.length - 1];
    const parent = renamed[1].match(/\d+<([^>]+)>/)?.[1];
    if (parent && !src.startsWith("/")) src = join(parent, src);
    if (parent && !dest.startsWith("/")) dest = join(parent, dest);
    events.push({ kind: "rename", at: events.length, src, dest });
  }
  const rename = events.find((event) => event.kind === "rename" && event.dest === finalPath);
  const seen = trace.split("\n").filter((line) => /rename|fsync|fdatasync/.test(line)).slice(0, 8).join("\n");
  assert.ok(rename, `no rename to ${finalPath}\n${seen}`);
  const tempSync = events.findLast((event) => event.kind === "sync" && event.at < rename.at && event.path === rename.src);
  assert.ok(tempSync, `no sync of ${rename.src} before the rename`);
  const dirSync = events.find((event) => event.kind === "sync" && event.at > rename.at && event.path === dirname(finalPath));
  assert.ok(dirSync, `no sync of ${dirname(finalPath)} after the rename`);
}
async function runTraced(tracePath: string, command: string[]): Promise<{ code: number; out: string; trace: string }> {
  const args = ["-f", "-y", "-s", "400", "-e", "trace=fsync,fdatasync,rename,renameat,renameat2", "-o", tracePath, ...command];
  try {
    const r = await run("strace", args, { timeout: 180000 });
    return { code: 0, out: (r.stdout ?? "") + (r.stderr ?? ""), trace: await readFile(tracePath, "utf8") };
  } catch (e: any) {
    let trace = "";
    try { trace = await readFile(tracePath, "utf8"); } catch { /* strace wrote nothing */ }
    return { code: typeof e.code === "number" ? e.code : -1, out: (e.stdout ?? "") + (e.stderr ?? ""), trace };
  }
}

test("a full output stream reports the write error and exits nonzero", async () => {
  const root = await rootOf();
  try {
    const state = join(root, "a");
    await mkdir(state);
    await writeFile(join(state, "identity.json"), JSON.stringify({ identity: "ed25519:aa", server_id: "c".repeat(32) }) + "\n");
    const fd = openSync("/dev/full", "w");
    const child = spawn(tsx, [cli, "--state", state, "whoami"], { stdio: ["ignore", fd, "pipe"] });
    closeSync(fd);
    const chunks: Buffer[] = [];
    child.stderr!.on("data", (chunk) => chunks.push(chunk as Buffer));
    const code = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("full-disk command hung")); }, 60000);
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("exit", (status) => { clearTimeout(timer); resolve(status ?? -1); });
    });
    const err = Buffer.concat(chunks).toString();
    assert.notEqual(code, 0, err);
    assert.match(err, /ENOSPC/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("identity and marker replacement sync the temp file, then rename, then sync the directory", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 9627);
  try {
    const url = "http://127.0.0.1:9627";
    const state = join(root, "a");
    const identity = join(state, "identity.json");
    const tracedInit = await runTraced(join(root, "trace-init.txt"), [tsx, cli, "--server", url, "--state", state, "init"]);
    assert.equal(tracedInit.code, 0, tracedInit.out);
    assertSyncedReplace(tracedInit.trace, identity);
    const serverMod = new URL("./server.ts", import.meta.url).pathname;
    await writeFile(join(root, "package.json"), "{\"type\":\"module\"}\n");
    const probe = join(root, "marker-probe.ts");
    await writeFile(probe, `import { startServer } from ${JSON.stringify(serverMod)};\nconst server = await startServer(process.argv[2], Number(process.argv[3]));\nawait server.close();\n`);
    const fresh = join(root, "fresh");
    const freshTrace = await runTraced(join(root, "trace-fresh.txt"), [tsx, probe, fresh, "9628"]);
    assert.equal(freshTrace.code, 0, freshTrace.out);
    assertSyncedReplace(freshTrace.trace, join(fresh, "disposable.json"));
    const rewrite = join(root, "rewrite");
    await mkdir(rewrite);
    await writeFile(join(rewrite, "disposable.json"), "{\"disposable\":true}\n");
    const rewriteTrace = await runTraced(join(root, "trace-rewrite.txt"), [tsx, probe, rewrite, "9629"]);
    assert.equal(rewriteTrace.code, 0, rewriteTrace.out);
    assertSyncedReplace(rewriteTrace.trace, join(rewrite, "disposable.json"));
    const marker = JSON.parse(await readFile(join(rewrite, "disposable.json"), "utf8"));
    assert.match(marker.server_id, /^[0-9a-f]{32}$/);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("capture counts two names of one device and inode as one folder", async () => {
  const root = await rootOf();
  const s = await startServer(join(root, "data"), 9630);
  try {
    const url = "http://127.0.0.1:9630";
    const abs = join(root, "a");
    await cmd(["--server", url, "--state", abs, "init"]);
    await cmd(["--server", url, "--state", abs, "define", "--word", "capinode", "--text", "one folder"]);
    const alias = join(root, "alias");
    await mkdir(alias);
    const out = join(root, "cap");
    const script = join(root, "one-inode.sh");
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    assert.equal(typeof uid, "number");
    assert.equal(typeof gid, "number");
    await writeFile(script, `#!/bin/bash
set -eu
abs=$1
alias_path=$2
node_bin=$3
tsx_bin=$4
cli_path=$5
url=$6
out=$7
uid=$8
gid=$9
mount --bind "$abs" "$alias_path"
"$node_bin" --input-type=module -e '
import { stat } from "node:fs/promises";
const [a, b] = process.argv.slice(1);
const sa = await stat(a, { bigint: true });
const sb = await stat(b, { bigint: true });
if (sa.dev !== sb.dev || sa.ino !== sb.ino) { console.error("identity mismatch"); process.exit(2); }
if (a === b) { console.error("paths are not two strings"); process.exit(2); }
console.log("same-identity");
' "$abs" "$alias_path"
exec setpriv --reuid="$uid" --regid="$gid" --init-groups --inh-caps=-all -- "$tsx_bin" "$cli_path" --server "$url" capture --state "$abs" --state "$alias_path" --out "$out"
`);
    let code = 0;
    let text = "";
    try {
      const r = await run("sudo", ["-n", "unshare", "--mount", "/bin/bash", script, abs, alias, process.execPath, tsx, cli, url, out, String(uid), String(gid)], { timeout: 180000 });
      text = (r.stdout ?? "") + (r.stderr ?? "");
    } catch (e: any) {
      code = typeof e.code === "number" ? e.code : -1;
      text = (e.stdout ?? "") + (e.stderr ?? "");
    }
    assert.match(text, /same-identity/);
    assert.equal(code, 0, text);
    assert.match(text, /captured/);
    assert.doesNotMatch(text, /another write is in progress/);
  } finally { await s.close(); await rm(root, { recursive: true, force: true }); }
});

test("a zombie lock owner is dead", async () => {
  const root = await rootOf();
  const state = join(root, "a");
  await mkdir(state);
  const holder = spawn("python3", ["-c", "import os, time, sys\npid = os.fork()\nif pid == 0:\n    os._exit(0)\nsys.stdout.write(str(pid) + '\\n')\nsys.stdout.flush()\ntime.sleep(60)\n"], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const pidText = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("zombie holder produced no pid")), 10000);
      holder.stdout!.on("data", (chunk) => {
        buf += chunk;
        if (buf.includes("\n")) { clearTimeout(timer); resolve(buf); }
      });
      holder.on("exit", () => { clearTimeout(timer); reject(new Error(`holder exited early: ${buf}`)); });
    });
    const pid = Number(pidText.trim());
    let statText = "";
    let fields: string[] = [];
    for (let i = 0; i < 100; i++) {
      try { statText = await readFile(`/proc/${pid}/stat`, "utf8"); } catch { statText = ""; }
      fields = statText ? statText.slice(statText.lastIndexOf(")") + 2).split(" ") : [];
      if (fields[0] === "Z") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(fields[0], "Z", statText || `pid ${pid} has no process state`);
    const ticks = Number(fields[19]);
    await writeFile(join(state, "lock"), JSON.stringify({ pid, proc_start: ticks, started_at: new Date().toISOString(), token: "dead-zombie" }) + "\n");
    const cleared = await cmdResult(["--state", state, "unlock"]);
    assert.equal(cleared.code, 0, cleared.out);
    assert.match(cleared.out, /lock cleared/);
    assert.equal(existsSync(join(state, "lock")), false);
  } finally { holder.kill("SIGKILL"); await rm(root, { recursive: true, force: true }); }
});

/** Publish one view whose import sets are the given sources, in that flag order. */
async function publishedImportSets(port: number, sources: string[]): Promise<{ source: string; importer: string; selection: string }[]> {
  const root = await rootOf();
  const server = await startServer(join(root, "data"), port);
  try {
    const url = `http://127.0.0.1:${port}`;
    const state = join(root, "a");
    const created = await cmd(["--server", url, "--state", state, "init"]);
    const importer = created.match(/ed25519:[a-f0-9]{64}/)![0];
    const hash = "sha256:" + "1".repeat(64);
    const args = ["--server", url, "--state", state, "view", "--name", "Byte order"];
    for (const source of sources) args.push("--import-set", `${source}|${importer}|${hash}`);
    const published = await cmd(args);
    const viewId = published.match(/jve1:[a-f0-9]{64}/)![0];
    const env = await (await fetch(`${url}/api/v1/events/${viewId}`)).json() as any;
    const body = await (await fetch(`${url}/api/v1/bodies/${encodeURIComponent(env.header.content.hash)}`)).json() as any;
    return body.import_sets;
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
}

test("view import sets use UTF-8 byte order for mixed-case sources", async () => {
  const low = "https://example.test/a";
  const up = "https://example.test/B";
  const sets = await publishedImportSets(9633, [low, up]);
  assert.deepEqual(sets.map((set) => set.source), [up, low]);
});

test("view import sets use UTF-8 byte order for non-ASCII sources", async () => {
  const accented = "Archive \u00e4";
  const plain = "Archive b";
  const sets = await publishedImportSets(9634, [accented, plain]);
  assert.deepEqual(sets.map((set) => set.source), [plain, accented]);
});

test("a losing startup keeps the winner marker across a restart", async () => {
  const root = await rootOf();
  const data = join(root, "data");
  const pause = join(root, "pause");
  const preload = join(root, "pause-rename.cjs");
  await writeFile(preload, [
    "const fs = require('node:fs');",
    "const fsp = require('node:fs/promises');",
    "const original = fsp.rename;",
    "fsp.rename = async function (src, dest) {",
    "  if (String(dest).endsWith('/disposable.json') && process.env.MARKER_PAUSE) {",
    "    fs.writeFileSync(process.env.MARKER_PAUSE + '.ready', String(src));",
    "    const end = Date.now() + 30000;",
    "    while (!fs.existsSync(process.env.MARKER_PAUSE + '.go')) {",
    "      if (Date.now() > end) throw new Error('pause timed out');",
    "      await new Promise((r) => setTimeout(r, 10));",
    "    }",
    "  }",
    "  return original.call(this, src, dest);",
    "};",
    "require('node:module').syncBuiltinESMExports();",
    "",
  ].join("\n"));
  const serverMod = new URL("./server.ts", import.meta.url).pathname;
  const child = spawn(tsx, [serverMod, data, "9632"], {
    env: { ...process.env, NODE_OPTIONS: `--require ${preload}`, MARKER_PAUSE: pause },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childOut = "";
  child.stdout!.on("data", (chunk) => { childOut += chunk; });
  child.stderr!.on("data", (chunk) => { childOut += chunk; });
  const childExit = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));
  let winner: Awaited<ReturnType<typeof startServer>> | undefined;
  const readLive = async (port: number) => {
    const deadline = Date.now() + 15000;
    let last = "";
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/synthetic-disposable`);
        if (response.ok) {
          const body = await response.json() as { server_id?: string };
          if (body.server_id) return body.server_id;
        }
      } catch (error: any) { last = String(error?.message ?? error); }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`server did not publish a marker: ${last}; child: ${childOut}`);
  };
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(pause + ".ready")) {
      if (child.exitCode !== null) throw new Error(`paused startup exited early: ${childOut}`);
      if (Date.now() > deadline) throw new Error(`paused startup did not reach the marker rename: ${childOut}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    let winnerId = "";
    try {
      winner = await startServer(data, 9631);
      winnerId = await readLive(9631);
    } catch (error: any) {
      assert.match(String(error?.message ?? error), /data directory is in use/);
      await writeFile(pause + ".go", "go");
      winnerId = await readLive(9632);
      const disk = JSON.parse(await readFile(join(data, "disposable.json"), "utf8")).server_id as string;
      assert.equal(disk, winnerId);
      child.kill("SIGTERM");
      const code = await Promise.race([
        childExit,
        new Promise<number>((_, reject) => setTimeout(() => reject(new Error(`winner did not exit: ${childOut}`)), 15000)),
      ]);
      assert.equal(code, 0, childOut);
      const restarted = await startServer(data, 9631);
      try {
        assert.equal(await readLive(9631), winnerId);
      } finally { await restarted.close(); }
      return;
    }
    await writeFile(pause + ".go", "go");
    const loserCode = await Promise.race([
      childExit,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error(`loser did not exit: ${childOut}`)), 15000)),
    ]);
    assert.notEqual(loserCode, 0, childOut);
    const disk = JSON.parse(await readFile(join(data, "disposable.json"), "utf8")).server_id as string;
    assert.equal(disk, winnerId, `disk marker ${disk} replaced winner ${winnerId}; loser: ${childOut}`);
    await winner.close();
    winner = undefined;
    const restarted = await startServer(data, 9631);
    try {
      assert.equal(await readLive(9631), winnerId, `restart served a different marker than winner ${winnerId}`);
    } finally { await restarted.close(); }
  } finally {
    child.kill("SIGKILL");
    if (winner) await winner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a second capture keeps the original empty pin across two restores", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    servers.push(await startServer(join(root, "a-data"), 9635));
    servers.push(await startServer(join(root, "b-data"), 9636));
    servers.push(await startServer(join(root, "c-data"), 9637));
    const aurl = "http://127.0.0.1:9635";
    const burl = "http://127.0.0.1:9636";
    const curl = "http://127.0.0.1:9637";
    const stateA = join(root, "run", "a");
    const pin = join(root, "run", "base-pin.json");
    await cmd(["--server", aurl, "--state", stateA, "init"]);
    await cmd(["--server", aurl, "--state", stateA, "profile", "--name", "A event"]);
    await cmd(["--server", aurl, "capture", "--state", stateA, "--out", join(root, "capture-one")]);
    await cmd(["--server", burl, "restore", "--capture", join(root, "capture-one")]);
    const late = join(root, "run", "late");
    await cmd(["--server", burl, "--state", late, "--pin", pin, "init"]);
    await cmd(["--server", burl, "--state", late, "profile", "--name", "B event"]);
    await cmd(["--server", burl, "capture", "--state", stateA, "--state", late, "--pin", pin, "--out", join(root, "capture-two")]);
    await cmd(["--server", curl, "restore", "--capture", join(root, "capture-two")]);
    assert.match(await cmd(["--server", curl, "--state", join(root, "run", "c-late"), "--pin", pin, "init"]), /ed25519:[a-f0-9]{64}/);
    const pinJson = JSON.parse(await readFile(pin, "utf8"));
    const continued = JSON.parse(await readFile(join(root, "run", "c-late", "identity.json"), "utf8"));
    assert.equal(continued.server_id, pinJson.server_id);
    assert.equal(continued.base_event_count, 0);
    const one = JSON.parse(await readFile(join(root, "capture-one", "manifest.json"), "utf8"));
    const two = JSON.parse(await readFile(join(root, "capture-two", "manifest.json"), "utf8"));
    assert.equal(one.source_server_id, pinJson.server_id);
    assert.equal(two.source_server_id, pinJson.server_id);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an edited manifest source id is refused and the foreign pin stays refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const source = await startServer(join(root, "a-data"), 9638);
    servers.push(source);
    const sourceUrl = "http://127.0.0.1:9638";
    const stateA = join(root, "run", "a");
    await cmd(["--server", sourceUrl, "--state", stateA, "init"]);
    await cmd(["--server", sourceUrl, "--state", stateA, "profile", "--name", "one"]);
    await cmd(["--server", sourceUrl, "--state", stateA, "profile", "--name", "two"]);
    await cmd(["--server", sourceUrl, "--state", stateA, "profile", "--name", "three"]);
    const cap = join(root, "capture");
    await cmd(["--server", sourceUrl, "capture", "--state", stateA, "--out", cap]);
    await source.close();
    const foreign = await startServer(join(root, "c-data"), 9638);
    servers.push(foreign);
    const foreignState = join(root, "foreign", "a");
    const foreignPin = join(root, "foreign", "base-pin.json");
    await cmd(["--server", sourceUrl, "--state", foreignState, "init"]);
    const foreignId = JSON.parse(await readFile(foreignPin, "utf8")).server_id as string;
    await foreign.close();
    const manifestPath = join(cap, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.source_server_id = foreignId;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const target = await startServer(join(root, "b-data"), 9639);
    servers.push(target);
    const targetUrl = "http://127.0.0.1:9639";
    const restored = await cmdResult(["--server", targetUrl, "restore", "--capture", cap]);
    assert.equal(restored.code, 3, restored.out);
    assert.match(restored.out, /refused: identity server_id does not match the base pin/);
    const joined = await cmdFail(["--server", targetUrl, "--state", join(root, "on-b"), "--pin", foreignPin, "init"]);
    assert.match(joined, /refused: empty base pin does not match this server/);
    assert.equal(existsSync(join(root, "on-b", "identity.json")), false);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** Two identities, one capture. The caller edits one manifest field. */
async function captureTwo(root: string, port: number): Promise<{ cap: string; close(): Promise<void> }> {
  const server = await startServer(join(root, "src"), port);
  const url = `http://127.0.0.1:${port}`;
  const a = join(root, "a");
  const b = join(root, "b");
  await cmd(["--server", url, "--state", a, "init"]);
  await cmd(["--server", url, "--state", b, "init"]);
  await cmd(["--server", url, "--state", a, "profile", "--name", "A"]);
  await cmd(["--server", url, "--state", b, "profile", "--name", "B"]);
  const cap = join(root, "capture");
  await cmd(["--server", url, "capture", "--state", a, "--state", b, "--out", cap]);
  return { cap, close: () => server.close() };
}

test("an edited identity base snapshot is refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const captured = await captureTwo(root, 9640);
    servers.push(captured);
    const manifestPath = join(captured.cap, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.identity_states[0].base_snapshot = "sha256:" + "ab".repeat(32);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const target = await startServer(join(root, "dst"), 9641);
    servers.push(target);
    const restored = await cmdResult(["--server", "http://127.0.0.1:9641", "restore", "--capture", captured.cap]);
    assert.equal(restored.code, 3, restored.out);
    assert.match(restored.out, /refused: identity base_snapshot does not match the base pin/);
    const ids = ((await (await fetch("http://127.0.0.1:9641/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.deepEqual(ids, []);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an edited identity base inventory is refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const captured = await captureTwo(root, 9642);
    servers.push(captured);
    const manifestPath = join(captured.cap, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.identity_states[0].base_inventory = "sha256:" + "0".repeat(64);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const target = await startServer(join(root, "dst"), 9643);
    servers.push(target);
    const restored = await cmdResult(["--server", "http://127.0.0.1:9643", "restore", "--capture", captured.cap]);
    assert.equal(restored.code, 3, restored.out);
    assert.match(restored.out, /refused: identity base_inventory does not match the base pin/);
    const ids = ((await (await fetch("http://127.0.0.1:9643/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.deepEqual(ids, []);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a capture without identity records is refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const captured = await captureTwo(root, 9644);
    servers.push(captured);
    const manifestPath = join(captured.cap, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete manifest.identity_states;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const target = await startServer(join(root, "dst"), 9645);
    servers.push(target);
    const restored = await cmdResult(["--server", "http://127.0.0.1:9645", "restore", "--capture", captured.cap]);
    assert.equal(restored.code, 3, restored.out);
    assert.match(restored.out, /refused: capture has no identity records; capture it again with the current kit/);
    const ids = ((await (await fetch("http://127.0.0.1:9645/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.deepEqual(ids, []);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a non-empty pin without a server id is refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const source = await startServer(join(root, "src"), 9646);
    servers.push(source);
    const url = "http://127.0.0.1:9646";
    const base = join(root, "base");
    await cmd(["--server", url, "--state", base, "init"]);
    await cmd(["--server", url, "--state", base, "profile", "--name", "base"]);
    const pin = join(root, "old-pin.json");
    await cmd(["--server", url, "--pin", pin, "pin-base"]);
    const pinJson = JSON.parse(await readFile(pin, "utf8"));
    assert.ok(pinJson.base_event_count > 0);
    const kept = join(root, "kept");
    await cmd(["--server", url, "--state", kept, "--pin", pin, "init"]);
    delete pinJson.server_id;
    await writeFile(pin, JSON.stringify(pinJson, null, 2) + "\n");
    const state = join(root, "run");
    const created = await cmdResult(["--server", url, "--state", state, "--pin", pin, "init"]);
    assert.equal(created.code, 3, created.out);
    assert.match(created.out, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(existsSync(join(state, "identity.json")), false);
    const cap = join(root, "capture");
    const captured = await cmdResult(["--server", url, "capture", "--state", kept, "--pin", pin, "--out", cap]);
    assert.equal(captured.code, 3, captured.out);
    assert.match(captured.out, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(existsSync(join(cap, "manifest.json")), false);
    assert.equal(existsSync(join(cap, "events.jsonl")), false);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** A current identity, then the same non-empty pin with its server id removed. */
async function identityWithOldPin(root: string, port: number): Promise<{ url: string; pin: string; state: string; close(): Promise<void> }> {
  const server = await startServer(join(root, "src"), port);
  const url = `http://127.0.0.1:${port}`;
  const base = join(root, "base");
  await cmd(["--server", url, "--state", base, "init"]);
  await cmd(["--server", url, "--state", base, "profile", "--name", "base"]);
  const pin = join(root, "old-pin.json");
  await cmd(["--server", url, "--pin", pin, "pin-base"]);
  const pinJson = JSON.parse(await readFile(pin, "utf8"));
  assert.ok(pinJson.base_event_count > 0);
  const state = join(root, "run");
  await cmd(["--server", url, "--state", state, "--pin", pin, "init"]);
  delete pinJson.server_id;
  await writeFile(pin, JSON.stringify(pinJson, null, 2) + "\n");
  return { url, pin, state, close: () => server.close() };
}

test("init of an existing identity refuses an old pin", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const run = await identityWithOldPin(root, 9647);
    servers.push(run);
    const identityPath = join(run.state, "identity.json");
    const before = await readFile(identityPath, "utf8");
    const again = await cmdResult(["--server", run.url, "--state", run.state, "--pin", run.pin, "init"]);
    assert.equal(again.code, 3, again.out);
    assert.match(again.out, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(await readFile(identityPath, "utf8"), before);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("profile refuses an old pin", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const run = await identityWithOldPin(root, 9648);
    servers.push(run);
    const identityPath = join(run.state, "identity.json");
    const before = await readFile(identityPath, "utf8");
    const beforeIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    const posted = await cmdResult(["--server", run.url, "--state", run.state, "--pin", run.pin, "profile", "--name", "late"]);
    assert.equal(posted.code, 3, posted.out);
    assert.match(posted.out, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(await readFile(identityPath, "utf8"), before);
    assert.equal(existsSync(join(run.state, "lock")), false);
    const afterIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.deepEqual(afterIds, beforeIds);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** A current run whose default pin is base-pin.json beside the state folder. */
async function runOnDefaultPin(root: string, port: number): Promise<{ url: string; pin: string; state: string; close(): Promise<void> }> {
  const server = await startServer(join(root, "src"), port);
  try {
    const url = `http://127.0.0.1:${port}`;
    const state = join(root, "run", "a");
    await cmd(["--server", url, "--state", state, "init"]);
    await cmd(["--server", url, "--state", state, "profile", "--name", "base"]);
    const pin = join(root, "run", "base-pin.json");
    return { url, pin, state, close: () => server.close() };
  } catch (error) {
    await server.close();
    throw error;
  }
}

test("profile refuses an old default pin and an identity with no server id", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const server = await startServer(join(root, "src"), 9649);
    servers.push(server);
    const url = "http://127.0.0.1:9649";
    await cmd(["--server", url, "--state", join(root, "base", "state"), "init"]);
    await cmd(["--server", url, "--state", join(root, "base", "state"), "profile", "--name", "base"]);
    const state = join(root, "run", "a");
    await cmd(["--server", url, "--state", state, "init"]);
    const pin = join(root, "run", "base-pin.json");
    const pinJson = JSON.parse(await readFile(pin, "utf8"));
    assert.ok(pinJson.base_event_count > 0);
    delete pinJson.server_id;
    await writeFile(pin, JSON.stringify(pinJson, null, 2) + "\n");
    const identityPath = join(state, "identity.json");
    const identity = JSON.parse(await readFile(identityPath, "utf8"));
    delete identity.server_id;
    await writeFile(identityPath, JSON.stringify(identity, null, 2) + "\n");
    const before = await readFile(identityPath, "utf8");
    const beforeIds = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    const posted = await cmdResult(["--server", url, "--state", state, "profile", "--name", "late"]);
    assert.equal(posted.code, 3, posted.out);
    assert.match(posted.out, /refused: identity has no server id; make a new pin and a new state folder/);
    assert.equal(await readFile(identityPath, "utf8"), before);
    assert.equal(existsSync(join(state, "lock")), false);
    const afterIds = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.deepEqual(afterIds, beforeIds);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("profile, whoami and init refuse an old default pin", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const run = await runOnDefaultPin(root, 9650);
    servers.push(run);
    const pinJson = JSON.parse(await readFile(run.pin, "utf8"));
    delete pinJson.server_id;
    await writeFile(run.pin, JSON.stringify(pinJson, null, 2) + "\n");
    const identityPath = join(run.state, "identity.json");
    const before = await readFile(identityPath, "utf8");
    const beforeIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    const posted = await cmdResult(["--server", run.url, "--state", run.state, "profile", "--name", "late"]);
    assert.equal(posted.code, 3, posted.out);
    assert.match(posted.out, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(existsSync(join(run.state, "lock")), false);
    const named = await cmdResult(["--server", run.url, "--state", run.state, "whoami"]);
    assert.equal(named.code, 3, named.out);
    assert.match(named.out, /refused: pin has no server id; make a new pin with the current kit/);
    const again = await cmdResult(["--server", run.url, "--state", run.state, "init"]);
    assert.equal(again.code, 3, again.out);
    assert.match(again.out, /refused: pin has no server id; make a new pin with the current kit/);
    assert.equal(await readFile(identityPath, "utf8"), before);
    const afterIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.deepEqual(afterIds, beforeIds);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an explicit pin is checked and an old default pin is not", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const run = await runOnDefaultPin(root, 9651);
    servers.push(run);
    const explicit = join(root, "good-pin.json");
    await writeFile(explicit, await readFile(run.pin));
    for (const ext of [".ids", ".bodies", ".selections", ".manifest"]) {
      await writeFile(explicit + ext, await readFile(run.pin + ext));
    }
    const pinJson = JSON.parse(await readFile(run.pin, "utf8"));
    delete pinJson.server_id;
    await writeFile(run.pin, JSON.stringify(pinJson, null, 2) + "\n");
    const beforeIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    const posted = await cmdResult(["--server", run.url, "--state", run.state, "--pin", explicit, "profile", "--name", "late"]);
    assert.equal(posted.code, 0, posted.out);
    assert.match(posted.out, /accepted jve1:/);
    const afterExplicit = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.equal(afterExplicit.length, beforeIds.length + 1);
    const refused = await cmdResult(["--server", run.url, "--state", run.state, "profile", "--name", "other"]);
    assert.equal(refused.code, 3, refused.out);
    assert.match(refused.out, /refused: pin has no server id; make a new pin with the current kit/);
    const afterDefault = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.deepEqual(afterDefault, afterExplicit);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a capture without a source server id is refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const captured = await captureTwo(root, 9652);
    servers.push(captured);
    const manifestPath = join(captured.cap, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete manifest.source_server_id;
    for (const state of manifest.identity_states) delete state.server_id;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const target = await startServer(join(root, "dst"), 9653);
    servers.push(target);
    const restored = await cmdResult(["--server", "http://127.0.0.1:9653", "restore", "--capture", captured.cap]);
    assert.equal(restored.code, 3, restored.out);
    assert.match(restored.out, /refused: capture has no source server id; capture it again with the current kit/);
    const ids = ((await (await fetch("http://127.0.0.1:9653/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.deepEqual(ids, []);
    assert.equal(existsSync(join(root, "dst", "restored-runs.json")), false);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("init refuses a pin whose base inventory does not match its lists", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const server = await startServer(join(root, "src"), 9654);
    servers.push(server);
    const url = "http://127.0.0.1:9654";
    await cmd(["--server", url, "--state", join(root, "holder"), "pin-base"]);
    const pin = join(root, "base-pin.json");
    const pinJson = JSON.parse(await readFile(pin, "utf8"));
    pinJson.base_inventory = "sha256:" + "0".repeat(64);
    await writeFile(pin, JSON.stringify(pinJson, null, 2) + "\n");
    const state = join(root, "a");
    const created = await cmdResult(["--server", url, "--state", state, "init"]);
    assert.equal(created.code, 3, created.out);
    assert.match(created.out, /refused: pin base_inventory does not match its list/);
    assert.equal(existsSync(join(state, "identity.json")), false);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("restore refuses a capture whose base event count was edited", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const source = await startServer(join(root, "src"), 9655);
    servers.push(source);
    const url = "http://127.0.0.1:9655";
    const state = join(root, "a");
    await cmd(["--server", url, "--state", state, "init"]);
    await cmd(["--server", url, "--state", state, "profile", "--name", "one"]);
    const cap = join(root, "cap");
    await cmd(["--server", url, "capture", "--state", state, "--out", cap]);
    const manifestPath = join(cap, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.base_event_count, 0);
    manifest.base_event_count = 1;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const target = await startServer(join(root, "dst"), 9656);
    servers.push(target);
    const restored = await cmdResult(["--server", "http://127.0.0.1:9656", "restore", "--capture", cap]);
    assert.equal(restored.code, 3, restored.out);
    assert.match(restored.out, /refused: base event count does not match the capture pin/);
    const ids = ((await (await fetch("http://127.0.0.1:9656/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.deepEqual(ids, []);
    assert.equal(existsSync(join(root, "dst", "restored-runs.json")), false);
    const reuse = await cmdResult(["--server", "http://127.0.0.1:9656", "reuse-check", "--capture", cap]);
    assert.equal(reuse.code, 3, reuse.out);
    assert.match(reuse.out, /not reusable: base event count does not match the capture pin/);
    const afterReuse = ((await (await fetch("http://127.0.0.1:9656/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.deepEqual(afterReuse, []);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an explicit pin path that does not exist is refused", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const run = await runOnDefaultPin(root, 9657);
    servers.push(run);
    const missing = join(root, "missing.json");
    const identityPath = join(run.state, "identity.json");
    const beforeIdentity = await readFile(identityPath, "utf8");
    const beforeIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    const again = await cmdResult(["--server", run.url, "--state", run.state, "--pin", missing, "init"]);
    assert.equal(again.code, 3, again.out);
    assert.match(again.out, /refused: base pin file not found/);
    assert.equal(await readFile(identityPath, "utf8"), beforeIdentity);
    const posted = await cmdResult(["--server", run.url, "--state", run.state, "--pin", missing, "profile", "--name", "late"]);
    assert.equal(posted.code, 3, posted.out);
    assert.match(posted.out, /refused: base pin file not found/);
    const named = await cmdResult(["--server", run.url, "--state", run.state, "--pin", missing, "whoami"]);
    assert.equal(named.code, 3, named.out);
    assert.match(named.out, /refused: base pin file not found/);
    const afterIds = ((await (await fetch(run.url + "/api/v1/inventory?kind=events&limit=1000")).json()) as any).ids;
    assert.deepEqual(afterIds, beforeIds);
    const still = await cmdResult(["--server", run.url, "--state", run.state, "whoami"]);
    assert.equal(still.code, 0, still.out);
    const orphan = join(root, "orphan", "a");
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, "identity.json"), beforeIdentity);
    const open = await cmdResult(["--server", run.url, "--state", orphan, "whoami"]);
    assert.equal(open.code, 0, open.out);
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("one edited field is refused before a post or a write", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  const problems: string[] = [];
  const row = async (name: string, fn: () => Promise<void>) => {
    try { await fn(); }
    catch (error: any) { problems.push(`${name}: ${error.message ?? error}`); }
  };
  const flip = (value: string) => (value[0] === "0" ? "1" : "0") + value.slice(1);
  const flipHash = (value: string) => "sha256:" + flip(value.slice("sha256:".length));
  const flipKey = (value: string) => "ed25519:" + flip(value.slice("ed25519:".length));
  try {
    const source = await startServer(join(root, "src"), 9658);
    servers.push(source);
    const url = "http://127.0.0.1:9658";
    const state = join(root, "a");
    await cmd(["--server", url, "--state", state, "init"]);
    const pin = join(root, "base-pin.json");
    const identityJson = JSON.parse(await readFile(join(state, "identity.json"), "utf8"));
    const copyPin = async (dest: string) => {
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, await readFile(pin));
      for (const ext of [".ids", ".bodies", ".selections", ".manifest"]) await writeFile(dest + ext, await readFile(pin + ext));
    };
    const pinRows: Array<[string, (pinJson: any) => void]> = [
      ["new:pin.base_snapshot", (pinJson) => { pinJson.base_snapshot = flipHash(pinJson.base_snapshot); }],
      ["pin.base_inventory", (pinJson) => { pinJson.base_inventory = flipHash(pinJson.base_inventory); }],
      ["pin.base_event_count", (pinJson) => { pinJson.base_event_count += 1; }],
      ["pin.base_inventory_digest", (pinJson) => { pinJson.base_inventory_digest = flipHash(pinJson.base_inventory_digest); }],
      ["pin.base_body_count", (pinJson) => { pinJson.base_body_count += 1; }],
      ["pin.base_body_digest", (pinJson) => { pinJson.base_body_digest = flipHash(pinJson.base_body_digest); }],
      ["pin.base_selection_count", (pinJson) => { pinJson.base_selection_count += 1; }],
      ["pin.base_selection_digest", (pinJson) => { pinJson.base_selection_digest = flipHash(pinJson.base_selection_digest); }],
      ["pin.server_id", (pinJson) => { pinJson.server_id = flip(pinJson.server_id); }],
    ];
    for (const [name, edit] of pinRows) {
      await row(name, async () => {
        const dest = join(root, "rows", name, "pin.json");
        const next = join(root, "rows", name, "state");
        await copyPin(dest);
        const pinJson = JSON.parse(await readFile(dest, "utf8"));
        edit(pinJson);
        await writeFile(dest, JSON.stringify(pinJson, null, 2) + "\n");
        const created = await cmdResult(["--server", url, "--state", next, "--pin", dest, "init"]);
        assert.equal(created.code, 3, created.out);
        assert.match(created.out, /refused:/);
        assert.equal(existsSync(join(next, "identity.json")), false);
      });
    }
    for (const ext of [".ids", ".bodies", ".selections"]) {
      const name = `pin.list${ext}`;
      await row(name, async () => {
        const dest = join(root, "rows", name, "pin.json");
        const next = join(root, "rows", name, "state");
        await copyPin(dest);
        await writeFile(dest + ext, (await readFile(dest + ext, "utf8")) + "sha256:" + "ab".repeat(32) + "\n");
        const created = await cmdResult(["--server", url, "--state", next, "--pin", dest, "init"]);
        assert.equal(created.code, 3, created.out);
        assert.match(created.out, /refused:/);
        assert.equal(existsSync(join(next, "identity.json")), false);
      });
    }
    const pinShapeRows: Array<[string, (pinJson: any) => void, RegExp]> = [
      ["pin.base_snapshot.type", (pinJson) => { pinJson.base_snapshot = 7; }, /refused: pin base_snapshot is not a sha256 digest/],
      ["pin.base_inventory.type", (pinJson) => { pinJson.base_inventory = 7; }, /refused: pin base_inventory is not a sha256 digest/],
      ["pin.base_inventory_digest.missing", (pinJson) => { delete pinJson.base_inventory_digest; }, /refused: pin base_inventory_digest is missing/],
      ["pin.base_event_count.missing", (pinJson) => { delete pinJson.base_event_count; }, /refused: pin base_event_count is missing/],
      ["pin.base_body_count.type", (pinJson) => { pinJson.base_body_count = "1"; }, /refused: pin base_body_count is not a non-negative integer/],
      ["pin.base_body_digest.type", (pinJson) => { pinJson.base_body_digest = 7; }, /refused: pin base_body_digest is not a sha256 digest/],
      ["pin.base_selection_count.type", (pinJson) => { pinJson.base_selection_count = -1; }, /refused: pin base_selection_count is not a non-negative integer/],
      ["pin.base_selection_digest.missing", (pinJson) => { delete pinJson.base_selection_digest; }, /refused: pin base_selection_digest is missing/],
      ["pin.server_id.type", (pinJson) => { pinJson.server_id = 7; }, /refused: pin has no server id/],
    ];
    for (const [name, edit, message] of pinShapeRows) {
      await row(name, async () => {
        const dest = join(root, "rows", name, "pin.json");
        const next = join(root, "rows", name, "state");
        await copyPin(dest);
        const pinJson = JSON.parse(await readFile(dest, "utf8"));
        edit(pinJson);
        await writeFile(dest, JSON.stringify(pinJson, null, 2) + "\n");
        const created = await cmdResult(["--server", url, "--state", next, "--pin", dest, "init"]);
        assert.equal(created.code, 3, created.out);
        assert.match(created.out, message, created.out);
        assert.equal(existsSync(join(next, "identity.json")), false);
      });
    }
    const identityRows: Array<[string, (record: any) => void]> = [
      ["new:identity.seed", (record) => { record.seed = flip(record.seed); }],
      ["new:identity.identity", (record) => { record.identity = flipKey(record.identity); }],
      ["identity.base_snapshot", (record) => { record.base_snapshot = flipHash(record.base_snapshot); }],
      ["identity.base_inventory", (record) => { record.base_inventory = flipHash(record.base_inventory); }],
      ["identity.base_event_count", (record) => { record.base_event_count += 1; }],
      ["identity.base_inventory_digest", (record) => { record.base_inventory_digest = flipHash(record.base_inventory_digest); }],
      ["new:identity.base_body_count", (record) => { record.base_body_count += 1; }],
      ["identity.base_body_digest", (record) => { record.base_body_digest = flipHash(record.base_body_digest); }],
      ["new:identity.base_selection_count", (record) => { record.base_selection_count += 1; }],
      ["identity.base_selection_digest", (record) => { record.base_selection_digest = flipHash(record.base_selection_digest); }],
      ["identity.server_id", (record) => { record.server_id = flip(record.server_id); }],
    ];
    for (const [name, edit] of identityRows) {
      await row(name, async () => {
        const copyState = join(root, "rows", name, "a");
        await mkdir(copyState, { recursive: true });
        const record = structuredClone(identityJson);
        edit(record);
        await writeFile(join(copyState, "identity.json"), JSON.stringify(record, null, 2) + "\n");
        const out = join(root, "rows", name, "cap");
        const captured = await cmdResult(["--server", url, "capture", "--state", copyState, "--pin", pin, "--out", out]);
        assert.equal(captured.code, 3, captured.out);
        assert.match(captured.out, /refused:/);
        assert.equal(existsSync(join(out, "manifest.json")), false);
        assert.equal(existsSync(join(out, "events.jsonl")), false);
      });
    }
    const stateB = join(root, "b");
    await cmd(["--server", url, "--state", stateB, "init"]);
    const identityB = JSON.parse(await readFile(join(stateB, "identity.json"), "utf8"));
    const twoIdentityRows: Array<[string, (record: any) => void, RegExp]> = [
      ["two:identity.base_snapshot", (record) => { record.base_snapshot = [record.base_snapshot]; }, /refused: identity base_snapshot is not a sha256 digest/],
      ["two:identity.base_event_count", (record) => { record.base_event_count = 9; }, /refused: identity base_event_count does not match the base pin/],
      ["two:identity.base_inventory_digest", (record) => { record.base_inventory_digest = "sha256:" + "0".repeat(64); }, /refused: identity base_inventory_digest does not match the base pin/],
    ];
    for (const [name, edit, message] of twoIdentityRows) {
      await row(name, async () => {
        const edited = join(root, "rows", name, "b");
        await mkdir(edited, { recursive: true });
        const record = structuredClone(identityB);
        edit(record);
        await writeFile(join(edited, "identity.json"), JSON.stringify(record, null, 2) + "\n");
        for (const order of ["ab", "ba"]) {
          const states = order === "ab" ? [state, edited] : [edited, state];
          const out = join(root, "rows", name, order);
          const captured = await cmdResult(["--server", url, "capture", "--state", states[0], "--state", states[1], "--pin", pin, "--out", out]);
          assert.equal(captured.code, 3, `${order} ${captured.out}`);
          assert.match(captured.out, message, `${order} ${captured.out}`);
          assert.equal(existsSync(join(out, "manifest.json")), false);
          assert.equal(existsSync(join(out, "events.jsonl")), false);
          assert.equal(existsSync(join(out, "keys.json")), false);
        }
      });
    }
    await row("two:same-key.server_id", async () => {
      const copyState = join(root, "rows", "same-key", "copy");
      await mkdir(copyState, { recursive: true });
      const record = structuredClone(identityJson);
      record.server_id = "0".repeat(32);
      await writeFile(join(copyState, "identity.json"), JSON.stringify(record, null, 2) + "\n");
      const out = join(root, "rows", "same-key", "cap");
      const captured = await cmdResult(["--server", url, "capture", "--state", state, "--state", copyState, "--state", stateB, "--pin", pin, "--out", out]);
      assert.equal(captured.code, 3, captured.out);
      assert.match(captured.out, /refused: identity server_id does not match the base pin/);
      assert.equal(existsSync(join(out, "manifest.json")), false);
      assert.equal(existsSync(join(out, "events.jsonl")), false);
      assert.equal(existsSync(join(out, "keys.json")), false);
    });
    await cmd(["--server", url, "--state", state, "profile", "--name", "one"]);
    const cap = join(root, "cap");
    await cmd(["--server", url, "capture", "--state", state, "--out", cap]);
    const manifest = JSON.parse(await readFile(join(cap, "manifest.json"), "utf8"));
    const manifestRows: Array<[string, (body: any) => void, boolean]> = [
      ["new:manifest.format", (body) => { body.format = 2; }, false],
      ["manifest.base_snapshot", (body) => { body.base_snapshot = flipHash(body.base_snapshot); }, false],
      ["manifest.base_inventory", (body) => { body.base_inventory = flipHash(body.base_inventory); }, false],
      ["manifest.source_server_id", (body) => { body.source_server_id = flip(body.source_server_id); }, false],
      ["manifest.identity", (body) => { body.identity_states[0].identity = flipKey(body.identity_states[0].identity); }, false],
      ["manifest.identity.base_snapshot", (body) => { body.identity_states[0].base_snapshot = flipHash(body.identity_states[0].base_snapshot); }, false],
      ["manifest.identity.base_inventory", (body) => { body.identity_states[0].base_inventory = flipHash(body.identity_states[0].base_inventory); }, false],
      ["manifest.identity.server_id", (body) => { body.identity_states[0].server_id = flip(body.identity_states[0].server_id); }, false],
      ["manifest.event_count", (body) => { body.event_count += 1; }, false],
      ["new:manifest.by_kind", (body) => { body.by_kind = { ...body.by_kind, tampered: 1 }; }, false],
      ["new:manifest.by_issuer", (body) => { body.by_issuer = { ...body.by_issuer, tampered: 1 }; }, false],
      ["manifest.public_keys", (body) => { body.public_keys[0] = flipKey(body.public_keys[0]); }, false],
      ["manifest.event_file_sha256", (body) => { body.event_file_sha256 = flipHash(body.event_file_sha256); }, false],
      ["manifest.base_event_count", (body) => { body.base_event_count += 1; }, false],
      ["manifest.base_inventory_digest", (body) => { body.base_inventory_digest = flipHash(body.base_inventory_digest); }, false],
      ["new:manifest.base_body_count", (body) => { body.base_body_count += 1; }, true],
      ["manifest.base_body_digest", (body) => { body.base_body_digest = flipHash(body.base_body_digest); }, false],
      ["new:manifest.base_selection_count", (body) => { body.base_selection_count += 1; }, true],
      ["manifest.base_selection_digest", (body) => { body.base_selection_digest = flipHash(body.base_selection_digest); }, false],
      ["manifest.base_minus_captured_body_digest", (body) => { body.base_minus_captured_body_digest = flipHash(body.base_minus_captured_body_digest); }, false],
      ["new:manifest.expected_final_event_count", (body) => { body.expected_final_event_count += 1; }, false],
      ["new:manifest.expected_final_inventory_digest", (body) => { body.expected_final_inventory_digest = flipHash(body.expected_final_inventory_digest); }, false],
      ["new:manifest.expected_final_body_count", (body) => { body.expected_final_body_count += 1; }, false],
      ["new:manifest.expected_final_body_digest", (body) => { body.expected_final_body_digest = flipHash(body.expected_final_body_digest); }, false],
      ["new:manifest.expected_final_selection_count", (body) => { body.expected_final_selection_count += 1; }, false],
      ["new:manifest.expected_final_selection_digest", (body) => { body.expected_final_selection_digest = flipHash(body.expected_final_selection_digest); }, false],
      ["new:manifest.expected_final_logical_inventory", (body) => { body.expected_final_logical_inventory = flipHash(body.expected_final_logical_inventory); }, false],
    ];
    let manifestPort = 9660;
    for (const [name, edit, alsoReuse] of manifestRows) {
      const port = manifestPort++;
      await row(name, async () => {
        const data = join(root, "rows", name, "dst");
        const rowServer = await startServer(data, port);
        servers.push(rowServer);
        const dest = join(root, "rows", name, "cap");
        await cp(cap, dest, { recursive: true });
        const manifestPath = join(dest, "manifest.json");
        const body = JSON.parse(await readFile(manifestPath, "utf8"));
        edit(body);
        await writeFile(manifestPath, JSON.stringify(body, null, 2) + "\n");
        const rowUrl = `http://127.0.0.1:${port}`;
        const restored = await cmdResult(["--server", rowUrl, "restore", "--capture", dest, "--wait-ms", "0"]);
        assert.equal(restored.code, 3, restored.out);
        assert.match(restored.out, /refused:/);
        const ids = ((await (await fetch(rowUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
        assert.deepEqual(ids, []);
        assert.equal(existsSync(join(data, "restored-runs.json")), false);
        if (alsoReuse) {
          const reuse = await cmdResult(["--server", rowUrl, "reuse-check", "--capture", dest, "--wait-ms", "0"]);
          assert.equal(reuse.code, 3, reuse.out);
          assert.match(reuse.out, /not reusable:/);
          const afterReuse = ((await (await fetch(rowUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
          assert.deepEqual(afterReuse, []);
          assert.equal(existsSync(join(data, "restored-runs.json")), false);
        }
      });
    }
    await row("new:identity.seed profile", async () => {
      const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids.length;
      const copyState = join(root, "rows", "seed-profile", "a");
      await mkdir(copyState, { recursive: true });
      const record = structuredClone(identityJson);
      record.seed = flip(record.seed);
      await writeFile(join(copyState, "identity.json"), JSON.stringify(record, null, 2) + "\n");
      const posted = await cmdResult(["--server", url, "--state", copyState, "--pin", pin, "profile", "--name", "late"]);
      assert.equal(posted.code, 3, posted.out);
      assert.match(posted.out, /refused: identity seed does not match the recorded identity/);
      const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids.length;
      assert.equal(after, before);
      assert.equal(existsSync(join(copyState, "lock")), false);
    });
    const target = await startServer(join(root, "dst"), 9659);
    servers.push(target);
    const targetUrl = "http://127.0.0.1:9659";
    const restored = await cmdResult(["--server", targetUrl, "restore", "--capture", cap, "--wait-ms", "0"]);
    assert.equal(restored.code, 0, restored.out);
    assert.match(restored.out, /restored/);
    const ids = ((await (await fetch(targetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
    assert.equal(ids.length, manifest.expected_final_event_count);
    await row("profile pin.base_inventory", async () => {
      const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      const dest = join(root, "rows", "profile-pin", "pin.json");
      await copyPin(dest);
      const pinJson = JSON.parse(await readFile(dest, "utf8"));
      pinJson.base_inventory = "sha256:" + "0".repeat(64);
      await writeFile(dest, JSON.stringify(pinJson, null, 2) + "\n");
      const posted = await cmdResult(["--server", url, "--state", state, "--pin", dest, "profile", "--name", "late"]);
      assert.equal(posted.code, 3, posted.out);
      assert.match(posted.out, /refused: pin base_inventory does not match its list/);
      const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(after, before);
      assert.equal(existsSync(join(state, "lock")), false);
    });
    await row("profile identity.base_event_count", async () => {
      const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      const copyState = join(root, "rows", "profile-count", "a");
      await mkdir(copyState, { recursive: true });
      const record = structuredClone(identityJson);
      record.base_event_count = 9;
      await writeFile(join(copyState, "identity.json"), JSON.stringify(record, null, 2) + "\n");
      const posted = await cmdResult(["--server", url, "--state", copyState, "--pin", pin, "profile", "--name", "late"]);
      assert.equal(posted.code, 3, posted.out);
      assert.match(posted.out, /refused: identity base_event_count does not match the base pin/);
      const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(after, before);
      assert.equal(existsSync(join(copyState, "lock")), false);
    });
    await row("resumed base_body_count cannot fit", async () => {
      const sourcePort = 9687;
      const targetPort = 9688;
      const sourceUrl = `http://127.0.0.1:${sourcePort}`;
      const resumedTargetUrl = `http://127.0.0.1:${targetPort}`;
      const sourceServer = await startServer(join(root, "resume-src"), sourcePort);
      servers.push(sourceServer);
      const targetServer = await startServer(join(root, "resume-dst"), targetPort);
      servers.push(targetServer);
      const resumeState = join(root, "resume", "a");
      await cmd(["--server", sourceUrl, "--state", resumeState, "init"]);
      await cmd(["--server", sourceUrl, "--state", resumeState, "profile", "--name", "One"]);
      const prefix = join(root, "resume", "prefix");
      await cmd(["--server", sourceUrl, "capture", "--state", resumeState, "--out", prefix]);
      const first = await cmdResult(["--server", resumedTargetUrl, "restore", "--capture", prefix, "--wait-ms", "0"]);
      assert.equal(first.code, 0, first.out);
      assert.match(first.out, /resumed=0/);
      await cmd(["--server", sourceUrl, "--state", resumeState, "profile", "--name", "Two"]);
      const full = join(root, "resume", "full");
      await cmd(["--server", sourceUrl, "capture", "--state", resumeState, "--out", full]);
      const fullManifestPath = join(full, "manifest.json");
      const fullManifest = JSON.parse(await readFile(fullManifestPath, "utf8"));
      assert.equal(fullManifest.base_body_count, 0);
      assert.equal(fullManifest.expected_final_body_count, 2);
      const beforeIds = ((await (await fetch(resumedTargetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.equal(beforeIds.length, 1);
      fullManifest.base_body_count = 3;
      await writeFile(fullManifestPath, JSON.stringify(fullManifest, null, 2) + "\n");
      const resumed = await cmdResult(["--server", resumedTargetUrl, "restore", "--capture", full, "--wait-ms", "0"]);
      assert.equal(resumed.code, 3, resumed.out);
      assert.match(resumed.out, /base count cannot fit the final set/);
      const afterIds = ((await (await fetch(resumedTargetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(afterIds, beforeIds);
      const reuse = await cmdResult(["--server", resumedTargetUrl, "reuse-check", "--capture", full, "--wait-ms", "0"]);
      assert.equal(reuse.code, 3, reuse.out);
      assert.match(reuse.out, /not reusable: base count cannot fit the final set/);
      assert.doesNotMatch(reuse.out, /^reusable$/m);
      const afterReuse = ((await (await fetch(resumedTargetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(afterReuse, beforeIds);
    });
    await row("numeric pin base_snapshot", async () => {
      const numericPort = 9689;
      const numericUrl = `http://127.0.0.1:${numericPort}`;
      const numericServer = await startServer(join(root, "numeric-src"), numericPort);
      servers.push(numericServer);
      const first = join(root, "numeric", "a");
      await cmd(["--server", numericUrl, "--state", first, "init"]);
      await cmd(["--server", numericUrl, "--state", first, "profile", "--name", "One"]);
      const sourcePin = join(root, "numeric", "base-pin.json");
      const badPin = join(root, "numeric", "numeric-pin.json");
      const pinJson = JSON.parse(await readFile(sourcePin, "utf8"));
      pinJson.base_snapshot = 7;
      await writeFile(badPin, JSON.stringify(pinJson, null, 2) + "\n");
      for (const ext of [".ids", ".bodies", ".selections", ".manifest"]) await writeFile(badPin + ext, await readFile(sourcePin + ext));
      const late = join(root, "numeric", "late");
      const created = await cmdResult(["--server", numericUrl, "--state", late, "--pin", badPin, "init"]);
      assert.equal(created.code, 3, created.out);
      assert.match(created.out, /refused: pin base_snapshot is not a sha256 digest/);
      assert.equal(existsSync(join(late, "identity.json")), false);
      assert.equal(existsSync(join(late, "lock")), false);
    });
    await row("profile pin.base_event_count missing", async () => {
      const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      const dest = join(root, "rows", "profile-missing-count", "pin.json");
      await copyPin(dest);
      const pinJson = JSON.parse(await readFile(dest, "utf8"));
      delete pinJson.base_event_count;
      await writeFile(dest, JSON.stringify(pinJson, null, 2) + "\n");
      const posted = await cmdResult(["--server", url, "--state", state, "--pin", dest, "profile", "--name", "late"]);
      assert.equal(posted.code, 3, posted.out);
      assert.match(posted.out, /refused: pin base_event_count is missing/);
      const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(after, before);
      assert.equal(existsSync(join(state, "lock")), false);
    });
    await row("edited snapshot while the saved manifest stays", async () => {
      const bindPort = 9690;
      const bindUrl = `http://127.0.0.1:${bindPort}`;
      const bindServer = await startServer(join(root, "bind-src"), bindPort);
      servers.push(bindServer);
      const first = join(root, "bind", "a");
      await cmd(["--server", bindUrl, "--state", first, "init"]);
      await cmd(["--server", bindUrl, "--state", first, "profile", "--name", "One"]);
      const goodPin = join(root, "bind", "good.json");
      await cmd(["--server", bindUrl, "--state", first, "--pin", goodPin, "pin-base"]);
      await cmd(["--server", bindUrl, "--state", first, "profile", "--name", "Two"]);
      const advanced = await (await fetch(bindUrl + "/api/v1/inventory?kind=events&limit=1")).json() as any;
      const badPin = join(root, "bind", "bad.json");
      const pinJson = JSON.parse(await readFile(goodPin, "utf8"));
      assert.notEqual(pinJson.base_snapshot, advanced.snapshot);
      pinJson.base_snapshot = advanced.snapshot;
      await writeFile(badPin, JSON.stringify(pinJson, null, 2) + "\n");
      for (const ext of [".ids", ".bodies", ".selections", ".manifest"]) await writeFile(badPin + ext, await readFile(goodPin + ext));
      const late = join(root, "bind", "late");
      const created = await cmdResult(["--server", bindUrl, "--state", late, "--pin", badPin, "init"]);
      assert.equal(created.code, 3, created.out);
      assert.match(created.out, /refused: pin base_snapshot does not match the saved manifest/);
      assert.equal(existsSync(join(late, "identity.json")), false);
      assert.equal(existsSync(join(late, "lock")), false);
      const joined = join(root, "bind", "joined");
      const ok = await cmdResult(["--server", bindUrl, "--state", joined, "--pin", goodPin, "init"]);
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /identity ed25519:/);
      assert.equal(existsSync(join(joined, "identity.json")), true);
    });
    await row("profile without a pin requires a complete identity", async () => {
      const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      const missing = join(root, "no-default", "missing");
      await mkdir(missing, { recursive: true });
      const record = structuredClone(identityJson);
      delete record.base_event_count;
      await writeFile(join(missing, "identity.json"), JSON.stringify(record, null, 2) + "\n");
      const posted = await cmdResult(["--server", url, "--state", missing, "profile", "--name", "no pin"]);
      assert.equal(posted.code, 3, posted.out);
      assert.match(posted.out, /refused: identity base_event_count is missing/);
      const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(after, before);
      assert.equal(existsSync(join(missing, "lock")), false);
    });
    await row("pin-base writes nothing when the new pin has no server id", async () => {
      const pinFile = join(root, "bootstrap", "pin.json");
      await mkdir(dirname(pinFile), { recursive: true });
      const snapshot = "sha256:" + "ab".repeat(32);
      const fake = createServer((req, res) => {
        if (req.url === "/synthetic-disposable") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ disposable: true }));
          return;
        }
        if (req.url?.startsWith("/api/v1/inventory")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ snapshot, ids: [], next: null }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await listenLocal(fake, 9692);
      try {
        const created = await cmdResult(["--server", "http://127.0.0.1:9692", "--pin", pinFile, "pin-base"]);
        assert.equal(created.code, 3, created.out);
        assert.match(created.out, /refused: pin has no server id/);
        for (const file of [pinFile, pinFile + ".ids", pinFile + ".bodies", pinFile + ".selections", pinFile + ".manifest"]) {
          assert.equal(existsSync(file), false, file);
        }
      } finally {
        await new Promise<void>((resolve) => fake.close(() => resolve()));
      }
    });
    for (const field of ["base_snapshot", "base_inventory"] as const) {
      await row(`missing pin ${field} names the field`, async () => {
        const dest = join(root, "rows", `missing-${field}`, "pin.json");
        await copyPin(dest);
        const pinJson = JSON.parse(await readFile(dest, "utf8"));
        delete pinJson[field];
        await writeFile(dest, JSON.stringify(pinJson, null, 2) + "\n");
        const pinned = await cmdResult(["--server", url, "--pin", dest, "pin-base"]);
        assert.equal(pinned.code, 3, pinned.out);
        assert.match(pinned.out, new RegExp(`refused: pin ${field} is missing`), pinned.out);
        const next = join(root, "rows", `missing-${field}`, "state");
        const created = await cmdResult(["--server", url, "--state", next, "--pin", dest, "init"]);
        assert.equal(created.code, 3, created.out);
        assert.match(created.out, new RegExp(`refused: pin ${field} is missing`), created.out);
        assert.equal(existsSync(join(next, "identity.json")), false);
      });
    }
    await row("resumed negative base_body_count", async () => {
      const sourcePort = 9693;
      const targetPort = 9694;
      const sourceUrl = `http://127.0.0.1:${sourcePort}`;
      const resumedTargetUrl = `http://127.0.0.1:${targetPort}`;
      const sourceServer = await startServer(join(root, "neg-src"), sourcePort);
      servers.push(sourceServer);
      const targetServer = await startServer(join(root, "neg-dst"), targetPort);
      servers.push(targetServer);
      const resumeState = join(root, "neg", "a");
      await cmd(["--server", sourceUrl, "--state", resumeState, "init"]);
      await cmd(["--server", sourceUrl, "--state", resumeState, "profile", "--name", "One"]);
      const prefix = join(root, "neg", "prefix");
      await cmd(["--server", sourceUrl, "capture", "--state", resumeState, "--out", prefix]);
      const first = await cmdResult(["--server", resumedTargetUrl, "restore", "--capture", prefix, "--wait-ms", "0"]);
      assert.equal(first.code, 0, first.out);
      await cmd(["--server", sourceUrl, "--state", resumeState, "profile", "--name", "Two"]);
      const full = join(root, "neg", "full");
      await cmd(["--server", sourceUrl, "capture", "--state", resumeState, "--out", full]);
      const fullManifestPath = join(full, "manifest.json");
      const fullManifest = JSON.parse(await readFile(fullManifestPath, "utf8"));
      const beforeIds = ((await (await fetch(resumedTargetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.equal(beforeIds.length, 1);
      fullManifest.base_body_count = -1;
      await writeFile(fullManifestPath, JSON.stringify(fullManifest, null, 2) + "\n");
      const resumed = await cmdResult(["--server", resumedTargetUrl, "restore", "--capture", full, "--wait-ms", "0"]);
      assert.equal(resumed.code, 3, resumed.out);
      assert.match(resumed.out, /refused: manifest base_body_count is not a non-negative integer/);
      const afterIds = ((await (await fetch(resumedTargetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(afterIds, beforeIds);
      const reuse = await cmdResult(["--server", resumedTargetUrl, "reuse-check", "--capture", full, "--wait-ms", "0"]);
      assert.equal(reuse.code, 3, reuse.out);
      assert.match(reuse.out, /not reusable: manifest base_body_count is not a non-negative integer/);
      assert.doesNotMatch(reuse.out, /^reusable$/m);
      const afterReuse = ((await (await fetch(resumedTargetUrl + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids;
      assert.deepEqual(afterReuse, beforeIds);
    });
    await row("edited snapshot after the server moves past both", async () => {
      const port = 9695;
      const rowUrl = `http://127.0.0.1:${port}`;
      const rowServer = await startServer(join(root, "move-src"), port);
      servers.push(rowServer);
      const first = join(root, "move", "a");
      await cmd(["--server", rowUrl, "--state", first, "init"]);
      await cmd(["--server", rowUrl, "--state", first, "profile", "--name", "One"]);
      const goodPin = join(root, "move", "good.json");
      await cmd(["--server", rowUrl, "--state", first, "--pin", goodPin, "pin-base"]);
      await cmd(["--server", rowUrl, "--state", first, "profile", "--name", "Two"]);
      const advanced = await (await fetch(rowUrl + "/api/v1/inventory?kind=events&limit=1")).json() as any;
      const badPin = join(root, "move", "bad.json");
      const pinJson = JSON.parse(await readFile(goodPin, "utf8"));
      assert.notEqual(pinJson.base_snapshot, advanced.snapshot);
      assert.equal(pinJson.base_event_count, 1);
      pinJson.base_snapshot = advanced.snapshot;
      await writeFile(badPin, JSON.stringify(pinJson, null, 2) + "\n");
      for (const ext of [".ids", ".bodies", ".selections", ".manifest"]) {
        if (existsSync(goodPin + ext)) await writeFile(badPin + ext, await readFile(goodPin + ext));
      }
      await cmd(["--server", rowUrl, "--state", first, "profile", "--name", "Three"]);
      const late = join(root, "move", "late");
      const created = await cmdResult(["--server", rowUrl, "--state", late, "--pin", badPin, "init"]);
      assert.equal(created.code, 3, created.out);
      assert.match(created.out, /refused: pin base_snapshot does not match the saved manifest/);
      assert.equal(existsSync(join(late, "identity.json")), false);
      assert.equal(existsSync(join(late, "lock")), false);
    });
    await row("edited manifest bytes", async () => {
      const port = 9696;
      const rowUrl = `http://127.0.0.1:${port}`;
      const rowServer = await startServer(join(root, "bytes-src"), port);
      servers.push(rowServer);
      const first = join(root, "bytes", "a");
      await cmd(["--server", rowUrl, "--state", first, "init"]);
      const goodPin = join(root, "bytes", "good.json");
      await cmd(["--server", rowUrl, "--state", first, "--pin", goodPin, "pin-base"]);
      const badPin = join(root, "bytes", "bad.json");
      await writeFile(badPin, await readFile(goodPin));
      for (const ext of [".ids", ".bodies", ".selections"]) await writeFile(badPin + ext, await readFile(goodPin + ext));
      const manifest = goodPin + ".manifest";
      if (existsSync(manifest)) {
        const text = await readFile(manifest, "utf8");
        const at = text.indexOf("sha256:") + "sha256:".length;
        const flipped = text[at] === "0" ? "1" : "0";
        await writeFile(badPin + ".manifest", text.slice(0, at) + flipped + text.slice(at + 1));
      }
      const late = join(root, "bytes", "late");
      const created = await cmdResult(["--server", rowUrl, "--state", late, "--pin", badPin, "init"]);
      assert.equal(created.code, 3, created.out);
      assert.match(created.out, /refused: pin base_snapshot does not match the saved manifest/);
      assert.equal(existsSync(join(late, "identity.json")), false);
    });
    await row("late join after the original snapshot is gone", async () => {
      const port = 9697;
      const rowUrl = `http://127.0.0.1:${port}`;
      const rowServer = await startServer(join(root, "gone-src"), port);
      servers.push(rowServer);
      const first = join(root, "gone", "a");
      await cmd(["--server", rowUrl, "--state", first, "init"]);
      await cmd(["--server", rowUrl, "--state", first, "profile", "--name", "One"]);
      const goodPin = join(root, "gone", "good.json");
      await cmd(["--server", rowUrl, "--state", first, "--pin", goodPin, "pin-base"]);
      const snap = JSON.parse(await readFile(goodPin, "utf8")).base_snapshot as string;
      let gone = false;
      for (let i = 0; i < 20 && !gone; i++) {
        await cmd(["--server", rowUrl, "--state", first, "profile", "--name", `extra${i}`]);
        const status = (await fetch(rowUrl + "/api/v1/inventory?kind=events&limit=1&snapshot=" + encodeURIComponent(snap))).status;
        gone = status === 410;
      }
      if (!gone) {
        // The fallback reads /manifest when the pin snapshot is still
        // present after 20 profiles. pin-base reads the inventory and
        // the event envelopes.
        await fetch(rowUrl + "/api/v1/manifest");
        const status = (await fetch(rowUrl + "/api/v1/inventory?kind=events&limit=1&snapshot=" + encodeURIComponent(snap))).status;
        gone = status === 410;
      }
      assert.equal(gone, true);
      const joined = join(root, "gone", "b");
      const ok = await cmdResult(["--server", rowUrl, "--state", joined, "--pin", goodPin, "init"]);
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /identity ed25519:/);
      const identity = JSON.parse(await readFile(join(joined, "identity.json"), "utf8"));
      assert.equal(identity.base_snapshot, snap);
    });
    assert.equal(problems.length, 0, problems.join("\n\n"));
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a same-size pin list replacement is refused before a post or a write", async () => {
  const root = await rootOf();
  const servers: Array<{ close(): Promise<void> }> = [];
  const problems: string[] = [];
  const row = async (name: string, fn: () => Promise<void>) => {
    try { await fn(); }
    catch (error: any) { problems.push(`${name}: ${error.message ?? error}`); }
  };
  try {
    const port = 9698;
    const url = `http://127.0.0.1:${port}`;
    const server = await startServer(join(root, "src"), port);
    servers.push(server);
    const holder = join(root, "holder");
    await cmd(["--server", url, "--state", holder, "init"]);
    const first = await cmd(["--server", url, "--state", holder, "profile", "--name", "One"]);
    const firstEvent = first.match(/jve1:[a-f0-9]{64}/)![0];
    const firstSelection = await fetch(url + "/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([firstEvent]) });
    assert.equal(firstSelection.ok, true, await firstSelection.text());
    const good = join(root, "good.json");
    await cmd(["--server", url, "--state", holder, "--pin", good, "pin-base"]);
    const lines = async (ext: string) => (await readFile(good + ext, "utf8")).split("\n").filter(Boolean);
    const pinnedEvents = await lines(".ids");
    const pinnedBodies = await lines(".bodies");
    const pinnedSelections = await lines(".selections");
    assert.deepEqual(pinnedEvents, [firstEvent]);
    assert.equal(pinnedBodies.length, 1);
    assert.equal(pinnedSelections.length, 1);
    const writer = join(root, "writer");
    await cmd(["--server", url, "--state", writer, "--pin", good, "init"]);
    const second = await cmd(["--server", url, "--state", writer, "--pin", good, "profile", "--name", "Two"]);
    const secondEvent = second.match(/jve1:[a-f0-9]{64}/)![0];
    const secondSelection = await fetch(url + "/api/v1/import-selections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([secondEvent]) });
    assert.equal(secondSelection.ok, true, await secondSelection.text());
    const bodies = ((await (await fetch(url + "/api/v1/inventory?kind=bodies&limit=10")).json()) as any).ids as string[];
    const selections = ((await (await fetch(url + "/api/v1/inventory?kind=import_selections&limit=10")).json()) as any).ids as string[];
    const otherBody = bodies.find((id) => id !== pinnedBodies[0]);
    const otherSelection = selections.find((id) => id !== pinnedSelections[0]);
    assert.ok(otherBody && otherBody !== pinnedBodies[0]);
    assert.ok(otherSelection && otherSelection !== pinnedSelections[0]);
    const before = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids as string[];
    const cases: Array<[string, string, string, string]> = [
      ["ids", ".ids", "base_inventory_digest", secondEvent],
      ["bodies", ".bodies", "base_body_digest", otherBody!],
      ["selections", ".selections", "base_selection_digest", otherSelection!],
    ];
    for (const [name, ext, field, replacement] of cases) {
      const bad = join(root, name, "pin.json");
      await mkdir(dirname(bad), { recursive: true });
      await writeFile(bad, await readFile(good));
      for (const sidecar of [".ids", ".bodies", ".selections", ".manifest"]) await writeFile(bad + sidecar, await readFile(good + sidecar));
      const current = (await readFile(bad + ext, "utf8")).split("\n").filter(Boolean);
      assert.equal(current.length, 1, name);
      assert.notEqual(current[0], replacement);
      current[0] = replacement;
      await writeFile(bad + ext, current.join("\n") + "\n");
      const message = new RegExp(`refused: pin ${field} does not match its list`);
      await row(`${name} profile`, async () => {
        const posted = await cmdResult(["--server", url, "--state", writer, "--pin", bad, "profile", "--name", name]);
        assert.equal(posted.code, 3, posted.out);
        assert.match(posted.out, message, posted.out);
        assert.equal(existsSync(join(writer, "lock")), false);
        const after = ((await (await fetch(url + "/api/v1/inventory?kind=events&limit=10")).json()) as any).ids as string[];
        assert.deepEqual(after, before);
      });
      await row(`${name} init`, async () => {
        const late = join(root, name, "late");
        const created = await cmdResult(["--server", url, "--state", late, "--pin", bad, "init"]);
        assert.equal(created.code, 3, created.out);
        assert.match(created.out, message, created.out);
        assert.equal(existsSync(join(late, "identity.json")), false);
        assert.equal(existsSync(join(late, "lock")), false);
      });
      await row(`${name} capture`, async () => {
        const out = join(root, name, "cap");
        const captured = await cmdResult(["--server", url, "--state", writer, "--pin", bad, "capture", "--out", out]);
        assert.equal(captured.code, 3, captured.out);
        assert.match(captured.out, message, captured.out);
        assert.equal(existsSync(join(out, "manifest.json")), false);
        assert.equal(existsSync(join(writer, "lock")), false);
      });
    }
    assert.equal(problems.length, 0, problems.join("\n\n"));
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
