import { expect, test, type Page } from "@playwright/test";
import { corePath, fixture } from "./helpers.ts";

const chooseBack = "Back to the server's view";

async function createUnofferedView(page: Page) {
  const f = fixture();
  const signed = await (
    await page.request.get(`/api/v1/events/${f.view}`)
  ).json();
  const body = await (
    await page.request.get(`/api/v1/bodies/${signed.header.content.hash}`)
  ).json();
  return page.evaluate(
    async ({ corePath, body }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const record = core.createEvent(
        new Uint8Array(32).fill(154),
        [],
        "1".repeat(32),
        { kind: "view.publish", parents: [] },
        { ...body, name: "Unoffered test view" },
      );
      const answer = await fetch("/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(record),
      });
      if (!answer.ok) throw new Error(await answer.text());
      return record.envelope.id as string;
    },
    { corePath, body },
  );
}

async function saveView(page: Page, view: string | null, identity: string) {
  await page.goto("/about");
  await page.evaluate(
    async ({ view, identity }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.setPreferences({
        view,
        viewMode: "personal",
        searchMode: "remote",
      });
      const overlay = await store.overlay();
      overlay.root_changes = [
        { identity, q: { numerator: 1, denominator: 2 } },
      ];
      await store.setOverlay(overlay);
    },
    { view, identity },
  );
}

async function savedView(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const { view, viewMode } = await store.preferences();
    return { view, viewMode, roots: (await store.overlay()).root_changes };
  });
}

for (const kind of ["word", "search", "definition"] as const)
  test(`a refused view on the ${kind} page keeps Mine and can return to the server view`, async ({
    page,
  }) => {
    const f = fixture();
    await page.goto("/about");
    const choice = await createUnofferedView(page);
    const root = f.identities.rootA;
    const url =
      kind === "definition"
        ? `/definition/${f.definitions.cukta1}`
        : kind === "search"
          ? "/search?q=book&after=previous"
          : "/word/cukta";
    await saveView(page, choice, root);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const path =
      kind === "search" ? "/api/v1/search" : `/api/v1/words/${f.words.cukta}`;
    const answers: URL[] = [];
    await page.route(
      (url) => decodeURIComponent(url.pathname) === path,
      async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("view") !== choice) {
          answers.push(url);
          await route.continue();
          return;
        }
        await held;
        await route.continue();
      },
    );
    const first = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        decodeURIComponent(url.pathname) === path &&
        url.searchParams.get("view") === choice
      );
    });
    try {
      await page.goto(url);
      await first;
      expect((await savedView(page)).view).toBe(choice);
      await expect(
        page.getByRole("region", { name: "View unavailable" }),
      ).toHaveCount(0);
    } finally {
      release();
    }
    const notice = page.getByRole("region", { name: "View unavailable" });
    await expect(notice).toContainText(choice);
    if (kind === "definition")
      await expect(page.locator("article.definition")).toContainText(
        "is a book containing work",
      );
    await expect(page.locator("main .score:not(.unavailable)")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^(Retry reading|Use the site view)$/ }),
    ).toHaveCount(0);
    await notice
      .getByRole("button", { name: "Back to the server's view" })
      .click();
    await expect(notice).toHaveCount(0);
    await expect.poll(() => answers.length).toBeGreaterThan(0);
    expect(answers[0].searchParams.has("snapshot")).toBe(false);
    expect(answers[0].searchParams.has("view")).toBe(false);
    if (kind === "search") {
      expect(answers[0].searchParams.has("after")).toBe(false);
      await expect(
        page.locator("main").getByText("cukta", { exact: true }).first(),
      ).toBeVisible();
    } else {
      expect(answers[0].searchParams.get("inputs")).toBe("1");
      await expect(page.locator("article.definition").first()).toBeVisible();
    }
    expect(await savedView(page)).toEqual({
      view: null,
      viewMode: "personal",
      roots: [{ identity: root, q: { numerator: 1, denominator: 2 } }],
    });
  });

test("Trust refuses a stored view and does not save an unoffered signed view", async ({
  page,
}) => {
  const f = fixture();
  await page.goto("/about");
  const choice = await createUnofferedView(page);
  await saveView(page, choice, f.identities.rootA);
  const manifest = await (await page.request.get("/api/v1/manifest")).json();
  expect(manifest.served_views).toContain(f.view);
  expect(manifest.served_views).not.toContain(choice);
  await page.goto("/trust");
  const trust = page.locator("main");
  await expect(trust).toContainText(choice);
  await expect(trust).toContainText("This server does not offer that view.");
  await expect(page.getByRole("button", { name: chooseBack })).toHaveCount(1);
  expect((await savedView(page)).view).toBe(choice);
  await trust
    .getByRole("button", { name: "Back to the server's view" })
    .click();
  await expect(trust).toContainText("Selected by this server.");
  await trust.getByLabel("Signed view event ID").fill(choice);
  await trust.getByRole("button", { name: "Use this view" }).click();
  await expect(
    trust.getByText(`This server does not offer view ${choice}.`, {
      exact: false,
    }),
  ).toBeVisible();
  expect((await savedView(page)).view).toBeNull();
  await expect(
    trust.getByRole("radio", { name: "Mine: site view + my choices" }),
  ).toBeChecked();
});

for (const held of [false, true]) {
  test(`both tabs can recover even after the shared view is cleared (held=${held})`, async ({
    page,
    context,
  }) => {
    const f = fixture();
    await page.goto("/about");
    const choice = await createUnofferedView(page);
    await saveView(page, choice, f.identities.rootA);
    const second = await context.newPage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      if (held)
        await second.route("**/api/v1/words/*", async (route) => {
          if (
            new URL(route.request().url()).searchParams.get("view") === choice
          )
            await gate;
          await route.continue();
        });
      const requested = second.waitForRequest(
        (req) =>
          req.url().includes("/api/v1/words/") &&
          new URL(req.url()).searchParams.get("view") === choice,
      );
      await second.goto("/word/cukta");
      await requested;
      if (!held)
        await expect(
          second.getByRole("button", { name: chooseBack }),
        ).toBeVisible();
      await page.goto("/word/cukta");
      await page.getByRole("button", { name: chooseBack }).click();
      await expect(page.locator("article.definition").first()).toBeVisible();
      await expect
        .poll(() =>
          second.evaluate(async () => {
            const { getPreferredView } = await import(
              String("/src/data/api.ts")
            );
            return getPreferredView();
          }),
        )
        .toBeNull();
      release();
      await second.getByRole("button", { name: chooseBack }).click();
      await expect(second.locator("article.definition").first()).toBeVisible();
    } finally {
      release();
      await second.close();
    }
  });
}

test("a page update pinned to a former view can reopen under the current view", async ({
  page,
}) => {
  await page.goto("/about");
  const view = await createUnofferedView(page);
  const { snapshot } = await (
    await page.request.get("/api/v1/manifest")
  ).json();
  await page.evaluate(
    async ({ view, snapshot }) => {
      const { navigate } = await import(String("/src/app/router.ts"));
      navigate("/search?q=book", {
        state: {
          jvcPageUpdate: {
            manifest: { snapshot, view, packages: [] },
            rows: 1,
            reviewers: false,
          },
        },
      });
    },
    { snapshot, view },
  );
  await expect(
    page.getByRole("region", { name: "View unavailable" }),
  ).toContainText(view);
  expect((await savedView(page)).view).toBeNull();
  await page.getByRole("button", { name: chooseBack }).click();
  await expect(
    page.locator("main").getByText("cukta", { exact: true }).first(),
  ).toBeVisible();
});

test("Update this page keeps the offered views on Trust", async ({ page }) => {
  const f = fixture();
  await page.goto("/about");
  const choice = await createUnofferedView(page);
  await saveView(page, choice, f.identities.rootA);
  await page.goto("/trust");
  const message = page.getByText("This server does not offer that view.", {
    exact: true,
  });
  await expect(message).toBeVisible();
  await page.evaluate(async () => {
    const { serverReadEvents } = await import(String("/src/data/api.ts"));
    serverReadEvents.dispatchEvent(
      new CustomEvent("missed", {
        detail: { expired: true, started: performance.now() },
      }),
    );
  });
  await page.getByRole("button", { name: "Update this page" }).click();
  await expect(message).toBeVisible();
  await expect(page.getByRole("button", { name: chooseBack })).toHaveCount(1);
});

test("a refused ranking base keeps the view refusal and has no retry", async ({
  page,
}) => {
  const f = fixture();
  await page.goto("/about");
  const oldView = await createUnofferedView(page);
  await saveView(page, null, f.identities.rootA);
  await page.route(
    `**/api/v1/words/${encodeURIComponent(f.words.cukta)}?*`,
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), view: oldView },
      });
    },
  );
  const base = page.waitForResponse((response) =>
    response.url().includes("/ranking-base?"),
  );
  await page.goto("/word/cukta");
  expect((await base).status()).toBe(422);
  await expect(
    page.getByRole("region", { name: "View unavailable" }),
  ).toContainText(oldView);
  await expect(page.locator("main")).not.toContainText(
    /ranking base|lost connection/i,
  );
  await expect(
    page.getByRole("button", { name: /^(Retry|Try again|Use the site view)$/ }),
  ).toHaveCount(0);
});

test("person and converted definition reads offer the same return action", async ({
  page,
}) => {
  const f = fixture();
  await page.goto("/about");
  const choice = await createUnofferedView(page);
  const conversion = await page.evaluate(async (base) => {
    const { routes } = await import(String("/src/app/router.ts"));
    return routes.virtualDefinition({
      base,
      conversion: "se",
      rule: "place-conversion-v1",
    });
  }, f.definitions.cukta1);
  for (const [target, endpoint, recovered] of [
    [
      `/identity/${encodeURIComponent(f.identities.author)}`,
      "/identities/",
      "main h1",
    ],
    [conversion, "/virtual-definitions/", "article.definition"],
  ]) {
    await saveView(page, choice, f.identities.rootA);
    const response = page.waitForResponse(
      (r) =>
        r.url().includes(endpoint) &&
        new URL(r.url()).searchParams.get("view") === choice,
    );
    await page.goto(target);
    expect((await response).status()).toBe(422);
    await expect(
      page.getByRole("region", { name: "View unavailable" }),
    ).toContainText(choice);
    await expect(
      page.getByRole("button", { name: /^(Try again|Refresh the profile)$/ }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: chooseBack }).click();
    await expect(
      page.getByRole("region", { name: "View unavailable" }),
    ).toHaveCount(0);
    await expect(page.locator(recovered).first()).toBeVisible();
  }
});
