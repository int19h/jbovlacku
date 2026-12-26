import { test, expect } from "@playwright/test";

const DEFAULT_PUBLIC_REPO = "https://github.com/int19h/jbovlacku";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("About page names AGPL-3.0-only and links default source and license files", async ({
  page,
}) => {
  await page.goto("/about");
  const main = page.locator("main");
  await expect(
    main.getByRole("heading", { name: "About jbovlacku", exact: true }),
  ).toBeVisible();
  await expect(main).toContainText(
    "New submissions (definitions, revisions, rafsi rationales, profiles, and report explanations) are released under CC0 1.0. Imported text keeps its original rights statement and attribution.",
  );
  await expect(main).toContainText(
    "Jbovlacku software is licensed under the GNU Affero General Public License, version 3 (AGPL-3.0-only). Third-party components and bundled fonts keep their own licenses.",
  );
  await expect(
    main.getByRole("link", { name: "Source code", exact: true }),
  ).toHaveAttribute("href", DEFAULT_PUBLIC_REPO);
  await expect(
    main.getByRole("link", { name: "Software license", exact: true }),
  ).toHaveAttribute("href", "/notices/LICENSE.txt");
  await expect(
    main.getByRole("link", { name: "Third-party notices", exact: true }),
  ).toHaveAttribute("href", "/notices/");
  await expect(
    page.locator("footer").getByRole("link", { name: "Source", exact: true }),
  ).toHaveAttribute("href", "/about#source");

  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    const boxes = await Promise.all(
      ["Source code", "Software license", "Third-party notices"].map(
        async (name) => {
          const box = await main
            .getByRole("link", { name, exact: true })
            .boundingBox();
          expect(box).not.toBeNull();
          expect(box!.width).toBeGreaterThanOrEqual(43.5);
          expect(box!.height).toBeGreaterThanOrEqual(43.5);
          return box!;
        },
      ),
    );
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const overlapX =
          Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const overlapY =
          Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        expect(overlapX > 0.5 && overlapY > 0.5).toBe(false);
      }
    }
  }
});

test("first visit to a word page or the start page reaches the operator source through the footer", async ({
  browser,
  baseURL,
}) => {
  const configuredSource = process.env.JVC_SOURCE_URL;
  const customSource =
    configuredSource && configuredSource !== DEFAULT_PUBLIC_REPO
      ? configuredSource
      : "https://git.example.org/operator/jbovlacku/tree/v0.1.0";

  for (const firstPath of ["/word/cukta", "/"]) {
    const context = await browser.newContext({ baseURL });
    try {
      if (configuredSource !== customSource) {
        await context.route("**/api/v1/capabilities", async (route) => {
          const actual = await (await route.fetch()).json();
          await route.fulfill({
            json: {
              ...actual,
              source_url: customSource,
            },
          });
        });
      }
      const page = await context.newPage();
      await page.goto(firstPath);
      const footerSource = page
        .locator("footer")
        .getByRole("link", { name: "Source", exact: true });
      await expect(footerSource).toBeVisible();
      await expect(footerSource).toHaveAttribute("href", "/about#source");
      await expect(
        page.locator(`a[href="${DEFAULT_PUBLIC_REPO}"]`),
      ).toHaveCount(0);

      await footerSource.click();
      await expect(page).toHaveURL(/\/about#source$/);
      await expect(
        page.locator("main").getByRole("heading", {
          name: "Source and notices",
          exact: true,
        }),
      ).toBeFocused();
      await expect(
        page
          .locator("main")
          .getByRole("link", { name: "Source code", exact: true }),
      ).toHaveAttribute("href", customSource);
      await expect(
        page.locator(`a[href="${DEFAULT_PUBLIC_REPO}"]`),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  }
});

test("bad policy_url or source_url costs only its link while keeping server details and Settings", async ({
  page,
}) => {
  let serverId = "";
  for (const bad of [
    "javascript:alert(1)",
    "http://git.example.org/jbovlacku",
    "",
  ]) {
    await page.route("**/api/v1/capabilities", async (route) => {
      const actual = await (await route.fetch()).json();
      serverId = actual.server_id;
      await route.fulfill({
        json: {
          ...actual,
          source_url: bad,
        },
      });
    });
    await page.goto("/about");
    const main = page.locator("main");
    await expect(main).toContainText(`${serverId} at `);
    await expect(main).toContainText("Admission policy:");
    await expect(main).toContainText("Accepted body kinds:");
    await expect(
      main.getByText("Server details are unavailable right now.", {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      main.getByRole("link", { name: "Source code", exact: true }),
    ).toHaveCount(0);
    await expect(page.locator(`a[href="${DEFAULT_PUBLIC_REPO}"]`)).toHaveCount(
      0,
    );
    const hrefs = await page
      .locator("a")
      .evaluateAll((anchors) =>
        anchors.map((a) => a.getAttribute("href") ?? ""),
      );
    if (bad) expect(hrefs).not.toContain(bad);
    await page.unroute("**/api/v1/capabilities");
  }

  for (const bad of [
    "javascript:alert(1)",
    "http://policy.example.org/rules",
    "",
  ]) {
    await page.route("**/api/v1/capabilities", async (route) => {
      const actual = await (await route.fetch()).json();
      serverId = actual.server_id;
      await route.fulfill({
        json: {
          ...actual,
          policy_url: bad,
        },
      });
    });
    await page.goto("/about");
    const main = page.locator("main");
    await expect(main).toContainText(`${serverId} at `);
    await expect(main).not.toContainText("Admission policy:");
    await expect(main).toContainText("Accepted body kinds:");
    await expect(
      main.getByRole("link", { name: "Source code", exact: true }),
    ).toBeVisible();
    const hrefs = await page
      .locator("a")
      .evaluateAll((anchors) =>
        anchors.map((a) => a.getAttribute("href") ?? ""),
      );
    if (bad) expect(hrefs).not.toContain(bad);

    await page.goto("/preferences");
    const settingsMain = page.locator("main");
    await expect(
      settingsMain.getByRole("checkbox", { name: "Use AI assistance" }),
    ).toBeVisible();
    await expect(settingsMain).toContainText(serverId);
    await expect(settingsMain).not.toContainText(
      "Assistance settings did not load",
    );
    await expect(settingsMain).not.toContainText(
      "Server capabilities are unavailable right now.",
    );
    await page.unroute("**/api/v1/capabilities");
  }
});

test("About page without capabilities states that the source address did not load and names no public repository", async ({
  page,
}) => {
  await page.route("**/api/v1/capabilities", async (route) => {
    await route.abort("failed");
  });
  await page.goto("/about#source");
  const main = page.locator("main");
  await expect(
    main.getByText("Server details are unavailable right now.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    main.getByText("The source address of this server did not load.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: "Source code", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(`a[href="${DEFAULT_PUBLIC_REPO}"]`)).toHaveCount(0);
  await expect(
    main.getByRole("link", { name: "Software license", exact: true }),
  ).toHaveAttribute("href", "/notices/LICENSE.txt");
  await expect(
    main.getByRole("link", { name: "Third-party notices", exact: true }),
  ).toHaveAttribute("href", "/notices/");
});
