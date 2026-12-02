import 'server-only';
// Remote MCP server (Streamable HTTP, stateless) for the dLLM cloud browser.
//
// Dual era, one POST endpoint:
//   - 2026-07-28: no initialize; every request carries
//     _meta["io.modelcontextprotocol/protocolVersion"] plus the MCP-Protocol-Version,
//     Mcp-Method and (tools/call) Mcp-Name headers, which must match the body.
//     server/discover is implemented; results carry resultType: "complete".
//   - 2025-11-25 / 2025-06-18 / 2025-03-26: initialize handshake without
//     Mcp-Session-Id (stateless), then requests with MCP-Protocol-Version.
// Auth: Authorization: Bearer <key> from MCP_API_KEYS. GET/DELETE: 405.
// Long tool calls stream notifications/progress over SSE when the client
// accepts text/event-stream and sent a progressToken; a closed stream cancels.
import { z } from 'zod';
import { anyKeyConfigured, authenticate, bearer, keyId } from './auth';
import { McpToolError, type TaskInput, type TaskResult } from './browser';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';

export const SERVER_INFO = { name: 'dllm-cloud-browser', title: 'dLLM Cloud Browser', version: '1.0.0' };

export const INSTRUCTIONS = `dLLM Cloud Browser runs web tasks in a real Chromium browser in an isolated cloud sandbox, driven by the Mercury 3 agent.
- browser_task: describe the goal in plain language ("log in to <site> and download the latest invoice PDF"). Pass credentials in "secrets" (e.g. {"username": "...", "password": "..."}) and refer to them in the task as {{username}} / {{password}}; values are typed into the page but never sent to the model or returned.
- Files the agent downloads come back as signed links (resource_link) that expire with the session (15 minutes after the last call).
- Reuse session_id to continue in the same browser (cookies, tabs). browser_screenshot shows the current page; browser_close ends the session.
- Purchases, payments, deletions and sending messages are refused unless allow_risky_actions is true.
- A task runs for at most about 4 minutes; status "incomplete" means call browser_task again with the session_id to continue.`;

const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const TaskArgs = z
  .object({
    task: z.string().trim().min(3).max(4000),
    start_url: z.string().url().max(2048).refine((u) => /^https?:\/\//i.test(u), 'start_url must be http(s)').optional(),
    session_id: z.string().max(200).optional(),
    secrets: z
      .record(z.string().regex(SECRET_NAME), z.string().min(1).max(500))
      .refine((s) => Object.keys(s).length <= 10, 'At most 10 secrets.')
      .optional(),
    allow_risky_actions: z.boolean().optional(),
    keep_open: z.boolean().optional(),
    reasoning: z.enum(['low', 'medium', 'high']).optional(),
  })
  .strict();
const SessionArgs = z.object({ session_id: z.string().min(1).max(200) }).strict();

const FILE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    mime_type: { type: 'string' },
    size_bytes: { type: 'integer' },
    url: { type: 'string', description: 'Signed download link; expires at expires_at.' },
    expires_at: { type: 'string' },
    source_url: { type: 'string' },
  },
  required: ['name', 'mime_type', 'size_bytes', 'url', 'expires_at'],
};

export const TOOLS = [
  {
    name: 'browser_task',
    title: 'Run a cloud browser task',
    description:
      'Do a task in a real cloud browser (navigate, log in, fill forms, read pages, download files) and return a summary, extracted data and download links. Use secrets for credentials and refer to them as {{name}} in the task.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', minLength: 3, maxLength: 4000, description: 'What to do and what to return, in plain language.' },
        start_url: { type: 'string', description: 'Optional http(s) URL to open first.' },
        session_id: { type: 'string', description: 'Continue in an existing session (from a previous result).' },
        secrets: {
          type: 'object',
          description: 'Credentials typed into the page via {{name}} placeholders; never shown to the model or returned. Names: letters, digits, underscore.',
          additionalProperties: { type: 'string', maxLength: 500 },
          maxProperties: 10,
        },
        allow_risky_actions: { type: 'boolean', default: false, description: 'Allow purchases, payments, deletions and sending messages.' },
        keep_open: { type: 'boolean', default: true, description: 'Keep the session for 15 minutes for follow-up calls.' },
        reasoning: { type: 'string', enum: ['low', 'medium', 'high'], default: 'medium', description: 'Model reasoning effort per step.' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['completed', 'incomplete', 'blocked'] },
        summary: { type: 'string' },
        data: { type: 'string' },
        files: { type: 'array', items: FILE_SCHEMA },
        sources: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' }, title: { type: 'string' } }, required: ['url', 'title'] } },
        session_id: { type: 'string' },
        session_expires_at: { type: 'string' },
        live_view_url: { type: 'string', description: 'View-only live stream of the browser while the session lasts.' },
      },
      required: ['status', 'summary', 'files', 'sources', 'session_id', 'session_expires_at'],
    },
    annotations: { title: 'Run a cloud browser task', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'browser_screenshot',
    title: 'Screenshot a browser session',
    description: 'Return a screenshot of the current page of a session.',
    inputSchema: { type: 'object', properties: { session_id: { type: 'string' } }, required: ['session_id'], additionalProperties: false },
    annotations: { title: 'Screenshot a browser session', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'browser_close',
    title: 'Close a browser session',
    description: 'End a session now (its download links stop working).',
    inputSchema: { type: 'object', properties: { session_id: { type: 'string' } }, required: ['session_id'], additionalProperties: false },
    annotations: { title: 'Close a browser session', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const;

export interface McpDeps {
  runTask: (kid: string, ip: string | null, input: TaskInput, ctx: { signal: AbortSignal; progress: (m: string) => void }) => Promise<TaskResult>;
  screenshot: (kid: string, ip: string | null, sessionId: string) => Promise<{ data: string; mimeType: string; url: string; title: string }>;
  closeSession: (kid: string, ip: string | null, sessionId: string) => Promise<boolean>;
  now?: () => number;
}

type Id = string | number;
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: Id;
  method: string;
  params?: Record<string, unknown>;
}

const MAX_BODY = 256 * 1024;
const KEEPALIVE_MS = 15_000;

/* ----------------------------------------------------------- rate limits */

const buckets = new Map<string, number[]>();
function limited(key: string, perMinute: number, now: number): boolean {
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= perMinute) {
    buckets.set(key, hits);
    return true;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 2000) for (const [k, v] of buckets) if (!v.some((t) => now - t < 60_000)) buckets.delete(k);
  return false;
}

function recentFailures(key: string, now: number): number {
  return (buckets.get(key) ?? []).filter((t) => now - t < 60_000).length;
}

/** Tests only. */
export function resetMcpRateLimits() {
  buckets.clear();
}

/* --------------------------------------------------------------- helpers */

const CORS_HEADERS = 'authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, last-event-id';

function originAllowed(req: Request): { ok: boolean; origin: string | null } {
  const origin = req.headers.get('origin');
  if (!origin) return { ok: true, origin: null };
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return { ok: false, origin };
  }
  const self = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? new URL(req.url).host;
  const extra = (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return { ok: host === self || extra.includes(origin), origin };
}

function baseHeaders(origin: string | null): Record<string, string> {
  const h: Record<string, string> = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (origin) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Expose-Headers'] = 'www-authenticate';
    h.Vary = 'Origin';
  }
  return h;
}

const rpcError = (id: Id | null, code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0' as const,
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json' } });
}

function clientIp(req: Request): string | null {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || null;
}

/* --------------------------------------------------------------- handlers */

export function handleOptions(req: Request): Response {
  const o = originAllowed(req);
  if (!o.ok || !o.origin) return new Response(null, { status: o.ok ? 204 : 403 });
  return new Response(null, {
    status: 204,
    headers: {
      ...baseHeaders(o.origin),
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': CORS_HEADERS,
      'Access-Control-Max-Age': '600',
    },
  });
}

export function handleNotAllowed(): Response {
  return new Response(JSON.stringify(rpcError(null, -32600, 'Use POST. This server is stateless and has no GET stream or sessions.')), {
    status: 405,
    headers: { Allow: 'POST, OPTIONS', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export async function handlePost(req: Request, deps: McpDeps): Promise<Response> {
  const now = deps.now?.() ?? Date.now();
  const o = originAllowed(req);
  if (!o.ok) return json(rpcError(null, -32600, 'Forbidden origin.'), 403, baseHeaders(null));
  const headers = baseHeaders(o.origin);

  // Auth before anything else is parsed. Failed attempts are limited per IP
  // before any (deliberately slow) key hashing runs.
  if (!anyKeyConfigured()) return json(rpcError(null, -32603, 'The MCP server is not configured (no API keys).'), 503, headers);
  const ip = clientIp(req);
  const presented = bearer(req.headers.get('authorization'));
  const failKey = `authfail:${ip ?? 'unknown'}`;
  const unauthorized = () =>
    json(rpcError(null, -32001, 'Missing or invalid API key. Send Authorization: Bearer <key>.'), 401, {
      ...headers,
      'WWW-Authenticate': 'Bearer realm="dllm-cloud-browser", error="invalid_token"',
    });
  if (recentFailures(failKey, now) >= 20) return json(rpcError(null, -32000, 'Too many failed attempts. Try again in a minute.'), 429, { ...headers, 'Retry-After': '60' });
  const key = authenticate(presented);
  if (!key) {
    if (presented) limited(failKey, Number.MAX_SAFE_INTEGER, now);
    return unauthorized();
  }
  const kid = keyId(key);
  if (limited(`all:${kid}`, 120, now)) return json(rpcError(null, -32000, 'Rate limit: at most 120 requests per minute per key.'), 429, { ...headers, 'Retry-After': '30' });

  // Body: one JSON-RPC message.
  const len = Number(req.headers.get('content-length') ?? '0');
  if (len > MAX_BODY) return json(rpcError(null, -32600, 'Request too large.'), 413, headers);
  const raw = await req.text();
  if (raw.length > MAX_BODY) return json(rpcError(null, -32600, 'Request too large.'), 413, headers);
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return json(rpcError(null, -32700, 'Parse error.'), 400, headers);
  }
  if (Array.isArray(msg)) return json(rpcError(null, -32600, 'Batched requests are not supported.'), 400, headers);
  const m = msg as Partial<JsonRpcRequest> & { result?: unknown; error?: unknown };
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return json(rpcError(null, -32600, 'Invalid JSON-RPC message.'), 400, headers);
  if (typeof m.method !== 'string') {
    // A response sent to us (clients must not): accept and ignore.
    if ('result' in m || 'error' in m) return new Response(null, { status: 202, headers });
    return json(rpcError(null, -32600, 'Invalid request: method is required.'), 400, headers);
  }
  const hasId = typeof m.id === 'string' || typeof m.id === 'number';
  if (!hasId) return new Response(null, { status: 202, headers }); // notification
  const id = m.id as Id;
  const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? m.params : {};

  // Version handling.
  const meta = (params._meta && typeof params._meta === 'object' ? params._meta : {}) as Record<string, unknown>;
  const metaVersion = typeof meta[META_VERSION] === 'string' ? (meta[META_VERSION] as string) : undefined;
  const headerVersion = req.headers.get('mcp-protocol-version') ?? undefined;
  if (metaVersion && !SUPPORTED_VERSIONS.includes(metaVersion)) {
    return json(rpcError(id, -32022, `Unsupported protocol version ${metaVersion}.`, { supported: SUPPORTED_VERSIONS, requested: metaVersion }), 400, headers);
  }
  const modern = metaVersion === MODERN_VERSION || (!metaVersion && headerVersion === MODERN_VERSION && m.method !== 'initialize');
  if (modern) {
    const mismatch = (what: string) => json(rpcError(id, -32020, `Header mismatch: ${what}.`), 400, headers);
    if (headerVersion !== MODERN_VERSION) return mismatch('MCP-Protocol-Version must be 2026-07-28 and match _meta');
    if (req.headers.get('mcp-method') !== m.method) return mismatch('Mcp-Method must equal the JSON-RPC method');
    if (m.method === 'tools/call' && req.headers.get('mcp-name') !== params.name) return mismatch('Mcp-Name must equal params.name');
  } else if (headerVersion && m.method !== 'initialize' && !(LEGACY_VERSIONS as readonly string[]).includes(headerVersion)) {
    return json(rpcError(id, -32022, `Unsupported protocol version ${headerVersion}.`, { supported: SUPPORTED_VERSIONS, requested: headerVersion }), 400, headers);
  }
  const ok = (result: Record<string, unknown>) => json({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result } : result }, 200, headers);
  const capabilities = { tools: { listChanged: false } };

  switch (m.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : LEGACY_VERSIONS[0];
      return json({ jsonrpc: '2.0', id, result: { protocolVersion, capabilities, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } }, 200, headers);
    }
    case 'server/discover':
      return ok({ supportedVersions: SUPPORTED_VERSIONS, capabilities, instructions: INSTRUCTIONS, ttlMs: 3_600_000, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call':
      return callTool(req, deps, { id, params, kid, ip, modern, headers, now });
    default:
      return json(rpcError(id, -32601, `Method not found: ${m.method.slice(0, 80)}`), modern ? 404 : 200, headers);
  }
}

interface CallCtx {
  id: Id;
  params: Record<string, unknown>;
  kid: string;
  ip: string | null;
  modern: boolean;
  headers: Record<string, string>;
  now: number;
}

function toolResult(modern: boolean, r: Record<string, unknown>) {
  return modern ? { resultType: 'complete', ...r } : r;
}

const textError = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

async function callTool(req: Request, deps: McpDeps, c: CallCtx): Promise<Response> {
  const name = c.params.name;
  const args = c.params.arguments ?? {};
  const meta = (c.params._meta && typeof c.params._meta === 'object' ? c.params._meta : {}) as Record<string, unknown>;
  const progressToken = typeof meta.progressToken === 'string' || typeof meta.progressToken === 'number' ? meta.progressToken : undefined;
  const send = (result: Record<string, unknown>) => json({ jsonrpc: '2.0', id: c.id, result: toolResult(c.modern, result) }, 200, c.headers);

  if (name === 'browser_screenshot' || name === 'browser_close') {
    const parsed = SessionArgs.safeParse(args);
    if (!parsed.success) return json(rpcError(c.id, -32602, `Invalid arguments: ${parsed.error.issues[0]?.message}`), 200, c.headers);
    try {
      if (name === 'browser_screenshot') {
        const s = await deps.screenshot(c.kid, c.ip, parsed.data.session_id);
        return send({ content: [{ type: 'image', data: s.data, mimeType: s.mimeType }, { type: 'text', text: `${s.title}\n${s.url}`.trim() }] });
      }
      const closed = await deps.closeSession(c.kid, c.ip, parsed.data.session_id);
      return send({ content: [{ type: 'text', text: closed ? 'Session closed.' : 'The session had already ended.' }] });
    } catch (err) {
      return send(textError(err instanceof McpToolError ? err.message : 'The browser service failed. Try again.'));
    }
  }
  if (name !== 'browser_task') return json(rpcError(c.id, -32602, `Unknown tool: ${String(name).slice(0, 80)}`), 200, c.headers);

  const parsed = TaskArgs.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return send(textError(`Invalid arguments: ${issue?.path.join('.') || 'arguments'}: ${issue?.message}`));
  }
  if (limited(`task:${c.kid}`, 10, c.now)) return send(textError('Rate limit: at most 10 browser tasks per minute per key.'));
  const a = parsed.data;
  const input: TaskInput = {
    task: a.task,
    startUrl: a.start_url,
    sessionId: a.session_id,
    secrets: a.secrets,
    allowRisky: a.allow_risky_actions === true,
    keepOpen: a.keep_open !== false,
    reasoning: a.reasoning ?? 'medium',
  };

  const finish = (r: TaskResult) =>
    toolResult(c.modern, {
      content: [
        { type: 'text', text: JSON.stringify(r, null, 2) },
        ...r.files.map((f) => ({ type: 'resource_link', uri: f.url, name: f.name, mimeType: f.mime_type, description: `Downloaded file, ${f.size_bytes} bytes; link expires ${f.expires_at}.` })),
      ],
      structuredContent: r,
      isError: r.status === 'blocked',
    });
  const failure = (err: unknown) => {
    if (!(err instanceof McpToolError) && (err as Error)?.name !== 'AbortError') console.error('[mcp] browser_task failed', (err as Error)?.message ?? err);
    return toolResult(c.modern, textError(err instanceof McpToolError ? err.message : 'The browser task failed. Try again.'));
  };

  const accept = req.headers.get('accept') ?? '';
  const sse = accept.includes('text/event-stream');
  if (!sse) {
    try {
      const r = await deps.runTask(c.kid, c.ip, input, { signal: req.signal, progress: () => {} });
      return json({ jsonrpc: '2.0', id: c.id, result: finish(r) }, 200, c.headers);
    } catch (err) {
      return json({ jsonrpc: '2.0', id: c.id, result: failure(err) }, 200, c.headers);
    }
  }

  // SSE: progress notifications (when a progressToken was sent), keep-alives, then the response.
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const write = (s: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          closed = true;
        }
      };
      const event = (obj: unknown) => write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
      let n = 0;
      const progress = (message: string) => {
        if (progressToken === undefined) return;
        n += 1;
        event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: n, message: message.slice(0, 200) } });
      };
      const keepAlive = setInterval(() => write(': keep-alive\n\n'), KEEPALIVE_MS);
      try {
        progress('Starting');
        const r = await deps.runTask(c.kid, c.ip, input, { signal: req.signal, progress });
        event({ jsonrpc: '2.0', id: c.id, result: finish(r) });
      } catch (err) {
        if (!req.signal.aborted) event({ jsonrpc: '2.0', id: c.id, result: failure(err) });
      } finally {
        clearInterval(keepAlive);
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { ...c.headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' },
  });
}
