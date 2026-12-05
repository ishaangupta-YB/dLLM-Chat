import { buildState, expect, openApp, openComposerMenu, test } from './fixtures';

// KB with the real workers in Chromium: the ingest worker (WS-B) parses and
// stores a Markdown file in IndexedDB/OPFS, the KB service worker (WS-C) loads
// its canonical text for the viewer. No document request leaves the page.

const NOTES = '# Office handbook\n\n## Parking\n\nVisitors park in the north lot. The parking fee is 12 EUR per day for visitors.\n';

test.describe('knowledge base with real workers', () => {
  test('upload a Markdown file into a new collection, reach ready, open it in the viewer', async ({ page }) => {
    const apiCalls: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/')) apiCalls.push(u.pathname);
    });
    await openApp(page, buildState({ settings: { aiTitles: false } as never }));
    await openComposerMenu(page);
    await page.getByTestId('composer-kb-trigger').click();
    await page.getByTestId('kb-open-library').click();
    const lib = page.getByTestId('kb-library');
    await expect(lib).toBeVisible();
    const name = `Handbook ${Date.now()}`;
    await lib.getByLabel('New collection name').fill(name);
    await lib.getByTestId('kb-create-collection').click();
    const card = lib.getByTestId('kb-collection').filter({ hasText: name });
    await card.getByTestId('kb-file-input').setInputFiles({ name: 'handbook.md', mimeType: 'text/markdown', buffer: Buffer.from(NOTES) });
    const doc = card.getByTestId('kb-doc').filter({ hasText: 'handbook.md' });
    await expect(doc.getByTestId('kb-doc-status')).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });

    // Survives a reload (IndexedDB), then opens in the viewer through the KB worker.
    await page.reload();
    await openComposerMenu(page);
    await page.getByTestId('composer-kb-trigger').click();
    await expect(page.getByTestId('kb-menu-collection').filter({ hasText: name })).toBeVisible();
    await page.getByTestId('kb-open-library').click();
    const card2 = page.getByTestId('kb-library').getByTestId('kb-collection').filter({ hasText: name });
    await card2.getByRole('button', { name: 'handbook.md', exact: true }).click();
    const viewer = page.getByTestId('kb-viewer');
    await expect(viewer).toBeVisible();
    await expect(viewer.getByTestId('kb-viewer-text')).toContainText('The parking fee is 12 EUR per day for visitors.', { timeout: 30_000 });

    // Ingestion and reading are local: no API route saw the document.
    expect(apiCalls.filter((p) => p.startsWith('/api/kb') || p === '/api/chat')).toEqual([]);

    // Clean up so reruns start empty.
    await viewer.getByRole('button', { name: 'Close document viewer' }).click();
    await openComposerMenu(page);
    await page.getByTestId('composer-kb-trigger').click();
    await page.getByTestId('kb-open-library').click();
    await card2.getByRole('button', { name: `More actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Delete collection' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(card2).toHaveCount(0);
  });
});
