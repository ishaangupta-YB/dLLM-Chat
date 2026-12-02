import 'server-only';
// Android device sandbox (E2B `android-16`): boot our live view server, run
// adb, install and launch the app, read the UI tree. Commands are built from
// validated values and quoted for both the sandbox shell and the device shell.
import type { Sandbox } from 'e2b';
import { ANDROID_BUILDER_TEMPLATE, ANDROID_DEVICE } from '@/lib/sandbox/templates';
import { deviceTokens } from '@/lib/sandbox/ownership';
import { isMockEnabled } from '@/lib/sandbox/mock';
import { STREAM_SERVER_PATH, STREAM_SERVER_PY } from './stream-server';

const SERIAL = ANDROID_DEVICE.adbSerial;
const PORT = ANDROID_DEVICE.streamPort;

/** POSIX single-quote one argument. */
export function q(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface DeviceUrls {
  /** MJPEG live view for an <img>. */
  streamUrl: string;
  /** POST JSON {type,...} to drive the device (owner only). */
  inputUrl: string;
  /** One JPEG frame. */
  frameUrl: string;
}

export function deviceUrls(sandbox: Pick<Sandbox, 'sandboxId' | 'getHost'>): DeviceUrls {
  const t = deviceTokens(sandbox.sandboxId);
  if (isMockEnabled()) {
    const id = encodeURIComponent(sandbox.sandboxId);
    return { streamUrl: `/sandbox-mock/device?id=${id}`, inputUrl: `/sandbox-mock/device?id=${id}&input=1`, frameUrl: `/sandbox-mock/device?id=${id}` };
  }
  const base = `https://${sandbox.getHost(PORT)}`;
  return { streamUrl: `${base}/${t.view}/stream.mjpg`, inputUrl: `${base}/${t.control}/input`, frameUrl: `${base}/${t.view}/frame.jpg` };
}

async function run(sandbox: Sandbox, cmd: string, timeoutMs = 30_000): Promise<{ ok: boolean; out: string; code: number }> {
  try {
    const r = await sandbox.commands.run(cmd, { timeoutMs });
    return { ok: true, out: `${r.stdout}${r.stderr}`, code: r.exitCode };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; exitCode?: number; message?: string };
    return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? err.message ?? ''}`, code: err.exitCode ?? -1 };
  }
}

/** adb against the device, argv quoted for the sandbox shell. */
export function adb(sandbox: Sandbox, args: string[], timeoutMs = 30_000) {
  return run(sandbox, ['adb', '-s', SERIAL, ...args].map(q).join(' '), timeoutMs);
}

/** Start the live view server (idempotent) and install JPEG support in the background. */
export async function bootDevice(sandbox: Sandbox): Promise<void> {
  if (isMockEnabled()) return;
  const health = await run(sandbox, `curl -fsS -m 2 http://127.0.0.1:${PORT}/health`, 5_000);
  if (health.ok && health.out.includes('ok')) return;
  const t = deviceTokens(sandbox.sandboxId);
  await sandbox.files.write(STREAM_SERVER_PATH, STREAM_SERVER_PY);
  await run(sandbox, `adb connect ${SERIAL} >/dev/null 2>&1; true`, 10_000);
  // apt without update works on this image (verified); JPEG frames start when it lands.
  // Background handles keep a stream open: disconnect so this function can finish.
  const apt = await sandbox.commands.run(
    'DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends python3-pil >/tmp/dllm-apt.log 2>&1 || true',
    { background: true, timeoutMs: 0 },
  );
  await apt.disconnect().catch(() => {});
  const server = await sandbox.commands.run(`python3 ${q(STREAM_SERVER_PATH)} ${PORT} >/tmp/dllm-stream.log 2>&1`, {
    background: true,
    timeoutMs: 0,
    envs: { DLLM_VIEW: t.view, DLLM_CTRL: t.control, DLLM_SERIAL: SERIAL },
  });
  await server.disconnect().catch(() => {});
  for (let i = 0; i < 20; i++) {
    const h = await run(sandbox, `curl -fsS -m 1 http://127.0.0.1:${PORT}/health`, 3_000);
    if (h.ok && h.out.includes('ok')) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('The Android live view did not start.');
}

/** Download the APK from a signed URL and install it (replacing, runtime permissions granted). */
export async function installApk(sandbox: Sandbox, apkUrl: string): Promise<{ ok: boolean; message: string }> {
  if (!/^https:\/\/[a-z0-9.-]+\.e2b\.app\/files\?/.test(apkUrl) && !isMockEnabled()) return { ok: false, message: 'Invalid APK URL.' };
  const dl = await run(sandbox, `curl -fsS -m 90 -o /tmp/app.apk ${q(apkUrl)}`, 100_000);
  if (!dl.ok) return { ok: false, message: `Could not download the APK: ${dl.out.slice(-300)}` };
  const r = await adb(sandbox, ['install', '-r', '-g', '/tmp/app.apk'], 120_000);
  if (!r.ok || !/Success/.test(r.out)) return { ok: false, message: `Install failed: ${r.out.trim().slice(-600)}` };
  return { ok: true, message: 'Installed.' };
}

const PKG_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

/** Launch the app's launcher activity (cold start). Returns am start output. */
export async function launchApp(sandbox: Sandbox, pkg: string = ANDROID_BUILDER_TEMPLATE.applicationId): Promise<{ ok: boolean; message: string }> {
  if (!PKG_RE.test(pkg)) return { ok: false, message: 'Invalid package name.' };
  await adb(sandbox, ['shell', 'am', 'force-stop', pkg]);
  await adb(sandbox, ['logcat', '-c']);
  const resolved = await adb(sandbox, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-c', 'android.intent.category.LAUNCHER', pkg]);
  const component = resolved.out.trim().split('\n').pop()?.trim() ?? '';
  if (!component.includes('/')) return { ok: false, message: `No launcher activity found for ${pkg}. Is it installed and does the manifest declare a LAUNCHER intent filter?` };
  const r = await adb(sandbox, ['shell', 'am', 'start', '-W', '-n', component], 45_000);
  if (!r.ok || /Error/.test(r.out)) return { ok: false, message: r.out.trim().slice(-500) };
  return { ok: true, message: r.out.trim().slice(-200) };
}

/** Fatal crash text for the package since the last logcat clear, or null. */
export async function crashReport(sandbox: Sandbox, pkg: string = ANDROID_BUILDER_TEMPLATE.applicationId): Promise<string | null> {
  const r = await adb(sandbox, ['logcat', '-d', '-b', 'crash', '-t', '120']);
  const text = r.out.trim();
  if (!text || !text.includes(pkg)) return null;
  return text.split('\n').slice(-60).join('\n');
}

export async function isRunning(sandbox: Sandbox, pkg: string = ANDROID_BUILDER_TEMPLATE.applicationId): Promise<boolean> {
  const r = await adb(sandbox, ['shell', 'pidof', pkg]);
  return r.ok && /\d/.test(r.out);
}

export async function logcat(sandbox: Sandbox, mode: 'app' | 'errors', pkg: string = ANDROID_BUILDER_TEMPLATE.applicationId): Promise<string> {
  if (mode === 'errors') return (await adb(sandbox, ['logcat', '-d', '-t', '400', '*:E'])).out.split('\n').slice(-150).join('\n');
  const pid = (await adb(sandbox, ['shell', 'pidof', pkg])).out.trim().split(/\s+/)[0];
  if (!/^\d+$/.test(pid ?? '')) return '(the app is not running)';
  return (await adb(sandbox, ['logcat', '-d', '-t', '400', `--pid=${pid}`])).out.split('\n').slice(-150).join('\n');
}

/* ------------------------------------------------------------ UI tree */

export interface UiNode {
  n: number;
  text: string;
  desc: string;
  id: string;
  cls: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  checked?: boolean;
  enabled: boolean;
  focused: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}

const attr = (tag: string, name: string) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? m[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '';
};

/** Parse a uiautomator dump into the meaningful nodes (text, labels or interactive). */
export function parseUiDump(xml: string): UiNode[] {
  const out: UiNode[] = [];
  for (const m of xml.matchAll(/<node\b[^>]*>/g)) {
    const tag = m[0];
    const b = attr(tag, 'bounds').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w <= 1 || h <= 1) continue;
    const cls = attr(tag, 'class').split('.').pop() ?? '';
    const node: UiNode = {
      n: 0,
      text: attr(tag, 'text').slice(0, 120),
      desc: attr(tag, 'content-desc').slice(0, 120),
      id: attr(tag, 'resource-id').split('/').pop() ?? '',
      cls,
      clickable: attr(tag, 'clickable') === 'true' || attr(tag, 'long-clickable') === 'true',
      editable: cls === 'EditText' || attr(tag, 'class').includes('EditText'),
      scrollable: attr(tag, 'scrollable') === 'true',
      checked: attr(tag, 'checkable') === 'true' ? attr(tag, 'checked') === 'true' : undefined,
      enabled: attr(tag, 'enabled') !== 'false',
      focused: attr(tag, 'focused') === 'true',
      x: Math.round(x1 + w / 2),
      y: Math.round(y1 + h / 2),
      w,
      h,
    };
    if (!node.text && !node.desc && !node.clickable && !node.editable && !node.scrollable) continue;
    out.push(node);
    if (out.length >= 200) break;
  }
  // Compose puts a button's label in a child text node: fold it into the
  // clickable parent so the model sees one `button "Label"` to tap.
  const inside = (c: UiNode, p: UiNode) => Math.abs(c.x - p.x) <= p.w / 2 && Math.abs(c.y - p.y) <= p.h / 2;
  const merged = new Set<UiNode>();
  for (const p of out) {
    if (!p.clickable || p.editable || p.text || p.desc) continue;
    const labels = out.filter((c) => c !== p && !c.clickable && !c.editable && (c.text || c.desc) && inside(c, p) && c.w <= p.w && c.h <= p.h);
    if (!labels.length) continue;
    p.text = labels.map((c) => c.text || c.desc).join(' ').slice(0, 120);
    for (const c of labels) merged.add(c);
  }
  const kept = out.filter((n) => !merged.has(n)).slice(0, 150);
  kept.forEach((n, i) => (n.n = i + 1));
  return kept;
}

/** Compact text form for the model: one line per node with its number and center. */
export function formatUi(nodes: UiNode[], pkg: string): string {
  if (!nodes.length) return `(no visible elements; the screen may still be loading, or ${pkg} shows only graphics)`;
  return nodes
    .map((n) => {
      const role = n.editable ? 'textbox' : n.clickable ? 'button' : n.scrollable ? 'scroll' : 'text';
      const label = [n.text && `"${n.text}"`, n.desc && n.desc !== n.text && `desc="${n.desc}"`, n.id && `id=${n.id}`].filter(Boolean).join(' ');
      const flags = [n.checked !== undefined && (n.checked ? 'checked' : 'unchecked'), !n.enabled && 'disabled', n.focused && 'focused']
        .filter(Boolean)
        .join(',');
      return `[${n.n}] ${role} ${label || `(${n.cls})`}${flags ? ` (${flags})` : ''} @${n.x},${n.y}`;
    })
    .join('\n');
}

export async function dumpUi(sandbox: Sandbox): Promise<{ nodes: UiNode[]; foreground: string }> {
  const d = await adb(sandbox, ['shell', 'uiautomator', 'dump', '/sdcard/dllm-ui.xml'], 20_000);
  if (!d.ok) return { nodes: [], foreground: '' };
  const x = await adb(sandbox, ['shell', 'cat', '/sdcard/dllm-ui.xml'], 10_000);
  const pkgMatch = x.out.match(/package="([^"]+)"/);
  return { nodes: parseUiDump(x.out), foreground: pkgMatch?.[1] ?? '' };
}

const TEXT_RE = /^[\x20-\x7e]{1,200}$/;
export const DEVICE_KEYS = ['BACK', 'HOME', 'ENTER', 'DEL', 'TAB', 'APP_SWITCH', 'ESCAPE'] as const;

export async function tap(sandbox: Sandbox, x: number, y: number) {
  return adb(sandbox, ['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]);
}

export async function typeText(sandbox: Sandbox, text: string): Promise<{ ok: boolean; message: string }> {
  if (!TEXT_RE.test(text)) return { ok: false, message: 'Only printable ASCII text up to 200 characters can be typed.' };
  // One argument for the device shell: "input text 'a%sb'".
  const r = await adb(sandbox, ['shell', `input text ${q(text.replace(/ /g, '%s'))}`]);
  return { ok: r.ok, message: r.ok ? 'Typed.' : r.out.slice(-200) };
}

export async function pressKey(sandbox: Sandbox, key: (typeof DEVICE_KEYS)[number]) {
  return adb(sandbox, ['shell', 'input', 'keyevent', `KEYCODE_${key}`]);
}

export async function swipe(sandbox: Sandbox, direction: 'up' | 'down' | 'left' | 'right') {
  const { width: W, height: H } = ANDROID_DEVICE;
  const cx = W / 2;
  const cy = H / 2;
  const v: Record<string, [number, number, number, number]> = {
    up: [cx, H * 0.75, cx, H * 0.3],
    down: [cx, H * 0.3, cx, H * 0.75],
    left: [W * 0.8, cy, W * 0.2, cy],
    right: [W * 0.2, cy, W * 0.8, cy],
  };
  const [x1, y1, x2, y2] = v[direction].map((n) => String(Math.round(n)));
  return adb(sandbox, ['shell', 'input', 'swipe', x1, y1, x2, y2, '300']);
}
