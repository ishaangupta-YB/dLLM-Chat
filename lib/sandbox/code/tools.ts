import 'server-only';
// Agent tools for the Vite sandbox engine. They act on the project at
// /home/user/app inside the owner's E2B sandbox:
//   read_file, write_file, edit_file, delete_file, list_files,
//   run_command, install_packages, dev_logs, check
// Every mutation is streamed as a `file` event so the browser mirror (the
// only persistence, there is no DB) stays complete; command output goes out
// as capped `log` events. Commands are always built from a validated argv
// with single-quoting, never by pasting model text into a shell string.
import type { Sandbox } from 'e2b';
import type { AgentTool, ApprovalDecision, ToolContext } from '@/lib/agent/types';
import { safeFetch } from '@/lib/agent/net/safe-fetch';
import { applySearchReplace, byteLength, validateContent } from '@/lib/code-agent/files';
import { touch } from '@/lib/sandbox/server';
import type { SandboxKind } from '@/lib/sandbox/policy';
import { createLogStreamer, emitLog, type LogBudget } from './logs';
import { absPath, APP_DIR, EXCLUDED_DIRS, validateSandboxPath, VITE_LIMITS, VITE_LOG } from './paths';
import {
  commandDecision,
  MAX_PACKAGES_PER_CALL,
  packagesNeedApproval,
  parsePackageSpec,
  POPULAR_WEEKLY_DOWNLOADS,
  type PackageSpec,
} from './policy';
import { shellJoin, stripAnsi, tail, tokenizeCommand } from './shell';

export interface SandboxCodeState {
  /** Paths written or deleted during this request, in order. */
  changed: string[];
  /** Log event budget for this request. */
  logs: LogBudget;
}

export interface SandboxCodeToolsOptions {
  sandbox: Sandbox;
  state: SandboxCodeState;
  /** Sandbox kind for touch() (idle timer policy). */
  kind?: SandboxKind;
  /** Weekly npm downloads for a package, null when unknown (tests inject this). */
  fetchDownloads?: (name: string, signal?: AbortSignal) => Promise<number | null>;
}

export const COMMAND_TIMEOUT_MS = 120_000;
export const INSTALL_TIMEOUT_MS = 180_000;
export const CHECK_TIMEOUT_MS = 150_000;
const OUTPUT_TAIL_CHARS = 6_000;
const DEV_LOG_MAX_LINES = 200;
const DEV_LOG_MAX_CHARS = 8_000;
const DOWNLOADS_TIMEOUT_MS = 4_000;
const CONFIG_FILES = ['package.json', 'index.html', 'vite.config.ts', 'tsconfig.json'];

function fail(msg: string): never {
  throw new Error(msg);
}

function mustPath(raw: unknown, write = false): string {
  const p = validateSandboxPath(raw, { write });
  if (!p.ok) fail(p.error);
  return p.path;
}

/* ------------------------------------------------------- npm downloads */

const downloadsCache = new Map<string, { n: number | null; exp: number }>();

/** api.npmjs.org weekly downloads; null on any failure (fail closed: approval). */
export async function npmWeeklyDownloads(name: string, signal?: AbortSignal): Promise<number | null> {
  const hit = downloadsCache.get(name);
  if (hit && hit.exp > Date.now()) return hit.n;
  let n: number | null = null;
  try {
    const timeout = AbortSignal.timeout(DOWNLOADS_TIMEOUT_MS);
    const res = await safeFetch(`https://api.npmjs.org/downloads/point/last-week/${name}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: 'application/json' },
    });
    if (res.ok) {
      const json = (await res.json()) as { downloads?: unknown };
      n = typeof json.downloads === 'number' && Number.isFinite(json.downloads) ? json.downloads : null;
    }
  } catch {
    n = null;
  }
  // Successful lookups are cached for an hour, failures for a minute.
  downloadsCache.set(name, { n, exp: Date.now() + (n === null ? 60_000 : 3_600_000) });
  if (downloadsCache.size > 500) downloadsCache.delete(downloadsCache.keys().next().value!);
  return n;
}

/* ------------------------------------------------------------ commands */

export interface CommandOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function isExitError(e: unknown): e is CommandOutcome {
  return !!e && typeof e === 'object' && typeof (e as { exitCode?: unknown }).exitCode === 'number';
}

/** Run an argv in the project directory; non-zero exits resolve (not throw). */
export async function runArgv(
  sandbox: Sandbox,
  argv: readonly string[],
  opts: { timeoutMs: number; signal?: AbortSignal; onStdout?: (d: string) => void; onStderr?: (d: string) => void },
): Promise<CommandOutcome> {
  try {
    const r = await sandbox.commands.run(shellJoin(argv), {
      cwd: APP_DIR,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onStdout: opts.onStdout,
      onStderr: opts.onStderr,
    });
    return { exitCode: r.exitCode, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } catch (e) {
    if (isExitError(e)) return { exitCode: e.exitCode, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    const name = (e as Error)?.name ?? '';
    if (/timeout/i.test(name) || /timed? ?out/i.test((e as Error)?.message ?? '')) {
      fail(`Command timed out after ${Math.round(opts.timeoutMs / 1000)} s.`);
    }
    throw e;
  }
}

function summarize(o: CommandOutcome): string {
  const out = stripAnsi([o.stdout.trim(), o.stderr.trim()].filter(Boolean).join('\n')).trim();
  return out ? tail(out, OUTPUT_TAIL_CHARS) : '(no output)';
}

/* ---------------------------------------------------------- file walker */

export interface FileEntry {
  path: string;
  size: number;
}

/** Breadth-first listing under `dir` (relative), skipping excluded directories and dotfiles. */
export async function walkProject(sandbox: Sandbox, dir = '', max: number = VITE_LIMITS.listMaxEntries): Promise<{ files: FileEntry[]; truncated: boolean }> {
  const files: FileEntry[] = [];
  const queue = [dir];
  let truncated = false;
  while (queue.length) {
    const rel = queue.shift()!;
    const entries = await sandbox.files.list(rel ? absPath(rel) : APP_DIR, { depth: 1 });
    for (const e of entries) {
      const name = e.name;
      if (name.startsWith('.') || (EXCLUDED_DIRS as readonly string[]).includes(name)) continue;
      const p = rel ? `${rel}/${name}` : name;
      if (e.type === 'dir') {
        if (p.split('/').length <= 8) queue.push(p);
      } else if (e.type === 'file') {
        if (files.length >= max) {
          truncated = true;
          break;
        }
        files.push({ path: p, size: (e as { size?: number }).size ?? 0 });
      }
    }
    if (truncated) break;
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, truncated };
}

/* ---------------------------------------------------------------- tools */

const pathParam = { type: 'string', description: 'Path relative to the project root, e.g. src/App.tsx' };
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Did `next` change package.json "scripts" compared to `prev`? Unparseable counts as changed. */
export function scriptsChanged(prev: string | null, next: string): boolean {
  const scripts = (s: string | null) => {
    if (s === null) return {};
    try {
      const j = JSON.parse(s) as { scripts?: unknown };
      return j && typeof j === 'object' ? (j.scripts ?? {}) : null;
    } catch {
      return null;
    }
  };
  const a = scripts(prev);
  const b = scripts(next);
  if (b === null) return false; // invalid JSON: npm fails, nothing runs
  return JSON.stringify(a) !== JSON.stringify(b);
}

export function createSandboxCodeTools(opts: SandboxCodeToolsOptions): AgentTool[] {
  const { sandbox, state } = opts;
  const kind = opts.kind ?? 'code';
  const getDownloads = opts.fetchDownloads ?? npmWeeklyDownloads;
  const sid = sandbox.sandboxId;

  const keepAlive = async () => {
    try {
      await touch(sandbox, kind);
    } catch {
      /* best effort: the heartbeat also extends the timer */
    }
  };
  const markChanged = (p: string) => {
    if (!state.changed.includes(p)) state.changed.push(p);
  };
  const readText = async (p: string): Promise<string | null> => {
    try {
      return await sandbox.files.read(absPath(p), { format: 'text' });
    } catch (e) {
      if (/not.?found|no such file|does not exist/i.test(`${(e as Error)?.name} ${(e as Error)?.message}`)) return null;
      throw e;
    }
  };
  const writeText = async (p: string, content: string, ctx: ToolContext) => {
    await sandbox.files.write(absPath(p), content);
    markChanged(p);
    ctx.emit({ t: 'file', path: p, content });
  };
  /** package.json edits that change "scripts" need approval (npm run is allow-listed). */
  const packageJsonApproval = async (p: string, next: () => Promise<string | null>): Promise<ApprovalDecision> => {
    if (p !== 'package.json') return null;
    const prev = await readText(p);
    const content = await next();
    if (content === null || !scriptsChanged(prev, content)) return null;
    return {
      kind: 'approve',
      request: {
        title: 'Change the npm scripts in package.json',
        detail: 'Scripts run without asking via "npm run". New scripts:\n' + JSON.stringify((JSON.parse(content) as { scripts?: unknown }).scripts ?? {}, null, 2).slice(0, 1500),
        risk: 'medium',
        sandboxId: sid,
      },
    };
  };

  const read_file: AgentTool = {
    name: 'read_file',
    description: 'Read a project file (text).',
    parameters: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: pathParam } },
    label: (a) => `Reading ${str(a.path) || 'file'}`,
    timeoutMs: 30_000,
    async execute(args) {
      await keepAlive();
      const p = mustPath(args.path);
      const content = await readText(p);
      if (content === null) fail(`File ${p} does not exist.`);
      return { content, display: `${p} · ${content.split('\n').length} lines` };
    },
  };

  const write_file: AgentTool = {
    name: 'write_file',
    sequential: true,
    description:
      'Create or overwrite a project file with its COMPLETE content (parent folders are created). Never abbreviate or use placeholders.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'content'],
      properties: { path: pathParam, content: { type: 'string', description: 'The full file content.' } },
    },
    label: (a) => `Writing ${str(a.path) || 'file'}`,
    timeoutMs: 30_000,
    approval: async (args) => {
      const p = validateSandboxPath(args.path, { write: true });
      if (!p.ok || typeof args.content !== 'string') return null; // execute reports the error
      return packageJsonApproval(p.path, async () => args.content as string);
    },
    async execute(args, ctx) {
      await keepAlive();
      const p = mustPath(args.path, true);
      const c = validateContent(args.content);
      if (!c.ok) fail(c.error);
      const content = args.content as string;
      const existed = (await readText(p)) !== null;
      await writeText(p, content, ctx);
      const lines = content.split('\n').length;
      return {
        content: `${existed ? 'Updated' : 'Created'} ${p} (${lines} lines, ${byteLength(content)} bytes).`,
        display: `${existed ? 'Updated' : 'Created'} ${p} · ${lines} lines`,
      };
    },
  };

  const edit_file: AgentTool = {
    name: 'edit_file',
    sequential: true,
    description:
      'Replace one exact snippet in an existing file. `search` must match the current content exactly once (whitespace included); include a few surrounding lines to make it unique.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'search', 'replace'],
      properties: {
        path: pathParam,
        search: { type: 'string', description: 'Exact text to find (must occur exactly once).' },
        replace: { type: 'string', description: 'Replacement text.' },
      },
    },
    label: (a) => `Editing ${str(a.path) || 'file'}`,
    timeoutMs: 30_000,
    approval: async (args) => {
      const p = validateSandboxPath(args.path, { write: true });
      if (!p.ok || typeof args.search !== 'string' || typeof args.replace !== 'string') return null;
      return packageJsonApproval(p.path, async () => {
        const cur = await readText(p.path);
        if (cur === null) return null;
        const r = applySearchReplace(cur, args.search as string, args.replace as string);
        return r.ok ? r.content : null;
      });
    },
    async execute(args, ctx) {
      await keepAlive();
      const p = mustPath(args.path, true);
      if (typeof args.search !== 'string' || typeof args.replace !== 'string') fail('search and replace must be strings.');
      const current = await readText(p);
      if (current === null) fail(`File ${p} does not exist. Use write_file to create it.`);
      const r = applySearchReplace(current, args.search as string, args.replace as string);
      if (!r.ok) fail(r.error);
      const c = validateContent(r.content);
      if (!c.ok) fail(c.error);
      await writeText(p, r.content, ctx);
      const delta = r.content.split('\n').length - current.split('\n').length;
      return { content: `Edited ${p}.`, display: `Edited ${p}${delta ? ` · ${delta > 0 ? '+' : ''}${delta} lines` : ''}` };
    },
  };

  const delete_file: AgentTool = {
    name: 'delete_file',
    sequential: true,
    description: 'Delete a project file.',
    parameters: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: pathParam } },
    label: (a) => `Deleting ${str(a.path) || 'file'}`,
    timeoutMs: 30_000,
    approval: (args) => {
      const p = validateSandboxPath(args.path, { write: true });
      if (!p.ok || !CONFIG_FILES.includes(p.path)) return null;
      return {
        kind: 'approve',
        request: { title: `Delete ${p.path}`, detail: `${p.path} is a project configuration file. Deleting it can break the app.`, risk: 'low', sandboxId: sid },
      };
    },
    async execute(args, ctx) {
      await keepAlive();
      const p = mustPath(args.path, true);
      if ((await readText(p)) === null) fail(`File ${p} does not exist.`);
      await sandbox.files.remove(absPath(p));
      markChanged(p);
      ctx.emit({ t: 'file', path: p, deleted: true });
      return { content: `Deleted ${p}.` };
    },
  };

  const list_files: AgentTool = {
    name: 'list_files',
    description: 'List project files with sizes (node_modules, dist and .git are excluded). Optionally only under a folder.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { dir: { type: 'string', description: 'Folder relative to the project root, e.g. src/components. Default: whole project.' } },
    },
    label: (a) => (str(a.dir) ? `Listing ${str(a.dir)}` : 'Listing files'),
    timeoutMs: 30_000,
    async execute(args) {
      await keepAlive();
      let dir = str(args.dir).trim().replace(/^\.\/?/, '').replace(/\/+$/, '');
      if (dir) {
        if (!/^[\w-]+(\/[\w-]+)*$/.test(dir) || dir.split('/').some((s) => (EXCLUDED_DIRS as readonly string[]).includes(s))) {
          fail('dir must be a project folder like src/components (no "..", node_modules, dist or .git).');
        }
      } else dir = '';
      const { files, truncated } = await walkProject(sandbox, dir);
      if (!files.length) return { content: dir ? `${dir} is empty.` : 'The project is empty.' };
      return {
        content: files.map((f) => `${f.path} (${f.size} bytes)`).join('\n') + (truncated ? `\n…[listing truncated at ${files.length} files]` : ''),
        display: `${files.length}${truncated ? '+' : ''} file${files.length === 1 ? '' : 's'}`,
      };
    },
  };

  const streamed = (ctx: ToolContext) => {
    const s = createLogStreamer(state.logs, ctx.emit);
    return { streamer: s, onStdout: (d: string) => s.push('stdout', d), onStderr: (d: string) => s.push('stderr', d) };
  };

  const run_command: AgentTool = {
    name: 'run_command',
    sequential: true,
    description:
      'Run ONE simple command in the project folder (no pipes, redirects, globs, variables or "&&"). Runs without asking: npm run <script>, npm ls, npx vite ..., npx tsc ..., ls, cat, head, tail, wc. Anything else asks the user first. Times out after 120 s; do not start long-running servers (the dev server is already running).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: { command: { type: 'string', description: 'e.g. "npx tsc --noEmit" or "npm run build"' } },
    },
    label: (a) => `Running ${str(a.command).slice(0, 60) || 'command'}`,
    timeoutMs: COMMAND_TIMEOUT_MS + 10_000,
    approval: (args) => {
      const t = tokenizeCommand(args.command);
      if (!t.ok) return { kind: 'block', message: t.error };
      const d = commandDecision(t.argv);
      if (d.kind === 'allow') return null;
      const shown = shellJoin(t.argv);
      return {
        kind: 'approve',
        request: { title: `Run \`${shown.slice(0, 120)}\``, detail: `The agent wants to run this command in your sandbox (${d.reason}):\n${shown}`, risk: 'medium', sandboxId: sid },
      };
    },
    async execute(args, ctx) {
      await keepAlive();
      const t = tokenizeCommand(args.command);
      if (!t.ok) fail(t.error);
      const { streamer, onStdout, onStderr } = streamed(ctx);
      emitLog(state.logs, ctx.emit, 'stdout', `$ ${shellJoin(t.argv)}\n`);
      try {
        const o = await runArgv(sandbox, t.argv, { timeoutMs: COMMAND_TIMEOUT_MS, signal: ctx.signal, onStdout, onStderr });
        return { content: `Exit code ${o.exitCode}.\n${summarize(o)}`, display: `exit ${o.exitCode}` };
      } finally {
        streamer.close();
      }
    },
  };

  const install_packages: AgentTool = {
    name: 'install_packages',
    sequential: true,
    description: `Install npm packages into the project (npm install --save). Up to ${MAX_PACKAGES_PER_CALL} per call, e.g. ["zustand", "date-fns@4.1.0", "@tanstack/react-query"]. Popular packages install directly; others ask the user. Never install packages that are already in package.json.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['packages'],
      properties: { packages: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_PACKAGES_PER_CALL } },
    },
    label: (a) => `Installing ${Array.isArray(a.packages) ? a.packages.slice(0, 3).join(', ') : 'packages'}`,
    timeoutMs: INSTALL_TIMEOUT_MS + 10_000,
    approval: async (args) => {
      const parsed = parsePackages(args.packages);
      if (!parsed.ok) return { kind: 'block', message: parsed.error };
      const downloads = await Promise.all(parsed.pkgs.map(async (p) => ({ name: p.name, downloads: await getDownloads(p.name).catch(() => null) })));
      const risky = packagesNeedApproval(downloads);
      if (!risky.length) return null;
      return {
        kind: 'approve',
        request: {
          title: `Install ${risky.join(', ')}`,
          detail: `These packages have ${POPULAR_WEEKLY_DOWNLOADS.toLocaleString('en-US')} or fewer weekly downloads on npm, or could not be checked:\n${downloads
            .filter((d) => risky.includes(d.name))
            .map((d) => `- ${d.name}: ${d.downloads === null ? 'unknown' : d.downloads.toLocaleString('en-US') + ' / week'}`)
            .join('\n')}\nInstall packages only if you trust them.`,
          risk: 'medium',
          sandboxId: sid,
        },
      };
    },
    async execute(args, ctx) {
      await keepAlive();
      const parsed = parsePackages(args.packages);
      if (!parsed.ok) fail(parsed.error);
      const argv = ['npm', 'install', '--save', '--no-audit', '--no-fund', ...parsed.pkgs.map((p) => p.spec)];
      const { streamer, onStdout, onStderr } = streamed(ctx);
      emitLog(state.logs, ctx.emit, 'stdout', `$ ${shellJoin(argv)}\n`);
      try {
        const o = await runArgv(sandbox, argv, { timeoutMs: INSTALL_TIMEOUT_MS, signal: ctx.signal, onStdout, onStderr });
        if (o.exitCode !== 0) return { content: `npm install failed (exit ${o.exitCode}).\n${summarize(o)}`, display: `failed · exit ${o.exitCode}` };
      } finally {
        streamer.close();
      }
      // Mirror the updated manifest (the lockfile stays in the sandbox).
      const pkg = await readText('package.json');
      if (pkg !== null && validateContent(pkg).ok) {
        markChanged('package.json');
        ctx.emit({ t: 'file', path: 'package.json', content: pkg });
      }
      const names = parsed.pkgs.map((p) => p.spec).join(', ');
      return { content: `Installed ${names}.`, display: `Installed ${names}` };
    },
  };

  const dev_logs: AgentTool = {
    name: 'dev_logs',
    sequential: true,
    description: 'Show the last lines of the Vite dev server log (compile errors, HMR updates). Use after changes to catch runtime build errors.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { lines: { type: 'integer', minimum: 1, maximum: DEV_LOG_MAX_LINES, description: `Lines from the end (default 60, max ${DEV_LOG_MAX_LINES}).` } },
    },
    label: () => 'Reading dev server logs',
    timeoutMs: 30_000,
    async execute(args, ctx) {
      await keepAlive();
      const n = Math.min(DEV_LOG_MAX_LINES, Math.max(1, Math.floor(typeof args.lines === 'number' ? args.lines : 60)));
      const o = await runArgv(sandbox, ['tail', '-n', String(n), VITE_LOG], { timeoutMs: 15_000, signal: ctx.signal });
      if (o.exitCode !== 0) return { content: `No dev server log yet (${stripAnsi(o.stderr).trim().slice(0, 200) || `exit ${o.exitCode}`}).` };
      const text = stripAnsi(o.stdout).trim();
      return { content: text ? tail(text, DEV_LOG_MAX_CHARS) : 'The dev server log is empty.', display: `${text.split('\n').length} lines` };
    },
  };

  const check: AgentTool = {
    name: 'check',
    sequential: true,
    description: 'Type-check and lint the project (npm run check). Returns "Check passed." or the errors. Run it after every set of changes and fix what it reports.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    label: () => 'Checking the project',
    timeoutMs: CHECK_TIMEOUT_MS + 10_000,
    async execute(_args, ctx) {
      await keepAlive();
      const { streamer, onStdout, onStderr } = streamed(ctx);
      emitLog(state.logs, ctx.emit, 'stdout', '$ npm run check\n');
      try {
        const o = await runArgv(sandbox, ['npm', 'run', 'check'], { timeoutMs: CHECK_TIMEOUT_MS, signal: ctx.signal, onStdout, onStderr });
        if (o.exitCode === 0) return { content: 'Check passed.', display: 'passed' };
        return { content: `Check failed (exit ${o.exitCode}):\n${summarize(o)}`, display: `failed · exit ${o.exitCode}` };
      } finally {
        streamer.close();
      }
    },
  };

  return [read_file, write_file, edit_file, delete_file, list_files, run_command, install_packages, dev_logs, check];
}

function parsePackages(raw: unknown): { ok: true; pkgs: PackageSpec[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || !raw.length) return { ok: false, error: 'packages must be a non-empty array of package names.' };
  if (raw.length > MAX_PACKAGES_PER_CALL) return { ok: false, error: `At most ${MAX_PACKAGES_PER_CALL} packages per call.` };
  const pkgs: PackageSpec[] = [];
  for (const r of raw) {
    const p = parsePackageSpec(r);
    if (!p.ok) return { ok: false, error: p.error };
    if (!pkgs.some((x) => x.name === p.pkg.name)) pkgs.push(p.pkg);
  }
  return { ok: true, pkgs };
}
