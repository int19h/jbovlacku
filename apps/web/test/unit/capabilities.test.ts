import assert from "node:assert/strict";
import test from "node:test";

(globalThis as Record<string, unknown>).location ??= new URL(
  "http://local.test/",
);

const { getCapabilities, httpsUrl } = await import("../../src/data/api.ts");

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

test("getCapabilities keeps server details when policy_url or source_url is invalid", async () => {
  const originalFetch = globalThis.fetch;
  try {
    let payload: Record<string, unknown> = {
      server_id: "local-node",
      versions: [1],
      body_kinds: ["definition"],
      policy_url: "https://policy.example.org/rules",
      source_url: "https://git.example.org/local-fork",
      features: { semantic_search: false, assistance: true },
      assistance_profiles: [],
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(payload))) as typeof fetch;

    const capabilities = await getCapabilities();
    assert.equal(capabilities.server_id, "local-node");
    assert.equal(capabilities.source_url, "https://git.example.org/local-fork");

    for (const [field, bad] of [
      ["source_url", "http://git.example.org/plain"],
      ["source_url", "javascript:alert(1)"],
      ["source_url", ""],
      ["policy_url", "http://policy.example.org/plain"],
      ["policy_url", "https://token@policy.example.org/rules"],
      ["policy_url", ""],
    ] as const) {
      payload = {
        ...payload,
        policy_url: "https://policy.example.org/rules",
        source_url: "https://git.example.org/local-fork",
        [field]: bad,
      };
      const partial = await getCapabilities();
      assert.equal(partial.server_id, "local-node");
      assert.equal(partial.features.assistance, true);
      assert.equal(partial[field], bad);
    }

    payload = { policy_url: "https://policy.example.org/rules" };
    await assert.rejects(getCapabilities(), /invalid capabilities/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
