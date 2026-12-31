import { test, expect } from '@playwright/test';

test('search offers Add it only after every group succeeds', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const { LocalStore } = await import(String('/src/data/store.ts'));
    await new LocalStore().setPreferences({ searchMode: 'remote', remoteSearchDisclosed: true });
  });
  let mode: 'all' | 'one' | 'none' | 'refused' = 'all';
  const snapshot = 'sha256:' + 'a'.repeat(64), view = 'jve1:' + 'b'.repeat(64);
  await page.route('**/api/v1/search?*', route => {
    const group = new URL(route.request().url()).searchParams.get('group');
    if (mode === 'refused') return route.fulfill({ status: 422, json: { code: 'view_not_offered', message: 'View unavailable.', event: view, field: 'view' } });
    if (mode === 'all' || (mode === 'one' && group === 'lojban'))
      return route.fulfill({ status: 503, json: { code: 'resource_unavailable', message: 'Busy.', event: null, field: null } });
    return route.fulfill({ json: { snapshot, view, all_lojban: false, hits: [], next: null } });
  });
  await page.goto('/search?q=unusualword&lang=en');
  await expect(page.getByRole('button', { name: 'Retry search' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add it' })).toHaveCount(0);
  mode = 'one';
  await page.getByRole('button', { name: 'Retry search' }).click();
  await expect(page.getByRole('button', { name: 'Retry reading' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add it' })).toHaveCount(0);
  mode = 'none';
  await page.getByRole('button', { name: 'Retry reading' }).click();
  await expect(page.getByRole('link', { name: 'Add it' })).toBeVisible();
  await expect(page.getByLabel('Include retired results')).toBeVisible();
  mode = 'refused';
  await page.goto('/search?q=refusedword&lang=en');
  await expect(page.getByRole('region', { name: 'View unavailable' })).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Add it' })).toHaveCount(0);
  await expect(page.getByLabel('Include retired results')).toBeVisible();
});

test('a later page failure keeps the Add it prompt', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const { LocalStore } = await import(String('/src/data/store.ts'));
    await new LocalStore().setPreferences({ searchMode: 'remote', remoteSearchDisclosed: true });
  });
  await page.route('**/api/v1/words/**', route => route.abort());
  await page.route('**/api/v1/search?*', route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has('after')) return route.fulfill({ status: 503, json: { code: 'resource_unavailable', message: 'Busy.', event: null, field: null } });
    const group = params.get('group');
    return route.fulfill({ json: { snapshot: 'sha256:' + 'a'.repeat(64), view: 'jve1:' + 'b'.repeat(64), all_lojban: false, next: group === 'definitions' ? 'next' : null, hits: group === 'definitions' ? [{word:{language:'jbo',spelling:'klama'},word_id:'jvw1:'+'d'.repeat(64),definitions:['jve1:'+'c'.repeat(64)],match:'token',preview:{event:'jve1:'+'c'.repeat(64),word_kind:'gismu',plain_text:'goes',status:'active'}}] : [] } });
  });
  await page.goto('/search?q=goes&lang=en');
  const add = page.getByRole('link', { name: 'Add it' });
  await expect(add).toBeVisible();
  await page.getByRole('region', { name: 'Definitions', exact: true }).getByRole('button', { name: 'Show more', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry reading' })).toBeVisible();
  await expect(add).toBeVisible();
});

test('a late refused word read removes the Add it prompt', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/');
  await page.evaluate(async () => {
    const { LocalStore } = await import(String('/src/data/store.ts'));
    await new LocalStore().setPreferences({ searchMode: 'remote', remoteSearchDisclosed: true });
  });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const view = 'jve1:' + 'b'.repeat(64), event = 'jve1:' + 'c'.repeat(64);
  await page.route('**/api/v1/words/**', async route => {
    await held;
    await route.fulfill({ status: 422, json: { code: 'view_not_offered', message: 'View unavailable.', event: view, field: 'view' } });
  });
  await page.route('**/api/v1/search?*', route => {
    const group = new URL(route.request().url()).searchParams.get('group');
    return route.fulfill({ json: { snapshot: 'sha256:' + 'a'.repeat(64), view, all_lojban: false, next: null, hits: group === 'lojban' ? ['kl','pl','bl','fl','gl','ml','sl','tl','vl','zl','br','pr','dr','gr','kr','tr'].map((onset, i) => ({word:{language:'jbo',spelling:`${onset}ama`},word_id:'jvw1:'+i.toString(16).padStart(64,'0'),definitions:[event],match:'headword',preview:{event,word_kind:'gismu',plain_text:'goes',status:'active'}})) : [] } });
  });
  await page.goto('/search?q=goes&lang=en');
  await expect(page.getByRole('link', { name: 'Add it' })).toBeVisible();
  await page.getByRole('link', { name: 'Add it' }).focus();
  const index = await page.locator('article').evaluateAll(nodes => nodes.findIndex(node => { const box = node.getBoundingClientRect(); return box.bottom > 0 && box.bottom <= innerHeight; }));
  expect(index).toBeGreaterThanOrEqual(0);
  const visibleRow = page.locator('article').nth(index);
  const before = await visibleRow.evaluate(node => ({ top: node.getBoundingClientRect().top, height: document.documentElement.scrollHeight, scroll: scrollY }));
  expect(before.scroll).toBeGreaterThan(0);
  release();
  await expect(page.getByRole('region', { name: 'View unavailable' })).toBeVisible();
  await expect(page.locator('main h1')).toBeFocused();
  const after = await visibleRow.evaluate(node => ({ top: node.getBoundingClientRect().top, height: document.documentElement.scrollHeight, scroll: scrollY }));
  console.log('PLACE', JSON.stringify({ before, after, delta: after.top - before.top }));
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(60);
  expect(after.scroll).toBeGreaterThan(0);
  await expect(page.getByRole('link', { name: 'Add it' })).toHaveCount(0);
});
