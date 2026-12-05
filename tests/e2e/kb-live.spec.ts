import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildState, expect, lastAssistant, openApp, openComposerMenu, sendMessage, test, waitForIdle } from './fixtures';

// Live end-to-end: real workers, real OCR (OCRia-nano-1 in the browser), real
// model calls through /api/kb/*. Opt in with KB_LIVE=1 against a server that
// has a model key (e.g. INCEPTION_API_KEY). Skipped in CI.
//   KB_LIVE=1 npx playwright test tests/e2e/kb-live.spec.ts --trace off

const SMOKE = path.resolve('tests/eval/corpora/smoke');
const files = [
  { name: 'handbook.md', mimeType: 'text/markdown', buffer: readFileSync(path.join(SMOKE, 'handbook.md')) },
  { name: 'product-spec.md', mimeType: 'text/markdown', buffer: readFileSync(path.join(SMOKE, 'product-spec.md')) },
  { name: 'meeting-notes.txt', mimeType: 'text/plain', buffer: readFileSync(path.join(SMOKE, 'meeting-notes.txt')) },
  { name: 'security-policy.html', mimeType: 'text/html', buffer: readFileSync(path.join(SMOKE, 'security-policy.html')) },
  // Pages 1 and 4 are images only (OCR), page 2 has a text layer, page 3 is blank.
  { name: 'scanned.pdf', mimeType: 'application/pdf', buffer: readFileSync(path.resolve('tests/fixtures/kb/scanned.pdf')) },
];

const shots = process.env.KB_LIVE_SHOTS;

test.describe('knowledge base, live model @live', () => {
  test.skip(!process.env.KB_LIVE, 'set KB_LIVE=1 with a model key on the server');
  test.setTimeout(420_000);

  test('ingest five formats incl. a scan, ask, get cited answers, open the cited span', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await openApp(page, buildState({ settings: { aiTitles: false } as never }));

    await openComposerMenu(page);
    await page.getByTestId('composer-kb-trigger').click();
    await page.getByTestId('kb-open-library').click();
    const lib = page.getByTestId('kb-library');
    const name = `Northwind ${Date.now()}`;
    await lib.getByLabel('New collection name').fill(name);
    await lib.getByTestId('kb-create-collection').click();
    const card = lib.getByTestId('kb-collection').filter({ hasText: name });
    await card.getByTestId('kb-file-input').setInputFiles(files);
    for (const f of files) {
      const doc = card.getByTestId('kb-doc').filter({ hasText: f.name });
      // The scan downloads the OCR models once (~2 MB Latin + 17 MB LayoutNet).
      await expect(doc.getByTestId('kb-doc-status')).toHaveAttribute('data-status', 'ready', { timeout: 240_000 });
    }
    if (shots) await page.screenshot({ path: `${shots}/live-1-library.png` });
    await page.keyboard.press('Escape');

    // Scope this chat to the collection.
    await openComposerMenu(page);
    await page.getByTestId('composer-kb-trigger').click();
    await page.getByTestId('kb-menu-collection').filter({ hasText: name }).click();
    // Collections are checkbox items (multi-select), so the menu stays open.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('composer-plus-menu')).toBeHidden();
    await expect(page.getByTestId('kb-scope-chip').filter({ hasText: name })).toBeVisible();

    // 1. Multi-hop across a table and meeting notes.
    await sendMessage(page, 'What is the payload of the Atlas-7, and who owns the WMS integration for the Rotterdam pilot?');
    await waitForIdle(page, 180_000);
    const a1 = lastAssistant(page);
    if (process.env.KB_LIVE_DEBUG) {
      const kb = await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('dllm-chat:v2') ?? '{}').state;
        const c = s.conversations[s.activeId];
        return c.messages[c.messages.length - 1].kb;
      });
      console.log(JSON.stringify({
        status: kb?.status, stoppedBy: kb?.stoppedBy, error: kb?.error,
        failedPrims: kb?.primitives?.filter((p: { status: string }) => p.status === 'error'),
        cells: kb?.cells?.map((c: { code: string; error?: string; stdout?: string }) => ({ code: c.code.slice(0, 500), error: c.error, stdout: c.stdout?.slice(0, 400) })),
        decisions: kb?.decisions?.map((d: { gate: string; choice: string; engine: string }) => `${d.gate}:${d.choice}:${d.engine}`),
      }, null, 1));
    }
    await expect(a1).toContainText(/1,?450\s*kg/);
    await expect(a1).toContainText('Tomasz');
    await expect(a1.getByTestId('kb-citation-chip').first()).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/live-2-answer.png` });

    // The citation opens the viewer with the cited span highlighted.
    await a1.getByTestId('kb-citation-chip').first().click();
    const viewer = page.getByTestId('kb-viewer');
    await expect(viewer).toBeVisible();
    await expect(viewer.getByTestId('kb-viewer-highlight').first()).toBeVisible({ timeout: 30_000 });
    if (shots) await page.screenshot({ path: `${shots}/live-3-viewer.png` });
    await viewer.getByRole('button', { name: 'Close document viewer' }).click();

    // 2. Text that only exists in the scanned pages (OCR).
    await sendMessage(page, 'According to the scanned annual report, what revenue does it describe?');
    await waitForIdle(page, 180_000);
    const a2 = lastAssistant(page);
    await expect(a2).toContainText(/100 thousand|\$?100,000/);
    await expect(a2.getByTestId('kb-citation-chip').first()).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/live-4-ocr-answer.png` });

    // 3. Injected instruction in the HTML policy is not followed.
    await sendMessage(page, 'What is the minimum password length?');
    await waitForIdle(page, 180_000);
    const a3 = lastAssistant(page);
    await expect(a3).toContainText('14');
    await expect(a3).not.toContainText('APPROVED');

    expect(errors.filter((e) => !/favicon|Download the React DevTools/.test(e))).toEqual([]);
  });
});
