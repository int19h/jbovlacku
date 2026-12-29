import assert from "node:assert/strict";
import { before, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { DictionaryService } from "../src/service.ts";
import { MemoryPartStore } from "../src/storage.ts";
import { viewBody } from "./fixtures/recent-harness.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

const seed = new Uint8Array(32).fill(63);
const profile = (nonce: string) =>
  createEvent(
    seed,
    [],
    nonce.repeat(32),
    { kind: "identity.profile" },
    { name: "Reader", bio: [], links: [] },
  );
/** A server that starts on saved events and has no saved evaluation. */
async function restarted() {
  const directory = await mkdtemp(
    join(process.env.JVC_TEST_ROOT ?? tmpdir(), "starting-reads-"),
  );
  const path = join(directory, "coordinator.sqlite");
  const objects = new FileObjectStore(join(directory, "objects"));
  const known = profile("1");
  const view = createEvent(
    seed,
    [],
    "2".repeat(32),
    { kind: "view.publish", parents: [] },
    viewBody(seed),
  );
  const options = {
    serverId: "starting-test",
    policyUrl: "https://example.invalid",
    asyncMaterialization: true,
    selectedView: view.envelope.id,
    parts: new MemoryPartStore(),
  };
  const first = new SqliteCoordinator(path);
  const loader = new DictionaryService(objects, first, options);
  await loader.admitMany(
    [known, view].map((record) => utf8(JSON.stringify(record))),
  );
  await loader.flushMaterialization();
  first.close();
  const coordinator = new SqliteCoordinator(path);
  const service = new DictionaryService(objects, coordinator, options);
  const internal = service as any;
  const compute = internal.computeEvaluation.bind(service);
  let finish!: (error?: Error) => void;
  let attempts = 0;
  const hold = () => {
    const gate = new Promise<void>(
      (resolve, reject) =>
        (finish = (error) => (error ? reject(error) : resolve())),
    );
    internal.computeEvaluation = async (...args: unknown[]) => {
      attempts++;
      await gate;
      return compute(...args);
    };
  };
  hold();
  await service.initialize();
  const send = (path: string, init?: RequestInit) =>
    service.fetch(new Request("http://localhost/api/v1" + path, init));
  return {
    known,
    service,
    hold,
    send,
    finish: (error?: Error) => finish(error),
    attempts: () => attempts,
    snapshot: (await coordinator.loadMetadata()).snapshot!,
    settle: async () => {
      while (internal.background) await internal.background;
    },
    async close() {
      finish();
      while (internal.background) await internal.background;
      coordinator.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("before the first evaluation an interpreted read answers starting, and other requests answer as before", async () => {
  const f = await restarted();
  try {
    const word = encodeURIComponent(
      wordId({ language: "jbo", spelling: "klama" }),
    );
    const identity = encodeURIComponent(identityFromSeed(seed));
    const pin = `snapshot=${encodeURIComponent(f.snapshot)}`;
    const interpreted = [
      "/manifest",
      "/recent",
      "/search?q=klama&language=en",
      `/search?q=klama&language=en&${pin}`,
      `/words/${word}`,
      `/words/${word}?${pin}`,
      `/identities/${identity}`,
      `/identities/${identity}/activity`,
      "/ranking-base",
      "/packages/en",
      "/embedding-profiles",
      "/account-control?origin=https%3A%2F%2Fexample.invalid&account=1",
    ];
    for (const path of interpreted) {
      const response = await f.send(path);
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get("retry-after"), "5", path);
      assert.deepEqual(
        await response.json(),
        {
          code: "starting",
          message: "The server is starting. Try again soon.",
          event: null,
          field: null,
        },
        path,
      );
    }
    const event = encodeURIComponent(f.known.envelope.id);
    for (const path of [
      "/capabilities",
      "/changes",
      "/inventory?kind=events",
      "/records",
      `/events/${event}`,
      `/receipts/${event}`,
      `/identity-heads/${identity}`,
      `/identities/${identity}/activity?accepted=1`,
    ])
      assert.equal((await f.send(path)).status, 200, path);
    const page = await f.send(
      `/identities/${identity}/activity?accepted=1&envelopes=1&${pin}&limit=1`,
    );
    assert.equal(page.status, 200);
    const history = await page.json();
    assert.equal(history.snapshot, f.snapshot);
    assert.equal(history.envelopes.length, 1);
    assert.ok(history.next);
    const written = await f.send("/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(profile("3")),
    });
    assert.equal(written.status, 201);
    assert.equal(f.attempts(), 1, "a read does not start more evaluations");
    f.finish();
    await f.settle();
    for (const path of interpreted.filter((path) => !path.startsWith("/packages")))
      assert.equal((await f.send(path)).status, 200, path);
  } finally {
    await f.close();
  }
});

test("a failed first evaluation gives its error to one read, and the next attempt goes on", async () => {
  const f = await restarted();
  try {
    f.finish(new Error("The first evaluation failed."));
    await f.settle();
    f.hold();
    const failed = await f.send("/manifest");
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).code, "service_unavailable");
    assert.equal((await (await f.send("/manifest")).json()).code, "starting");
    f.finish();
    await f.settle();
    assert.equal((await f.send("/manifest")).status, 200);
  } finally {
    await f.close();
  }
});
