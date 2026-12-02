import type { Page, Route } from '@playwright/test';
import { BASE_SETTINGS, expect, seed, test } from './fixtures';

// Code mode, Android (Kotlin + Compose) engine. /api/code, /api/sandbox/* and
// the device host are mocked (no E2B, no model): checks the engine picker,
// the live activity row, the device live view, Interact (tap mapping, keys),
// the APK download, and that a turn stopped at the time budget continues.

const BUILDER = 'sbxandroidbuilder01';
const DEVICE = 'sbxandroiddevice001';
const TOKEN = 'tok_' + 'x'.repeat(40);
const HOST = `https://8090-${DEVICE}.e2b.app`;
const STREAM = `${HOST}/${'v'.repeat(32)}/stream.mjpg`;
const INPUT = `${HOST}/${'c'.repeat(32)}/input`;
const APK = `https://49983-${BUILDER}.e2b.app/files?path=%2Fhome%2Fuser%2Fapp%2Fapp-debug.apk&signature=abc&signature_expiration=9999999999`;
// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function emptyCodeState() {
  const t = Date.now();
  return {
    state: {
      conversations: {
        'code-1': { id: 'code-1', title: 'New project', createdAt: t, updatedAt: t, titleSource: 'user', kind: 'code', messages: [], project: { files: {}, version: 0 } },
      },
      activeId: 'code-1',
      settings: { ...BASE_SETTINGS, appMode: 'code', reasoningEffort: 'low' },
    },
    version: 1,
  };
}

const ndjson = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';

async function mockApis(page: Page, responses: unknown[][]) {
  const code: Record<string, unknown>[] = [];
  const inputs: unknown[] = [];
  await page.route('**/api/code', async (route: Route) => {
    code.push(route.request().postDataJSON());
    const events = responses.shift() ?? [{ t: 'error', message: 'no more canned responses' }];
    // Hold the first response briefly so the live activity row can be seen.
    if (code.length === 1) await new Promise((r) => setTimeout(r, 600));
    await route.fulfill({ status: 200, contentType: 'application/x-ndjson; charset=utf-8', body: ndjson(events) });
  });
  await page.route('**/api/sandbox/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ready', expiresAt: Date.now() + 600_000 }) }),
  );
  await page.route(`${HOST}/**`, async (route) => {
    if (route.request().method() === 'POST') {
      inputs.push(route.request().postDataJSON());
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } });
    }
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' } });
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  return { code, inputs };
}

const FIRST = [
  { t: 'sandbox', id: BUILDER, kind: 'android', status: 'ready', token: TOKEN },
  { t: 'file', path: 'app/src/main/java/com/dllm/app/MainActivity.kt', content: 'package com.dllm.app\n' },
  { t: 'step', step: 1 },
  { t: 'text', v: 'Building a tip calculator.' },
  { t: 'tool_start', id: 'g1', name: 'gradle_build', args: '{}' },
  { t: 'log', stream: 'stdout', v: '$ gradle assembleDebug\nBUILD SUCCESSFUL\n' },
  { t: 'artifact', kind: 'apk', url: APK, name: 'app-debug.apk', bytes: 8_000_000, expiresAt: Date.now() + 3_600_000 },
  { t: 'tool_end', id: 'g1', ok: true, result: 'BUILD SUCCESSFUL (12s).' },
  { t: 'tool_start', id: 'r1', name: 'run_app', args: '{}' },
  { t: 'sandbox', id: DEVICE, kind: 'device', status: 'ready', token: TOKEN, streamUrl: STREAM, inputUrl: INPUT },
  { t: 'tool_end', id: 'r1', ok: true, result: 'App launched' },
  { t: 'finish', reason: 'continue' },
];

const SECOND = [
  { t: 'sandbox', id: BUILDER, kind: 'android', status: 'ready', token: TOKEN },
  { t: 'step', step: 1 },
  { t: 'text', v: 'Verified the split slider on the device.' },
  { t: 'finish', reason: 'stop' },
];

test.describe('code mode: Android engine', () => {
  test('pick the engine, live device view, interact, APK download, auto-continue', async ({ page }) => {
    const m = await mockApis(page, [FIRST, SECOND]);
    await seed(page, emptyCodeState());
    await page.goto('/');

    await page.getByTestId('runtime-menu').click();
    await page.getByTestId('engine-android').click();
    await expect(page.getByTestId('runtime-menu')).toContainText('Android (Kotlin + Compose)');
    await expect(page.getByTestId('android-preview')).toBeVisible();
    await expect(page.getByText('Your Android app will appear here')).toBeVisible();
    await expect(page.getByTestId('code-suggestions')).toContainText('Tip calculator');

    const input = page.locator('#code-agent-input');
    await input.fill('Tip calculator with a split slider');
    await input.press('Enter');
    // Live activity while the request is in flight.
    await expect(page.getByTestId('run-activity')).toBeVisible();
    await expect(page.getByTestId('run-activity')).toContainText(/Starting the Android build machine|Thinking/);

    // Device live view.
    const img = page.getByTestId('android-stream');
    await expect(img).toHaveAttribute('src', STREAM);
    await expect(page.getByTestId('android-status')).toHaveAttribute('data-status', 'ready');

    // The turn stopped at the time budget: a follow-up was sent automatically.
    await expect.poll(() => m.code.length).toBe(2);
    expect(m.code[0]).toMatchObject({ engine: 'android', conversationId: 'code-1' });
    expect(m.code[1]).toMatchObject({ engine: 'android', sandboxes: { android: { id: BUILDER }, device: { id: DEVICE } } });
    const msgs = m.code[1].messages as { role: string; content: string }[];
    expect(msgs[msgs.length - 1]).toEqual({ role: 'user', content: 'Continue where you left off.' });
    await expect(page.getByText('Verified the split slider on the device.')).toBeVisible();
    await expect(page.getByTestId('run-activity')).toHaveCount(0);

    // Interact: a click maps to device pixels; Back sends a key.
    await page.getByTestId('android-interact').click();
    const screen = page.getByTestId('android-screen');
    await expect(screen).toHaveAttribute('data-interactive', 'true');
    const box = (await screen.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 4);
    await expect.poll(() => m.inputs.length).toBeGreaterThan(0);
    const tap = m.inputs[0] as { type: string; x: number; y: number };
    expect(tap.type).toBe('tap');
    expect(Math.abs(tap.x - 360)).toBeLessThanOrEqual(4);
    expect(Math.abs(tap.y - 320)).toBeLessThanOrEqual(6);
    await page.getByRole('button', { name: 'Back' }).click();
    await expect.poll(() => m.inputs.some((i) => (i as { key?: string }).key === 'BACK')).toBe(true);

    // APK download uses the signed link.
    await page.getByRole('button', { name: 'Download' }).click();
    const popup = page.waitForEvent('popup');
    await page.getByTestId('download-apk').click();
    expect((await popup).url()).toBe(APK);
  });
});
