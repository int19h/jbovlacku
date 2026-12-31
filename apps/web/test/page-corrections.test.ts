import { test, expect, type Page } from "@playwright/test";
import { PASSPHRASE, createIdentity, fixture, settledWord } from "./helpers.ts";
import { Signatory, deliver, openInApp, signIn, startCore } from "./retire-rig.ts";

test.beforeAll(startCore);
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const main = (page: Page) => page.locator("main");
const status = (page: Page) => page.locator("#app > [role=status]");
/** A gate that a route waits for. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  return { open, opened, reach, reached };
}
/** Doubles the size of every text, as a browser setting for text does. */
const doubleText = (page: Page) =>
  page.evaluate(() => {
    const nodes = [...document.querySelectorAll<HTMLElement>("body, body *")];
    const sizes = nodes.map((node) =>
      parseFloat(getComputedStyle(node).fontSize),
    );
    nodes.forEach((node, index) =>
      node.style?.setProperty("font-size", `${2 * sizes[index]}px`),
    );
  });
/** The controls that are wider than the page, lose text or break a word. */
const cut = (page: Page) =>
  page.evaluate(() => {
    const wide = document.documentElement.scrollWidth;
    /** Whether a word of the label is on more than one line. */
    const broken = (node: HTMLElement) => {
      const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      while (texts.nextNode()) {
        const text = texts.currentNode;
        for (const word of text.textContent!.matchAll(/[\p{L}\p{N}]+/gu)) {
          range.setStart(text, word.index);
          range.setEnd(text, word.index + word[0].length);
          const lines = [...range.getClientRects()].map((box) => box.top);
          if (new Set(lines).size > 1) return true;
        }
      }
      return false;
    };
    const found = [...document.querySelectorAll<HTMLElement>(".btn")]
      .filter((node) => {
        const { left, right, width } = node.getBoundingClientRect();
        return (
          width > 0 &&
          !node.closest(".rich-toolbar, .tabs, .table-scroll") &&
          (left < -1 ||
            right > innerWidth + 1 ||
            node.scrollWidth > node.clientWidth + 1 ||
            broken(node))
        );
      })
      .map((node) => node.textContent);
    return { wide: wide > innerWidth ? wide : 0, found };
  });

for (const step of ["capabilities", "storage"] as const)
  test(`leaving Settings during the ${step} read adds nothing to the next page`, async ({
    page,
  }) => {
    const wait = gate();
    if (step === "capabilities")
      await page.route("**/api/v1/capabilities", async (route) => {
        wait.reach();
        await wait.opened;
        await route.continue().catch(() => {});
      });
    else {
      await page.exposeFunction("reachStorage", () => wait.reach());
      await page.addInitScript(() => {
        const scope = window as any;
        navigator.storage.estimate = () => {
          scope.reachStorage();
          return new Promise(
            (resolve) => (scope.openStorage = () => resolve({})),
          );
        };
      });
    }
    await page.goto("/outbox");
    const heading = main(page).locator("h1");
    const first = await heading.innerText();
    await openInApp(page, "/preferences");
    await wait.reached;
    await page.goBack();
    await expect(heading).toHaveText(first);
    const about = page.getByRole("link", { name: "About", exact: true });
    await about.focus();
    await page.waitForTimeout(300);
    const before = await main(page).innerText();
    if (step === "capabilities") wait.open();
    else await page.evaluate(() => (window as any).openStorage());
    await page.waitForTimeout(700);
    await expect(page.locator("main")).toHaveCount(1);
    expect(await main(page).innerText()).toBe(before);
    await expect(status(page)).toHaveText("");
    await expect(about).toBeFocused();
  });

test("Settings reads the server options once, even when the read fails", async ({
  page,
}) => {
  await page.goto("/outbox");
  let reads = 0;
  await page.route("**/api/v1/capabilities", (route) => {
    reads++;
    return route.fulfill({ status: 500, json: { message: "Test failure" } });
  });
  await openInApp(page, "/preferences");
  await expect(main(page)).toContainText("Assistance settings did not load:");
  await expect(main(page)).toContainText("Its server name did not load.");
  await expect(main(page)).toContainText(
    "Server capabilities are unavailable right now.",
  );
  expect(reads).toBe(1);
});

const read: Record<string, (f: ReturnType<typeof fixture>) => string> = {
  word: () => "/word/cukta",
  definition: (f) => `/definition/${encodeURIComponent(f.definitions.cukta1)}`,
  view: (f) => `/definition/${encodeURIComponent(f.view)}`,
  search: () => "/search?q=cukta&lang=en",
  rafsi: () => "/rafsi/cku",
  "rafsi pair": (f) => `/rafsi-pair/${encodeURIComponent(f.pair)}`,
  person: (f) => `/identity/${encodeURIComponent(f.identities.author)}`,
  Trust: () => "/trust",
  recent: () => "/recent",
  about: () => "/about",
  handover: () => "/identity/transfer",
  "stolen key": () => "/identity/compromise",
};
for (const [name, address] of Object.entries(read))
  test(`a read of the ${name} page adds nothing to the next page`, async ({
    page,
  }) => {
    await createIdentity(page);
    await openInApp(page, "/outbox");
    await page.waitForTimeout(300);
    const before = await main(page).innerText();
    const url = address(fixture());
    // Each read fails or answers after the person left the page.
    for (const step of [0, 1, 2]) {
      const wait = gate();
      let asked = 0;
      await page.route("**/api/v1/**", async (route) => {
        if (asked++ < step) return route.fallback();
        await wait.opened;
        await route.continue().catch(() => {});
      });
      await openInApp(page, url);
      await page.waitForTimeout(300);
      await openInApp(page, "/outbox");
      wait.open();
      await page.waitForTimeout(400);
      await expect(page.locator("main")).toHaveCount(1);
      expect(await main(page).innerText()).toBe(before);
      await page.unroute("**/api/v1/**");
    }
  });

test("a profile that is published during another read draws its page once", async ({
  page,
}) => {
  await createIdentity(page);
  const wait = gate();
  await page.route(/\/api\/v1\/events\/[^/]*\?snapshot=/, async (route) => {
    wait.reach();
    await wait.opened;
    await route.continue().catch(() => {});
  });
  await page.getByRole("link", { name: "Edit public profile" }).click();
  await wait.reached;
  await page.getByLabel("Name", { exact: true }).fill("A person");
  await page.getByRole("button", { name: "Preview the signed claim" }).click();
  await page
    .getByRole("button", { name: "Sign and publish the profile" })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^(Sign|Continue|I understand)/ })
    .click();
  await expect(status(page)).toContainText("The profile is signed");
  wait.open();
  await expect(
    main(page).getByRole("heading", { name: "Recent", exact: true }),
  ).not.toHaveCount(0);
  await page.waitForTimeout(1000);
  await expect(
    main(page).getByRole("heading", { name: "Recent", exact: true }),
  ).toHaveCount(1);
  await expect(
    main(page).getByRole("region", { name: "Edit public profile" }),
  ).toHaveCount(1);
});

test("a second draw of the key page ends the first", async ({ page }) => {
  await page.goto("/about");
  const headings = await page.evaluate(async () => {
    const { identityPage } = await import(String("/src/pages/identity.ts"));
    let open = () => {};
    const read = new Promise<void>((resolve) => (open = resolve));
    const main = document.createElement("main");
    const context = {
      main,
      live: () => true,
      signal: new AbortController().signal,
      focus: () => true,
      title: () => {},
    };
    const session = {
      storageAvailable: true,
      backup: null,
      pending: null,
      refreshKey: () => read,
      subscribe: () => () => {},
    };
    const draws = [0, 1].map(() =>
      identityPage({ segments: ["identity"] }, context, { session }),
    );
    open();
    await Promise.all(draws);
    return [...main.querySelectorAll("h1")].map((node) => node.textContent);
  });
  expect(headings).toEqual(["Your key"]);
});

test("activity and the outbox tell a report from its withdrawal", async ({
  page,
}) => {
  const author = new Signatory();
  const subject = fixture().identities.curator;
  const action = { kind: "report.set", subject, category: "impersonation" };
  const report = author.sign(
    { ...action, value: "report" },
    { text: [["A report from a disposable key."]] },
  );
  const clear = author.sign({ ...action, value: "clear" });
  await page.goto("/outbox");
  await main(page).locator("h1").waitFor();
  await page.evaluate(async (records) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
    const group = crypto.randomUUID();
    const items = records.map((record, index) => ({
      ...outboxItem(record, group, index, {
        self: { origin: location.origin, base: "/api/v1", label: "this server" },
      }),
      stopped: true,
    }));
    await new LocalStore().queueGroup(items);
  }, [report, clear]);
  await page.reload();
  const queued = (id: string) =>
    main(page).locator(`[data-outbox-record="${id}"]`);
  await expect(queued(report.envelope.id)).toContainText("abuse report");
  await expect.soft(queued(clear.envelope.id)).toContainText("report withdrawn");
  await deliver(page, report);
  const profile = `/identity/${encodeURIComponent(author.id)}`;
  await page.goto(profile);
  await expect.soft(main(page)).toContainText("1 report record");
  await deliver(page, clear);
  await page.reload();
  const activity = page.getByRole("list", { name: "Recent activity" });
  await expect(activity.locator("li")).toHaveCount(2);
  const rows = activity.locator("li");
  await expect(rows.filter({ hasText: /^Reported .* for impersonation/ })).toHaveCount(1);
  await expect.soft(
    rows.filter({ hasText: /^Withdrew the report about .* for impersonation/ }),
  ).toHaveCount(1);
  await expect(main(page)).toContainText("2 report records");
});

/** A draft on the publish page. */
async function seedDraft(page: Page, spelling: string, parent?: string) {
  await page.evaluate(async ({ spelling, parent }) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const text = "A disposable meaning.";
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling,
        kind: "gismu",
        meaning: text,
        text,
        structured: false,
        step: 5,
        ...(parent && {
          parents: [parent],
          sources: [
            {
              label: "Test source",
              url: "https://example.org/source",
              event: null,
              locator: null,
            },
          ],
        }),
      }),
    );
  }, { spelling, parent });
}

test("the preview of a definition has no link to a record that does not exist", async ({
  page,
}) => {
  await createIdentity(page);
  await seedDraft(page, "vlacku");
  await openInApp(page, "/new/publish");
  const preview = main(page).locator("article.definition").first();
  await expect(preview).toContainText("A disposable meaning.");
  await expect.soft(preview.locator('a[href^="/definition/"]')).toHaveCount(0);
  await expect(main(page)).toContainText(
    "1 definition written for vlacku already exists in the selected view.",
  );
});

test("a revision preview keeps the parent and source links", async ({ page }) => {
  await createIdentity(page);
  const parent = fixture().definitions.cukta1;
  await seedDraft(page, "cukta", parent);
  await openInApp(page, "/new/publish");
  const preview = main(page).locator("article.definition").first();
  await expect(preview).toContainText("A disposable meaning.");
  await expect(
    main(page).getByRole("link", { name: parent, exact: true }),
  ).toHaveAttribute("href", `/definition/${encodeURIComponent(parent)}`);
  await preview.getByText("Sources", { exact: true }).click();
  await expect(
    preview.getByRole("link", { name: "https://example.org/source" }),
  ).toBeVisible();
  await expect(preview.locator('.byline a[href^="/definition/"]')).toHaveCount(0);
});

test("the link of a definition says what it opens", async ({ page }) => {
  await page.goto("/word/cukta");
  await settledWord(page);
  const cards = main(page).locator("article.definition");
  const names = await cards
    .locator(".byline")
    .getByRole("link", { name: /^This definition, / })
    .evaluateAll((links) =>
      links.map((node) => node.getAttribute("aria-label")),
    );
  expect(names).toHaveLength(await cards.count());
  for (const name of names) expect(name).toMatch(/^This definition, \S/);
  // The visible label starts the accessible name.
  await expect(
    cards.first().getByText("This definition", { exact: true }),
  ).toBeVisible();
});

const PROVIDER = "Mock provider";
/** A server with an assistant whose statement is long. */
async function assistant(page: Page, options = { provider: PROVIDER }) {
  const sent: string[] = [];
  await page.route("**/api/v1/capabilities", async (route) => {
    const caps = await (await route.fetch()).json();
    await route.fulfill({
      json: {
        ...caps,
        features: { ...caps.features, assistance: true },
        assistance_profiles: [
          {
            id: "default",
            label: "Local test assistant",
            provider: options.provider,
            model: "mock-model",
            operations: ["places-glosses"],
            disclosure:
              "The server sends the fields of the draft to the provider. ".repeat(
                25,
              ),
          },
        ],
      },
    });
  });
  await page.route("**/api/v1/session", (route) =>
    route.fulfill({ json: { csrf: "disposable-csrf" } }),
  );
  await page.route("**/api/v1/assist", (route) => {
    sent.push(route.request().method());
    return route.fulfill({
      status: 503,
      json: { code: "offline", message: "No answer in this test." },
    });
  });
  return sent;
}
async function openPlaces(page: Page) {
  await page.goto("/about");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        kind: "gismu",
        spelling: "brodu",
        meaning: "A book.",
        text: "A book.",
        frameMode: "fixed",
        places: [newPlace(1)],
      }),
    );
  });
  await openInApp(page, "/new/places");
}
const SUGGEST = { name: "Suggest places and glosses", exact: true };

for (const size of [
  { width: 390, height: 844 },
  { width: 195, height: 422 },
])
  test(`the question before AI help starts at its heading at ${size.width} pixels`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    const options = { provider: PROVIDER };
    const sent = await assistant(page, options);
    await openPlaces(page);
    const ask = page.getByRole("button", SUGGEST);
    await ask.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", {
      name: "Before using AI assistance",
    });
    const heading = dialog.getByRole("heading");
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByText(`Provider: ${PROVIDER}.`)).toBeInViewport();
    await page.keyboard.press("Tab");
    await expect(
      dialog.getByRole("button", { name: "Allow these tasks" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Not now" })).toBeFocused();
    await page.keyboard.press("Escape");
    // The closed dialog is hidden before its close handler removes it.
    await expect(
      page.getByText("Before using AI assistance", { exact: true }),
    ).toHaveCount(0);
    await expect(ask).toBeFocused();
    expect(sent).toEqual([]);
    await page.keyboard.press("Enter");
    await expect(heading).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect.poll(() => sent.length).toBe(1);
    options.provider = "Another provider";
    await openPlaces(page);
    await ask.click();
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect(
      dialog.getByText("Provider: Another provider."),
    ).toBeInViewport();
    await dialog.getByRole("button", { name: "Not now" }).click();
    await expect(ask).toBeFocused();
    expect(sent).toHaveLength(1);
  });

const LONG = "a".repeat(60);
const surfaces: Record<string, (page: Page) => Promise<void>> = {
  "a new key": async (page) => {
    await openInApp(page, "/identity");
    await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
    await page.getByRole("button", { name: /^Create/ }).click();
    await page
      .getByRole("button", { name: /^Download the encrypted backup/ })
      .waitFor();
  },
  "your key": async (page) => {
    await createIdentity(page);
    await openInApp(page, "/identity");
    await main(page).getByRole("button", { name: "Download again" }).waitFor();
  },
  handover: async (page) => {
    await createIdentity(page);
    await openInApp(page, "/identity/transfer");
    await main(page).locator("form, .btn").first().waitFor();
  },
  "a stolen key": async (page) => {
    await createIdentity(page);
    await openInApp(page, "/identity/compromise");
    await page.getByLabel("Which key").selectOption({ index: 1 });
    await main(page).locator(".btn").first().waitFor();
  },
  places: async (page) => {
    await assistant(page);
    await openPlaces(page);
    await page.getByRole("button", SUGGEST).waitFor();
  },
  "the AI question": async (page) => {
    await assistant(page);
    await openPlaces(page);
    await page.getByRole("button", SUGGEST).click();
    await page.getByRole("dialog").waitFor();
  },
  meaning: async (page) => openInApp(page, "/new/meaning"),
  type: async (page) => {
    await openPlaces(page);
    await openInApp(page, "/new/type");
  },
  gismu: async (page) => {
    await openPlaces(page);
    await openInApp(page, "/new/gismu");
  },
  editor: async (page) => {
    await openPlaces(page);
    await openInApp(page, "/new/editor");
  },
  publish: async (page) => {
    await createIdentity(page);
    await seedDraft(page, "cukta");
    await openInApp(page, "/new/publish");
  },
  "a search for a long word": async (page) =>
    openInApp(page, `/search?q=${LONG}&lang=en`),
  search: async (page) => openInApp(page, "/search?q=cukta&lang=en"),
  word: async (page) => openInApp(page, "/word/cukta"),
  Settings: async (page) => openInApp(page, "/preferences"),
  "Not delivered": async (page) => openInApp(page, "/outbox"),
  Trust: async (page) => openInApp(page, "/trust"),
  "a person": async (page) => {
    await signIn(page, new Signatory());
    await openInApp(
      page,
      `/identity/${encodeURIComponent(fixture().identities.author)}`,
    );
    await page.getByRole("button", { name: "Report abuse" }).click();
    await page.getByRole("dialog").waitFor();
  },
  "a claim": async (page) => {
    await signIn(page, new Signatory());
    await openInApp(page, "/claim/cukta");
    await page
      .getByRole("button", { name: "Check claims and preview" })
      .waitFor();
  },
  recent: async (page) => openInApp(page, "/recent"),
};
for (const [name, open] of Object.entries(surfaces))
  test(`every control fits a phone at double text size: ${name}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/about");
    await open(page);
    await page.waitForTimeout(800);
    await doubleText(page);
    expect(await cut(page)).toEqual({ wide: 0, found: [] });
  });

/** The list of recent submissions, with an answer for each request in turn. */
async function recent(
  page: Page,
  answers: ("list" | "held" | "fail" | "empty" | "retired")[],
) {
  let asked = 0;
  const wait = gate();
  await page.route("**/api/v1/recent*", async (route) => {
    const kind = answers[asked++] ?? "list";
    if (kind === "held") {
      wait.reach();
      await wait.opened;
      return route.abort().catch(() => {});
    }
    if (kind === "fail")
      return route.fulfill({
        status: 500,
        json: { code: "x", message: "No." },
      });
    if (
      kind === "empty" ||
      (kind === "retired" && !route.request().url().includes("retired=1"))
    )
      return route.fulfill({ json: { items: [], next: null } });
    const items = [3, 2].map((n) => ({
      event: `jve1:${String(asked * 10 + n).padStart(64, "0")}`,
      kind: "definition",
      spelling: "dj\u00e1n",
      language: "en",
      rafsi: null,
      issuer: fixture().identities.author,
      status: "active",
      admitted_at: 1_790_000_000_000,
      server: "browser-test",
    }));
    return route.fulfill({ json: { items, next: String(100 - asked) } });
  });
  await page.goto("/recent");
  return { wait, asked: () => asked };
}
const OLDER = { name: "Show older submissions", exact: true };
const REFRESH = { name: "Refresh", exact: true };

for (const second of ["list", "fail"] as const)
  test(`a refresh ends the wait of the older submissions (${second})`, async ({
    page,
  }) => {
    const { wait } = await recent(page, ["list", "held", second, "list"]);
    await page.getByRole("button", OLDER).click();
    await wait.reached;
    await page.getByRole("button", REFRESH).click();
    if (second === "fail")
      await expect(main(page)).toContainText(
        "Could not load recent submissions.",
      );
    await expect(main(page)).not.toContainText("Loading");
    await expect(page.getByRole("button", OLDER)).toBeEnabled();
    await expect(main(page).locator("article")).toHaveCount(2);
    await page.getByRole("button", OLDER).click();
    await expect(main(page).locator("article")).toHaveCount(4);
  });

for (const second of ["list", "fail"] as const)
  test(`older submissions end the wait of a refresh (${second})`, async ({
    page,
  }) => {
    const { wait } = await recent(page, ["list", "held", second, "list"]);
    await expect(main(page).locator("article")).toHaveCount(2);
    await page.getByRole("button", REFRESH).click();
    await wait.reached;
    await page.getByRole("button", OLDER).click();
    if (second === "fail")
      await expect(main(page)).toContainText(
        "Could not load older submissions.",
      );
    else await expect(main(page).locator("article")).toHaveCount(4);
    await expect(main(page)).not.toContainText("Loading");
  });

test("a server without submissions says so", async ({ page }) => {
  await recent(page, ["empty", "empty"]);
  await expect(main(page)).toContainText("There are no submissions yet.");
  await expect(main(page)).not.toContainText("filter");
});

test("an empty refresh keeps the rows until the last read finishes", async ({
  page,
}) => {
  const { wait } = await recent(page, ["list", "empty", "held", "list"]);
  const rows = main(page).locator("article");
  await expect(rows).toHaveCount(2);
  await page.getByRole("button", REFRESH).click();
  await wait.reached;
  await expect(rows).toHaveCount(2);
  await page.getByRole("button", OLDER).click();
  await expect(rows).toHaveCount(4);
  await expect(main(page)).not.toContainText("Loading");
});

test("a server with retired submissions only keeps the text about the box", async ({
  page,
}) => {
  await recent(page, ["retired", "retired"]);
  await expect(main(page)).toContainText("No submissions match this filter.");
});

for (const route of ["editor", "form"])
  test(`word class rows leave room for fields as the layout changes: ${route}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/about");
    await main(page).locator("h1").waitFor();
    await page.evaluate(async (editor) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { newDraft } = await import(String("/src/model/draft.ts"));
      await new LocalStore().put(
        "drafts",
        "current",
        newDraft({
          kind: "cmavo",
          spelling: "ui",
          meaning: "A test word.",
          selmaho: editor ? ["", "UI"] : [],
        }),
      );
    }, route === "editor");
    await openInApp(page, `/new/${route}`);
    const first = page.getByLabel("selma'o 1", { exact: true });
    await expect(first).toBeVisible();
    const fields = [first];
    if (route === "editor") {
      await expect(
        page.getByText("From the original", { exact: true }),
      ).toBeVisible();
      fields.push(page.getByLabel("selma'o 2", { exact: true }));
      await page.getByText("Labels", { exact: true }).click();
      fields.push(page.getByLabel("Label 1", { exact: true }));
    }
    const example =
      route === "editor" ? "for example BY" : "for example UI, or BAI*";
    await expect(first).toHaveAttribute("placeholder", example);
    await expect.soft(first).not.toHaveAttribute("aria-describedby");
    await expect.soft(page.getByText(example, { exact: true })).toHaveCount(0);
    for (const scale of [1, 2]) {
      if (scale === 2) await doubleText(page);
      for (const width of [390, 768, 1360]) {
        await page.setViewportSize({ width, height: 844 });
        for (const field of fields) {
          const { room, exampleWidth, fullLine } = await field.evaluate(
            (node) => {
              const input = node as HTMLInputElement;
              const style = getComputedStyle(input);
              const canvas = document.createElement("canvas").getContext("2d")!;
              canvas.font = style.font;
              const row = input.parentElement!.parentElement!;
              return {
                room:
                  input.clientWidth -
                  parseFloat(style.paddingLeft) -
                  parseFloat(style.paddingRight),
                exampleWidth: Math.ceil(canvas.measureText(input.placeholder).width),
                fullLine: input.offsetWidth >= row.clientWidth - 1,
              };
            },
          );
          const detail = `${width}px, text size ${scale}`;
          if (route === "form" && scale === 2 && width === 390)
            expect.soft(fullLine, detail).toBe(true);
          else
            expect.soft(room, detail).toBeGreaterThanOrEqual(exampleWidth || 150);
        }
      }
    }
    if (route === "editor") {
      await page.setViewportSize({ width: 1280, height: 844 });
      const type = page.getByLabel("Type", { exact: true });
      await type.selectOption("compound");
      await expect(type).toHaveValue("compound");
      const { room, textWidth } = await type.evaluate((node) => {
        const select = node as HTMLSelectElement;
        const style = getComputedStyle(select);
        const canvas = document.createElement("canvas").getContext("2d")!;
        canvas.font = style.font;
        // Leave one em for the native select arrow.
        return {
          room:
            select.clientWidth -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight) -
            parseFloat(style.fontSize),
          textWidth: Math.ceil(
            canvas.measureText(select.selectedOptions[0].label).width,
          ),
        };
      });
      expect(
        room,
        "room for compound beside the arrow at double text size",
      ).toBeGreaterThanOrEqual(textWidth);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ forcedColors: "active" });
    await first.fill("UI");
    await first.blur();
    await first.focus();
    await expect(first).not.toHaveAttribute("aria-describedby");
    await first.clear();
    await expect(first).toHaveAttribute("placeholder", example);
    const color = await first.evaluate(
      (input) => getComputedStyle(input, "::placeholder").color,
    );
    expect(color).not.toMatch(/^(?:transparent|rgba\(.*?, 0\)|color\(.*\/ 0\))$/);
  });
