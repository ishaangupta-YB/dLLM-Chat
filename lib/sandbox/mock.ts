import 'server-only';
import { randomBytes } from 'node:crypto';
import type { Sandbox } from 'e2b';
import type { Sandbox as DesktopSandbox } from '@e2b/desktop';
import { SandboxError, type CreateOptions, type SandboxBackend, type SandboxInfoLite } from './client';

// In-memory stand-in for E2B, enabled with SANDBOX_MOCK=1 so the e2e suite runs
// free and deterministic. Never active on Vercel (VERCEL=1), whatever the env
// says. Preview and stream URLs point at app/sandbox-mock/* static pages.

export function isMockEnabled(): boolean {
  return process.env.SANDBOX_MOCK === '1' && process.env.VERCEL !== '1';
}

export const MOCK_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAKABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD0aiiimB//2Q==';

const MOCK_URL = 'https://shop.example.test/checkout';
const MOCK_TITLE = 'Mock Shop - Checkout';
const MOCK_SNAPSHOT = [
  '- heading "Checkout" [level=1]',
  '- link "Back to cart" [ref=e1]',
  '- textbox "Email" [ref=e2]',
  '- button "Confirm order" [ref=e3]',
].join('\n');

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function ok(stdout: string): CommandResult {
  return { exitCode: 0, stdout, stderr: '' };
}

/** Canned answers for the in-sandbox browser driver (CONTRACTS.md "bdrv"). */
export function mockBdrv(arg: string): Record<string, unknown> {
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(Buffer.from(arg, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'Malformed command.' };
  }
  const base = { ok: true, url: MOCK_URL, title: MOCK_TITLE };
  switch (cmd.cmd) {
    case 'goto':
      return { ...base, url: typeof cmd.url === 'string' ? cmd.url : MOCK_URL };
    case 'snapshot':
      return { ...base, snapshot: MOCK_SNAPSHOT, refs: 3, truncated: false };
    case 'click':
    case 'type':
    case 'select':
    case 'scroll':
    case 'back':
    case 'press':
    case 'tab':
      return base;
    case 'tabs':
      return { ...base, tabs: [{ index: 0, url: MOCK_URL, title: MOCK_TITLE, active: true }] };
    case 'text':
      return { ...base, text: 'Checkout\nBack to cart\nEmail\nConfirm order' };
    case 'screenshot':
      return { ...base, data: MOCK_JPEG_BASE64, mime: 'image/jpeg' };
    case 'inspect': {
      const common = { sensitive: false, formHasPassword: false, formHasPayment: false, domain: 'shop.example.test' };
      if (cmd.ref === 'e3') return { ...base, ...common, role: 'button', name: 'Confirm order', tag: 'button', isSubmit: true, text: 'Confirm order' };
      if (cmd.ref === 'e2') return { ...base, ...common, role: 'textbox', name: 'Email', tag: 'input', inputType: 'email', autocomplete: 'email', isSubmit: false, text: '' };
      if (cmd.ref === 'e1') return { ...base, ...common, role: 'link', name: 'Back to cart', tag: 'a', isSubmit: false, text: 'Back to cart', href: 'https://shop.example.test/cart' };
      return { ok: false, error: `Unknown ref ${String(cmd.ref)}.` };
    }
    default:
      return { ok: false, error: `Unknown command ${String(cmd.cmd)}.` };
  }
}

interface MockRecord {
  info: SandboxInfoLite;
  files: Map<string, string>;
  kind: string;
}

// Shared across route bundles in one process.
const g = globalThis as unknown as { __dllmMockSandboxes?: Map<string, MockRecord> };
const store = (g.__dllmMockSandboxes ??= new Map<string, MockRecord>());

export function resetMockStore(): void {
  store.clear();
}

function need(id: string): MockRecord {
  const r = store.get(id);
  if (!r || r.info.state === 'paused') {
    const e = new Error(`Sandbox ${id} not found`);
    e.name = 'SandboxNotFoundError';
    throw e;
  }
  return r;
}

/** Minimal Sandbox look-alike: what the agent tools and lifecycle code call. */
export class FakeSandbox {
  readonly display = ':0';
  constructor(public readonly sandboxId: string) {}

  files = {
    read: async (path: string) => {
      const v = need(this.sandboxId).files.get(path);
      if (v === undefined) {
        const e = new Error(`File ${path} not found`);
        e.name = 'FileNotFoundError';
        throw e;
      }
      return v;
    },
    write: async (pathOrFiles: string | Array<{ path: string; data: string }>, data?: string) => {
      const r = need(this.sandboxId);
      const list = typeof pathOrFiles === 'string' ? [{ path: pathOrFiles, data: data ?? '' }] : pathOrFiles;
      for (const f of list) r.files.set(f.path, typeof f.data === 'string' ? f.data : String(f.data));
      const infos = list.map((f) => ({ name: f.path.split('/').pop() ?? f.path, path: f.path, type: 'file' }));
      return typeof pathOrFiles === 'string' ? infos[0] : infos;
    },
    list: async (dir: string) => {
      const r = need(this.sandboxId);
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      const seen = new Map<string, { name: string; path: string; type: 'file' | 'dir' }>();
      for (const p of r.files.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const [head, ...tail] = rest.split('/');
        if (!head) continue;
        seen.set(head, { name: head, path: prefix + head, type: tail.length ? 'dir' : 'file' });
      }
      return [...seen.values()];
    },
    remove: async (path: string) => {
      const r = need(this.sandboxId);
      for (const p of [...r.files.keys()]) if (p === path || p.startsWith(`${path}/`)) r.files.delete(p);
    },
    exists: async (path: string) => need(this.sandboxId).files.has(path),
  };

  commands = {
    run: async (cmd: string, opts?: { background?: boolean }) => {
      need(this.sandboxId);
      const res = mockCommand(cmd);
      if (opts?.background) return { pid: 1, ...res, disconnect: async () => {}, kill: async () => true, wait: async () => res };
      return res;
    },
  };

  getHost(port: number): string {
    return `${port}-${this.sandboxId}.mock.local`;
  }
  async setTimeout(ms: number): Promise<void> {
    const r = need(this.sandboxId);
    r.info.endAt = new Date(Date.now() + ms);
  }
  async pause(): Promise<boolean> {
    const r = store.get(this.sandboxId);
    if (!r || r.info.state === 'paused') return false;
    r.info.state = 'paused';
    return true;
  }
  async kill(): Promise<boolean> {
    return store.delete(this.sandboxId);
  }
  async getInfo(): Promise<SandboxInfoLite> {
    return { ...need(this.sandboxId).info };
  }
  async screenshot(): Promise<Uint8Array> {
    return Buffer.from(MOCK_JPEG_BASE64, 'base64');
  }
}

function mockCommand(cmd: string): CommandResult {
  const t = cmd.trim();
  if (t.startsWith('bdrv ')) return ok(JSON.stringify(mockBdrv(t.slice(5).trim())));
  if (/^(cd [^&;|]+ && )?(npm|npx tsc|npx vite build|npx vite|pnpm|node)\b/.test(t)) return ok('');
  if (/^(ls|cat|echo|pwd|mkdir|true)\b/.test(t)) return ok('');
  return ok('');
}

function newId(): string {
  // Same shape as E2B ids (lowercase alnum, 20 chars).
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...randomBytes(20)].map((b) => alphabet[b % alphabet.length]).join('');
}

function create(o: CreateOptions): FakeSandbox {
  const now = Date.now();
  // Idempotency: same key returns the same sandbox.
  for (const r of store.values()) {
    if (r.info.metadata.__idem === o.idempotencyKey) return new FakeSandbox(r.info.sandboxId);
  }
  const id = newId();
  store.set(id, {
    kind: o.metadata.kind ?? 'code',
    files: new Map(),
    info: {
      sandboxId: id,
      metadata: { ...o.metadata, __idem: o.idempotencyKey },
      state: 'running',
      startedAt: new Date(now),
      endAt: new Date(now + o.timeoutMs),
      cpuCount: 2,
      memoryMB: o.metadata.kind === 'desktop' || o.metadata.kind === 'device' ? 4096 : o.metadata.kind === 'android' ? 6144 : 2048,
    },
  });
  return new FakeSandbox(id);
}

function publicInfo(r: MockRecord): SandboxInfoLite {
  const { __idem: _drop, ...metadata } = r.info.metadata;
  void _drop;
  return { ...r.info, metadata };
}

export const mockBackend: SandboxBackend = {
  mock: true,
  async list(_apiKey, query) {
    const states = query.state ?? ['running', 'paused'];
    return [...store.values()]
      .filter((r) => states.includes(r.info.state))
      .filter((r) => Object.entries(query.metadata ?? {}).every(([k, v]) => r.info.metadata[k] === v))
      .map(publicInfo);
  },
  async getInfo(_apiKey, id) {
    const r = store.get(id);
    return r ? publicInfo(r) : null;
  },
  async createCode(_apiKey, o) {
    return create(o) as unknown as Sandbox;
  },
  async createDesktop(_apiKey, o) {
    return create(o) as unknown as DesktopSandbox;
  },
  async connect(_apiKey, id, timeoutMs) {
    const r = store.get(id);
    if (!r) throw new SandboxError('Sandbox not found.', 404, 'not_found');
    if (r.info.state === 'paused') {
      r.info.state = 'running';
      r.info.startedAt = new Date();
    }
    r.info.endAt = new Date(Math.max(r.info.endAt.getTime(), Date.now() + timeoutMs));
    return new FakeSandbox(id) as unknown as Sandbox;
  },
  async connectDesktop(apiKey, id, timeoutMs) {
    return (await this.connect(apiKey, id, timeoutMs)) as unknown as DesktopSandbox;
  },
  async pause(_apiKey, id) {
    const r = store.get(id);
    if (r) r.info.state = 'paused';
  },
  async kill(_apiKey, id) {
    store.delete(id);
  },
  async setTimeout(_apiKey, id, ms) {
    const r = store.get(id);
    if (!r) throw new SandboxError('Sandbox not found.', 404, 'not_found');
    r.info.endAt = new Date(Date.now() + ms);
  },
  previewUrl(sandbox) {
    return `/sandbox-mock/preview?id=${encodeURIComponent(sandbox.sandboxId)}`;
  },
  async streamUrl(desktop, interactive) {
    return `/sandbox-mock/vnc?id=${encodeURIComponent(desktop.sandboxId)}${interactive ? '' : '&view_only=true'}`;
  },
};
