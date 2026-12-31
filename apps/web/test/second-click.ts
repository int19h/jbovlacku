import { expect, type Locator } from "@playwright/test";

/** Deliver count two after the first press settles, even on slow hosts. */
export async function secondClick(control: Locator) {
  const page = control.page();
  await expect(control).toBeEnabled();
  await control.hover();
  const probe = await control.evaluateHandle(node => {
    const seen = { down: false, clicks: [] as number[] };
    node.addEventListener("pointerdown", () => { seen.down = true; }, { once: true });
    node.addEventListener("click", event => seen.clicks.push((event as MouseEvent).detail), { once: true, capture: true });
    return seen;
  });
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  const seen = await probe.jsonValue();
  expect(seen.down).toBe(true);
  return seen.clicks;
}
