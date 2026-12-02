// Browser tools for the browser subagent (plan.md 2.2, CONTRACTS.md "bdrv").
//
// Every action runs the in-sandbox driver:
//   desktop.commands.run('bdrv ' + base64url(JSON.stringify(cmd)), { timeoutMs })
// Model text only ever travels inside the base64url payload, never in a shell
// string. The driver prints one JSON line; we parse it defensively, truncate,
// wrap page content as untrusted data, and return a fresh compact snapshot
// after actions so the model always acts on current refs.
//
// No 'server-only' import: this module is also used by scripts/browser-eval.ts
// (plain Node) and only imports types from lib/agent.
import type { AgentTool, ApprovalDecision, ToolResult } from '@/lib/agent/types';
import type { SourceRef } from '@/lib/types';

/** The part of an @e2b/desktop Sandbox the browser tools use (structural, easy to mock). */
export interface DesktopLike {
  commands: {
    run(cmd: string, opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  files: {
    read(path: string): Promise<string>;
    write(path: string, data: string): Promise<unknown>;
  };
}

export type DriverCommand =
  | { cmd: 'goto'; url: string }
  | { cmd: 'snapshot' }
  | { cmd: 'click'; ref: string }
  | { cmd: 'type'; ref: string; text: string; submit?: boolean; allowSensitive?: boolean }
  | { cmd: 'select'; ref: string; value: string }
  | { cmd: 'scroll'; direction: 'up' | 'down' }
  | { cmd: 'back' }
  | { cmd: 'tabs' }
  | { cmd: 'tab'; index: number }
  | { cmd: 'text' }
  | { cmd: 'screenshot' }
  | { cmd: 'inspect'; ref: string }
  | { cmd: 'press'; key: string }
  | { cmd: 'download'; url?: string; ref?: string };

/** {{name}} placeholders for caller-declared secrets (MCP browser tasks). */
const SECRET_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,39})\s*\}\}/g;

/** Replace declared {{name}} placeholders with their values. used: at least one was replaced. */
export function fillSecrets(text: string, secrets: Record<string, string> | undefined): { text: string; used: boolean } {
  if (!secrets) return { text, used: false };
  let used = false;
  const out = text.replace(SECRET_RE, (m, key: string) => {
    if (!Object.hasOwn(secrets, key)) return m;
    used = true;
    return secrets[key];
  });
  return { text: out, used };
}

/** True when the text is only declared secret placeholders (and whitespace). */
export function isOnlySecrets(text: string, secrets: Record<string, string> | undefined): boolean {
  if (!secrets) return false;
  let found = false;
  const rest = text.replace(SECRET_RE, (m, key: string) => {
    if (!Object.hasOwn(secrets, key)) return m;
    found = true;
    return '';
  });
  return found && rest.trim() === '';
}

export type DriverResult = { ok: true; url?: string; title?: string; [k: string]: unknown } | { ok: false; error: string; url?: string; title?: string };

/** Fields of the driver's `inspect` result (CONTRACTS.md). */
export interface InspectInfo {
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  autocomplete?: string;
  sensitive: boolean;
  isSubmit: boolean;
  formHasPassword: boolean;
  formHasPayment: boolean;
  text: string;
  href?: string;
  domain?: string;
}

export const BROWSER_TOOL_PREFIX = 'browser_';
export const DRIVER_TIMEOUT_MS = 30_000;
/** Per-call caps on model-provided strings (keeps the command line small). */
export const LIMITS = { url: 2048, text: 2000, value: 500, ref: 24, summary: 4000, data: 8000 } as const;
/** Characters of page content returned to the model. */
export const SNAPSHOT_CHARS = 9000;
export const TEXT_CHARS = 8000;
/** Marker the subagent's prepareMessages uses to find full snapshots. */
export const PAGE_OPEN = '<page untrusted="true">';
const PAGE_CLOSE = '</page>';

const REF_RE = /^[A-Za-z0-9_-]{1,24}$/;
/**
 * Keys the agent may press. Enter and Space are excluded on purpose: they
 * activate the focused control and would bypass the click/type approval
 * policy (use `type` with submit:true or `click`).
 */
export const ALLOWED_KEYS = [
  'Tab',
  'Shift+Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Backspace',
] as const;

export function encodeCommand(cmd: DriverCommand): string {
  return 'bdrv ' + Buffer.from(JSON.stringify(cmd), 'utf8').toString('base64url');
}

/** Parse the driver's stdout: the last line that is a JSON object with a boolean `ok`. */
export function parseDriverOutput(stdout: string | undefined | null): DriverResult {
  const lines = String(stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{')) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { ok?: unknown }).ok === 'boolean') {
        const r = v as Record<string, unknown>;
        if (r.ok) return r as DriverResult;
        return { ...r, ok: false, error: str(r.error, 300) || 'The browser action failed.' } as DriverResult;
      }
    } catch {
      /* try an earlier line */
    }
  }
  return { ok: false, error: 'The browser driver returned no result.' };
}

/** Run one driver command. Never throws: transport errors become { ok:false }. */
export async function runDriver(desktop: DesktopLike, cmd: DriverCommand, timeoutMs = DRIVER_TIMEOUT_MS): Promise<DriverResult> {
  try {
    const r = await desktop.commands.run(encodeCommand(cmd), { timeoutMs });
    return parseDriverOutput(r?.stdout);
  } catch (err) {
    // e2b throws CommandExitError on a non-zero exit; it still carries stdout.
    const out = (err as { stdout?: unknown })?.stdout;
    if (typeof out === 'string' && out.trim()) return parseDriverOutput(out);
    return { ok: false, error: 'The browser is not responding. It may have been closed.' };
  }
}

export function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]` : s;
}

/** Wrap page-derived text so the model treats it as data and cannot close the tag. */
export function wrapPage(text: string): string {
  return `${PAGE_OPEN}\n${text.replace(/<\/page/gi, '<\\/page')}\n${PAGE_CLOSE}`;
}

/** One line, control characters removed (titles/URLs come from pages). */
function oneLine(s: unknown, max = 200): string {
  return str(s, max * 2)
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Normalise a URL the model gave: http(s) only, adds https:// to bare hosts. */
export function normalizeUrl(input: unknown): string | null {
  let s = str(input, LIMITS.url + 1).trim();
  if (!s || s.length > LIMITS.url) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function asInspect(r: DriverResult): InspectInfo | null {
  if (!r.ok) return null;
  const x = r as Record<string, unknown>;
  return {
    role: oneLine(x.role, 40),
    name: oneLine(x.name, 160),
    tag: oneLine(x.tag, 20).toLowerCase(),
    inputType: typeof x.inputType === 'string' ? oneLine(x.inputType, 30).toLowerCase() : undefined,
    autocomplete: typeof x.autocomplete === 'string' ? oneLine(x.autocomplete, 60).toLowerCase() : undefined,
    sensitive: x.sensitive === true,
    isSubmit: x.isSubmit === true,
    formHasPassword: x.formHasPassword === true,
    formHasPayment: x.formHasPayment === true,
    text: oneLine(x.text, 200),
    href: typeof x.href === 'string' ? str(x.href, LIMITS.url) : undefined,
    domain: typeof x.domain === 'string' ? oneLine(x.domain, 255).toLowerCase() : undefined,
  };
}

/** Render a page snapshot for the model (header line + wrapped, truncated tree). */
export function formatSnapshot(r: DriverResult): string {
  if (!r.ok) return `Snapshot failed: ${r.error}`;
  const x = r as Record<string, unknown>;
  const body = truncate(str(x.snapshot, 200_000), SNAPSHOT_CHARS);
  const more = x.truncated === true ? '\n(The page is long: the snapshot was cut. Scroll or use extract for more.)' : '';
  return `URL: ${oneLine(r.url, 500)}\nTitle: ${oneLine(r.title)}\n${wrapPage(body)}${more}`;
}

/** The approval hook shape the policy provides (lib/sandbox/browser/policy.ts). */
export type BrowserApprovalHook = (tool: string, args: Record<string, unknown>) => ApprovalDecision | Promise<ApprovalDecision>;

export interface BrowserToolsOptions {
  desktop: DesktopLike;
  /** Sandbox the tools act on (approval requests carry it). */
  sandboxId: string;
  /** Extend the sandbox idle timer (lib/sandbox/server touch). Called on every tool call. */
  touch: () => Promise<void> | void;
  /** Approval policy (createBrowserPolicy(...).approval). Omitted: no approvals (eval script only). */
  approval?: BrowserApprovalHook;
  /** Called after an action that may navigate succeeded (policy records the domain). */
  onNavigated?: (info: { tool: string; requestedUrl?: string; finalUrl?: string }) => Promise<void> | void;
  /** Called by allow_all_sites after the user approved it. */
  onAllowAll?: () => Promise<void> | void;
  /** Called by `done`. */
  onDone?: (result: { summary: string; data?: string }) => void;
  timeoutMs?: number;
  /**
   * Caller-declared secrets (MCP). The model types {{name}}; the real value
   * is substituted only in the driver command and may go into password fields.
   */
  secrets?: Record<string, string>;
  /** Offer browser_download (saves files to ~/Downloads with the page's cookies). */
  downloads?: boolean;
}

export interface DownloadedFile {
  path: string;
  name: string;
  size: number;
  mime: string;
  url: string;
}

export interface BrowserToolsState {
  /** Pages visited (deduplicated by URL), returned to the orchestrator as sources. */
  sources: SourceRef[];
  done?: { summary: string; data?: string };
  /** Files saved by browser_download. */
  downloads: DownloadedFile[];
}

const name = (n: string) => `${BROWSER_TOOL_PREFIX}${n}`;

/** Build the browser AgentTools. The returned state collects sources and the `done` result. */
export function createBrowserTools(opts: BrowserToolsOptions): { tools: AgentTool[]; state: BrowserToolsState } {
  const { desktop } = opts;
  const timeoutMs = opts.timeoutMs ?? DRIVER_TIMEOUT_MS;
  const state: BrowserToolsState = { sources: [], downloads: [] };

  const touch = () => {
    try {
      void Promise.resolve(opts.touch()).catch(() => {});
    } catch {
      /* best effort */
    }
  };
  const driver = (cmd: DriverCommand) => runDriver(desktop, cmd, timeoutMs);
  const record = (r: DriverResult) => {
    const url = typeof r.url === 'string' ? r.url : '';
    if (!/^https?:\/\//i.test(url)) return;
    if (state.sources.some((s) => s.url === url)) return;
    if (state.sources.length >= 20) return;
    state.sources.push({ url: url.slice(0, LIMITS.url), title: oneLine(r.title) || url.slice(0, 200) });
  };
  const snapshot = async () => {
    const r = await driver({ cmd: 'snapshot' });
    record(r);
    return r;
  };

  /** Run an action, then return "[action] ok -> url" plus a fresh snapshot. */
  const act = async (label: string, cmd: DriverCommand, navigates?: { tool: string; requestedUrl?: string }): Promise<ToolResult> => {
    touch();
    const r = await driver(cmd);
    if (!r.ok) {
      return { content: `[${label}] failed: ${oneLine(r.error, 300)}\nTake a fresh snapshot if the refs may be stale.`, display: `Failed: ${oneLine(r.error, 120)}` };
    }
    record(r);
    if (navigates) {
      try {
        await opts.onNavigated?.({ ...navigates, finalUrl: typeof r.url === 'string' ? r.url : undefined });
      } catch {
        /* recording an allowed domain is best effort */
      }
    }
    const snap = await snapshot();
    const where = oneLine(snap.url ?? r.url, 300);
    return {
      content: `[${label}] ok -> ${where}\n${formatSnapshot(snap)}`,
      display: `${label} -> ${where}`,
    };
  };

  const approvalFor = (tool: string) =>
    opts.approval ? (args: Record<string, unknown>) => opts.approval!(tool, args) : undefined;

  const refProp = { type: 'string', description: 'Element ref from the latest snapshot, e.g. "e12".' };
  const badRef = (ref: string): ToolResult | null =>
    REF_RE.test(ref) ? null : { content: 'Error: pass a ref from the latest snapshot, like "e12".' };

  const tools: AgentTool[] = [
    {
      name: name('snapshot'),
      description: 'Get the current page as an accessibility snapshot with element refs. Actions already return a fresh snapshot, so call this only when unsure.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Reading the page',
      timeoutMs,
      execute: async () => {
        touch();
        const r = await snapshot();
        return { content: formatSnapshot(r), display: r.ok ? `Snapshot of ${oneLine(r.url, 200)}` : `Failed: ${r.error}` };
      },
    },
    {
      name: name('goto'),
      description: 'Open a URL (http or https) in the current tab. Opening a site not in the task asks the user first.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'Absolute URL, e.g. https://example.com/search?q=x' } },
        required: ['url'],
        additionalProperties: false,
      },
      label: (a) => `Opening ${str(a.url, 120)}`,
      timeoutMs: timeoutMs + 15_000,
      approval: approvalFor(name('goto')),
      execute: async (args) => {
        const url = normalizeUrl(args.url);
        if (!url) return { content: 'Error: only http(s) URLs can be opened.' };
        return act(`goto ${url.slice(0, 200)}`, { cmd: 'goto', url }, { tool: name('goto'), requestedUrl: url });
      },
    },
    {
      name: name('click'),
      description: 'Click an element by ref. Returns the new page snapshot.',
      parameters: { type: 'object', properties: { ref: refProp }, required: ['ref'], additionalProperties: false },
      label: (a) => `Clicking ${str(a.ref, 24)}`,
      timeoutMs: timeoutMs + 15_000,
      approval: approvalFor(name('click')),
      execute: async (args) => {
        const ref = str(args.ref, LIMITS.ref);
        return badRef(ref) ?? act(`click ${ref}`, { cmd: 'click', ref }, { tool: name('click') });
      },
    },
    {
      name: name('type'),
      description:
        'Type text into an input by ref (replaces its value). submit:true presses Enter afterwards (e.g. a search box). Never type passwords or payment details.',
      parameters: {
        type: 'object',
        properties: { ref: refProp, text: { type: 'string' }, submit: { type: 'boolean' } },
        required: ['ref', 'text'],
        additionalProperties: false,
      },
      label: (a) => `Typing into ${str(a.ref, 24)}`,
      timeoutMs: timeoutMs + 15_000,
      approval: approvalFor(name('type')),
      execute: async (args) => {
        const ref = str(args.ref, LIMITS.ref);
        const bad = badRef(ref);
        if (bad) return bad;
        if (typeof args.text !== 'string') return { content: 'Error: text must be a string.' };
        if (args.text.length > LIMITS.text) return { content: `Error: text is longer than ${LIMITS.text} characters.` };
        const submit = args.submit === true;
        const filled = fillSecrets(args.text, opts.secrets);
        // The label shows the placeholder, never the secret.
        return act(
          `type ${ref}${submit ? ' + Enter' : ''}`,
          { cmd: 'type', ref, text: filled.text, submit, ...(filled.used ? { allowSensitive: true } : {}) },
          submit ? { tool: name('type') } : undefined,
        );
      },
    },
    {
      name: name('select'),
      description: 'Choose an option in a <select> by ref (value or visible label).',
      parameters: {
        type: 'object',
        properties: { ref: refProp, value: { type: 'string' } },
        required: ['ref', 'value'],
        additionalProperties: false,
      },
      label: (a) => `Selecting “${str(a.value, 60)}”`,
      timeoutMs,
      approval: approvalFor(name('select')),
      execute: async (args) => {
        const ref = str(args.ref, LIMITS.ref);
        const bad = badRef(ref);
        if (bad) return bad;
        const value = str(args.value, LIMITS.value);
        if (!value) return { content: 'Error: value is required.' };
        return act(`select ${ref}`, { cmd: 'select', ref, value });
      },
    },
    {
      name: name('scroll'),
      description: 'Scroll the page up or down by about one screen.',
      parameters: {
        type: 'object',
        properties: { direction: { type: 'string', enum: ['up', 'down'] } },
        required: ['direction'],
        additionalProperties: false,
      },
      label: (a) => `Scrolling ${a.direction === 'up' ? 'up' : 'down'}`,
      timeoutMs,
      execute: async (args) => act(`scroll ${args.direction === 'up' ? 'up' : 'down'}`, { cmd: 'scroll', direction: args.direction === 'up' ? 'up' : 'down' }),
    },
    {
      name: name('back'),
      description: 'Go back to the previous page in this tab.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Going back',
      timeoutMs,
      execute: async () => act('back', { cmd: 'back' }),
    },
    {
      name: name('tabs'),
      description: 'List open tabs (index, title, URL).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Listing tabs',
      timeoutMs,
      execute: async () => {
        touch();
        const r = await driver({ cmd: 'tabs' });
        if (!r.ok) return { content: `[tabs] failed: ${oneLine(r.error, 300)}` };
        const list = Array.isArray((r as Record<string, unknown>).tabs) ? ((r as Record<string, unknown>).tabs as unknown[]) : [];
        const lines = list.slice(0, 20).map((t, i) => {
          const o = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
          const idx = typeof o.index === 'number' ? o.index : i;
          return `${idx}${o.active ? ' (active)' : ''}: ${oneLine(o.title, 120)} - ${oneLine(o.url, 300)}`;
        });
        return { content: `[tabs]\n${wrapPage(lines.join('\n') || '(no tabs)')}` };
      },
    },
    {
      name: name('tab'),
      description: 'Switch to a tab by index (see tabs).',
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer', minimum: 0, maximum: 19 } },
        required: ['index'],
        additionalProperties: false,
      },
      label: (a) => `Switching to tab ${Number(a.index)}`,
      timeoutMs,
      execute: async (args) => {
        const index = Number(args.index);
        if (!Number.isInteger(index) || index < 0 || index > 19) return { content: 'Error: index must be an integer 0-19.' };
        return act(`tab ${index}`, { cmd: 'tab', index });
      },
    },
    {
      name: name('extract'),
      description: 'Get the visible text of the whole page (for reading articles, tables and lists). Prefer this over many scrolls.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Reading page text',
      timeoutMs,
      execute: async () => {
        touch();
        const r = await driver({ cmd: 'text' });
        if (!r.ok) return { content: `[extract] failed: ${oneLine(r.error, 300)}` };
        record(r);
        const text = truncate(str((r as Record<string, unknown>).text, 400_000), TEXT_CHARS);
        return { content: `[extract] ${oneLine(r.url, 300)}\n${wrapPage(text)}`, display: `Read text of ${oneLine(r.url, 200)}` };
      },
    },
    {
      name: name('press'),
      description: `Press a navigation key: ${ALLOWED_KEYS.join(', ')}. To submit, use type with submit:true or click the button.`,
      parameters: {
        type: 'object',
        properties: { key: { type: 'string', enum: [...ALLOWED_KEYS] } },
        required: ['key'],
        additionalProperties: false,
      },
      label: (a) => `Pressing ${str(a.key, 20)}`,
      timeoutMs,
      approval: approvalFor(name('press')),
      execute: async (args) => {
        const key = str(args.key, 20);
        if (!(ALLOWED_KEYS as readonly string[]).includes(key)) return { content: `Error: key must be one of ${ALLOWED_KEYS.join(', ')}.` };
        return act(`press ${key}`, { cmd: 'press', key });
      },
    },
    {
      name: name('allow_all_sites'),
      description:
        'Ask the user once to let you open any website for the rest of this session (instead of approving each new site). Use only when the task clearly needs many different sites.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Asking to allow all sites',
      timeoutMs,
      approval: approvalFor(name('allow_all_sites')),
      execute: async () => {
        touch();
        await opts.onAllowAll?.();
        return { content: 'All websites are allowed for this browser session.' };
      },
    },
    ...(opts.downloads
      ? [
          {
            name: name('download'),
            sequential: true,
            description:
              'Download a file (PDF, CSV, image, ...) by URL or by the ref of a link, using this browser session (cookies, login). Saves it for the caller and returns its name and size. Use this instead of clicking download buttons.',
            parameters: {
              type: 'object',
              properties: { url: { type: 'string', description: 'Absolute http(s) URL of the file.' }, ref: refProp },
              additionalProperties: false,
            },
            label: () => 'Downloading a file',
            timeoutMs: timeoutMs + 30_000,
            execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
              touch();
              const ref = typeof args.ref === 'string' ? str(args.ref, LIMITS.ref) : undefined;
              const url = typeof args.url === 'string' ? args.url.trim().slice(0, LIMITS.url) : undefined;
              if (ref && badRef(ref)) return badRef(ref)!;
              if (!ref && !url) return { content: 'Error: pass a url or a ref.' };
              if (state.downloads.length >= 10) return { content: 'Error: at most 10 downloads per task.' };
              const r = await runDriver(desktop, ref ? { cmd: 'download', ref } : { cmd: 'download', url }, timeoutMs + 25_000);
              if (!r.ok) return { content: `[download] failed: ${oneLine(r.error, 300)}`, display: `Download failed: ${oneLine(r.error, 120)}` };
              const file: DownloadedFile = {
                path: String(r.path ?? ''),
                name: oneLine(r.name, 120) || 'download',
                size: Number(r.size) || 0,
                mime: oneLine(r.mime, 100) || 'application/octet-stream',
                url: oneLine(r.url, LIMITS.url),
              };
              if (!/^\/home\/user\/Downloads\/[^/]+$/.test(file.path)) return { content: '[download] failed: unexpected path' };
              state.downloads.push(file);
              return { content: `[download] saved ${file.name} (${file.mime}, ${file.size} bytes)`, display: `Downloaded ${file.name}` };
            },
          } satisfies AgentTool,
        ]
      : []),
    {
      name: name('done'),
      description:
        'Finish the task. summary: what you found or did, with key facts and URLs. data: optional structured result as a JSON string (e.g. table rows).',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string' }, data: { type: 'string', description: 'Optional JSON string.' } },
        required: ['summary'],
        additionalProperties: false,
      },
      label: () => 'Finishing',
      execute: async (args, ctx) => {
        const summary = str(args.summary, LIMITS.summary).trim() || 'Finished.';
        let data: string | undefined;
        if (typeof args.data === 'string' && args.data.trim()) data = truncate(args.data.trim(), LIMITS.data);
        else if (args.data && typeof args.data === 'object') data = truncate(JSON.stringify(args.data), LIMITS.data);
        state.done = { summary, data };
        opts.onDone?.(state.done);
        // Stop the subagent loop: no further model call is needed.
        ctx.pause();
        return { content: 'Done. Your summary was returned.', display: summary.slice(0, 300) };
      },
    },
  ];
  // One shared page: even reads (snapshot, extract) must see earlier actions.
  return { tools: tools.map((t) => ({ ...t, sequential: true })), state };
}

export const BROWSER_TOOL_NAMES = [
  'snapshot',
  'goto',
  'click',
  'type',
  'select',
  'scroll',
  'back',
  'tabs',
  'tab',
  'extract',
  'press',
  'allow_all_sites',
  'done',
].map(name);

export function isBrowserToolName(n: string): boolean {
  return BROWSER_TOOL_NAMES.includes(n);
}
