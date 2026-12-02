import 'server-only';
// Agent tools for the Android engine. Files live in the builder sandbox
// (dllm-android-builder, Gradle project at /home/user/app); the app runs on an
// Android 16 device sandbox that is started on the first run_app. Every file
// mutation is streamed as a `file` event (the browser mirror is the only
// persistence); Gradle output goes out as capped `log` events.
import type { Sandbox } from 'e2b';
import type { ChatStreamEvent } from '@/lib/chat/protocol';
import type { AgentTool, ToolContext } from '@/lib/agent/types';
import { applySearchReplace, byteLength, validateContent } from '@/lib/code-agent/files';
import { touch } from '@/lib/sandbox/server';
import { ANDROID_BUILDER_TEMPLATE } from '@/lib/sandbox/templates';
import { createLogStreamer, emitLog, type LogBudget } from '@/lib/sandbox/code/logs';
import { stripAnsi } from '@/lib/sandbox/code/shell';
import {
  crashReport,
  DEVICE_KEYS,
  dumpUi,
  formatUi,
  installApk,
  isRunning,
  launchApp,
  logcat,
  pressKey,
  q,
  swipe,
  tap,
  typeText,
  type UiNode,
} from './device';
import { absAndroidPath, ANDROID_APP_DIR, ANDROID_EXCLUDED_DIRS, ANDROID_EXTENSIONS, ANDROID_LIMITS, validateAndroidPath } from './paths';

export const GRADLE_TIMEOUT_MS = 150_000;
const APK_URL_TTL_S = 3600;
const ERROR_LINES = 40;

/** Toolchain env (template envs do not reach commands.run; verified live). */
export const BUILDER_ENVS = {
  ANDROID_HOME: ANDROID_BUILDER_TEMPLATE.sdkDir,
  ANDROID_SDK_ROOT: ANDROID_BUILDER_TEMPLATE.sdkDir,
  GRADLE_USER_HOME: '/home/user/.gradle',
  JAVA_HOME: '/opt/java/openjdk',
  PATH: `/opt/gradle/bin:${ANDROID_BUILDER_TEMPLATE.sdkDir}/platform-tools:/opt/java/openjdk/bin:/usr/local/bin:/usr/bin:/bin`,
};

export interface AndroidState {
  changed: string[];
  logs: LogBudget;
  /** Files changed since the last successful build. */
  dirty: boolean;
  /** A successful debug build exists. */
  built: boolean;
  /** Last UI dump, for element numbers. */
  ui: UiNode[];
}

export const newAndroidState = (): AndroidState => ({ changed: [], logs: { sent: 0 }, dirty: true, built: false, ui: [] });

export interface AndroidToolsOptions {
  builder: Sandbox;
  state: AndroidState;
  /** Connect or start the device sandbox (and its live view). */
  device: () => Promise<Sandbox>;
  emit: (e: ChatStreamEvent) => void;
  appId?: string;
}

function fail(msg: string): never {
  throw new Error(msg);
}

function mustPath(raw: unknown): string {
  const p = validateAndroidPath(raw);
  if (!p.ok) fail(p.error);
  return p.path;
}

const str = (v: unknown, max = 20_000) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Compact Gradle failure: Kotlin/AAPT errors and the "What went wrong" block. */
export function summarizeGradleFailure(output: string): string {
  const lines = stripAnsi(output).split('\n');
  const errs = lines.filter((l) => !/^> (Task |Run with|Get more help)/.test(l) && /^e: |error:|^\s*> |What went wrong|Could not resolve|AAPT|Unresolved reference|FAILURE/.test(l));
  const pick = (errs.length ? errs : lines.slice(-ERROR_LINES)).map((l) => l.replace(`file://${ANDROID_APP_DIR}/`, '').replace(`${ANDROID_APP_DIR}/`, ''));
  return [...new Set(pick)].slice(0, ERROR_LINES).join('\n');
}

export function createAndroidTools(opts: AndroidToolsOptions): AgentTool[] {
  const { builder, state, emit } = opts;
  const appId = opts.appId ?? ANDROID_BUILDER_TEMPLATE.applicationId;
  const keepAlive = () => void touch(builder, 'android');

  const changed = (path: string) => {
    state.dirty = true;
    if (!state.changed.includes(path)) state.changed.push(path);
  };

  async function readText(rel: string): Promise<string | null> {
    try {
      return await builder.files.read(absAndroidPath(rel));
    } catch {
      return null;
    }
  }

  async function gradle(task: string, ctx: ToolContext): Promise<{ ok: boolean; output: string; seconds: number }> {
    keepAlive();
    const started = Date.now();
    const logs = createLogStreamer(state.logs, emit);
    emitLog(state.logs, emit, 'stdout', `$ gradle ${task}\n`);
    let output = '';
    let ok = false;
    try {
      const r = await builder.commands.run(`cd ${q(ANDROID_APP_DIR)} && gradle ${task} --console=plain --warning-mode=summary 2>&1`, {
        envs: BUILDER_ENVS,
        timeoutMs: GRADLE_TIMEOUT_MS,
        onStdout: (d) => {
          output += d;
          logs.push('stdout', d);
        },
      });
      ok = r.exitCode === 0;
    } catch (e) {
      const err = e as { stdout?: string; message?: string };
      if (err.stdout && !output) output = err.stdout;
      if (ctx.signal.aborted) throw e;
      if (/timed? ?out/i.test(err.message ?? '')) output += `\nThe build took longer than ${GRADLE_TIMEOUT_MS / 1000}s and was stopped.`;
    } finally {
      logs.close();
    }
    return { ok, output, seconds: Math.round((Date.now() - started) / 1000) };
  }

  async function build(ctx: ToolContext): Promise<{ ok: boolean; message: string }> {
    const r = await gradle('assembleDebug', ctx);
    if (!r.ok) return { ok: false, message: `BUILD FAILED (${r.seconds}s)\n${summarizeGradleFailure(r.output)}` };
    state.dirty = false;
    state.built = true;
    let size = '';
    try {
      const info = await builder.files.getInfo(ANDROID_BUILDER_TEMPLATE.apkPath);
      size = ` APK ${(Number(info.size) / 1048576).toFixed(1)} MB.`;
      const url = await builder.downloadUrl(ANDROID_BUILDER_TEMPLATE.apkPath, { useSignatureExpiration: APK_URL_TTL_S });
      emit({ t: 'artifact', kind: 'apk', url, name: 'app-debug.apk', bytes: Number(info.size) || undefined, expiresAt: Date.now() + APK_URL_TTL_S * 1000 });
    } catch {
      /* the build succeeded; the download link is best effort */
    }
    const warnings = (r.output.match(/^w: /gm) ?? []).length;
    return { ok: true, message: `BUILD SUCCESSFUL (${r.seconds}s).${size}${warnings ? ` ${warnings} Kotlin warning(s).` : ''}` };
  }

  async function screen(device: Sandbox): Promise<string> {
    const { nodes, foreground } = await dumpUi(device);
    state.ui = nodes;
    const fg = foreground && foreground !== appId ? `\n(Foreground app is ${foreground}, not ${appId}.)` : '';
    return `SCREEN (720x1280; tap by [number] or x,y)\n${formatUi(nodes, appId)}${fg}`;
  }

  const fileTools: AgentTool[] = [
    {
      name: 'list_files',
      description: 'List project files (source and Gradle files; build output is excluded).',
      parameters: { type: 'object', properties: { dir: { type: 'string', description: 'Optional subdirectory, e.g. "app/src/main".' } }, additionalProperties: false },
      label: () => 'Looking through the project',
      execute: async (args) => {
        keepAlive();
        const sub = typeof args.dir === 'string' && args.dir.trim() ? mustDir(args.dir) : '';
        const prune = ANDROID_EXCLUDED_DIRS.map((d) => `-name ${q(d)}`).join(' -o ');
        const exts = ANDROID_EXTENSIONS.map((e) => `-name ${q(`*.${e}`)}`).join(' -o ');
        const root = sub ? `${ANDROID_APP_DIR}/${sub}` : ANDROID_APP_DIR;
        const r = await builder.commands.run(`cd ${q(root)} && find . \\( ${prune} \\) -prune -o -type f \\( ${exts} \\) -printf '%P\\t%s\\n' | sort | head -${ANDROID_LIMITS.listMaxEntries}`, {
          timeoutMs: 20_000,
        });
        const rows = r.stdout.trim().split('\n').filter(Boolean).map((l) => {
          const [p, s] = l.split('\t');
          return `${sub ? `${sub}/` : ''}${p} (${s} bytes)`;
        });
        return { content: rows.length ? rows.join('\n') : '(no files)', display: `${rows.length} files` };
      },
    },
    {
      name: 'read_file',
      description: 'Read a project file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      execute: async (args) => {
        const path = mustPath(args.path);
        const text = await readText(path);
        if (text === null) fail(`${path} does not exist.`);
        return { content: text.length > 60_000 ? `${text.slice(0, 60_000)}\n…(truncated)` : text, display: `${path} (${byteLength(text)} bytes)` };
      },
    },
    {
      name: 'write_file',
      sequential: true,
      description: 'Create or overwrite a project file with its COMPLETE content.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const path = mustPath(args.path);
        const content = typeof args.content === 'string' ? args.content : fail('content must be a string.');
        const c = validateContent(content);
        if (!c.ok) fail(c.error);
        await builder.files.write(absAndroidPath(path), content);
        changed(path);
        emit({ t: 'file', path, content });
        return { content: `Wrote ${path} (${byteLength(content)} bytes).`, display: `${path}` };
      },
    },
    {
      name: 'edit_file',
      sequential: true,
      description: 'Replace one exact, unique snippet in a file (search must match the file exactly once).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, search: { type: 'string' }, replace: { type: 'string' } },
        required: ['path', 'search', 'replace'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const path = mustPath(args.path);
        const before = await readText(path);
        if (before === null) fail(`${path} does not exist. Use write_file to create it.`);
        const r = applySearchReplace(before, str(args.search, 200_000), str(args.replace, 200_000));
        if (!r.ok) fail(r.error);
        const c = validateContent(r.content);
        if (!c.ok) fail(c.error);
        await builder.files.write(absAndroidPath(path), r.content);
        changed(path);
        emit({ t: 'file', path, content: r.content });
        const delta = r.content.split('\n').length - before.split('\n').length;
        return { content: `Edited ${path}.`, display: `${path} · ${delta >= 0 ? '+' : ''}${delta} lines` };
      },
    },
    {
      name: 'delete_file',
      sequential: true,
      description: 'Delete a project file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      execute: async (args) => {
        const path = mustPath(args.path);
        await builder.files.remove(absAndroidPath(path)).catch(() => fail(`${path} does not exist.`));
        changed(path);
        emit({ t: 'file', path, deleted: true });
        return { content: `Deleted ${path}.` };
      },
    },
  ];

  const buildTools: AgentTool[] = [
    {
      name: 'gradle_build',
      sequential: true,
      timeoutMs: GRADLE_TIMEOUT_MS + 10_000,
      description:
        'Compile the app with Gradle (task "assembleDebug" by default; "testDebugUnitTest" runs unit tests, "lintDebug" runs Android lint). Returns BUILD SUCCESSFUL or the compiler errors with file:line. Fix every error and build again.',
      parameters: {
        type: 'object',
        properties: { task: { type: 'string', enum: ['assembleDebug', 'testDebugUnitTest', 'lintDebug'] } },
        additionalProperties: false,
      },
      execute: async (args, ctx) => {
        const task = args.task === 'testDebugUnitTest' || args.task === 'lintDebug' ? args.task : 'assembleDebug';
        if (task === 'assembleDebug') {
          const r = await build(ctx);
          return { content: r.message, display: r.message.split('\n')[0] };
        }
        const r = await gradle(task, ctx);
        const msg = r.ok ? `${task} passed (${r.seconds}s).` : `${task} FAILED (${r.seconds}s)\n${summarizeGradleFailure(r.output)}`;
        return { content: msg, display: msg.split('\n')[0] };
      },
    },
    {
      name: 'run_app',
      sequential: true,
      timeoutMs: GRADLE_TIMEOUT_MS + 90_000,
      description:
        'Build if needed, install the APK on the Android 16 device (720x1280), launch it, wait for it to settle, and report crashes or the visible screen. The user watches the device live. Use after every meaningful change.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, ctx) => {
        if (state.dirty || !state.built) {
          const b = await build(ctx);
          if (!b.ok) return { content: b.message, display: 'Build failed' };
        }
        const device = await opts.device();
        touch(device, 'device');
        const url = await builder.downloadUrl(ANDROID_BUILDER_TEMPLATE.apkPath, { useSignatureExpiration: 600 });
        const inst = await installApk(device, url);
        if (!inst.ok) return { content: inst.message, display: 'Install failed' };
        const launch = await launchApp(device, appId);
        if (!launch.ok) return { content: `Launch failed: ${launch.message}`, display: 'Launch failed' };
        await new Promise((r) => setTimeout(r, 2000));
        const crash = await crashReport(device, appId);
        if (crash || !(await isRunning(device, appId))) {
          return {
            content: `The app CRASHED on launch. Fix the cause, then run_app again.\n${crash ?? '(no crash log; the process exited)'}`,
            display: 'App crashed',
          };
        }
        return { content: `App is running.\n${await screen(device)}`, display: 'App launched' };
      },
    },
  ];

  const deviceTools: AgentTool[] = [
    {
      name: 'android_ui',
      description: 'Read what is on the device screen now: numbered elements (text, buttons, text fields) with their centers.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Reading the Android screen',
      execute: async () => {
        const device = await opts.device();
        return { content: await screen(device), display: `${state.ui.length} elements` };
      },
    },
    {
      name: 'android_tap',
      sequential: true,
      description: 'Tap an element by its [number] from the latest screen, or at x,y. Returns the new screen.',
      parameters: {
        type: 'object',
        properties: { element: { type: 'integer', minimum: 1 }, x: { type: 'integer', minimum: 0, maximum: 720 }, y: { type: 'integer', minimum: 0, maximum: 1280 } },
        additionalProperties: false,
      },
      execute: async (args) => {
        const device = await opts.device();
        const el = typeof args.element === 'number' ? state.ui.find((n) => n.n === args.element) : undefined;
        if (typeof args.element === 'number' && !el) fail('No element with that number on the latest screen. Call android_ui first.');
        const x = el ? el.x : Number(args.x);
        const y = el ? el.y : Number(args.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) fail('Give an element number or x and y.');
        await tap(device, x, y);
        await new Promise((r) => setTimeout(r, 700));
        const crash = await crashReport(device, appId);
        if (crash) return { content: `The app CRASHED after the tap.\n${crash}`, display: 'App crashed' };
        return { content: await screen(device), display: el ? `Tapped [${el.n}] ${el.text || el.desc}`.trim() : `Tapped ${x},${y}` };
      },
    },
    {
      name: 'android_type',
      sequential: true,
      description: 'Type ASCII text into the focused field, optionally tapping a text field [element] first. Returns the new screen.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', maxLength: 200 }, element: { type: 'integer', minimum: 1 } },
        required: ['text'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const device = await opts.device();
        if (typeof args.element === 'number') {
          const el = state.ui.find((n) => n.n === args.element) ?? fail('No element with that number on the latest screen.');
          await tap(device, el.x, el.y);
          await new Promise((r) => setTimeout(r, 400));
        }
        const r = await typeText(device, str(args.text, 200));
        if (!r.ok) fail(r.message);
        await new Promise((res) => setTimeout(res, 500));
        return { content: await screen(device), display: 'Typed text' };
      },
    },
    {
      name: 'android_key',
      sequential: true,
      description: `Press a device key: ${DEVICE_KEYS.join(', ')}. Returns the new screen.`,
      parameters: { type: 'object', properties: { key: { type: 'string', enum: [...DEVICE_KEYS] } }, required: ['key'], additionalProperties: false },
      execute: async (args) => {
        const key = (DEVICE_KEYS as readonly string[]).includes(String(args.key)) ? (args.key as (typeof DEVICE_KEYS)[number]) : fail('Unknown key.');
        const device = await opts.device();
        await pressKey(device, key);
        await new Promise((r) => setTimeout(r, 500));
        return { content: await screen(device), display: `Pressed ${key}` };
      },
    },
    {
      name: 'android_swipe',
      sequential: true,
      description: 'Swipe the screen (up scrolls content down). Returns the new screen.',
      parameters: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] } }, required: ['direction'], additionalProperties: false },
      execute: async (args) => {
        const dir = ['up', 'down', 'left', 'right'].includes(String(args.direction)) ? (args.direction as 'up') : fail('Unknown direction.');
        const device = await opts.device();
        await swipe(device, dir);
        await new Promise((r) => setTimeout(r, 600));
        return { content: await screen(device), display: `Swiped ${dir}` };
      },
    },
    {
      name: 'logcat',
      description: 'Recent device logs: "app" (this app only) or "errors" (all errors). Use to debug crashes and wrong behavior.',
      parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['app', 'errors'] } }, additionalProperties: false },
      execute: async (args) => {
        const device = await opts.device();
        const text = await logcat(device, args.mode === 'errors' ? 'errors' : 'app', appId);
        return { content: text || '(empty)', display: 'Device logs' };
      },
    },
  ];

  return [...fileTools, ...buildTools, ...deviceTools];
}

function mustDir(raw: string): string {
  const d = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!d || d.length > 200 || d.startsWith('/') || d.split('/').some((s) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s) || s === '..')) {
    throw new Error('Invalid directory.');
  }
  if (d.split('/').some((s) => (ANDROID_EXCLUDED_DIRS as readonly string[]).includes(s))) throw new Error('That directory is off limits.');
  return d;
}
