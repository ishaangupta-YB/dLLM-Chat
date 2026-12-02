import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('e2b', () => ({ Sandbox: class {} }));
vi.mock('@e2b/desktop', () => ({ Sandbox: class {} }));
vi.mock('@vercel/global-config', () => ({ get: async () => undefined }));

const env = process.env as Record<string, string | undefined>;
let P: typeof import('@/lib/mcp-server/protocol');
let A: typeof import('@/lib/mcp-server/auth');
let B: typeof import('@/lib/mcp-server/browser');

beforeAll(async () => {
  env.SANDBOX_TOKEN_SECRET = 'test-root-secret-0123456789-abcdefghijkl';
  P = await import('@/lib/mcp-server/protocol');
  A = await import('@/lib/mcp-server/auth');
  B = await import('@/lib/mcp-server/browser');
  A.setDefaultKeyForTests('tester-default-key');
});

const saved = env.MCP_API_KEYS;
beforeEach(() => {
  env.MCP_API_KEYS = 'env-key-abc123, second-key-xyz';
  delete env.MCP_DISABLE_DEFAULT_KEY;
  P.resetMcpRateLimits();
});
afterEach(() => {
  env.MCP_API_KEYS = saved;
  delete env.MCP_DISABLE_DEFAULT_KEY;
});

const RESULT = {
  status: 'completed' as const,
  summary: 'Downloaded the invoice.',
  data: '{"total":"42.00"}',
  files: [{ name: 'invoice.pdf', mime_type: 'application/pdf', size_bytes: 1234, url: 'https://49983-sbxabc12345.e2b.app/files?path=x&signature=s', expires_at: '2026-12-02T12:00:00.000Z', source_url: 'https://x' }],
  sources: [{ url: 'https://example.com', title: 'Example' }],
  session_id: 'bs_x',
  session_expires_at: '2026-12-02T12:00:00.000Z',
};

function deps(over: Partial<import('@/lib/mcp-server/protocol').McpDeps> = {}) {
  return {
    runTask: vi.fn(async (_k: string, _ip: string | null, _i: unknown, ctx: { progress: (m: string) => void }) => {
      ctx.progress('Opening example.com');
      ctx.progress('Downloading a file');
      return RESULT;
    }),
    screenshot: vi.fn(async () => ({ data: 'AAAA', mimeType: 'image/jpeg', url: 'https://example.com', title: 'Example' })),
    closeSession: vi.fn(async () => true),
    ...over,
  };
}

function req(body: unknown, headers: Record<string, string> = {}, key: string | null = 'tester-default-key') {
  return new Request('https://dllmchat.vercel.app/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      host: 'dllmchat.vercel.app',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const modern = (method: string, params: Record<string, unknown> = {}, extra: Record<string, string> = {}) =>
  req(
    { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', ...((params._meta as object) ?? {}) } } },
    { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': String(params.name) } : {}), ...extra },
  );

async function sseEvents(res: Response) {
  const text = await res.text();
  return text
    .split('\n\n')
    .map((b) => b.split('\n').find((l) => l.startsWith('data: ')))
    .filter(Boolean)
    .map((l) => JSON.parse(l!.slice(6)));
}

describe('MCP auth and transport', () => {
  it('503 only with no env keys and the built-in key disabled; 401 with WWW-Authenticate for a missing or wrong key', async () => {
    env.MCP_API_KEYS = '';
    env.MCP_DISABLE_DEFAULT_KEY = '1';
    expect((await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps())).status).toBe(503);
    delete env.MCP_DISABLE_DEFAULT_KEY;
    // The built-in tester key works with no env keys at all.
    expect((await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps())).status).toBe(200);
    env.MCP_API_KEYS = 'env-key-abc123';
    expect((await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}, 'env-key-abc123'), deps())).status).toBe(200);
    for (const k of [null, 'wrong-key', 'tester-default-ke', 'tester-default-keyy', 'TESTER-DEFAULT-KEY']) {
      const res = await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}, k), deps());
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toMatch(/^Bearer /);
    }
    const ok = await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps());
    expect(ok.status).toBe(200);
  });

  it('the built-in key can be disabled, and repeated failures from one IP are throttled before hashing', async () => {
    env.MCP_DISABLE_DEFAULT_KEY = '1';
    expect((await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps())).status).toBe(401);
    delete env.MCP_DISABLE_DEFAULT_KEY;
    const from = (k: string) => req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'x-forwarded-for': '198.51.100.9' }, k);
    for (let i = 0; i < 20; i++) expect((await P.handlePost(from(`bad-key-${i}`), deps())).status).toBe(401);
    expect((await P.handlePost(from('tester-default-key'), deps())).status).toBe(429);
    expect((await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'x-forwarded-for': '198.51.100.10' }), deps())).status).toBe(200);
  });

  it('never accepts the key in the query string', async () => {
    const r = new Request('https://dllmchat.vercel.app/api/mcp?key=tester-default-key', { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}', headers: { host: 'dllmchat.vercel.app' } });
    expect((await P.handlePost(r, deps())).status).toBe(401);
  });

  it('rejects foreign Origins (403), allows same-origin and no Origin', async () => {
    expect((await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { origin: 'https://evil.example' }), deps())).status).toBe(403);
    const same = await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { origin: 'https://dllmchat.vercel.app' }), deps());
    expect(same.status).toBe(200);
    expect(same.headers.get('access-control-allow-origin')).toBe('https://dllmchat.vercel.app');
  });

  it('GET and DELETE are 405; notifications are 202; batches and junk are rejected', async () => {
    expect(P.handleNotAllowed().status).toBe(405);
    expect(P.handleNotAllowed().headers.get('allow')).toBe('POST, OPTIONS');
    expect((await P.handlePost(req({ jsonrpc: '2.0', method: 'notifications/initialized' }), deps())).status).toBe(202);
    expect((await P.handlePost(req([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), deps())).status).toBe(400);
    expect((await P.handlePost(req('not json'), deps())).status).toBe(400);
    const big = req({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(300_000) });
    expect((await P.handlePost(big, deps())).status).toBe(413);
  });
});

describe('MCP versions', () => {
  it('legacy initialize negotiates a supported version and never mints a session id', async () => {
    for (const [asked, got] of [['2025-06-18', '2025-06-18'], ['2025-11-25', '2025-11-25'], ['2024-01-01', '2025-11-25']]) {
      const res = await P.handlePost(req({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 't', version: '1' } } }), deps());
      const body = await res.json();
      expect(body.result.protocolVersion).toBe(got);
      expect(body.result.serverInfo.name).toBe('dllm-cloud-browser');
      expect(body.result.capabilities.tools).toBeDefined();
      expect(res.headers.get('mcp-session-id')).toBeNull();
    }
  });

  it('legacy requests with an unsupported MCP-Protocol-Version header get 400', async () => {
    const res = await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-protocol-version': '1999-01-01' }), deps());
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(-32022);
  });

  it('2026-07-28: server/discover and resultType on every result', async () => {
    const d = await (await P.handlePost(modern('server/discover'), deps())).json();
    expect(d.result).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining(['2026-07-28', '2025-11-25']) });
    expect(d.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('dllm-cloud-browser');
    const l = await (await P.handlePost(modern('tools/list'), deps())).json();
    expect(l.result.resultType).toBe('complete');
    expect(l.result.tools.map((t: { name: string }) => t.name)).toEqual(['browser_task', 'browser_screenshot', 'browser_close']);
    for (const t of l.result.tools) expect(t.inputSchema.type).toBe('object');
  });

  it('2026-07-28: header mismatches are -32020, unknown versions -32022, unknown methods 404', async () => {
    const bad1 = await P.handlePost(modern('tools/list', {}, { 'mcp-method': 'tools/call' }), deps());
    expect(bad1.status).toBe(400);
    expect((await bad1.json()).error.code).toBe(-32020);
    const bad2 = await P.handlePost(modern('tools/call', { name: 'browser_task', arguments: { task: 'x y z' } }, { 'mcp-name': 'browser_close' }), deps());
    expect((await bad2.json()).error.code).toBe(-32020);
    const bad3 = await P.handlePost(
      req({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } }, { 'mcp-protocol-version': '2030-01-01', 'mcp-method': 'tools/list' }),
      deps(),
    );
    expect(bad3.status).toBe(400);
    expect((await bad3.json()).error).toMatchObject({ code: -32022, data: { requested: '2030-01-01' } });
    const nf = await P.handlePost(modern('resources/list'), deps());
    expect(nf.status).toBe(404);
    expect((await nf.json()).error.code).toBe(-32601);
  });
});

describe('MCP tools/call', () => {
  it('browser_task over JSON returns structuredContent and resource links', async () => {
    const d = deps();
    const res = await P.handlePost(
      req({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'Download the invoice', secrets: { username: 'u', password: 'p' } } } }, { accept: 'application/json' }),
      d,
    );
    const body = await res.json();
    expect(body.result.structuredContent).toEqual(RESULT);
    expect(body.result.isError).toBe(false);
    expect(body.result.content[1]).toMatchObject({ type: 'resource_link', uri: RESULT.files[0].url, name: 'invoice.pdf', mimeType: 'application/pdf' });
    expect((d.runTask as ReturnType<typeof vi.fn>).mock.calls[0][2]).toMatchObject({ task: 'Download the invoice', secrets: { username: 'u', password: 'p' }, allowRisky: false, keepOpen: true, reasoning: 'medium' });
  });

  it('browser_task over SSE streams increasing progress for the progressToken, then the result', async () => {
    const res = await P.handlePost(modern('tools/call', { name: 'browser_task', arguments: { task: 'Find the price' }, _meta: { progressToken: 'tok-1' } }), deps());
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const events = await sseEvents(res);
    const progress = events.filter((e) => e.method === 'notifications/progress');
    expect(progress.map((p) => p.params.progress)).toEqual([1, 2, 3]);
    expect(progress.every((p) => p.params.progressToken === 'tok-1')).toBe(true);
    const last = events[events.length - 1];
    expect(last).toMatchObject({ id: 1, result: { resultType: 'complete', structuredContent: RESULT } });
  });

  it('validates arguments as tool errors and unknown tools as -32602', async () => {
    const bad = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'go', secrets: { 'bad name': 'x' } } } }, { accept: 'application/json' }), deps())).json();
    expect(bad.result.isError).toBe(true);
    const extra = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'go there', evil: 1 } } }, { accept: 'application/json' }), deps())).json();
    expect(extra.result.isError).toBe(true);
    const unknown = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rm_rf', arguments: {} } }), deps())).json();
    expect(unknown.error.code).toBe(-32602);
  });

  it('task failures are isError results without internal details', async () => {
    const d = deps({ runTask: vi.fn(async () => Promise.reject(new Error('E2B 500 secret internal stack'))) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'do it now' } } }, { accept: 'application/json' }), d)).json();
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain('internal stack');
    const d2 = deps({ runTask: vi.fn(async () => Promise.reject(new B.McpToolError('This key already has 3 open browser sessions'))) });
    const body2 = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'do it now' } } }, { accept: 'application/json' }), d2)).json();
    expect(body2.result.content[0].text).toContain('3 open browser sessions');
  });

  it('screenshot and close', async () => {
    const s = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_screenshot', arguments: { session_id: 'bs_x' } } }), deps())).json();
    expect(s.result.content[0]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' });
    const c = await (await P.handlePost(req({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_close', arguments: { session_id: 'bs_x' } } }), deps())).json();
    expect(c.result.content[0].text).toBe('Session closed.');
  });

  it('rate limits browser tasks per key', async () => {
    const d = deps();
    let last: { result: { isError?: boolean; content: { text: string }[] } } | null = null;
    for (let i = 0; i < 11; i++) {
      last = await (await P.handlePost(req({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'task number ' + i } } }, { accept: 'application/json' }), d)).json();
    }
    expect(last!.result.isError).toBe(true);
    expect(last!.result.content[0].text).toMatch(/Rate limit/);
    expect(d.runTask).toHaveBeenCalledTimes(10);
  });
});

describe('MCP sessions and secrets', () => {
  it('session handles are bound to the key that created them', () => {
    const k1 = A.keyId('tester-default-key');
    const k2 = A.keyId('second-key-xyz');
    expect(k1).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(k1).not.toBe(k2);
    const nonce = A.newNonce();
    const h = A.encodeSession(k1, 'sbxabc12345', nonce);
    expect(A.decodeSession(k1, h)).toEqual({ sandboxId: 'sbxabc12345', nonce });
    expect(A.decodeSession(k2, h)).toBeNull();
    expect(A.decodeSession(k1, h.slice(0, -1) + (h.endsWith('a') ? 'b' : 'a'))).toBeNull();
    expect(A.decodeSession(k1, 'bs_../../etc.x.y')).toBeNull();
    expect(A.sessionOwner(k1, nonce)).toMatch(/^[A-Za-z0-9_-]{32,64}$/);
  });

  it('matchKey is exact and keys only come from MCP_API_KEYS', () => {
    expect(A.configuredKeys()).toEqual(['env-key-abc123', 'second-key-xyz']);
    expect(A.matchKey('env-key-abc123')).toBe('env-key-abc123');
    expect(A.matchKey('ENV-KEY-ABC123')).toBeNull();
    expect(A.matchKey('env-key-abc123 ')).toBeNull();
    expect(A.authenticate('tester-default-key')).toBe('tester-default-key');
    expect(A.authenticate('tester-default-kez')).toBeNull();
    expect(A.bearer('Bearer abc')).toBe('abc');
    expect(A.bearer('Basic abc')).toBeNull();
  });

  it('redactor replaces secret values with placeholders', () => {
    const r = B.makeRedactor({ password: 'hunter22', username: 'ada@example.com' });
    expect(r('Logged in as ada@example.com with hunter22.')).toBe('Logged in as {{username}} with {{password}}.');
  });

  it('MCP policy: secrets into login fields ok, payments and risky actions blocked unless allowed', async () => {
    const base = {
      allowed: {} as never,
      recordNavigation: async () => {},
      approval: vi.fn(async (tool: string) =>
        tool === 'browser_click'
          ? { kind: 'approve' as const, request: { title: 'Click Delete account', detail: 'It deletes something.', risk: 'high' as const } }
          : tool === 'browser_type_submit'
            ? { kind: 'approve' as const, request: { title: 'Submit the form on site', detail: 'submits a form with a password field on site.', risk: 'high' as const } }
            : null,
      ),
    };
    const field = (name: string, autocomplete = '') => ({
      commands: { run: async () => ({ stdout: `{"ok":true,"role":"textbox","name":"${name}","tag":"input","sensitive":true,"inputType":"password","autocomplete":"${autocomplete}","domain":"site.com","url":"https://site.com"}`, stderr: '', exitCode: 0 }) },
      files: { read: async () => '', write: async () => undefined },
    });
    const secrets = { password: 'hunter22' };
    const pol = B.mcpPolicy(base as never, field('Password') as never, { secrets, allowRisky: false });
    expect(await pol.approval('browser_type', { ref: 'e3', text: '{{password}}' })).toBeNull();
    const card = B.mcpPolicy(base as never, field('Card number', 'cc-number') as never, { secrets: { card: '4111' }, allowRisky: false });
    expect(await card.approval('browser_type', { ref: 'e3', text: '{{card}}' })).toMatchObject({ kind: 'block' });
    expect(await pol.approval('browser_click', { ref: 'e9' })).toMatchObject({ kind: 'block', message: expect.stringContaining('allow_risky_actions') });
    expect(await pol.approval('browser_type_submit', {})).toBeNull();
    const risky = B.mcpPolicy(base as never, field('x') as never, { allowRisky: true });
    expect(await risky.approval('browser_click', { ref: 'e9' })).toBeNull();
    const noSecrets = B.mcpPolicy(base as never, field('x') as never, { allowRisky: false });
    expect(await noSecrets.approval('browser_type_submit', {})).toMatchObject({ kind: 'block' });
  });
});
