import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { before, test, type TestContext } from "node:test";
import { identityFromSeed, initializeCore, utf8 } from "../../core/src/index.ts";
import type { WritePolicy } from "../src/write-gate.ts";
import { directory, openRecent, viewBody, Writer } from "./fixtures/recent-harness.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

const author = new Uint8Array(32).fill(71);
const other = new Uint8Array(32).fill(73);
type Signed = { envelope: any; body: unknown };
const bodyOf = (event: Signed): string => event.envelope.header.content.hash;

async function host(t: TestContext) {
  const refused = new Set<string>();
  const policy = {
    writes: "open",
    refusedKeys: new Set(),
    refusedBodies: refused,
  } as WritePolicy;
  const path = await directory("withheld-");
  const clock = { value: 60_000 };
  const writer = new Writer(clock);
  const view = writer.sign(
    author,
    { kind: "view.publish", parents: [] },
    viewBody(author),
  );
  const opened = openRecent(path, () => clock.value, {
    extra: { writePolicy: () => policy, selectedView: view.envelope.id },
  });
  await writer.post(opened.service, view);
  t.after(async () => {
    opened.coordinator.close();
    await rm(path, { recursive: true });
  });
  const puts: string[] = [];
  const put = opened.objects.put.bind(opened.objects);
  let afterPut: ((hash: string) => void) | undefined;
  opened.objects.put = async (hash, bytes) => {
    puts.push(hash);
    await put(hash, bytes);
    afterPut?.(hash);
  };
  const call = async (path: string, body?: unknown) => {
    const response = await opened.service.fetch(
      new Request(`http://localhost/api/v1${path}`, {
        ...(body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: utf8(JSON.stringify(body)) as BodyInit,
            }),
      }),
      "198.51.100.1",
    );
    return { status: response.status, value: (await response.json()) as any };
  };
  return {
    ...opened,
    call,
    puts,
    refused,
    writer,
    onPut: (hook: typeof afterPut) => (afterPut = hook),
  };
}

test("a refused body is not stored, and its signed record is accepted", async (t) => {
  const h = await host(t);
  const event = h.writer.define(author, "jbovlackub8onaa", "refused text");
  h.refused.add(bodyOf(event));
  for (const status of [201, 200]) {
    const { status: got, value } = await h.call("/events", event);
    assert.equal(got, status);
    assert.equal(value.body_status, "withheld");
    assert.equal(value.body_hash, null);
  }
  assert.equal(h.puts.includes(bodyOf(event)), false);
  assert.equal(await h.objects.get(bodyOf(event)), null);
  const read = await h.call(`/bodies/${encodeURIComponent(bodyOf(event))}`);
  assert.deepEqual([read.status, read.value.code], [403, "withheld"]);
  const receipt = await h.call(`/receipts/${encodeURIComponent(event.envelope.id)}`);
  assert.equal(receipt.value.body_status, "withheld");
});

test("a refused body fills no record that waits for it", async (t) => {
  const h = await host(t);
  const first = h.writer.define(author, "jbovlackub8onaa", "shared text");
  const second = h.writer.define(other, "jbovlackub8onaa", "shared text");
  assert.equal(bodyOf(first), bodyOf(second));
  await h.call("/events", { envelope: first.envelope, body: null });
  h.refused.add(bodyOf(first));
  assert.equal((await h.call("/events", second)).status, 201);
  const { events } = await h.coordinator.load();
  assert.equal(events[first.envelope.id].body_hash, null);
  assert.equal(events[second.envelope.id].body_hash, null);
});

test("a rule that comes between the upload and the commit applies", async (t) => {
  const h = await host(t);
  const event = h.writer.define(author, "jbovlackub8onaa", "late rule");
  h.onPut((hash) => {
    if (hash === bodyOf(event)) h.refused.add(hash);
  });
  const { status, value } = await h.call("/events", event);
  assert.equal(status, 201);
  assert.equal(value.body_status, "withheld");
  const { events } = await h.coordinator.load();
  assert.equal(events[event.envelope.id].body_hash, null);
});

test("a stored text stays readable and shared until the restart", async (t) => {
  const h = await host(t);
  const first = h.writer.define(author, "jbovlackub8onaa", "stored text");
  await h.call("/events", first);
  h.refused.add(bodyOf(first));
  const second = h.writer.define(other, "jbovlackub8onaa", "stored text");
  const { status, value } = await h.call("/events", second);
  assert.equal(status, 201);
  assert.equal(value.body_status, "present");
  assert.equal(h.puts.filter((hash) => hash === bodyOf(first)).length, 1);
  const read = await h.call(`/bodies/${encodeURIComponent(bodyOf(first))}`);
  assert.equal(read.status, 200);
});

test("after the rule goes, the text can be supplied again at its first place", async (t) => {
  const h = await host(t);
  const event = h.writer.define(author, "jbovlackub8onaa", "allowed again");
  h.refused.add(bodyOf(event));
  await h.call("/events", event);
  assert.equal((await h.call("/recent")).value.items.length, 0);
  await h.call("/events", h.writer.define(author, "jbovlackub8daa", "a later text"));
  h.refused.clear();
  const again = await h.call("/events", event);
  assert.equal(again.status, 200);
  assert.equal(again.value.body_status, "present");
  assert.equal((await h.call("/recent")).value.items.at(-1).event, event.envelope.id);
});

test("the records page, the activity list and a profile name the withheld status", async (t) => {
  const h = await host(t);
  const profile = h.writer.sign(
    author,
    { kind: "identity.profile" },
    { name: "la .alis.", bio: [["Test profile."]], links: [] },
  );
  h.refused.add(bodyOf(profile));
  assert.equal((await h.call("/events", profile)).status, 201);
  const id = profile.envelope.id;
  const records = await h.call("/records?limit=200");
  const record = records.value.items.find((item: any) => item.id === id);
  assert.deepEqual([record.body, record.body_status], [null, "withheld"]);
  const identity = `/identities/${encodeURIComponent(identityFromSeed(author))}`;
  const activity = await h.call(`${identity}/activity?limit=10`);
  assert.equal(
    activity.value.items.find((item: any) => item.id === id).body_status,
    "withheld",
  );
  const [claim] = (await h.call(identity)).value.profile.claims;
  assert.deepEqual([claim.event, claim.body, claim.body_status], [id, null, "withheld"]);
});
