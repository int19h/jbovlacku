import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { createLifecycleServer } from "../src/lifecycle.ts";

const testRoot = process.env.JVC_TEST_ROOT ?? "/tmp";

function open(port: number) {
  const socket = connect(port, "127.0.0.1");
  let data = "";
  let closed = false;
  const done = new Promise<void>((resolve) => {
    socket.on("close", () => {
      closed = true;
      resolve();
    });
    socket.on("error", () => {
      closed = true;
      resolve();
    });
  });
  socket.on("data", (chunk) => {
    data += String(chunk);
  });
  return {
    socket,
    done,
    get closed() {
      return closed;
    },
    get data() {
      return data;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function harness(
  timeouts: { headersTimeoutMs?: number; requestTimeoutMs?: number },
  fetch: (request: Request) => Promise<Response> = async () =>
    new Response('{"ok":true}', { status: 201 }),
) {
  const directory = await mkdtemp(join(testRoot, "timeouts-"));
  const errors: string[] = [];
  const lifecycle = createLifecycleServer({
    assetsDir: directory,
    acceptedHosts: ["127.0.0.1"],
    clientIpHeader: "x-real-ip",
    trustedProxies: [],
    corsOrigins: [],
    servicePromise: Promise.resolve({ fetch }),
    log: () => {},
    logError: (line) => errors.push(line),
    ...timeouts,
  });
  const port = await lifecycle.listen(0, "127.0.0.1");
  return {
    port,
    errors,
    directory,
    close: async () => {
      await lifecycle.stopAccepting();
      lifecycle.closeConnections();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const headers = (port: number, length: number) =>
  `POST /api/v1/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

test("8: incomplete headers and an incomplete body each time out, without a failure log", async () => {
  const h = await harness({ headersTimeoutMs: 400, requestTimeoutMs: 900 });
  try {
    // Headers never complete.
    const partial = open(h.port);
    partial.socket.write(
      `POST /api/v1/events HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\n`,
    );
    await sleep(250);
    assert.equal(partial.closed, false, "still open below the header cutoff");
    await partial.done;
    assert.equal(partial.closed, true);
    assert.ok(
      partial.data.includes("408") || partial.data === "",
      "a timeout answer or a closed connection",
    );

    // Headers complete, the body trickles and never completes.
    const body = open(h.port);
    body.socket.write(headers(h.port, 1000));
    const trickle = setInterval(() => body.socket.write("x"), 100);
    await sleep(600);
    assert.equal(body.closed, false, "still open below the request cutoff");
    await body.done;
    clearInterval(trickle);
    assert.equal(body.closed, true);
    assert.ok(body.data.includes("408") || body.data === "");
    assert.deepEqual(
      h.errors.filter((line) => line.includes("request_failed")),
      [],
      "a timeout is not a service failure",
    );
  } finally {
    await h.close();
  }
});

test("8: a complete upload before expiry keeps its durable answer", async () => {
  let completed = 0;
  const h = await harness(
    { headersTimeoutMs: 400, requestTimeoutMs: 600 },
    async () => {
      // The answer is slower than the request timer.
      await sleep(900);
      completed++;
      return new Response('{"admission":"accepted"}', { status: 201 });
    },
  );
  try {
    const client = open(h.port);
    const payload = "{}";
    client.socket.write(headers(h.port, payload.length) + payload);
    await sleep(1200);
    assert.equal(completed, 1, "the operation was not canceled");
    assert.match(client.data, /201/);
    assert.match(client.data, /accepted/);
    assert.deepEqual(
      h.errors.filter((line) => line.includes("request_failed")),
      [],
    );
    client.socket.destroy();
  } finally {
    await h.close();
  }
});

test("8: the real 15 s header and 60 s request limits, with two unfinished requests", async () => {
  const h = await harness({});
  try {
    const partialHeaders = open(h.port);
    partialHeaders.socket.write(
      `POST /api/v1/events HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\n`,
    );
    const partialBody = open(h.port);
    partialBody.socket.write(headers(h.port, 100000));
    const trickle = setInterval(() => partialBody.socket.write("x"), 1000);
    // One second of tolerance on an unloaded host.
    await sleep(14_000);
    assert.equal(partialHeaders.closed, false, "headers open at 14 s");
    assert.equal(partialBody.closed, false, "body open at 14 s");
    await sleep(2_500);
    assert.equal(partialHeaders.closed, true, "headers closed by 16.5 s");
    assert.equal(partialBody.closed, false, "body still open at 16.5 s");
    await sleep(42_000);
    assert.equal(partialBody.closed, false, "body open at 58.5 s");
    await sleep(3_000);
    assert.equal(partialBody.closed, true, "body closed by 61.5 s");
    clearInterval(trickle);
    assert.deepEqual(
      h.errors.filter((line) => line.includes("request_failed")),
      [],
    );
  } finally {
    await h.close();
  }
});
