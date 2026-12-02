import type { Page, Route } from '@playwright/test';
import { BASE_SETTINGS, expect, seed, test } from './fixtures';

// Code mode, Sandbox (React + Vite) engine. /api/code and /api/sandbox/* are
// mocked with canned NDJSON / JSON (no E2B, no model), so this runs anywhere.
// The iframe target is a fake e2b.app URL; until the app CSP allows
// frame-src https://*.e2b.app (workstream 1A) the browser refuses to frame it,
// which is whitelisted below. We assert the iframe's attributes, not its content.

const SID = 'sbxe2etest1234';
const TOKEN = 'tok_' + 'x'.repeat(40);
const PREVIEW = `https://5173-${SID}.e2b.app`;

function codeState(project: Record<string, unknown>, messages: unknown[] = []) {
  const t = Date.now();
  return {
    state: {
      conversations: {
        'code-1': {
          id: 'code-1',
          title: 'Sandbox project',
          createdAt: t - 5000,
          updatedAt: t - 1000,
          titleSource: 'user',
          kind: 'code',
          messages,
          project: { files: {}, version: 1, ...project },
        },
      },
      activeId: 'code-1',
      settings: { ...BASE_SETTINGS, appMode: 'code', reasoningEffort: 'low' },
    },
    version: 1,
  };
}

const ndjson = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';

interface Mocks {
  code: unknown[];
  sandbox: { route: string; body: unknown }[];
}

/** Queue /api/code responses (FIFO) and record request bodies. */
async function mockApis(page: Page, codeResponses: unknown[][], opts: { connect?: { status: number; body: unknown } } = {}): Promise<Mocks> {
  const m: Mocks = { code: [], sandbox: [] };
  await page.route('**/api/code', async (route: Route) => {
    m.code.push(route.request().postDataJSON());
    const events = codeResponses.shift() ?? [{ t: 'error', message: 'no more canned responses' }];
    await route.fulfill({ status: 200, contentType: 'application/x-ndjson; charset=utf-8', body: ndjson(events) });
  });
  await page.route('**/api/sandbox/*', async (route: Route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop()!;
    let body: unknown = null;
    try {
      body = route.request().postDataJSON();
    } catch {
      body = route.request().postData();
    }
    m.sandbox.push({ route: name, body });
    if (name === 'connect' && opts.connect) {
      return route.fulfill({ status: opts.connect.status, contentType: 'application/json', body: JSON.stringify(opts.connect.body) });
    }
    const res = name === 'heartbeat' ? { status: 'ready', expiresAt: Date.now() + 600_000 } : { ok: true };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
  });
  // The fake preview host (only reached once the CSP allows e2b.app frames).
  await page.route('https://*.e2b.app/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1 id="app">Vite app</h1>' }));
  return m;
}

const AGENT_TURN = [
  { t: 'sandbox', id: SID, kind: 'code', status: 'ready', token: TOKEN, previewUrl: PREVIEW },
  { t: 'file', path: 'src/App.tsx', content: 'export default function App() { return <h1>Hi</h1> }\n' },
  { t: 'file', path: 'package.json', content: '{"name":"app"}\n' },
  { t: 'step', step: 1 },
  { t: 'text', v: 'Building a todo app.' },
  { t: 'tool_start', id: 'c1', name: 'check', label: 'Checking the project', args: '{}' },
  { t: 'log', stream: 'stdout', v: '$ npm run check\n' },
  { t: 'log', stream: 'stdout', v: 'tsc -b && eslint . -- all good\n' },
  { t: 'tool_end', id: 'c1', ok: true, result: 'passed' },
  { t: 'tool_start', id: 'c2', name: 'install_packages', label: 'Installing tiny-pkg', args: '{"packages":["tiny-pkg"]}' },
  {
    t: 'approval',
    id: 'c2',
    toolName: 'install_packages',
    title: 'Install tiny-pkg',
    detail: 'tiny-pkg: 12 / week',
    risk: 'medium',
    approvalToken: 'signed.approval-token',
  },
  { t: 'tool_end', id: 'c2', ok: true, result: 'Waiting for your approval.' },
  { t: 'finish', reason: 'approval' },
];

const RESUMED_TURN = [
  { t: 'sandbox', id: SID, kind: 'code', status: 'ready', token: TOKEN, previewUrl: PREVIEW },
  { t: 'log', stream: 'stdout', v: '$ npm install --save tiny-pkg\nadded 1 package\n' },
  { t: 'step', step: 1 },
  { t: 'text', v: 'Installed tiny-pkg and wired it up.' },
  { t: 'finish', reason: 'stop' },
];

test.describe('code mode: sandbox (React + Vite) engine', () => {
  test.beforeEach(({ allowConsole }) => {
    allowConsole(/frame|Content Security Policy|e2b\.app|Failed to load resource/i);
  });

  test('engine picker: HTML by default, switch an empty project in place, confirm for a non-empty one', async ({ page }) => {
    await seed(page, codeState({}));
    await page.goto('/');
    const picker = page.getByTestId('runtime-menu');
    await expect(picker).toContainText('In-browser (HTML)');
    await expect(page.getByTestId('sandbox-coming-soon')).toHaveCount(0);

    await picker.click();
    await page.getByTestId('engine-vite').click();
    await expect(picker).toContainText('Sandbox (React + Vite)');
    await expect(page.getByTestId('sandbox-preview')).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Logs' })).toBeVisible();

    // Back to HTML on the still-empty project: no confirmation.
    await picker.click();
    await page.getByTestId('engine-html').click();
    await expect(picker).toContainText('In-browser (HTML)');
    await expect(page.getByRole('tab', { name: 'Logs' })).toHaveCount(0);
  });

  test('switching a non-empty project asks first and starts a new project', async ({ page }) => {
    await seed(page, codeState({ files: { 'index.html': '<h1>old</h1>' } }, [{ id: 'u1', role: 'user', content: 'old', createdAt: Date.now() - 3000 }]));
    await page.goto('/');
    await page.getByTestId('runtime-menu').click();
    await page.getByTestId('engine-vite').click();
    await expect(page.getByRole('alertdialog')).toContainText('Switch to Sandbox (React + Vite)?');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('runtime-menu')).toContainText('In-browser (HTML)');

    await page.getByTestId('runtime-menu').click();
    await page.getByTestId('engine-vite').click();
    await page.getByTestId('engine-switch-confirm').click();
    await expect(page.getByTestId('runtime-menu')).toContainText('Sandbox (React + Vite)');
    await expect(page.getByTestId('code-suggestions')).toBeVisible();
    const store = await page.evaluate(() => JSON.parse(localStorage.getItem('dllm-chat:v2') ?? '{}'));
    expect(store.state.conversations['code-1'].project.engine ?? 'html').toBe('html');
    expect(store.state.conversations[store.state.activeId].project.engine).toBe('vite');
  });

  test('agent turn: preview iframe, logs tab, approval card, resume with the signed token', async ({ page }) => {
    const mocks = await mockApis(page, [AGENT_TURN, RESUMED_TURN]);
    await seed(page, codeState({ engine: 'vite' }));
    await page.goto('/');
    const input = page.locator('#code-agent-input');
    await input.fill('Build a todo app');
    await input.press('Enter');

    // First request: vite engine, conversation id, no sandbox yet.
    await expect.poll(() => mocks.code.length).toBe(1);
    const first = mocks.code[0] as Record<string, unknown>;
    expect(first).toMatchObject({ engine: 'vite', conversationId: 'code-1' });
    expect(first.sandboxes).toBeUndefined();

    // Preview iframe on the dev server URL with the documented sandbox flags.
    const frame = page.getByTestId('sandbox-iframe');
    await expect(frame).toHaveAttribute('src', PREVIEW);
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin allow-popups');
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(page.getByTestId('sandbox-status')).toHaveAttribute('data-status', 'ready');

    // Approval card.
    const card = page.getByTestId('approval-card');
    await expect(card).toContainText('Install tiny-pkg');
    await expect(card).toHaveAttribute('data-status', 'pending');

    // Logs tab.
    await page.getByRole('tab', { name: 'Logs' }).click();
    await expect(page.getByTestId('logs-pane')).toContainText('npm run check');

    // Files mirrored, sandbox ref persisted.
    const store = await page.evaluate(() => JSON.parse(localStorage.getItem('dllm-chat:v2') ?? '{}'));
    const project = store.state.conversations['code-1'].project;
    expect(Object.keys(project.files).sort()).toEqual(['package.json', 'src/App.tsx']);
    expect(project.sandbox).toEqual({ id: SID, token: TOKEN });

    // Approve -> follow-up message + resume request.
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText('Approved: Install tiny-pkg')).toBeVisible();
    await expect.poll(() => mocks.code.length).toBe(2);
    expect(mocks.code[1]).toMatchObject({
      engine: 'vite',
      conversationId: 'code-1',
      sandboxes: { code: { id: SID, token: TOKEN } },
      resume: { approvals: [{ token: 'signed.approval-token', approved: true }] },
    });
    await expect(page.getByText('Installed tiny-pkg and wired it up.')).toBeVisible();
    await expect(card).toHaveAttribute('data-status', 'approved');
    await expect(page.getByTestId('logs-pane')).toContainText('added 1 package');

    // Heartbeats go to the sandbox routes with the owner header and the ref.
    await expect.poll(() => mocks.sandbox.some((r) => r.route === 'heartbeat')).toBe(true);
  });

  test('a gone sandbox shows Restore, which writes the files into a fresh one', async ({ page }) => {
    const mocks = await mockApis(
      page,
      [
        [
          { t: 'sandbox', id: 'sbxfresh123456', kind: 'code', status: 'ready', token: 'tok_' + 'y'.repeat(40), previewUrl: 'https://5173-sbxfresh123456.e2b.app' },
          { t: 'finish', reason: 'sync' },
        ],
      ],
      { connect: { status: 404, body: { error: { message: 'Not found', code: 'not_found', status: 404 } } } },
    );
    await seed(page, codeState({ engine: 'vite', files: { 'src/App.tsx': 'mine' }, sandbox: { id: SID, token: TOKEN } }));
    await page.goto('/');
    await expect(page.getByTestId('sandbox-status')).toHaveAttribute('data-status', 'gone');
    await page.getByTestId('sandbox-restore').click();
    await expect(page.getByTestId('sandbox-iframe')).toHaveAttribute('src', 'https://5173-sbxfresh123456.e2b.app');
    const sync = mocks.code[0] as Record<string, unknown>;
    expect(sync).toMatchObject({ engine: 'vite', syncOnly: true, files: { 'src/App.tsx': 'mine' } });
    // The dead ref was dropped before restoring.
    expect(sync.sandboxes).toBeUndefined();
  });

  // Real routes against 1A's in-memory sandboxes (server started with SANDBOX_MOCK=1 SANDBOX_OPEN=1).
  test('SANDBOX_MOCK: restore through the real /api/code and sandbox routes', async ({ page }) => {
    test.skip(process.env.SANDBOX_MOCK !== '1', 'needs the server started with SANDBOX_MOCK=1 SANDBOX_OPEN=1');
    const bodies: Record<string, unknown>[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/api/code') && r.method() === 'POST') bodies.push(r.postDataJSON());
    });
    // A ref the mock does not know: connect answers 404.
    await seed(page, codeState({ engine: 'vite', files: { 'src/App.tsx': 'export default function App() { return null }\n' }, sandbox: { id: SID, token: TOKEN } }));
    await page.goto('/');
    await expect(page.getByTestId('sandbox-status')).toHaveAttribute('data-status', 'gone');
    await page.getByTestId('sandbox-restore').click();
    await expect(page.getByTestId('sandbox-status')).toHaveAttribute('data-status', 'ready');
    await expect(page.getByTestId('sandbox-iframe')).toHaveAttribute('src', /^\/sandbox-mock\/preview\?id=[a-z0-9]+$/);
    expect(bodies[0]).toMatchObject({ engine: 'vite', syncOnly: true });
    expect(bodies[0].sandboxes).toBeUndefined();
    const store = await page.evaluate(() => JSON.parse(localStorage.getItem('dllm-chat:v2') ?? '{}'));
    expect(store.state.conversations['code-1'].project.sandbox.id).toMatch(/^[a-z0-9]{8,40}$/);
  });
});
