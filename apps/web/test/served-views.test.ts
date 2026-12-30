import { expect, test, type Page } from "@playwright/test";
import { fixture } from "./helpers.ts";

async function saveView(page: Page, view: string, identity: string) {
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
    const choice = f.views.shunGraphBounds;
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
        await route.fulfill({
          status: 503,
          json: {
            code: "resource_unavailable",
            message: "This server does not offer that view.",
            event: choice,
            field: "view",
          },
        });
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
  const choice = f.views.shunGraphBounds;
  await saveView(page, choice, f.identities.rootA);
  await page.route("**/api/v1/manifest", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), served_views: [f.view] },
    });
  });
  await page.goto("/trust");
  const trust = page.locator("main");
  await expect(trust).toContainText(choice);
  await expect(trust).toContainText("This server does not offer that view.");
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
