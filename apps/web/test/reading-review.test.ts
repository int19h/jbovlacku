import { test, expect } from "@playwright/test";
import {
  acceptFirstSignature,
  createIdentity,
  fixture,
  openWord,
  settledWord,
} from "./helpers.ts";

test("word language tabs keep failed definitions visible", async ({ page }) => {
  const id = fixture().definitions.cukta2;
  await page.route(`**/api/v1/events/${encodeURIComponent(id)}?**`, (route) =>
    route.abort("failed"),
  );
  await page.goto("/word/cukta?lang=en");
  const shortId = `${id.slice(0, 13)}…`;
  const failed = page.locator(".definition").filter({
    hasText: "Could not load this definition.",
  });
  await expect(failed).toContainText(shortId);
  await expect(
    page
      .getByRole("navigation", { name: "Definition language" })
      .getByRole("link", { name: /English/ }),
  ).toHaveAttribute("aria-current", "true");
  await page.getByRole("link", { name: /^All/ }).click();
  await expect(
    page.locator(".definition").filter({
      hasText: "Could not load this definition.",
    }),
  ).toContainText(shortId);
});

test("imported author links use HTTPS evidence and Source fallback opens its disclosure", async ({
  page,
}) => {
  const id = fixture().definitions.imported;
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  await expect(
    page.getByRole("link", { name: "arj", exact: true }),
  ).toHaveAttribute("href", "https://lensisku.invalid/api/definitions/42");
  await page.goto("/search?q=library");
  await expect(
    page.getByRole("link", { name: "ckusro", exact: true }),
  ).toBeVisible();
  await page.evaluate(async (id) => {
    const { attribution } = await import(
      String("/src/components/attribution.ts")
    );
    const envelope = { id, header: { issuer: "ed25519:" + "1".repeat(64) } };
    const body = {
      legacy: {
        attribution: {
          author: "fallback author",
          author_account: {
            origin: "https://source.invalid",
            account: 8,
            evidence: {
              kind: "username-lookup",
              source: { url: "http://unsafe.invalid/evidence" },
            },
          },
        },
      },
    };
    document
      .querySelector("main")!
      .append(attribution(envelope as any, body as any).node);
  }, id);
  const author = page.getByRole("link", {
    name: "fallback author",
    exact: true,
  });
  await expect(author).toHaveAttribute(
    "title",
    /does not establish source authorship/,
  );
  await author.click();
  const source = page
    .locator("main details.disclosure")
    .filter({ has: page.locator("summary", { hasText: /^Source$/ }) });
  await expect(source).toHaveAttribute("open", "");
  await expect(
    source.getByText("Source author: arj.", { exact: true }),
  ).toBeVisible();
  // A second same-page fallback link opens the disclosure after the reader closes it.
  await source.locator(":scope > summary").click();
  await page.evaluate(async (id) => {
    const { attribution } = await import(
      String("/src/components/attribution.ts")
    );
    document
      .querySelector("main")!
      .append(
        attribution(
          { id, header: { issuer: "test" } } as any,
          { legacy: { attribution: { author: "same page author" } } } as any,
        ).node,
      );
  }, id);
  await page.getByRole("link", { name: "same page author" }).click();
  await expect(source).toHaveAttribute("open", "");
});

test("local search separates exact NFC spellings from case and apostrophe aliases", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("main h1")).toBeAttached();
  const result = await page.evaluate(async () => {
    const { localSearch, matchKind } = await import(
      String("/src/data/search.ts")
    );
    const make = (n: number, spelling: string, glosses: string[]) => ({
      event: "jve1:" + n.toString(16).padStart(64, "0"),
      word: { language: "jbo", spelling },
      glosses: glosses.map((text) => ({ language: "en", text, sense: null })),
      plain_text: "",
      classification: { kind: "other", selmaho: [] },
      language: "en",
      body: null,
    });
    const entries = [
      make(1, ".alis", []),
      make(2, "broda", [".Alis"]),
      make(3, ".Alis", []),
      make(4, ".Alisa", []),
    ];
    return {
      hits: localSearch(entries as any, ".Alis").map((hit: any) => [
        hit.word.spelling,
        hit.match,
      ]),
      apostrophe: matchKind(make(5, "brode", ["can't"]) as any, "can’t"),
      nfc: matchKind(make(6, "brodi", ["é"]) as any, "e\u0301"),
    };
  });
  expect(
    result.hits
      .slice(0, 2)
      .map(([spelling]: string[]) => spelling)
      .sort(),
  ).toEqual([".Alis", ".alis"]);
  expect(result.hits.slice(0, 2).map(([, match]: string[]) => match)).toEqual([
    "headword",
    "headword",
  ]);
  expect(result.hits.slice(2)).toEqual([
    ["broda", "gloss"],
    [".Alisa", "headword-prefix"],
  ]);
  expect(result.apostrophe).toBe("gloss");
  expect(result.nfc).toBe("gloss");
});

test("remote and local-fallback queries name the host before the first request", async ({
  page,
}) => {
  for (const mode of ["local", "remote"]) {
    await page.goto("/about");
    await expect(page.locator("main h1")).toBeAttached();
    await page.evaluate(async (searchMode) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.setPreferences({ searchMode, remoteSearchDisclosed: false });
    }, mode);
    const statements: string[] = [];
    await page.route("**/api/v1/search?**", async (route) => {
      statements.push(await page.locator("main").innerText());
      await route.continue();
    });
    await page.goto("/search?q=book&lang=en");
    await expect(
      page.getByRole("link", { name: "cukta", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Search results", exact: true }),
    ).toHaveAttribute("aria-busy", "false");
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain(
      `Search sends this query to ${new URL(page.url()).host}.`,
    );
    expect(statements[1]).toContain(
      `Search sends this query to ${new URL(page.url()).host}.`,
    );
    await expect(
      page.getByText(`Searched on ${new URL(page.url()).host}.`, {
        exact: true,
      }),
    ).toBeHidden();
    await page.getByText("Search source and snapshot", { exact: true }).click();
    await expect(
      page.getByText(`Searched on ${new URL(page.url()).host}.`, {
        exact: true,
      }),
    ).toBeVisible();
    await page.unroute("**/api/v1/search?**");
  }
});

test("concurrent preference changes keep both choices", async ({
  page,
}) => {
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  const preferences = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const name = "jbovlacku-concurrent-preferences";
    const first = new LocalStore(name);
    const second = new LocalStore(name);
    await first.put("prefs", "preferences", {
      theme: "dark",
    });
    await Promise.all([
      first.setPreferences({ myJudgmentsFirst: true }),
      second.setPreferences({ orthography: "zbalermorna" }),
    ]);
    return {
      loaded: await second.preferences(),
      stored: await first.get("prefs", "preferences"),
    };
  });
  for (const value of [preferences.loaded, preferences.stored]) {
    expect(value).toMatchObject({
      theme: "dark",
      myJudgmentsFirst: true,
      orthography: "zbalermorna",
    });
  }
});

test("reading preferences change orthography and preserve scores and singleton layers", async ({
  page,
}) => {
  await createIdentity(page);
  const { definitions } = await (
    await page.request.get(`/api/v1/words/${encodeURIComponent(fixture().words.cukta)}`)
  ).json();
  expect(definitions.length).toBeGreaterThanOrEqual(4);
  await openWord(page, "cukta");
  const articles = page.locator("article.definition");
  await expect(articles).toHaveCount(definitions.length);
  const originalScores = await articles
    .locator(".judgment .score")
    .allTextContents();
  await articles.last().getByRole("button", { name: "Oppose" }).click();
  await acceptFirstSignature(page, "Sign opposition");
  await expect(page.getByRole("status")).toHaveText(
    "Your opposition is published.",
  );
  const originalOrder = await articles
    .locator(".byline a[href^='/definition/']")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByLabel("Show my judgments first on word pages").check();
  await page
    .getByLabel("Lojban orthography beside headwords")
    .selectOption("zbalermorna");
  await openWord(page, "cukta");
  await expect(page.locator(".word-head .zbalermorna")).toBeVisible();
  await expect(articles).toHaveCount(definitions.length);
  // Each fixture layer holds one definition, so the preference preserves their order.
  expect(
    await articles
      .locator(".byline a[href^='/definition/']")
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href"))),
  ).toEqual(originalOrder);
  await expect(
    articles.last().getByRole("button", { name: "Oppose", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(
    (await articles.locator(".judgment .score").allTextContents()).sort(),
  ).toEqual([...originalScores].sort());
  await page.getByLabel("Search words and meanings").fill("cukta");
  await page.getByLabel("Search words and meanings").press("Enter");
  await expect(page.locator("article.hit .zbalermorna")).toBeVisible();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page
    .getByLabel("Lojban orthography beside headwords")
    .selectOption("latin");
  await openWord(page, "cukta");
  await expect(page.locator(".word-head .zbalermorna")).toHaveCount(0);
});

test("word score details open by keyboard and list every supplied incoming identity", async ({
  page,
}) => {
  await page.goto("/word/cukta?lang=en");
  // A later text can become the first article while the details open.
  await settledWord(page);
  const key = await page
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const row = page.locator(`article.definition[data-key="${key}"]`);
  const summary = row.locator("details.judgment-details summary");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(row.getByText("Support", { exact: true })).toBeVisible();
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  const ids = Array.from(
    { length: 5 },
    (_, i) => "ed25519:" + String(i + 1).repeat(64),
  );
  // The browser makes the personal lists, so the text names no server.
  for (const personal of [false, true]) {
    await page.evaluate(
      async ({ ids, personal }) => {
        const { scoreDetails } = await import(
          String("/src/components/judgment.ts")
        );
        const zero = { numerator: "0", denominator: "1" };
        const score = {
          target: "test",
          support: [zero, zero],
          opposition: [zero, zero],
          net: [zero, zero],
          direct_reviewers: 1,
          reviewers_complete: true,
          reviewers: [
            {
              identity: ids[0],
              verdict: "bless",
              root: null,
              incoming: ids,
              incoming_count: 8,
              incoming_complete: false,
              multiple_routes: true,
              weight: [zero, zero],
            },
          ],
        };
        document.querySelector("main")!.replaceChildren(
          scoreDetails(
            {
              own: { registers: async () => null, subscribe: () => () => {} },
              session: {},
              store: { overlay: async () => null },
            } as any,
            { id: "test", word: "test", choice: { name: "test", sentence: null, details: [] } },
            { score, unavailable: false, personal } as any,
          ),
        );
      },
      { ids, personal },
    );
    await page.locator("details.judgment-details summary").click();
    const table = page.getByRole("region", { name: "Reviewers" });
    for (const id of ids)
      await expect(
        table.locator(`a[href='/identity/${encodeURIComponent(id)}']`).first(),
      ).toBeVisible();
    await expect(table).toContainText(
      "Only 5 of 8 incoming identities are listed.",
    );
  }
});

test("conflicted judgments expose both branches and Clear even when scores are unavailable", async ({
  page,
}) => {
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  const ids = ["jve1:" + "a".repeat(64), "jve1:" + "b".repeat(64)];
  await page.evaluate(async (ids) => {
    const { judgmentControl, scoreDetails } = await import(
      String("/src/components/judgment.ts")
    );
    const state = { known: true, conflicted: true, value: null, events: ids };
    const own = {
      registers: async () => ({ judgments: new Map([["test", state]]) }),
      subscribe: () => () => {},
      invalidate() {},
    };
    const app = {
      own,
      offlineSigning: { value: false },
      session: {
        identity: "me",
        storageAvailable: true,
        requireUnlocked: async (_: string, action: () => Promise<void>) =>
          action(),
        firstSignatureDisclosure: async () => true,
      },
      store: {
        get: async (_: string, id: string) => ({
          transport: JSON.stringify({
            envelope: {
              header: { action: { value: id === ids[0] ? "bless" : "curse" } },
            },
          }),
        }),
      },
      delivery: { unfinished: () => [], follow: () => () => {} },
      signer: {
        publish: async (records: any[]) => {
          const history = {
            complete: true,
            events: new Map(
              ids.map((id, index) => [
                id,
                {
                  id,
                  header: {
                    previous: [],
                    action: {
                      kind: "judgment.set",
                      target: "test",
                      value: index ? "curse" : "bless",
                    },
                  },
                },
              ]),
            ),
          };
          records[0].checkHistory(history);
          (window as any).resolved = records[0].action.value;
          return {
            members: [
              { id: "signed", record: { delivered: false }, saving: false },
            ],
          };
        },
      },
      announce: (message: string) => {
        document.querySelector("[role=status]")!.textContent = message;
      },
    };
    const target = {
      id: "test",
      word: null,
      choice: { name: "test", sentence: null, details: [] },
    };
    document
      .querySelector("main")!
      .append(
        judgmentControl(app as any, target, { score: null, unavailable: true }),
        scoreDetails(app as any, target, { score: null, unavailable: true }),
      );
  }, ids);
  await expect(
    page.locator(".own-judgment").getByRole("link", { name: "Endorsement" }),
  ).toHaveAttribute("href", `/definition/${encodeURIComponent(ids[0])}`);
  await expect(
    page.locator(".own-judgment").getByRole("link", { name: "Opposition" }),
  ).toBeVisible();
  await page.locator("details.judgment-details summary").click();
  await expect(
    page
      .locator("details")
      .getByRole("button", { name: "Endorse", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator("details")
      .getByRole("button", { name: "Oppose", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear my judgment" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).resolved))
    .toBe("clear");
  await expect(page.getByRole("status")).toContainText(
    "Delivery is not finished",
  );
});

test("place strip numbers have readable text and receipt positions name their server", async ({
  page,
}) => {
  await page.goto("/word/cukta");
  const item = page
    .locator("article.definition")
    .first()
    .locator(".place-strip > span")
    .first();
  await expect(item).toContainText("place 1: book");
  await expect(item).not.toHaveAttribute("aria-label", /.*/);
  await expect(item).toMatchAriaSnapshot(`- text: "place 1: book"`);
  await page.goto(
    `/identity/${encodeURIComponent(fixture().identities.curator)}`,
  );
  await expect(
    page.getByText(/^Receipt position \d+ on browser-test$/).first(),
  ).toBeVisible();
  await expect(page.getByText(/^Seen \d+$/)).toHaveCount(0);
});

test("failed disclosure persistence keeps remote reading and the session acknowledgment", async ({
  page,
}) => {
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.setPreferences;
    (window as any).disclosureWrites = 0;
    LocalStore.prototype.setPreferences = async function (patch: any) {
      if (patch.remoteSearchDisclosed) {
        (window as any).disclosureWrites++;
        throw new Error("Preference storage failed");
      }
      return original.call(this, patch);
    };
  });
  const statements: string[] = [];
  await page.route("**/api/v1/search?**", async (route) => {
    statements.push(await page.locator("main").innerText());
    await route.continue();
  });
  for (const query of ["book", "library"]) {
    await page.getByLabel("Search words and meanings").fill(query);
    await page.getByLabel("Search words and meanings").press("Enter");
    await expect(
      page.getByRole("link", {
        name: query === "book" ? "cukta" : "ckusro",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Search results", exact: true }),
    ).toHaveAttribute("aria-busy", "false");
  }
  expect(statements).toHaveLength(4);
  expect(statements[0]).toContain(
    `Search sends this query to ${new URL(page.url()).host}.`,
  );
  expect(statements[1]).toContain(
    `Search sends this query to ${new URL(page.url()).host}.`,
  );
  for (const statement of statements.slice(2))
    expect(statement).not.toContain("Search sends this query");
  await page.getByText("Search source and snapshot", { exact: true }).click();
  await expect(
    page.getByText(`Searched on ${new URL(page.url()).host}.`, { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => (window as any).disclosureWrites)).toBe(1);
  await expect(page.locator("main")).not.toContainText(
    "Preference storage failed",
  );
});

for (const tail of [false, true]) {
  test(`own judgments stay within ranking layers${tail ? " and before no ranked definition in the tail" : " with one note per layer"}`, async ({
    page,
  }) => {
    const f = fixture();
    const ids = [
      f.definitions.cukta1,
      f.definitions.cukta2,
      f.definitions.cukta3,
      f.definitions.cuktaRev,
    ];
    await page.route("**/api/v1/words/**", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.definitions = body.definitions.filter((id: string) => ids.includes(id));
      body.statuses = body.statuses.filter((s: { event: string }) => ids.includes(s.event));
      body.scores = body.scores.filter((s: { target: string }) => ids.includes(s.target));
      body.unavailable_scores = body.unavailable_scores.filter((id: string) => ids.includes(id));
      body.layers = tail
        ? [[ids[0], ids[1]], [ids[2]]]
        : [
            [ids[0], ids[1]],
            [ids[2], ids[3]],
          ];
      await route.fulfill({ response, json: body });
    });
    await page.goto("/preferences");
    await page.getByLabel("Show my judgments first on word pages").check();
    await page.evaluate(
      async (judged) => {
        const { OwnState } = await import(String("/src/app/context.ts"));
        OwnState.prototype.registers = async () =>
          ({
            complete: true,
            trust: new Map(),
            judgments: new Map(
              judged.map((id: string) => [
                id,
                { known: true, value: "bless", conflicted: false, events: [] },
              ]),
            ),
          }) as any;
      },
      [ids[1], ids[3]],
    );
    await openWord(page, "cukta");
    await page.getByRole("link", { name: /^All/ }).click();
    const articles = page.locator("article.definition");
    await expect(articles).toHaveCount(4);
    const links = await articles
      .locator(".byline a[href^='/definition/']")
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("href")));
    const expected = tail
      ? [ids[1], ids[0], ids[2], ids[3]]
      : [ids[1], ids[0], ids[3], ids[2]];
    expect(links).toEqual(
      expected.map((id) => `/definition/${encodeURIComponent(id)}`),
    );
    await expect(
      page.getByText(/^2 alternatives with unresolved order\./),
    ).toHaveCount(tail ? 1 : 2);
  });
}

test("missing own judgments disclose the failure and keep ranking order", async ({
  page,
}) => {
  const f = fixture();
  const ids = [
    f.definitions.cukta1,
    f.definitions.cukta2,
    f.definitions.cukta3,
    f.definitions.cuktaRev,
  ];
  await page.route("**/api/v1/words/**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.definitions = body.definitions.filter((id: string) => ids.includes(id));
    body.statuses = body.statuses.filter((s: { event: string }) => ids.includes(s.event));
    body.scores = body.scores.filter((s: { target: string }) => ids.includes(s.target));
    body.unavailable_scores = body.unavailable_scores.filter((id: string) => ids.includes(id));
    body.layers = [[ids[1], ids[0]], [ids[2]]];
    await route.fulfill({ response, json: body });
  });
  // With a key, a missing register is a load failure. Without a key the
  // page says that there is no key instead.
  await createIdentity(page);
  await page.goto("/preferences");
  await page.getByLabel("Show my judgments first on word pages").check();
  await page.evaluate(async () => {
    const { OwnState } = await import(String("/src/app/context.ts"));
    OwnState.prototype.registers = async () => null;
  });
  await openWord(page, "cukta");
  await page.getByRole("link", { name: /^All/ }).click();
  const articles = page.locator("article.definition");
  await expect(articles).toHaveCount(4);
  const links = await articles
    .locator(".byline a[href^='/definition/']")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
  expect(links).toEqual(
    [ids[1], ids[0], ids[2], ids[3]].map(
      (id) => `/definition/${encodeURIComponent(id)}`,
    ),
  );
  await expect(
    page.getByText(
      "Your judgments could not be loaded. Definitions follow ranking layers. Unranked definitions appear in a fixed order unrelated to quality.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText("Definitions with your judgments appear first.", {
      exact: false,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Your judgments appear first", { exact: false }),
  ).toHaveCount(0);
});
