import { test, expect } from "@playwright/test";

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
  ).toHaveAttribute("href", "https://github.com/int19h/jbovlacku");
  await expect(
    main.getByRole("link", { name: "Software license", exact: true }),
  ).toHaveAttribute("href", "/notices/LICENSE.txt");
  await expect(
    main.getByRole("link", { name: "Third-party notices", exact: true }),
  ).toHaveAttribute("href", "/notices/");
  await expect(
    page.locator("footer").getByRole("link", { name: "Source", exact: true }),
  ).toHaveAttribute("href", "https://github.com/int19h/jbovlacku");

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

test("About page and footer use operator source_url from capabilities", async ({
  page,
}) => {
  const customSource = "https://git.example.org/operator/jbovlacku/tree/v0.1.0";
  await page.route("**/api/v1/capabilities", async (route) => {
    const actual = await (await route.fetch()).json();
    await route.fulfill({
      json: {
        ...actual,
        source_url: customSource,
      },
    });
  });
  await page.goto("/about");
  const main = page.locator("main");
  await expect(
    main.getByRole("link", { name: "Source code", exact: true }),
  ).toHaveAttribute("href", customSource);
  await expect(
    page.locator("footer").getByRole("link", { name: "Source", exact: true }),
  ).toHaveAttribute("href", customSource);
});

test("About page refuses non-HTTPS source_url and policy_url values", async ({
  page,
}) => {
  for (const [field, bad] of [
    ["source_url", "javascript:alert(1)"],
    ["source_url", "http://git.example.org/jbovlacku"],
    ["policy_url", "javascript:alert(1)"],
  ] as const) {
    await page.route("**/api/v1/capabilities", async (route) => {
      const actual = await (await route.fetch()).json();
      await route.fulfill({
        json: {
          ...actual,
          [field]: bad,
        },
      });
    });
    await page.goto("/about");
    const main = page.locator("main");
    await expect(
      main.getByText("Server details are unavailable right now.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      main.getByRole("link", { name: "Source code", exact: true }),
    ).toHaveAttribute("href", "https://github.com/int19h/jbovlacku");
    const hrefs = await page
      .locator("a")
      .evaluateAll((anchors) =>
        anchors.map((a) => a.getAttribute("href") ?? ""),
      );
    expect(hrefs).not.toContain(bad);
    await page.unroute("**/api/v1/capabilities");
  }
});
