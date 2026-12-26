import assert from "node:assert/strict";
import test from "node:test";

(globalThis as Record<string, unknown>).location ??= new URL(
  "http://local.test/",
);

const {
  DEFAULT_SOURCE_URL,
  currentSourceUrl,
  getCapabilities,
  httpsUrl,
  subscribeSourceUrl,
} = await import("../../src/data/api.ts");

test("httpsUrl accepts only absolute HTTPS addresses without whitespace or credentials", () => {
  assert.equal(httpsUrl("https://github.com/int19h/jbovlacku"), true);
  assert.equal(
    httpsUrl("https://git.example.org/jbovlacku/tree/v0.1.0?tab=readme#top"),
    true,
  );
  for (const invalid of [
    "",
    "http://github.com/int19h/jbovlacku",
    "javascript:alert(1)",
    "https:github.com/int19h/jbovlacku",
    "/notices/LICENSE.txt",
    "https://token@github.com/int19h/jbovlacku",
    "https://user:pass@github.com/int19h/jbovlacku",
    " https://github.com/int19h/jbovlacku",
    "https://github.com/int19h/jbovlacku ",
  ]) {
    assert.equal(httpsUrl(invalid), false, JSON.stringify(invalid));
  }
});

test("getCapabilities validates policy_url and source_url and updates local source subscribers only", async () => {
  const originalFetch = globalThis.fetch;
  const updates: string[] = [];
  const unsubscribe = subscribeSourceUrl((url) => updates.push(url));
  try {
    assert.equal(currentSourceUrl(), DEFAULT_SOURCE_URL);

    let payload: Record<string, unknown> = {
      server_id: "local-node",
      policy_url: "https://policy.example.org/rules",
      source_url: "https://git.example.org/local-fork",
      features: { semantic_search: false, assistance: false },
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(payload))) as typeof fetch;

    const capabilities = await getCapabilities();
    assert.equal(capabilities.source_url, "https://git.example.org/local-fork");
    assert.equal(currentSourceUrl(), "https://git.example.org/local-fork");
    assert.deepEqual(updates, ["https://git.example.org/local-fork"]);

    // Another peer's capabilities do not overwrite this site's source link.
    payload = {
      ...payload,
      source_url: "https://git.example.org/remote-peer",
    };
    await getCapabilities({
      peer: {
        id: "remote-peer",
        base: "https://peer.example.org/api/v1",
        label: "peer",
      },
    });
    assert.equal(currentSourceUrl(), "https://git.example.org/local-fork");
    assert.deepEqual(updates, ["https://git.example.org/local-fork"]);

    for (const [field, bad] of [
      ["source_url", "http://git.example.org/plain"],
      ["source_url", "javascript:alert(1)"],
      ["policy_url", "https://token@policy.example.org/rules"],
    ] as const) {
      payload = {
        server_id: "local-node",
        policy_url: "https://policy.example.org/rules",
        source_url: DEFAULT_SOURCE_URL,
        features: { semantic_search: false, assistance: false },
        [field]: bad,
      };
      await assert.rejects(getCapabilities(), /invalid capabilities/);
    }
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});
