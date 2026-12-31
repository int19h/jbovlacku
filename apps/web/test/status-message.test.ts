import { expect, test, type Locator, type Page } from "@playwright/test";
import { settledWord } from "./helpers.ts";

const message = "Signed. Others can build on it.";
const status = (page: Page) => page.locator(".status");

test.use({ hasTouch: true });

test.beforeEach(async ({ page }) => {
  // Send a message at a precise time through the same callback as a save.
  await page.route("**/src/app/session.ts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
const subscribe = Session.prototype.subscribePreferenceStatus;
Session.prototype.subscribePreferenceStatus = function (listener) {
  addEventListener("test:status", (event) => this.announce(event.detail));
  return subscribe.call(this, listener);
};
`,
    });
  });
});

async function announce(page: Page, text = message) {
  await page.evaluate(
    (detail) => dispatchEvent(new CustomEvent("test:status", { detail })),
    text,
  );
  await expect(status(page)).toHaveText(text);
}

async function centerAt(locator: Locator, y: number) {
  return locator.evaluate((node, y) => {
    const box = node.getBoundingClientRect();
    scrollBy(0, box.top + box.height / 2 - y);
    const after = node.getBoundingClientRect();
    return { x: after.left + after.width / 2, y: after.top + after.height / 2 };
  }, y);
}

function noFocusOverlap(page: Page) {
  return page.evaluate(() => {
    const box = document.querySelector(".status")!.getBoundingClientRect();
    const active = document.activeElement!;
    if (active === document.body) return true;
    const control = active.getBoundingClientRect();
    return (
      box.bottom <= control.top ||
      box.top >= control.bottom ||
      box.right <= control.left ||
      box.left >= control.right
    );
  });
}

for (const action of [
  "before a click",
  "during a click",
  "before a tap",
] as const) {
  test(`a word control works when the message appears ${action}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/word/cukta");
    await settledWord(page);
    const summary = page
      .locator("article.definition summary")
      .filter({ hasText: /^Signed record$/ })
      .first();
    const details = summary.locator("..");
    const point = await centerAt(summary, 606);
    expect(point.y).toBeCloseTo(606, 0);
    const before = await summary.boundingBox();
    const scroll = await page.evaluate(() => scrollY);
    if (action !== "during a click") {
      await announce(page);
      const box = (await status(page).boundingBox())!;
      expect(point.y).toBeGreaterThan(box.y);
      expect(point.y).toBeLessThan(box.y + box.height);
      expect(point.x).toBeGreaterThan(box.x);
      expect(point.x).toBeLessThan(box.x + box.width);
    }
    if (action === "before a tap") {
      await page.touchscreen.tap(point.x, point.y);
    } else {
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      if (action === "during a click") await announce(page);
      expect(await summary.boundingBox()).toEqual(before);
      expect(await page.evaluate(() => scrollY)).toBe(scroll);
      await page.mouse.up();
    }
    await expect(details).toHaveAttribute("open", "", { timeout: 1000 });
  });
}

for (const [width, height] of [
  [360, 640],
  [1280, 720],
]) {
  test(`Tab keeps each focused control clear of a message at ${width}×${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/word/cukta");
    await settledWord(page);
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    await page.locator(".wordmark").focus();
    await announce(page);
    for (let i = 0; i < 120; i++) {
      await page.keyboard.press("Tab");
      await page.clock.runFor(32);
      expect
        .soft(
          await noFocusOverlap(page),
          await page.evaluate(() =>
            document.activeElement?.textContent?.trim(),
          ),
        )
        .toBe(true);
      if (
        await page
          .getByRole("link", { name: "Source", exact: true })
          .evaluate((link) => link === document.activeElement)
      )
        break;
    }
    await expect(
      page.getByRole("link", { name: "Source", exact: true }),
    ).toBeFocused();
    await expect(status(page)).toHaveText(message);
  });
}

test("a message leaves the short page footer visible and still", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/identity/invalid");
  await expect(page.locator("main h1")).toBeVisible();
  const footer = page.getByRole("link", { name: "Trust: site view" });
  await footer.focus();
  const before = await footer.boundingBox();
  const scroll = await page.evaluate(() => scrollY);
  await page.mouse.move(
    before!.x + before!.width / 2,
    before!.y + before!.height / 2,
  );
  await page.mouse.down();
  await announce(
    page,
    "The change is saved in this browser. You can check the choices and read the current view on the Trust page.",
  );
  expect.soft(await noFocusOverlap(page)).toBe(true);
  expect(await footer.boundingBox()).toEqual(before);
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
  await page.mouse.up();
  await expect(page).toHaveURL(/\/trust$/, { timeout: 1000 });
});

test("the whole message stays readable at double text size on a scrolled page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/word/cukta");
  await settledWord(page);
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.addStyleTag({ content: "html { font-size: 200%; }" });
  const summary = page
    .locator("article.definition summary")
    .filter({ hasText: /^Signed record$/ })
    .first();
  await centerAt(summary, 320);
  const scroll = await page.evaluate(() => scrollY);
  expect(scroll).toBeGreaterThan(0);
  await summary.evaluate((node) => node.focus({ preventScroll: true }));
  const text =
    "This is signed and saved in this browser. It will be sent when the server is available. You can read the saved record and try to send it again from the Outbox.";
  await announce(page, text);
  await expect(status(page)).toHaveCSS("font-size", "28px");
  await expect(page.getByRole("status").filter({ hasText: text })).toHaveCount(
    1,
  );
  expect(
    await status(page).evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = node.getBoundingClientRect();
      return [...range.getClientRects()].every(
        (line) =>
          line.top >= Math.max(0, box.top) &&
          line.bottom <= Math.min(innerHeight, box.bottom) &&
          line.left >= Math.max(0, box.left) &&
          line.right <= Math.min(innerWidth, box.right),
      );
    }),
  ).toBe(true);
  expect(await noFocusOverlap(page)).toBe(true);
  await page.clock.fastForward(8000);
  await expect(status(page)).toHaveText(text);
  await page.clock.fastForward(3000);
  await expect(status(page)).toBeEmpty();
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
});

test("the message leaves startup and shell notices readable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/identity/invalid");
  await expect(page.locator("main h1")).toBeVisible();
  // These are the two notices the shell can show at the same time.
  const notices = page.locator(".shell-notices");
  await notices.evaluate((shell) => {
    for (const [className, text] of [
      ["page-status", "The server is starting. Some parts may be missing."],
      ["shell-notice", "Signing waits until your history is ready."],
    ]) {
      const notice = document.createElement("section");
      notice.className = className;
      const button = document.createElement("button");
      button.textContent = "Dismiss " + className;
      button.onclick = () => notice.remove();
      notice.append(text, button);
      shell.append(notice);
    }
  });
  await announce(page);
  const messageBox = await status(page).boundingBox();
  const noticesBox = await notices.boundingBox();
  expect(messageBox!.y + messageBox!.height).toBeLessThanOrEqual(noticesBox!.y);
  await notices.getByRole("button", { name: "Dismiss page-status" }).click();
  await expect(notices).not.toContainText("The server is starting");
  await expect(notices).toContainText("Signing waits");
});

test("an open dialog keeps its focus and press when a message appears", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/identity/invalid");
  await expect(page.locator("main h1")).toBeVisible();
  await page.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.className = "sheet";
    const close = document.createElement("button");
    close.textContent = "Close";
    close.onclick = () => dialog.close();
    dialog.append("Read before continuing.", close);
    document.body.append(dialog);
    dialog.showModal();
  });
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close" });
  await announce(page);
  expect(await noFocusOverlap(page)).toBe(true);
  const dialogBox = await dialog.boundingBox();
  const messageBox = await status(page).boundingBox();
  expect(
    messageBox!.y + messageBox!.height <= dialogBox!.y ||
      messageBox!.y >= dialogBox!.y + dialogBox!.height,
  ).toBe(true);
  await expect(close).toBeFocused();
  await close.click();
  await expect(dialog).toBeHidden();
});

test("the inline key alert speaks in place of its copy in the status message", async ({
  page,
}) => {
  await page.goto("/identity");
  await page.getByLabel("New passphrase", { exact: true }).fill("short");
  await page.getByLabel("Repeat passphrase").fill("short");
  await page.getByRole("button", { name: "Create a key" }).click();
  const warning = "Use at least 12 characters.";
  await expect(page.getByRole("alert")).toHaveText(warning);
  await expect(status(page)).toHaveText(warning);
  await expect(status(page)).toHaveAttribute("aria-live", "off");
  await announce(page);
  await expect(status(page)).toHaveAttribute("aria-live", "polite");
});

const offline =
  "This is signed and saved in this browser. It will be sent when the server is available. You can read the saved record and try to send it again from the Outbox.";

for (const height of [640, 400]) {
  test(`focus comes first with double text at ${height} px height`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: height === 640 ? 360 : 390, height });
    await page.goto("/word/cukta");
    await settledWord(page);
    await page.addStyleTag({ content: "html { font-size: 200%; }" });
    if (height === 640) {
      await page.evaluate(() => {
        scrollTo(0, document.body.scrollHeight);
        const controls = document.querySelectorAll<HTMLElement>(
          "main a[href], main button:not([disabled]), main summary",
        );
        [...controls]
          .find((control) => {
            const rect = control.getBoundingClientRect();
            return rect.height && rect.top >= 0 && rect.bottom <= innerHeight;
          })
          ?.focus({ preventScroll: true });
      });
    } else {
      await page.locator(".wordmark").focus();
    }
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    await announce(
      page,
      height === 640
        ? offline
        : "Your judgment is signed and saved here. Delivery is not finished. See Not delivered.",
    );
    for (let i = 0; i < (height === 640 ? 12 : 4); i++) {
      await page.clock.runFor(32);
      expect
        .soft(
          await noFocusOverlap(page),
          await page.evaluate(() =>
            document.activeElement?.textContent?.trim(),
          ),
        )
        .toBe(true);
      await page.keyboard.press("Tab");
    }
    await expect(status(page)).not.toBeEmpty();
  });
}

test("focus comes first beside shell notices at 390×400 with normal text", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 400 });
  await page.goto("/word/cukta");
  await settledWord(page);
  const notices = page.locator(".shell-notices");
  await notices.evaluate((shell) => {
    const line = document.createElement("section");
    line.className = "shell-notice";
    line.style.minHeight = "200px";
    line.textContent = "Signing waits until your history is ready.";
    shell.append(line);
  });
  await announce(
    page,
    offline + " The saved record stays available while the server is offline.",
  );
  const button = page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" });
  const control = (await button.boundingBox())!;
  const box = (await status(page).boundingBox())!;
  const notice = (await notices.boundingBox())!;
  // Leave just four pixels between the control and the message above the notices.
  await centerAt(button, notice.y - box.height - 4 - control.height / 2);
  await button.evaluate((node) => node.focus({ preventScroll: true }));
  await expect.poll(() => noFocusOverlap(page)).toBe(true);
  const placed = (await status(page).boundingBox())!;
  expect(placed.y + placed.height).toBeLessThanOrEqual(notice.y);
});

test("each message line paints over the notice and its button still works", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 400 });
  await page.goto("/new/meaning?word=cukta&lang=en");
  const textarea = page.locator("textarea").first();
  await textarea.waitFor();
  const notices = page.locator(".shell-notices");
  await notices.evaluate((shell) => {
    const notice = document.createElement("section");
    notice.className = "page-status";
    const text = document.createElement("p");
    text.textContent = "The dictionary has changed since this page was loaded.";
    const button = document.createElement("button");
    button.className = "btn";
    button.textContent = "Update this page";
    button.onclick = () => notice.remove();
    notice.append(text, button);
    shell.append(notice);
  });
  await textarea.scrollIntoViewIfNeeded();
  await textarea.focus();
  await announce(page, offline);
  await expect(textarea).toBeFocused();
  expect(await noFocusOverlap(page)).toBe(true);

  const lines = await status(page).evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const notice = document
      .querySelector(".page-status")!
      .getBoundingClientRect();
    // Include the message in the hit test to check its paint order.
    node.style.pointerEvents = "auto";
    try {
      return [...range.getClientRects()].map((line) => {
        const x = line.left + line.width / 2;
        const y = line.top + line.height / 2;
        return {
          overNotice:
            x >= notice.left &&
            x < notice.right &&
            y >= notice.top &&
            y < notice.bottom,
          onTop: document.elementFromPoint(x, y) === node,
        };
      });
    } finally {
      node.style.removeProperty("pointer-events");
    }
  });
  expect(lines.length).toBeGreaterThan(1);
  expect
    .soft(lines)
    .toEqual(lines.map(() => ({ overNotice: true, onTop: true })));

  const button = notices.getByRole("button", { name: "Update this page" });
  const box = (await button.boundingBox())!;
  const messageBox = (await status(page).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  expect(x).toBeGreaterThan(messageBox.x);
  expect(x).toBeLessThan(messageBox.x + messageBox.width);
  expect(y).toBeGreaterThan(messageBox.y);
  expect(y).toBeLessThan(messageBox.y + messageBox.height);
  await page.mouse.click(x, y);
  await expect(button).toHaveCount(0);
});

test("a late word check moves its focused button clear of the message", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto("/new/meaning");
  await page.getByLabel("Meaning", { exact: true }).fill("book");
  await page
    .getByRole("button", { name: "allow server search", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  const add = page
    .getByRole("button", { name: "Add a definition", exact: true })
    .first();
  await expect(add).toBeVisible();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const get = LocalStore.prototype.get;
    LocalStore.prototype.get = async function (
      ...args: Parameters<typeof get>
    ) {
      if (args[0] === "packages")
        await new Promise<void>((resolve) =>
          addEventListener("test:finish-word-check", () => resolve(), {
            once: true,
          }),
        );
      return get.apply(this, args);
    };
  });
  await centerAt(add, 480);
  await add.press("Enter");
  await expect(status(page)).toContainText("Adding a definition");
  expect(await noFocusOverlap(page)).toBe(true);
  const before = (await add.boundingBox())!;
  const scroll = await page.evaluate(() => scrollY);
  await page.evaluate(() => dispatchEvent(new Event("test:finish-word-check")));
  await expect(
    page.getByText("No usable local package is available for this language."),
  ).toBeVisible();
  await expect(add).toBeFocused();
  const after = (await add.boundingBox())!;
  expect(after.y).toBeGreaterThan(before.y);
  expect(after.height).toBeCloseTo(before.height);
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
  await expect.poll(() => noFocusOverlap(page), { timeout: 1000 }).toBe(true);
});

test("a focused meaning field can grow clear of the message", async ({
  page,
}) => {
  await page.setViewportSize({ width: 768, height: 640 });
  await page.goto("/new/meaning?word=cukta&lang=en");
  const meaning = page.getByLabel("Meaning", { exact: true });
  await meaning.focus();
  await centerAt(meaning, 330);
  const main = page.locator("main");
  await main.evaluate((node) => {
    node.style.minHeight = `${node.getBoundingClientRect().height + 400}px`;
  });
  const mainHeight = (await main.boundingBox())!.height;
  await announce(
    page,
    "Adding a definition to cukta. Continue with the word type.",
  );
  expect(await noFocusOverlap(page)).toBe(true);
  const scroll = await page.evaluate(() => scrollY);
  await meaning.evaluate((node) => {
    node.style.height = `${632 - node.getBoundingClientRect().top}px`;
  });
  await expect(meaning).toBeFocused();
  expect((await main.boundingBox())!.height).toBe(mainHeight);
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
  await expect.poll(() => noFocusOverlap(page), { timeout: 1000 }).toBe(true);
});
