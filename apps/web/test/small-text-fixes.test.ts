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
