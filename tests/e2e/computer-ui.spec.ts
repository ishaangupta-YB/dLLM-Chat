import type { Page, Route } from '@playwright/test';
import {
  buildState,
  chatRequests,
  expect,
  installStreamStub,
  lastAssistant,
  openApp,
  queueChat,
  readStore,
  sendMessage,
  test,
  textReply,
  waitForIdle,
  type StubStep,
} from './fixtures';

// Computer UI (workstream 2C): Computer pill, live card, side panel with take
// over, approval cards, agent runs and the Live badge. /api/chat is a scripted
// NDJSON stream (fixtures' fetch stub, or page.route for one-shot bodies) and
// every /api/sandbox/* route is mocked, so nothing here costs money.
// CAPTURE_SHOTS=1 also writes report screenshots to reports/v3/screenshots/.

const SBX = 'sbxlive0001aa';
const TOKEN = `tok_${'a'.repeat(28)}`;
const SHOTS = !!process.env.CAPTURE_SHOTS;

type Ev = StubStep['event'] | Record<string, unknown>;
const step = (event: Ev, delay = 0): StubStep => ({ delay, event: event as StubStep['event'] });

function approvalToken(expOffsetMs: number) {
  const body = Buffer.from(JSON.stringify({ v: 1, tool: 'browser_click', exp: Date.now() + expOffsetMs, nonce: 'n' })).toString('base64url');
  return `${body}.c2lnbmF0dXJl`;
}

const seedState = (settings: Record<string, unknown> = {}) =>
  buildState({
    settings: {
      ...({
        tools: { enabled: false, webSearch: true, utilities: true, mcp: {}, customMcp: [], ...(settings.tools as object) },
        aiTitles: false,
        agentPreset: 'general',
        ...settings,
      } as Record<string, unknown>),
    } as never,
  });

const MOCK_DESKTOP = (label: string) => `<!doctype html><html><body style="margin:0;height:100vh;font:15px system-ui;background:#0f172a;color:#e2e8f0">
<div style="height:40px;display:flex;align-items:center;gap:8px;padding:0 14px;background:#1e293b">
<span style="width:10px;height:10px;border-radius:50%;background:#f87171"></span><span style="width:10px;height:10px;border-radius:50%;background:#fbbf24"></span><span style="width:10px;height:10px;border-radius:50%;background:#34d399"></span>
<div style="margin-left:16px;flex:1;background:#0f172a;border-radius:6px;padding:5px 12px;color:#94a3b8">https://www.booking.com/flights/LHR-JFK</div></div>
<div style="padding:40px 56px"><h1 style="margin:0 0 6px;font-size:34px">London (LHR) to New York (JFK)</h1><p style="color:#94a3b8;margin:0 0 28px">Fri 11 Dec · 1 adult · Economy · ${label}</p>
${[['British Airways', '07:55', '£362'], ['Virgin Atlantic', '11:20', '£378'], ['American Airlines', '16:05', '£391']]
  .map(
    ([a, t, p]) =>
      `<div style="display:flex;justify-content:space-between;align-items:center;background:#1e293b;border-radius:12px;padding:22px 26px;margin-bottom:14px"><div><b style="font-size:20px">${a}</b><div style="color:#94a3b8">Departs ${t} · nonstop · 8h 05m</div></div><b style="font-size:26px;color:#7dd3fc">${p}</b></div>`,
  )
  .join('')}
</div></body></html>`;

interface SandboxCall {
  route: string;
  body: Record<string, unknown> | null;
  headers: Record<string, string>;
}

async function mockSandbox(
  page: Page,
  status: Record<string, unknown> = { enabled: true, computerUse: true, running: 0, maxRunning: 6 },
  heartbeat: Record<string, unknown> = { status: 'ready', expiresAt: Date.now() + 300_000 },
) {
  const calls: SandboxCall[] = [];
  await page.route('**/api/sandbox/*', async (route: Route) => {
    const req = route.request();
    const name = new URL(req.url()).pathname.split('/').pop() ?? '';
    let body: Record<string, unknown> | null = null;
    try {
      body = JSON.parse(req.postData() ?? 'null');
    } catch {
      body = null;
    }
    calls.push({ route: name, body, headers: req.headers() });
    const json = (v: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(v) });
    switch (name) {
      case 'status':
        return json(status);
      case 'heartbeat':
        return json(heartbeat);
      case 'connect':
        return json({
          sandbox: { id: SBX, kind: 'desktop', token: TOKEN, status: 'ready', startedAt: Date.now(), streamUrl: '/__mock-vnc/interactive' },
        });
      default:
        return json({ ok: true });
    }
  });
  await page.route('**/__mock-vnc/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: MOCK_DESKTOP(route.request().url().includes('interactive') ? 'interactive' : 'view only'),
    }),
  );
  return calls;
}

/** A browser run: sandbox starts, the browser subagent takes two steps. */
const liveSteps = (): StubStep[] => [
  step({ t: 'step', step: 1 }),
  step(
    { t: 'tool_start', id: 'b1', name: 'browse', label: 'Using the browser', args: JSON.stringify({ task: 'Find flights', start_url: 'https://www.google.com/travel/flights' }) },
    50,
  ),
  step({ t: 'sandbox', id: SBX, kind: 'desktop', status: 'starting', token: TOKEN }, 50),
  step({ t: 'agent', id: 'ag1', name: 'browser', status: 'start', task: 'Find 3 flights LHR to NYC next Friday under £400' }),
  step({ t: 'sandbox', id: SBX, kind: 'desktop', status: 'ready', streamUrl: '/__mock-vnc/view?view_only=true' }, 150),
  step({ t: 'tool_start', id: 's1', name: 'browser_goto', label: 'Opening a page', args: JSON.stringify({ url: 'https://www.booking.com/flights' }) }, 250),
  step({ t: 'tool_end', id: 's1', ok: true, result: '{"ok":true,"url":"https://www.booking.com/flights","title":"Flights"}' }, 200),
  step({ t: 'tool_start', id: 's2', name: 'browser_click', label: 'Clicking "Search"', args: JSON.stringify({ ref: 'e12' }) }, 250),
  step({ t: 'tool_end', id: 's2', ok: true, result: '{"ok":true,"url":"https://www.booking.com/flights/LHR-JFK"}' }, 200),
];

const finishSteps = (summary = 'Found 3 nonstop flights under £400: BA £362, Virgin £378, AA £391.'): StubStep[] => [
  step({ t: 'agent', id: 'ag1', name: 'browser', status: 'end', summary }, 100),
  step({ t: 'tool_end', id: 'b1', ok: true, result: summary }),
  step({ t: 'step', step: 2 }),
  step({ t: 'text', v: 'Here are three nonstop options under £400.' }, 50),
  step({ t: 'finish', reason: 'stop' }),
];

async function shot(page: Page, name: string, locator?: ReturnType<Page['locator']>) {
  if (!SHOTS) return;
  await page.waitForTimeout(700); // let sheet / popover enter animations settle
  const path = `reports/v3/screenshots/${name}.png`;
  if (locator) await locator.screenshot({ path });
  else await page.screenshot({ path });
}

async function startApp(
  page: Page,
  settings: Record<string, unknown> = {},
  status?: Record<string, unknown>,
  heartbeat?: Record<string, unknown>,
) {
  await installStreamStub(page);
  const calls = await mockSandbox(page, status, heartbeat);
  await openApp(page, seedState(settings));
  return calls;
}

test.describe('Computer pill', () => {
  test('shows a dot until opened once, and toggles Browser', async ({ page }) => {
    const calls = await startApp(page);
    const pill = page.getByTestId('computer-pill');
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('Computer');
    await expect(page.getByTestId('computer-pill-dot')).toBeVisible();
    await shot(page, 'composer-pill', page.locator('[data-slot=input-group]').first());
    // The status is fetched lazily, only when the menu opens.
    expect(calls.filter((c) => c.route === 'status')).toHaveLength(0);

    await pill.click();
    const menu = page.getByTestId('computer-menu');
    await expect(menu).toBeVisible();
    await expect(page.getByTestId('computer-pill-dot')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('dllm-chat:seen-computer'))).toBe('1');
    await expect.poll(() => calls.filter((c) => c.route === 'status').length).toBe(1);
    expect(calls[0].headers['x-dllm-owner']).toMatch(/^[A-Za-z0-9_-]{32}$/);

    await menu.getByRole('switch', { name: 'Browser' }).click();
    await expect(menu.getByRole('switch', { name: 'Browser' })).toBeChecked();
    await expect(pill).toHaveAttribute('data-active', 'true');
    await expect.poll(async () => (await readStore(page))?.state.settings.tools).toMatchObject({ browser: true });
    await shot(page, 'computer-menu', menu);

    await menu.getByRole('switch', { name: 'Browser' }).press('Space');
    await expect(menu.getByRole('switch', { name: 'Browser' })).not.toBeChecked();

    await page.keyboard.press('Escape');
    await page.reload();
    await expect(page.getByTestId('computer-pill')).toBeVisible();
    await expect(page.getByTestId('computer-pill-dot')).toHaveCount(0);
  });

  test('Desktop needs an Anthropic key when the server has no vision model', async ({ page }) => {
    await startApp(page, {}, { enabled: true, computerUse: false, running: 0, maxRunning: 6 });
    await page.getByTestId('computer-pill').click();
    const desktop = page.getByTestId('computer-item-desktop');
    await expect(desktop).toHaveAttribute('data-available', 'false');
    await expect(desktop).toContainText('Needs an Anthropic key');
    await expect(desktop.getByRole('switch', { name: 'Desktop' })).toBeDisabled();
    await expect(page.getByTestId('computer-item-browser')).toHaveAttribute('data-available', 'true');
    await shot(page, 'computer-menu-needs-key', page.getByTestId('computer-menu'));

    await desktop.getByRole('button', { name: /Open Settings/ }).click();
    const dialog = page.getByTestId('settings-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('sandbox-keys')).toBeVisible();
    await dialog.getByLabel('Anthropic API key (optional)').fill('sk-ant-test-1234567890');
    await expect(dialog.getByText('saved · …7890')).toBeVisible();
    await page.keyboard.press('Escape');

    // With a key, Desktop becomes available.
    await page.getByTestId('computer-pill').click();
    await expect(page.getByTestId('computer-item-desktop')).toHaveAttribute('data-available', 'true');
  });

  test('explains when an access code is required', async ({ page }) => {
    await startApp(page, {}, { enabled: false, reason: 'access_required', computerUse: false, running: 0, maxRunning: 6 });
    await page.getByTestId('computer-pill').click();
    const browser = page.getByTestId('computer-item-browser');
    await expect(browser).toContainText('Needs the site access code or your own E2B key');
    await expect(browser.getByRole('switch', { name: 'Browser' })).toBeDisabled();
    await expect(browser.getByRole('button', { name: /Open Settings/ })).toBeVisible();
  });
});

test.describe('Sandbox keys in settings', () => {
  test('are stored in the keys store and sent as sandbox headers', async ({ page }) => {
    await startApp(page, { tools: { desktop: true } });
    await page.getByTestId('computer-pill').click();
    await page.getByTestId('computer-menu').getByRole('button', { name: 'Settings' }).click();
    const dialog = page.getByTestId('settings-dialog');
    await expect(dialog.getByTestId('sandbox-keys')).toBeVisible();
    await expect(dialog.getByTestId('sandbox-keys')).toContainText('billed to you');
    await dialog.getByLabel('Sandbox access code (optional)').fill('letmein-2026');
    await dialog.getByLabel('E2B API key (optional)').fill('e2b_test_key_abcd');
    await dialog.getByLabel('Anthropic API key (optional)').fill('sk-ant-test-wxyz');
    await expect(dialog.getByText('saved · …abcd')).toBeVisible();
    await shot(page, 'settings-sandbox-keys', dialog);
    await page.keyboard.press('Escape');

    const keys = await page.evaluate(() => JSON.parse(localStorage.getItem('dllm-chat:keys') ?? '{}'));
    expect(keys.state.keys).toMatchObject({ sandboxAccess: 'letmein-2026', e2b: 'e2b_test_key_abcd', anthropic: 'sk-ant-test-wxyz' });
    // Never part of the chat store (exports).
    expect(JSON.stringify(await readStore(page))).not.toContain('e2b_test_key_abcd');

    // One-shot NDJSON through page.route (the stub queue is empty).
    let headers: Record<string, string> = {};
    let body: Record<string, unknown> = {};
    await page.route('**/api/chat', async (route) => {
      headers = route.request().headers();
      body = JSON.parse(route.request().postData() ?? '{}');
      await route.fulfill({
        status: 200,
        contentType: 'application/x-ndjson',
        body: ['{"t":"text","v":"ok"}', '{"t":"finish","reason":"stop"}', ''].join('\n'),
      });
    });
    await sendMessage(page, 'hello');
    await waitForIdle(page);
    expect(headers['x-dllm-owner']).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(headers['x-dllm-access']).toBe('letmein-2026');
    expect(headers['x-dllm-e2b-key']).toBe('e2b_test_key_abcd');
    expect(body.conversationId).toEqual(expect.any(String));
    expect(body.tools).toMatchObject({ desktop: true, keys: { anthropic: 'sk-ant-test-wxyz' } });
    expect(body.sandboxes).toBeUndefined();
  });
});

test.describe('Live session', () => {
  test('live card, Live badge, side panel and the next request reusing the desktop', async ({ page }) => {
    const calls = await startApp(page, { tools: { browser: true } });
    await queueChat(page, { steps: [...liveSteps(), ...finishSteps()] });
    await sendMessage(page, 'Find 3 flights LHR to NYC next Friday under £400');

    const card = lastAssistant(page).getByTestId('live-card');
    await expect(card).toHaveAttribute('data-state', 'live');
    await expect(card.getByTestId('live-status')).toHaveText('Browsing booking.com · step 2');
    const thumb = card.getByTestId('live-thumbnail');
    await expect(thumb).toHaveAttribute('src', /\/__mock-vnc\/view\?view_only=true$/);
    await expect(thumb).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
    await expect(thumb).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(await thumb.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
    await expect.poll(async () => Number(await card.getAttribute('data-pulses'))).toBeGreaterThan(0);

    const badge = page.getByTestId('live-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toContainText(/Live\s*0:\d\d/);
    await expect(badge).toContainText(/\$0\.00|<\$0\.01/);

    await waitForIdle(page);
    const run = lastAssistant(page).getByTestId('agent-run');
    await expect(run).toHaveAttribute('data-status', 'done');
    await expect(run).toContainText('Found 3 nonstop flights');
    await shot(page, 'live-card-message', lastAssistant(page));
    await shot(page, 'live-session-full');

    const reqs = (await chatRequests(page)) as Record<string, unknown>[];
    expect(reqs[0].conversationId).toEqual(expect.any(String));
    expect(reqs[0].tools).toMatchObject({ browser: true });
    expect(reqs[0].sandboxes).toBeUndefined();
    // The heartbeat keeps the desktop alive while the tab is visible.
    await expect.poll(() => calls.filter((c) => c.route === 'heartbeat').length).toBeGreaterThan(0);
    expect(calls.find((c) => c.route === 'heartbeat')?.body).toEqual({ sandboxId: SBX, token: TOKEN });

    // Expand opens the side panel; Escape closes it and returns focus.
    const expand = card.getByRole('button', { name: 'Expand', exact: true });
    await expand.click();
    const panel = page.getByTestId('computer-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('panel-stream')).toHaveAttribute('src', /view_only=true/);
    await shot(page, 'side-panel');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(expand).toBeFocused();

    // Clicking the Live badge focuses the session.
    await badge.click();
    await expect(page.getByTestId('computer-panel')).toBeVisible();
    await page.keyboard.press('Escape');

    // Follow-up turn reuses this conversation's desktop.
    await queueChat(page, textReply('Booked nothing yet, just looked.'));
    await sendMessage(page, 'Which one is fastest?');
    await waitForIdle(page);
    const reqs2 = (await chatRequests(page)) as Record<string, unknown>[];
    expect(reqs2[1].sandboxes).toEqual({ desktop: { id: SBX, token: TOKEN } });
    expect(reqs2[1].conversationId).toBe(reqs[0].conversationId);
  });

  test('Stop kills the sandbox and shows the ended state', async ({ page }) => {
    const calls = await startApp(page, { tools: { browser: true } });
    await queueChat(page, { steps: liveSteps(), hang: true });
    await sendMessage(page, 'Browse booking.com');
    const card = lastAssistant(page).getByTestId('live-card');
    await expect(card.getByTestId('live-status')).toHaveText('Browsing booking.com · step 2');
    await card.getByRole('button', { name: 'Stop' }).click();
    await expect.poll(() => calls.find((c) => c.route === 'kill')?.body).toEqual({ sandboxId: SBX, token: TOKEN });
    await expect(card).toHaveAttribute('data-state', 'ended');
    await expect(card).toContainText('Session ended after 2 steps');
    await expect(page.getByTestId('live-badge')).toHaveCount(0);
    await waitForIdle(page);
    await shot(page, 'live-card-ended', card);
  });

  test('a heartbeat that reports the sandbox killed ends the session with a toast', async ({ page }) => {
    await startApp(page, { tools: { browser: true } }, undefined, { status: 'killed', message: 'Hit the 20 minute limit.' });
    await queueChat(page, { steps: [...liveSteps(), ...finishSteps()] });
    await sendMessage(page, 'Browse');
    const card = lastAssistant(page).getByTestId('live-card');
    await expect(card).toHaveAttribute('data-state', 'ended');
    await expect(page.getByText('Hit the 20 minute limit.')).toBeVisible();
    await expect(page.getByTestId('live-badge')).toHaveCount(0);
  });

  test('take over and hand back', async ({ page }) => {
    const calls = await startApp(page, { tools: { browser: true } });
    await queueChat(page, { steps: liveSteps(), hang: true });
    await sendMessage(page, 'Browse booking.com');
    const card = lastAssistant(page).getByTestId('live-card');
    await expect(card.getByTestId('live-status')).toHaveText('Browsing booking.com · step 2');

    await card.getByRole('button', { name: 'Take over' }).click();
    await expect.poll(() => calls.find((c) => c.route === 'connect')?.body).toEqual({ sandboxId: SBX, token: TOKEN, interactive: true });
    const panel = page.getByTestId('computer-panel');
    await expect(panel.getByTestId('in-control')).toContainText("You're in control");
    const frame = panel.getByTestId('panel-stream-interactive');
    await expect(frame).toHaveAttribute('src', /\/__mock-vnc\/interactive$/);
    expect(await frame.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('auto');
    await expect(frame).toBeFocused();
    // The agent's request was stopped (the modal panel hides the composer from the a11y tree).
    await expect(lastAssistant(page)).toContainText('Stopped');
    await shot(page, 'take-over');

    await queueChat(page, textReply('Continuing from where you left off.'));
    await panel.getByRole('button', { name: 'Hand back' }).click();
    await expect(panel.getByTestId('panel-stream')).toBeVisible();
    await expect(page.locator('.is-user').last()).toHaveText(/Continue/);
    await panel.getByRole('button', { name: 'Close' }).click();
    await waitForIdle(page);
    const reqs = (await chatRequests(page)) as { messages: { role: string; content: string }[]; sandboxes?: unknown }[];
    expect(reqs).toHaveLength(2);
    expect(reqs[1].messages.at(-1)).toEqual({ role: 'user', content: 'Continue' });
    expect(reqs[1].sandboxes).toEqual({ desktop: { id: SBX, token: TOKEN } });
  });

  test('no pulse under prefers-reduced-motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await startApp(page, { tools: { browser: true } });
    await queueChat(page, { steps: [...liveSteps(), ...finishSteps()] });
    await sendMessage(page, 'Browse');
    const card = lastAssistant(page).getByTestId('live-card');
    await expect(card.getByTestId('live-status')).toHaveText('Browsing booking.com · step 2');
    await waitForIdle(page);
    await expect(card).toHaveAttribute('data-pulses', '0');
  });

  test('a step-limit summary offers Continue', async ({ page }) => {
    await startApp(page, { tools: { browser: true } });
    await queueChat(page, { steps: [...liveSteps(), ...finishSteps('[step-limit] Paused at step 25 on the results page.')] });
    await sendMessage(page, 'Browse a lot');
    await waitForIdle(page);
    const run = lastAssistant(page).getByTestId('agent-run');
    await expect(run).toContainText('Paused');
    await expect(run).not.toContainText('[step-limit]');
    await shot(page, 'agent-run-step-limit', run);
    await queueChat(page, textReply('Picking up again.'));
    await run.getByRole('button', { name: 'Continue' }).click();
    await waitForIdle(page);
    const reqs = (await chatRequests(page)) as { messages: { content: string }[] }[];
    expect(reqs[1].messages.at(-1)?.content).toBe('Continue');
  });
});

test.describe('Approvals', () => {
  async function approvalRun(page: Page, token: string) {
    const screenshot = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 480;
      c.height = 300;
      const g = c.getContext('2d')!;
      g.fillStyle = '#f8fafc';
      g.fillRect(0, 0, 480, 300);
      g.fillStyle = '#0f172a';
      g.font = 'bold 22px system-ui';
      g.fillText('Review your booking', 28, 52);
      g.font = '16px system-ui';
      g.fillStyle = '#475569';
      g.fillText('BA 117 · LHR → JFK · Fri 11 Dec · £362', 28, 88);
      g.fillStyle = '#2563eb';
      g.fillRect(28, 220, 200, 48);
      g.fillStyle = '#fff';
      g.font = 'bold 17px system-ui';
      g.fillText('Confirm booking', 54, 250);
      return c.toDataURL('image/jpeg', 0.8);
    });
    return {
      steps: [
        ...liveSteps(),
        step({
          t: 'approval',
          id: 'ap1',
          toolName: 'browser_click',
          title: 'Click "Confirm booking"',
          detail: 'This submits a booking form on booking.com for £362.',
          risk: 'high',
          screenshot,
          approvalToken: token,
        }),
        step({ t: 'agent', id: 'ag1', name: 'browser', status: 'end', summary: 'Paused for the user’s approval.' }),
        step({ t: 'tool_end', id: 'b1', ok: true, result: 'Paused for approval' }),
        step({ t: 'finish', reason: 'approval' }),
      ],
    };
  }

  test('approve resumes with the signed token', async ({ page }) => {
    await startApp(page, { tools: { browser: true } });
    const token = approvalToken(10 * 60_000);
    await queueChat(page, await approvalRun(page, token));
    await sendMessage(page, 'Book the cheapest one');
    await waitForIdle(page);
    const card = lastAssistant(page).getByTestId('approval-card');
    await expect(card).toHaveAttribute('data-status', 'pending');
    await expect(card).toContainText('Click "Confirm booking"');
    await expect(card).toContainText('High risk');
    await expect(card.getByRole('img', { name: /Screenshot/ })).toBeVisible();
    // No "empty response" error for a run that stopped at an approval.
    await expect(lastAssistant(page).getByRole('alert')).toHaveCount(0);
    await shot(page, 'approval-card', card);

    // Keyboard: Tab to Approve and press Enter.
    await card.getByRole('button', { name: 'Decline' }).focus();
    await page.keyboard.press('Tab');
    await expect(card.getByRole('button', { name: 'Approve' })).toBeFocused();
    await queueChat(page, textReply('Done. Your booking is confirmed.'));
    await page.keyboard.press('Enter');
    await waitForIdle(page);

    const reqs = (await chatRequests(page)) as { resume?: { approvals: { token: string; approved: boolean }[] }; messages: { content: string }[] }[];
    expect(reqs).toHaveLength(2);
    expect(reqs[1].resume?.approvals[0].token).toBe(token);
    expect(reqs[1].resume?.approvals[0].approved).toBe(true);
    expect(reqs[1].messages.at(-1)?.content).toBe('Approved: Click "Confirm booking"');
    await expect(page.locator('.is-user').last()).toContainText('Approved: Click "Confirm booking"');
    const decided = page.getByTestId('approval-card').first();
    await expect(decided).toHaveAttribute('data-status', 'approved');
    await expect(decided).toContainText('You approved this step');
    // The single-use token is not kept, and screenshots never reach localStorage.
    const raw = JSON.stringify(await readStore(page));
    expect(raw).not.toContain(token);
    expect(raw).not.toContain('data:image/jpeg');
  });

  test('decline resumes with approved: false', async ({ page }) => {
    await startApp(page, { tools: { browser: true } });
    const token = approvalToken(10 * 60_000);
    await queueChat(page, await approvalRun(page, token));
    await sendMessage(page, 'Book the cheapest one');
    await waitForIdle(page);
    await queueChat(page, textReply('Okay, I did not book it.'));
    await lastAssistant(page).getByTestId('approval-card').getByRole('button', { name: 'Decline' }).click();
    await waitForIdle(page);
    const reqs = (await chatRequests(page)) as { resume?: { approvals: { token: string; approved: boolean }[] }; messages: { content: string }[] }[];
    expect(reqs[1].resume?.approvals).toEqual([{ token, approved: false }]);
    expect(reqs[1].messages.at(-1)?.content).toBe('Declined: Click "Confirm booking"');
    await expect(page.getByTestId('approval-card').first()).toHaveAttribute('data-status', 'declined');
  });

  test('an expired token shows as expired with Ask again', async ({ page }) => {
    await startApp(page, { tools: { browser: true } });
    await queueChat(page, await approvalRun(page, approvalToken(-1000)));
    await sendMessage(page, 'Book the cheapest one');
    await waitForIdle(page);
    const card = lastAssistant(page).getByTestId('approval-card');
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(card).toHaveAttribute('data-status', 'expired');
    await expect(card).toContainText('This request expired.');
    await expect(card.getByRole('button', { name: 'Ask again' })).toBeVisible();
    await shot(page, 'approval-expired', card);
    expect(await chatRequests(page)).toHaveLength(1);
  });
});

test.describe('Empty state browser chips', () => {
  test('a browser chip turns Browser on for that send only', async ({ page }) => {
    await startApp(page);
    const chip = page.getByRole('button', { name: /Find 3 flights LHR to NYC next Friday under £400/ });
    await expect(chip).toBeVisible();
    await expect(page.getByRole('button', { name: /Compare pricing on these two sites/ })).toBeVisible();
    await shot(page, 'empty-state-chips', page.locator('.grid').first());
    await queueChat(page, textReply('Looking for flights.'));
    await chip.click();
    await waitForIdle(page);
    const reqs = (await chatRequests(page)) as { tools?: Record<string, unknown> }[];
    expect(reqs[0].tools).toMatchObject({ browser: true });
    expect((await readStore(page))?.state.settings.tools).not.toMatchObject({ browser: true });
  });
});
