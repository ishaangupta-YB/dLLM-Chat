// Path rules for the Android engine (pure, safe on client and server): a
// Kotlin + Compose Gradle project at /home/user/app in the builder sandbox.
import { byteLength, validateContent, type PathCheck } from '@/lib/code-agent/files';

export const ANDROID_APP_DIR = '/home/user/app';

export const ANDROID_LIMITS = {
  maxFiles: 200,
  maxTotalBytes: 3 * 1024 * 1024,
  listMaxEntries: 400,
} as const;

export const ANDROID_EXTENSIONS = ['kt', 'kts', 'java', 'xml', 'json', 'md', 'txt', 'properties', 'pro', 'toml'] as const;

/** Never read, listed or written by the agent (build output, caches, VCS, IDE). */
export const ANDROID_EXCLUDED_DIRS = ['build', '.gradle', '.git', '.idea', '.kotlin', 'captures'] as const;

const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const DENY = new Set(['local.properties']);

export function validateAndroidPath(raw: unknown): PathCheck {
  if (typeof raw !== 'string') return { ok: false, error: 'Path must be a string.' };
  const p = raw.trim().replace(/^\.\//, '');
  if (!p || p.length > 200) return { ok: false, error: 'Path must be 1-200 characters.' };
  if (p.startsWith('/') || p.includes('\\')) return { ok: false, error: 'Use a project-relative path like app/src/main/java/com/dllm/app/MainActivity.kt.' };
  const segs = p.split('/');
  if (segs.length > 14) return { ok: false, error: 'Path is nested too deeply.' };
  for (const s of segs) {
    if (!SEGMENT_RE.test(s) || s === '.' || s === '..') return { ok: false, error: `Invalid path segment "${s.slice(0, 40)}".` };
    if ((ANDROID_EXCLUDED_DIRS as readonly string[]).includes(s)) return { ok: false, error: `"${s}" directories are build output or caches and are off limits.` };
  }
  const name = segs[segs.length - 1];
  if (DENY.has(name)) return { ok: false, error: `${name} is managed by the sandbox.` };
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (!(ANDROID_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, error: `Unsupported file type. Allowed: ${ANDROID_EXTENSIONS.map((e) => '.' + e).join(', ')}.` };
  }
  return { ok: true, path: p };
}

export function absAndroidPath(rel: string): string {
  return `${ANDROID_APP_DIR}/${rel}`;
}

/** Validate a browser mirror (request body) for the Android engine. */
export function checkAndroidFiles(files: Record<string, string>): string | null {
  const keys = Object.keys(files);
  if (keys.length > ANDROID_LIMITS.maxFiles) return `At most ${ANDROID_LIMITS.maxFiles} files.`;
  let total = 0;
  for (const k of keys) {
    const p = validateAndroidPath(k);
    if (!p.ok || p.path !== k) return `Invalid file path "${k.slice(0, 80)}": ${p.ok ? 'not normalised' : p.error}`;
    const c = validateContent(files[k]);
    if (!c.ok) return `${k}: ${c.error}`;
    total += byteLength(files[k]);
  }
  if (total > ANDROID_LIMITS.maxTotalBytes) return 'The project is too large.';
  return null;
}
