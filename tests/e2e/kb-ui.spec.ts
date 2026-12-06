import { buildState, expect, installKbFakes, lastAssistant, openApp, openComposerMenu, readStore, sendMessage, test, waitForIdle } from './fixtures';
import type { Page } from '@playwright/test';

// KB UI with in-page stand-ins for the workers and the agent (installKbFakes):
// library, upload progress, scope chips, trace, citation chips, viewer,
// approvals and persistence. tests/e2e/kb-agent.spec.ts covers the real
// workers and the agent over stubbed /api/kb/* routes.

// No /api/title calls (there is no model key in CI).
const NO_TITLES = buildState({ settings: { aiTitles: false } as never });

const SHOTS = process.env.KB_SHOTS_DIR;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const NOTES = [
  '# Office handbook',
  '',
  'Welcome to the team. This handbook covers the basics.',
  '',
  '## Parking',
  '',
  'Visitors park in the north lot. The parking fee is 12 EUR per day for visitors.',
  '',
  '## Lunch',
  '',
  'Lunch is served from noon until 2 pm in the canteen on the ground floor.',
].join('\n');
const QUOTE = 'The parking fee is 12 EUR per day for visitors.';
const ANSWER = 'Visitors pay **12 EUR per day** for parking [c1].';

async function openLibrary(page: Page) {
  await openComposerMenu(page);
  await page.getByTestId('composer-kb-trigger').click();
  await expect(page.getByTestId('kb-menu')).toBeVisible();
  await page.getByTestId('kb-open-library').click();
  await expect(page.getByTestId('kb-library')).toBeVisible();
}

async function createCollectionWithNotes(page: Page, name = 'Handbook') {
  await openLibrary(page);
  await page.getByLabel('New collection name').fill(name);
  await page.getByTestId('kb-create-collection').click();
  const card = page.getByTestId('kb-collection').filter({ hasText: name });
  await expect(card).toBeVisible();
  await card.getByTestId('kb-file-input').setInputFiles({ name: 'handbook.md', mimeType: 'text/markdown', buffer: Buffer.from(NOTES) });
  const doc = card.getByTestId('kb-doc').filter({ hasText: 'handbook.md' });
  await expect(doc).toBeVisible();
  await expect(doc.getByTestId('kb-doc-status')).toHaveAttribute('data-status', 'ready');
  return card;
}

test.describe('knowledge base UI', () => {
  test('library → scope → cited answer → viewer highlight', async ({ page }) => {
    await installKbFakes(page, { quote: QUOTE, answer: ANSWER });
    await openApp(page, NO_TITLES);
    const card = await createCollectionWithNotes(page);
    await expect(card).toContainText('Snippets');
    await shot(page, 'kb-library');

    // Egress mode is a per-collection radio group with an explanation.
    await card.getByRole('radio', { name: 'Local only' }).click();
    await expect(card.getByRole('radio', { name: 'Local only' })).toHaveAttribute('aria-checked', 'true');
    await expect(card).toContainText('Nothing leaves this device');
    await card.getByRole('radio', { name: 'Snippets' }).click();

    await card.getByTestId('kb-use-in-chat').click();
    await expect(card.getByTestId('kb-use-in-chat')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('kb-library')).toBeHidden();

    // Scope chip and profile switch in the composer.
    await expect(page.getByTestId('kb-scope-chip')).toHaveText(/Handbook/);
    await page.getByTestId('kb-profile').getByRole('radio', { name: 'Deep' }).click();
    await expect(page.getByTestId('kb-profile').getByRole('radio', { name: 'Deep' })).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('kb-profile').getByRole('radio', { name: 'Lookup' }).click();
    await shot(page, 'kb-scope-chips');

    await sendMessage(page, 'How much do visitors pay for parking?');
    await waitForIdle(page);
    const msg = lastAssistant(page);
    await expect(msg.getByTestId('kb-trace-summary')).toContainText(/Explored 1 doc in \d+(ms|s)/);
    await expect(msg.getByTestId('kb-answer')).toContainText('Visitors pay 12 EUR per day for parking');
    const chip = msg.getByTestId('kb-citation-chip');
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveAccessibleName('Source 1: handbook.md, line 1');
    await expect(msg.getByTestId('kb-egress')).toContainText('Sent to Mercury: 1 snippet');
    await expect(msg.getByTestId('kb-footnotes')).toContainText('handbook.md');

    // Trace: collapsed after the answer, expands to decisions, code and calls.
    await msg.getByTestId('kb-trace-summary').click();
    await expect(msg.getByTestId('kb-decision')).toContainText('Decided: search the documents (0.82)');
    await expect(msg.getByTestId('kb-primitive')).toContainText('Searched text for');
    await msg.getByTestId('kb-span').click();
    await msg.getByTestId('kb-cell').getByRole('button').click();
    await expect(msg.getByTestId('kb-cell')).toContainText('kb.grep');
    await shot(page, 'kb-answer-trace');

    // Hover shows the quote; click opens the viewer with the span highlighted.
    await chip.hover();
    const card2 = page.getByTestId('kb-citation-card');
    await expect(card2).toBeVisible();
    await expect(card2.locator('mark')).toHaveText(QUOTE);
    await expect(card2).toContainText('Supported');
    await expect(card2).toContainText('Exact quote');
    await shot(page, 'kb-citation-hover');
    await chip.click();
    const viewer = page.getByTestId('kb-viewer');
    await expect(viewer).toBeVisible();
    await expect(viewer.getByTestId('kb-viewer-title')).toHaveText('handbook.md');
    await expect(viewer.getByTestId('kb-viewer-highlight')).toHaveText(QUOTE);
    // CSS Custom Highlight API in Chromium: the registered range covers exactly the quote.
    const highlighted = await page.evaluate(() => {
      const h = (CSS as unknown as { highlights?: Map<string, Iterable<Range>> }).highlights?.get('kb-cite');
      return h ? [...h].map((r) => r.toString()).join('') : null;
    });
    expect(highlighted).toBe(QUOTE);
    await expect(chip).toHaveAttribute('aria-current', 'true');
    await shot(page, 'kb-viewer');
    await viewer.getByRole('button', { name: 'Close document viewer' }).click();
    await expect(viewer).toBeHidden();

    // Keyboard: the chip is a tab stop that opens the viewer with Enter.
    await chip.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('kb-viewer')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('kb-viewer')).toBeHidden();
    await expect(chip).toBeFocused();

    // Evidence ledger and run inspector.
    await msg.getByTestId('kb-open-ledger').click();
    await expect(page.getByTestId('kb-ledger')).toContainText(QUOTE);
    await shot(page, 'kb-ledger');
    await page.keyboard.press('Escape');
    await msg.getByTestId('kb-open-inspector').click();
    const insp = page.getByTestId('kb-inspector');
    await expect(insp).toContainText('Decided: search the documents');
    await insp.getByRole('radio', { name: 'Calls' }).click();
    await expect(insp.getByRole('listitem')).toHaveCount(1);
    await shot(page, 'kb-inspector');
    await page.keyboard.press('Escape');
    await msg.getByTestId('kb-budget-meter').click();
    await expect(page.getByTestId('kb-budget-popover')).toContainText('1 / 10');
    await page.keyboard.press('Escape');

    // The run view is persisted (capped) with the message and the chat keeps its scope.
    const store = await readStore(page);
    const conv = store!.state.conversations[store!.state.activeId!] as unknown as {
      kb?: { collectionIds: string[] };
      messages: { kb?: { citations: unknown[]; state: string } }[];
    };
    expect(conv.kb?.collectionIds).toHaveLength(1);
    expect(conv.messages[1].kb?.citations).toHaveLength(1);
    expect(conv.messages[1].kb?.state).toBe('done');

    await page.reload();
    await expect(lastAssistant(page).getByTestId('kb-citation-chip')).toHaveCount(1);
    await expect(lastAssistant(page).getByTestId('kb-trace-summary')).toContainText('Explored 1 doc');
  });

  test('deep-scan approval resolves the agent', async ({ page }) => {
    await installKbFakes(page, { quote: QUOTE, answer: ANSWER, approval: true });
    await openApp(page, NO_TITLES);
    const card = await createCollectionWithNotes(page);
    await card.getByTestId('kb-use-in-chat').click();
    await page.keyboard.press('Escape');
    await sendMessage(page, 'Parking fee?');
    const approval = lastAssistant(page).getByTestId('kb-approval');
    await expect(approval).toBeVisible();
    await expect(approval).toContainText('Read the whole document?');
    await expect(approval).toContainText('about 2,400 characters sent');
    await shot(page, 'kb-approval');
    await approval.getByRole('button', { name: 'Run deep scan' }).click();
    await waitForIdle(page);
    await expect(approval).toBeHidden();
    await expect(lastAssistant(page).getByTestId('kb-citation-chip')).toHaveCount(1);
  });

  test('removing the scope chip sends the next message to normal chat', async ({ page }) => {
    await installKbFakes(page, { quote: QUOTE, answer: ANSWER });
    await openApp(page, NO_TITLES);
    const card = await createCollectionWithNotes(page);
    await card.getByTestId('kb-use-in-chat').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('kb-scope-chip')).toBeVisible();
    await page.getByRole('button', { name: 'Stop using Handbook in this chat' }).click();
    await expect(page.getByTestId('kb-scope')).toHaveCount(0);
    // The + menu reflects the (empty) scope.
    await openComposerMenu(page);
    await page.getByTestId('composer-kb-trigger').click();
    await expect(page.getByTestId('kb-menu-collection')).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('kb-menu-collection').click();
    await expect(page.getByTestId('kb-menu-collection')).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('kb-scope-chip')).toBeVisible();
  });

  test('mobile: library, cited answer and viewer as a bottom sheet @responsive', async ({ page, allowConsole }) => {
    // Chromium's touch emulation logs this when the sheet's drag handling sees the tap.
    allowConsole(/Unable to preventDefault inside passive event listener/);
    await installKbFakes(page, { quote: QUOTE, answer: ANSWER });
    await openApp(page, NO_TITLES);
    const card = await createCollectionWithNotes(page);
    await shot(page, 'kb-mobile-library');
    await card.getByTestId('kb-use-in-chat').click();
    await page.keyboard.press('Escape');
    await sendMessage(page, 'How much do visitors pay for parking?');
    await waitForIdle(page);
    await shot(page, 'kb-mobile-answer');
    // A tap opens the viewer only; no hover card is left open behind it.
    const chip = lastAssistant(page).getByTestId('kb-citation-chip');
    const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
    if (coarse) await chip.tap();
    else await chip.click();
    const viewer = page.getByTestId('kb-viewer');
    await expect(viewer).toBeVisible();
    await expect(viewer.getByTestId('kb-viewer-highlight')).toHaveText(QUOTE);
    await page.waitForTimeout(400);
    // Desktop keeps the hover card (the pointer is still over the chip).
    if (coarse) await expect(page.getByTestId('kb-citation-card')).toHaveCount(0);
    const box = await viewer.boundingBox();
    const vp = page.viewportSize()!;
    if (vp.width < 768) {
      // Bottom sheet spanning the width.
      expect(box!.width).toBeGreaterThan(vp.width - 2);
      expect(box!.y).toBeGreaterThan(vp.height * 0.1);
    } else {
      // Desktop: a right-hand panel next to the chat.
      expect(box!.x + box!.width).toBeGreaterThan(vp.width - 2);
      expect(box!.height).toBeGreaterThan(vp.height - 2);
    }
    await shot(page, 'kb-mobile-viewer');
    // No horizontal scroll on the page.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
